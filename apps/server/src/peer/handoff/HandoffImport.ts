import {
  type HandoffMirrorBundleRef,
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadImportInput,
  type ProjectId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { deletePendingAttachment } from "../../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import type * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as ServerSettings from "../../serverSettings.ts";
import { resolveWorktreesDirectory } from "../../worktreesDirectory.ts";
import * as HandoffGit from "./HandoffGit.ts";

const MIRROR_CLEANUP_TIMEOUT = "20 seconds";

/**
 * This side of a bundle that waits on the Git mirror. What another machine names is fetched or
 * deleted only when it is `ref`, the one this operation derives, in a repository `repoRoot` is of.
 */
export const makeMirrorReceiver = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;

  // A refusal here happens before anything is written, so the other machine may end the move.
  const refused = (error: { readonly message: string }) =>
    new OrchestratorMcpFailure({ code: "invalid_request", message: error.message });

  const locate = Effect.fn("HandoffImport.locateMirrorBundle")(function* (
    repoRoot: string,
    bundle: HandoffMirrorBundleRef,
    ref: string,
  ) {
    const identity = yield* identities.resolve(repoRoot, { refresh: true });
    if (!HandoffGit.isMirrorBundleOf(bundle, identity, ref)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle on the Git mirror does not belong to this work's repository.",
      });
    }
    const mirror = yield* settings.getSettings.pipe(
      Effect.flatMap(ServerConfig.resolveHandoffGitMirror),
      Effect.provideService(FileSystem.FileSystem, fileSystem),
      Effect.mapError(refused),
    );
    if (mirror === undefined) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "This environment has no handoff Git mirror. Hand off again.",
      });
    }
    return mirror;
  });

  return {
    /** Fetches the bundle to a file that lasts as long as the scope. */
    fetch: Effect.fn("HandoffImport.fetchMirrorBundle")(function* (input: {
      readonly repoRoot: string;
      readonly ref: string;
      readonly bundle: HandoffMirrorBundleRef;
      readonly sha256: string;
      readonly sizeBytes: number;
    }) {
      const mirror = yield* locate(input.repoRoot, input.bundle, input.ref);
      const outDir = yield* fileSystem
        .makeTempDirectoryScoped({ prefix: "t3-handoff-" })
        .pipe(Effect.mapError(() => refused({ message: "No temp space for the bundle." })));
      return yield* git
        .fetchFromMirror({
          mirror,
          bundle: input.bundle,
          sha256: input.sha256,
          sizeBytes: input.sizeBytes,
          outDir,
        })
        .pipe(Effect.mapError(refused));
    }),
    /** Deletes the ref of accepted work. The mirror expires one left behind, so a failure is only logged. */
    discard: (repoRoot: string, bundle: HandoffMirrorBundleRef, ref: string) =>
      locate(repoRoot, bundle, ref).pipe(
        Effect.flatMap((mirror) => git.deleteFromMirror({ mirror, bundle })),
        Effect.timeout(MIRROR_CLEANUP_TIMEOUT),
        Effect.catchCause((cause) =>
          Effect.logWarning("handoff-import.mirror-cleanup-failed", {
            repoSlug: bundle.repoSlug,
            ref,
            cause,
          }),
        ),
      ),
  };
});

/**
 * The checkout a handed-off thread works in here: its bundle, uploaded as a pending attachment or
 * waiting on the Git mirror, applied in a new worktree of the project. An upload is spent either
 * way; the worktree and branch are undone if the import fails.
 */
export class HandoffImport extends Context.Service<
  HandoffImport,
  {
    readonly applyBundle: (input: {
      readonly projectId: ProjectId;
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly uploadOwner: string;
      readonly fenced: boolean;
      readonly bundle: ImportedBundle;
      readonly subagentBranches?: OrchestratorMcpThreadImportInput["subagentBranches"];
    }) => Effect.Effect<ThreadImportService.ImportedWorkspace, OrchestratorMcpFailure>;
    /** Takes an imported thread's bundle off the Git mirror. It never fails the import. */
    readonly discardMirrorBundle: (input: {
      readonly repoRoot: string;
      readonly handoffId: string;
      readonly bundle: HandoffMirrorBundleRef;
    }) => Effect.Effect<void>;
  }
>()("t3/peer/handoff/HandoffImport") {}

type ImportedBundle =
  | NonNullable<OrchestratorMcpThreadImportInput["bundle"]>
  | NonNullable<OrchestratorMcpThreadImportInput["mirrorBundle"]>;

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  const git = yield* HandoffGit.HandoffGit;
  const uploadOwners = yield* PendingUploadOwners.PendingUploadOwners;
  const mirror = yield* makeMirrorReceiver;

  /** The uploaded file, which this import owns and deletes when the scope ends. */
  const claimUpload = Effect.fn("HandoffImport.claimUpload")(function* (
    attachmentId: string,
    uploadOwner: string,
  ) {
    if (parseThreadSegmentFromAttachmentId(attachmentId) !== "pending") {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle must be a pending upload from t3_attachment_prepare_upload.",
      });
    }
    if (!uploadOwners.owns(attachmentId, uploadOwner)) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "Only the caller that prepared a pending upload can import it.",
      });
    }
    const bundlePath = resolveAttachmentPathById({
      attachmentsDir: config.attachmentsDir,
      attachmentId,
    });
    if (bundlePath === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message: "The bundle upload was not found. Upload it again.",
      });
    }
    yield* Effect.addFinalizer(() =>
      deletePendingAttachment(attachmentId).pipe(
        Effect.provideService(ServerConfig.ServerConfig, config),
        Effect.provideService(FileSystem.FileSystem, fileSystem),
        Effect.ignore,
        Effect.andThen(uploadOwners.forget(attachmentId)),
      ),
    );
    return bundlePath;
  });

  const applyBundle: HandoffImport["Service"]["applyBundle"] = Effect.fn(
    "HandoffImport.applyBundle",
  )(function* (input) {
    const bundlePath =
      "attachmentId" in input.bundle
        ? yield* claimUpload(input.bundle.attachmentId, input.uploadOwner)
        : yield* mirror.fetch({
            repoRoot: input.repoRoot,
            ref: HandoffGit.threadMirrorRef(input.handoffId),
            bundle: input.bundle,
            sha256: input.bundle.sha256,
            sizeBytes: input.bundle.sizeBytes,
          });
    const currentSettings = yield* settings.getSettings.pipe(
      Effect.mapError(
        () =>
          // oxlint-disable-next-line t3code/require-error-cause -- MCP wire failure with no cause field; the settings read error is not shown to the agent
          new OrchestratorMcpFailure({
            // Known pre-import failure: let the source thread fail cleanly instead of retrying forever.
            code: "invalid_request",
            message: "Could not read server settings for this project. Try moving again.",
          }),
      ),
    );
    const worktreesSetting = currentSettings.worktreesDirectory;
    const submodules = resolveProjectSettings(currentSettings, input.projectId).settings
      .worktreeSubmodules;
    const parent = resolveWorktreesDirectory(
      worktreesSetting,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
    if (parent === null) {
      return yield* new OrchestratorMcpFailure({
        code: "invalid_request",
        message:
          "This environment's worktree location is not usable. Fix it in Settings → Storage.",
      });
    }
    // Thread worktree paths are stored trimmed, so the folder must not end in whitespace the branch
    // keeps. A branch like "\u00a0.\u00a0" trims to ".", which would name the parent itself.
    const trimmed = (input.bundle.branch ?? "").replace(/\//g, "-").trim();
    const name = trimmed === "" || trimmed === "." ? `handoff-${input.handoffId}` : trimmed;
    const preferred = path.join(parent, path.basename(input.repoRoot), name);
    // An earlier move of the same branch may still have its checkout there.
    const worktreePath = (yield* fileSystem
      .exists(preferred)
      .pipe(Effect.orElseSucceed(() => true)))
      ? `${preferred}-${input.handoffId.slice(0, 8)}`
      : preferred;
    const applied = yield* git
      .apply({
        repoRoot: input.repoRoot,
        worktreePath,
        handoffId: input.handoffId,
        bundlePath,
        branch: input.bundle.branch,
        tip: input.bundle.tip,
        snapshot: input.bundle.snapshot,
        submodules,
        fenced: input.fenced,
        extras: input.subagentBranches,
      })
      .pipe(
        Effect.mapError(
          (error) =>
            new OrchestratorMcpFailure({
              // Git setup failures occur before the imported thread is written.
              code: "invalid_request",
              message: error.message,
            }),
        ),
      );
    return {
      worktreePath,
      branch: applied.branch,
      undo: applied.undo,
    } satisfies ThreadImportService.ImportedWorkspace;
  }, Effect.scoped);

  const discardMirrorBundle: HandoffImport["Service"]["discardMirrorBundle"] = Effect.fn(
    "HandoffImport.discardMirrorBundle",
  )(({ repoRoot, handoffId, bundle }) =>
    mirror.discard(repoRoot, bundle, HandoffGit.threadMirrorRef(handoffId)),
  );

  return HandoffImport.of({ applyBundle, discardMirrorBundle });
});

export const layer = Layer.effect(HandoffImport, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
);
