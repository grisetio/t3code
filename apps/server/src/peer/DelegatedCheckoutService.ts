import {
  type DelegatedCheckoutLaunchInput,
  DelegatedCheckoutLaunchResult,
  OrchestratorMcpFailure,
} from "@t3tools/contracts/orchestratorMcp";
import { OrchestrationV2ProviderSessionJson } from "@t3tools/contracts/orchestrationV2";
import { type ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { T3_PROJECT_FILE_NAME } from "@t3tools/contracts/t3ProjectFile";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as KeyedLock from "@t3tools/shared/KeyedLock";
import {
  isSafeAutoCloneUrl,
  remoteUrlPort,
  repositorySubdirectory,
  withoutRemoteUrlCredentials,
} from "@t3tools/shared/cloneUrl";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import { parseT3ProjectFile } from "@t3tools/shared/t3ProjectFile";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import { deletePendingAttachment } from "../assets/AttachmentUpload.ts";
import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import {
  parseThreadSegmentFromAttachmentId,
  resolveAttachmentPathById,
} from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import type * as HandoffProjectProvisioning from "../project/HandoffProjectProvisioning.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { storageCleanupThreadIdle } from "../storageCleanup.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { withWorkspaceLease } from "../workspace/workspaceLease.ts";
import { isFilesystemRoot, resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";
import { makeMirrorReceiver } from "./handoff/HandoffImport.ts";

type Provisioning = HandoffProjectProvisioning.HandoffProjectProvisioning;
type ProvisionServices = Effect.Services<ReturnType<Provisioning["ensure"]>>;
type Reservation = {
  readonly projectId: ProjectId;
  readonly threadId: ThreadId;
  readonly worktreePath: string;
};
type Started = Pick<
  DelegatedCheckoutLaunchResult,
  "threadId" | "projectId" | "modelSelection" | "runId" | "status"
> & {
  readonly link?: string | undefined;
};
interface CheckoutRow {
  readonly id: string;
  readonly caller_session_id: string;
  readonly launch_key: string;
  readonly project_id: ProjectId;
  readonly repo_root: string;
  readonly worktree_path: string;
  readonly git_dir_name: string | null;
  readonly thread_id: ThreadId | null;
  readonly launch_result_json: string | null;
  readonly status: string;
  readonly sealed_at: string | null;
}

const receipt = Schema.fromJsonString(DelegatedCheckoutLaunchResult);
const decodeReceipt = Schema.decodeEffect(receipt);
const encodeReceipt = Schema.encodeEffect(receipt);
const decodeSession = Schema.decodeUnknownEffect(
  Schema.fromJsonString(OrchestrationV2ProviderSessionJson),
);
const timestamp = DateTime.now.pipe(Effect.map(DateTime.formatIso));
const invalid = (message: string) =>
  new OrchestratorMcpFailure({ code: "invalid_request", message });
const unavailable = new OrchestratorMcpFailure({
  code: "orchestration_error",
  message: "Could not complete the delegated checkout. Retry with the same clientRequestId.",
});

export class CheckoutSealedError extends Schema.TaggedError<CheckoutSealedError>()(
  "CheckoutSealedError",
  {
    threadId: ThreadId,
  },
) {
  override get message() {
    return "This delegated task's ephemeral checkout has been cleaned up; start a new delegated task.";
  }
}

export const isCheckoutSealedError = Schema.is(CheckoutSealedError);

// Orchestration is built before the peer services. Admission reads their durable state directly,
// including for provider recovery before the first cleanup pass.
const threadPrefix = "mcp:delegated:";
const folderPrefix = HandoffGit.delegatedWorktreeName("");
// Most turns never touch this table. Both names are reserved by the target before dispatch.
export const mayUseCheckout = (threadId: ThreadId, worktreePath?: string | null) =>
  threadId.startsWith(threadPrefix) ||
  worktreePath?.split(/[\\/]/).at(-1)?.startsWith(folderPrefix) === true;

export const makeAdmission = Effect.gen(function* () {
  const database = yield* Effect.serviceOption(SqlClient.SqlClient);
  const lookup = Effect.fn("DelegatedCheckoutService.lookup")(function* (
    threadId: ThreadId,
    worktreePath?: string | null,
  ) {
    if (!mayUseCheckout(threadId, worktreePath)) return undefined;
    if (Option.isNone(database)) return yield* Effect.die("Missing delegated checkout database");
    const sql = database.value;
    const [row] = yield* sql<Pick<CheckoutRow, "worktree_path" | "sealed_at">>`
      SELECT worktree_path, sealed_at FROM delegated_ephemeral_checkouts
      WHERE thread_id = ${threadId} OR worktree_path = ${worktreePath ?? null} LIMIT 1
    `.pipe(Effect.orDie);
    return row;
  });
  const assertWritable = Effect.fn("DelegatedCheckoutService.assertWritable")(function* (
    threadId: ThreadId,
    worktreePath?: string | null,
  ) {
    const row = yield* lookup(threadId, worktreePath);
    if (row?.sealed_at != null) return yield* new CheckoutSealedError({ threadId });
    return row !== undefined;
  });
  return { lookup, assertWritable };
});

export class DelegatedCheckoutService extends Context.Service<
  DelegatedCheckoutService,
  {
    readonly launch: <R>(
      scope: McpInvocationContext.McpInvocationScope,
      input: DelegatedCheckoutLaunchInput,
      provisioning: Provisioning,
      start: (reservation: Reservation) => Effect.Effect<Started, OrchestratorMcpFailure, R>,
    ) => Effect.Effect<
      DelegatedCheckoutLaunchResult,
      OrchestratorMcpFailure,
      R | ProvisionServices
    >;
    readonly reconcileOnStartup: Effect.Effect<void>;
    readonly start: () => Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/peer/DelegatedCheckoutService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const home = yield* HostProcess.HomeDirectory;
  const random = yield* SecureRandom.SecureRandom;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const projects = yield* ProjectService.ProjectService;
  const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const terminals = yield* TerminalManager.TerminalManager;
  const git = yield* HandoffGit.HandoffGit;
  const driver = yield* GitVcsDriver.GitVcsDriver;
  const mirror = yield* makeMirrorReceiver;
  const locks = yield* KeyedLock.make<string>();
  const lockKey = (session: string, key: string) => `${session.length}:${session}${key}`;
  const real = (dir: string) => fs.realPath(dir).pipe(Effect.mapError(() => unavailable));
  // Once reserved, the upload belongs to this row even across a restart that lost its MCP session.
  const claimedBundle = (id: string) => path.join(config.attachmentsDir, `.delegated-${id}.bundle`);

  const findProject = Effect.fn("DelegatedCheckoutService.findProject")(function* (
    input: DelegatedCheckoutLaunchInput,
    projectId?: ProjectId,
  ) {
    const source = input.sourceRepository;
    const subdirectory = input.checkout.repositorySubdirectory ?? "";
    const candidates = yield* projects
      .listShells(projectId === undefined ? {} : { projectIds: [projectId] })
      .pipe(Effect.mapError(() => unavailable));
    let unanswered = false;
    const matches = yield* Effect.filter(
      candidates,
      Effect.fnUntraced(function* (project) {
        if (projectId !== undefined && project.id !== projectId) return false;
        const identity = yield* identities.resolve(project.workspaceRoot, { refresh: true }).pipe(
          Effect.catchTags({
            RepositoryIdentityUnavailableError: () => {
              unanswered = true;
              return Effect.succeed(null);
            },
          }),
        );
        if (
          identity?.rootPath === undefined ||
          identity.canonicalKey !== source.canonicalKey ||
          identity.origin?.canonicalKey !== source.originKey ||
          remoteUrlPort(identity.locator.remoteUrl) !== remoteUrlPort(source.remoteUrl ?? "")
        )
          return false;
        if (
          input.checkout.baseRemoteUrl !== undefined &&
          identity.origin?.remoteUrl !== undefined &&
          remoteUrlPort(identity.origin.remoteUrl) !== remoteUrlPort(input.checkout.baseRemoteUrl)
        )
          return false;
        return (
          repositorySubdirectory(
            yield* real(identity.rootPath),
            yield* real(project.workspaceRoot),
          ) === subdirectory
        );
      }),
      { concurrency: 4 },
    );
    if (matches.length > 1)
      return yield* invalid("Several projects match this repository. Pass target.projectId.");
    // The project Git could not read may be this repository; calling it missing would clone a second.
    if (matches.length === 0 && unanswered) return yield* unavailable;
    if (projectId !== undefined && matches.length === 0)
      return yield* invalid(
        "The selected project's repository, fork, port or subdirectory does not match the caller's checkout.",
      );
    return matches[0];
  });

  const destination = Effect.fn("DelegatedCheckoutService.destination")(function* (
    input: DelegatedCheckoutLaunchInput,
    fullAccess: boolean,
    provisioning: Provisioning,
    id: string,
  ) {
    const existing = yield* findProject(input, input.projectId);
    if (existing) return existing;
    if (input.allowProvisioning !== true || !fullAccess) {
      return yield* invalid(
        "No matching project here. Add the repository first, or allow provisioning with a full-access link and full-access/default caller.",
      );
    }
    const { remoteUrl, canonicalKey, originKey, title } = input.sourceRepository;
    const cloneUrl = originKey === undefined ? remoteUrl : input.checkout.baseRemoteUrl;
    const matchesKey = (url: string, key: string) =>
      withoutRemoteUrlCredentials(url) === url &&
      isSafeAutoCloneUrl(url) &&
      sourceControlDefinitions.repositoryKeyFromRemote(url) === key;
    if (
      !remoteUrl ||
      !cloneUrl ||
      !matchesKey(remoteUrl, canonicalKey) ||
      !matchesKey(cloneUrl, originKey ?? canonicalKey)
    )
      return yield* invalid(
        "Add the repository here first. Provisioning needs its credential-free HTTPS or SSH clone URL.",
      );
    const repository = {
      canonicalKey: originKey ?? canonicalKey,
      remoteUrl: cloneUrl,
      title: title ?? canonicalKey,
      ...(input.checkout.repositorySubdirectory === undefined
        ? {}
        : { subdirectory: input.checkout.repositorySubdirectory }),
    };
    const plan = yield* provisioning.preview({ ...repository, mode: "preview" });
    if (
      plan.action === "existing" ||
      plan.repository !== cloneUrl ||
      !path.isAbsolute(plan.workspaceRoot) ||
      isFilesystemRoot(plan.repositoryRoot, path) ||
      !isWithinRoot(path, plan.workspaceRoot, plan.repositoryRoot)
    )
      return yield* invalid(
        "A different project or folder already occupies this destination. Add the matching repository first.",
      );
    if (plan.action === "adopt") {
      const status = yield* driver
        .execute({
          operation: "DelegatedCheckoutService.adopt",
          cwd: plan.repositoryRoot,
          args: [
            "--no-optional-locks",
            "-c",
            "core.fsmonitor=false",
            "status",
            "--porcelain",
            "--untracked-files=normal",
            "--ignore-submodules=none",
          ],
          timeoutMs: 15_000,
        })
        .pipe(Effect.mapError(() => unavailable));
      if (status.exitCode !== 0 || status.stdout !== "")
        return yield* invalid("The existing clone has local changes. Add it as a project first.");
    }
    const request = {
      ...repository,
      mode: "ensure" as const,
      handoffId: id,
      expectedAction: plan.action,
      expectedWorkspaceRoot: plan.workspaceRoot,
    };
    const result = yield* provisioning
      .ensure(request, { start: true, wait: "90 seconds" })
      .pipe(Effect.onInterrupt(() => provisioning.cancel(id).pipe(Effect.ignore)));
    if (
      result.status !== "ready" ||
      !result.projectId ||
      result.workspaceRoot !== plan.workspaceRoot ||
      result.repositoryRoot !== plan.repositoryRoot ||
      result.repository !== cloneUrl
    ) {
      if (result.status === "cloning") yield* provisioning.cancel(id).pipe(Effect.ignore);
      return yield* invalid(
        result.detail ??
          "The target could not prepare the matching repository. Add it there first.",
      );
    }
    // A fork clones from origin. Only our new clone needs the caller's upstream to identify it.
    if (originKey !== undefined && result.action === "clone" && plan.action === "clone") {
      const identity = yield* identities
        .resolve(result.repositoryRoot, { refresh: true })
        .pipe(Effect.mapError(() => unavailable));
      if (identity?.canonicalKey === originKey && identity.origin === undefined) {
        yield* driver
          .execute({
            operation: "DelegatedCheckoutService.upstream",
            cwd: result.repositoryRoot,
            args: ["remote", "add", "upstream", remoteUrl],
            timeoutMs: 15_000,
          })
          .pipe(Effect.mapError(() => unavailable));
      }
    }
    const project = yield* findProject(input, result.projectId);
    if (!project) return yield* invalid("The new project does not match this repository.");
    return project;
  });

  const getRow = (session: string, key: string) =>
    sql<CheckoutRow>`SELECT * FROM delegated_ephemeral_checkouts
      WHERE caller_session_id = ${session} AND launch_key = ${key}`.pipe(
      Effect.map((rows) => rows[0]),
      Effect.mapError(() => unavailable),
    );

  const record = Effect.fn("DelegatedCheckoutService.record")(function* (
    id: string,
    worktreePath: string,
    started: Started,
  ) {
    const { link, ...fields } = started;
    const result: DelegatedCheckoutLaunchResult = {
      ...fields,
      ...(link === undefined ? {} : { link }),
      worktreePath,
      ephemeralCheckoutId: id,
    };
    const json = yield* encodeReceipt(result).pipe(Effect.mapError(() => unavailable));
    yield* sql`UPDATE delegated_ephemeral_checkouts SET status = 'active',
      launch_result_json = ${json}, run_id = ${started.runId}, updated_at = ${yield* timestamp}
      WHERE id = ${id} AND status = 'launching'`.pipe(Effect.mapError(() => unavailable));
    return result;
  });

  // Thread creation and the durable reply are separate commits. Recover the first run by
  // the thread id reserved before dispatch, even if a continuation has since started.
  const recoverReceipt = Effect.fn("DelegatedCheckoutService.recoverReceipt")(function* (
    row: CheckoutRow,
  ) {
    if (row.launch_result_json !== null)
      return yield* decodeReceipt(row.launch_result_json).pipe(Effect.mapError(() => unavailable));
    if (row.status !== "launching" || row.thread_id === null) return undefined;
    const shell = yield* threads
      .getThreadShell(row.thread_id)
      .pipe(Effect.mapError(() => unavailable));
    if (!shell) return undefined;
    if (shell.projectId !== row.project_id || shell.worktreePath !== row.worktree_path)
      return yield* unavailable;
    const { runs } = yield* threads
      .getThreadRecords(shell.id, ["runs"])
      .pipe(Effect.mapError(() => unavailable));
    const first = runs.toSorted((a, b) => a.ordinal - b.ordinal)[0];
    return yield* record(row.id, row.worktree_path, {
      threadId: shell.id,
      projectId: shell.projectId,
      modelSelection: shell.modelSelection,
      runId: first?.id ?? null,
      status: first?.status ?? null,
    });
  });

  const settled = Effect.fn("DelegatedCheckoutService.settled")(function* (id: ThreadId) {
    const thread = yield* threads.getThreadShell(id);
    if (thread === null || thread.deletedAt !== null) return true;
    if (
      !storageCleanupThreadIdle(thread, yield* Clock.currentTimeMillis, yield* settings.getSettings)
    )
      return false;
    return (
      !(yield* threads.hasUnsettledCheckpointCapture(id)) &&
      !(yield* threads.delegatedTaskResultPending(id))
    );
  });

  const occupied = Effect.fn("DelegatedCheckoutService.occupied")(function* (row: CheckoutRow) {
    const inside = (dir: string) =>
      fs.realPath(dir).pipe(
        Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(path.resolve(dir))),
        Effect.map((canonical) => isWithinRoot(path, canonical, row.worktree_path)),
      );
    for (const project of yield* projects.listShells()) {
      if (yield* inside(project.workspaceRoot)) return true;
    }
    for (const terminal of yield* terminals.listMetadata) {
      if (terminal.status !== "running" && terminal.status !== "starting") continue;
      if (
        (terminal.worktreePath !== null && (yield* inside(terminal.worktreePath))) ||
        (yield* inside(terminal.cwd))
      )
        return true;
    }
    for (const binding of yield* projections.getThreadWorktreePaths({ includeArchived: true })) {
      if (binding.threadId === row.thread_id || !(yield* inside(binding.worktreePath))) continue;
      const shell = yield* threads.getThreadShell(binding.threadId);
      if (
        !shell ||
        shell.lineage.rootThreadId !== row.thread_id ||
        shell.lineage.relationshipToParent !== "subagent" ||
        !(yield* settled(shell.id))
      )
        return true;
    }
    const open = yield* sql<{ payload_json: string }>`
      SELECT payload_json FROM orchestration_v2_projection_provider_sessions WHERE status != 'stopped'`;
    for (const item of open) {
      const session = yield* decodeSession(item.payload_json);
      if (!(yield* inside(session.cwd)) || !(yield* sessions.isLive(session.id))) continue;
      if (session.status !== "ready") return true;
      yield* sessions.releaseUnlessBusy({
        providerSessionId: session.id,
        ownProviderThreadIds: [],
        throughRunOrdinal: 0,
        reason: "idle_timeout",
      });
      if (yield* sessions.isLive(session.id)) return true;
    }
    return false;
  });

  const clean = Effect.fn("DelegatedCheckoutService.clean")(
    function* (row: CheckoutRow) {
      if (row.status === "cleaned") return;
      if (row.thread_id !== null && !(yield* settled(row.thread_id))) return;
      const now = yield* timestamp;
      yield* sql`UPDATE delegated_ephemeral_checkouts SET status = 'sealing',
      sealed_at = COALESCE(sealed_at, ${now}), settled_at = COALESCE(settled_at, ${now}), updated_at = ${now}
      WHERE id = ${row.id}`;
      if (row.launch_result_json === null) yield* fs.remove(claimedBundle(row.id), { force: true });
      if ((row.thread_id !== null && !(yield* settled(row.thread_id))) || (yield* occupied(row)))
        return;
      if (row.status !== "preparing") {
        yield* git.removeDelegatedCheckout({
          repoRoot: row.repo_root,
          worktreePath: row.worktree_path,
          checkoutId: row.id,
          gitDirName: row.git_dir_name,
          execute: driver.execute,
        });
      }
      const done = yield* timestamp;
      yield* sql`UPDATE delegated_ephemeral_checkouts SET status = 'cleaned', cleaned_at = ${done},
      updated_at = ${done}, last_error = NULL WHERE id = ${row.id}`;
    },
    (effect, row) =>
      withWorkspaceLease(row.worktree_path, effect).pipe(
        Effect.tapError(() =>
          sql`UPDATE delegated_ephemeral_checkouts SET status = 'cleanup_failed',
      last_error = 'Checkout removal failed', updated_at = CURRENT_TIMESTAMP
      WHERE id = ${row.id} AND sealed_at IS NOT NULL`.pipe(Effect.ignore),
        ),
        Effect.mapError(() => unavailable),
      ),
  );

  const reconcile = Effect.fn("DelegatedCheckoutService.reconcile")(
    function* (session: string, key: string) {
      const row = yield* getRow(session, key);
      if (!row || row.status === "cleaned") return;
      if (row.status === "launching") yield* recoverReceipt(row);
      yield* clean(row);
    },
    (effect, session, key) =>
      locks.withLock(lockKey(session, key), effect).pipe(Effect.ignoreCause({ log: true })),
  );

  const sweep = Effect.fn("DelegatedCheckoutService.sweep")(
    function* (threadId: ThreadId | undefined) {
      const rows = yield* sql<Pick<CheckoutRow, "caller_session_id" | "launch_key">>`
      SELECT caller_session_id, launch_key FROM delegated_ephemeral_checkouts WHERE status != 'cleaned'
        ${threadId === undefined ? sql`` : sql`AND thread_id = ${threadId}`}`;
      yield* Effect.forEach(rows, (row) => reconcile(row.caller_session_id, row.launch_key), {
        concurrency: 4,
        discard: true,
      });
    },
    (effect) => effect.pipe(Effect.ignoreCause({ log: true })),
  );

  const reconcileOnStartup = sweep(undefined);
  const start = () =>
    forkParked(
      threads.streamDomainEvents.pipe(
        Stream.filter(
          (event) =>
            event.type === "thread.settled" ||
            event.type === "thread.deleted" ||
            event.type === "provider-session.detached" ||
            event.type === "run.background-work-cancelled" ||
            event.type === "subagent.updated" ||
            (event.type === "run.updated" &&
              ["completed", "failed", "cancelled", "interrupted", "rolled_back"].includes(
                event.payload.status,
              )),
        ),
        Stream.map((event) => event.threadId),
        // The first tick runs at activation, after recovery. Later ticks retry occupied or locked folders.
        Stream.merge(Stream.tick("30 seconds").pipe(Stream.map(() => undefined))),
        Stream.runForEach((id) => (id === undefined ? reconcileOnStartup : sweep(id))),
        Effect.ignoreCause({ log: true }),
      ),
    );

  const launch: DelegatedCheckoutService["Service"]["launch"] = Effect.fn(
    "DelegatedCheckoutService.launch",
  )(function* (scope, input, provisioning, startThread) {
    const client = scope.client;
    if (client?.linked !== true || client.access === "read-only" || scope.thread !== undefined)
      return yield* new OrchestratorMcpFailure({
        code: "capability_denied",
        message: "Only a writable peer link may launch a delegated checkout.",
      });
    const session = client.sessionId;
    const key = input.clientRequestId;
    const { bundleAttachmentId: attachmentId, mirrorBundle, bundleSha256 } = input.checkout;
    const mirrorRef = HandoffGit.delegatedMirrorRef(input.delegatedFrom, bundleSha256);
    const ownsUpload = (id: string) =>
      parseThreadSegmentFromAttachmentId(id) === "pending" &&
      owners.owns(id, McpInvocationContext.pendingUploadOwner(scope));
    const discard = Effect.suspend(() =>
      attachmentId !== undefined && ownsUpload(attachmentId)
        ? deletePendingAttachment(attachmentId).pipe(
            Effect.provideService(ServerConfig.ServerConfig, config),
            Effect.provideService(FileSystem.FileSystem, fs),
            Effect.andThen(owners.forget(attachmentId)),
          )
        : Effect.void,
    );
    const uploadedBundle = Effect.fn("DelegatedCheckoutService.uploadedBundle")(function* (
      id: string,
    ) {
      if (!ownsUpload(id))
        return yield* invalid("The bundle must be a pending upload prepared by this caller.");
      const bundlePath = resolveAttachmentPathById({
        attachmentsDir: config.attachmentsDir,
        attachmentId: id,
      });
      if (
        bundlePath === null ||
        !(yield* fs.exists(bundlePath).pipe(Effect.mapError(() => unavailable)))
      )
        return yield* invalid("Upload the checkout bundle again.");
      return bundlePath;
    });
    const discardMirrored = (repoRoot: string) =>
      mirrorBundle === undefined ? Effect.void : mirror.discard(repoRoot, mirrorBundle, mirrorRef);
    return yield* locks
      .withLock(
        lockKey(session, key),
        Effect.gen(function* () {
          const previous = yield* getRow(session, key);
          if (previous) {
            const accepted = yield* recoverReceipt(previous);
            if (accepted) return { result: accepted, repoRoot: previous.repo_root };
            yield* clean(previous);
            const deleted = yield* sql`DELETE FROM delegated_ephemeral_checkouts
          WHERE id = ${previous.id} AND status = 'cleaned' RETURNING id`.pipe(
              Effect.mapError(() => unavailable),
            );
            if (!deleted.length)
              return yield* invalid(
                "The previous checkout is still in use. Retry after it closes.",
              );
          }
          const uploaded =
            attachmentId === undefined ? undefined : yield* uploadedBundle(attachmentId);
          const id = yield* random.uuidV4();
          const limits = McpInvocationContext.clientModeCeiling(client);
          const fullAccess =
            client.access === "full-access" &&
            limits.runtimeMode === "full-access" &&
            limits.interactionMode === "default" &&
            (scope.runtimeModeCeiling ?? "full-access") === "full-access" &&
            (settings.managedPolicy?.limits?.maxRuntimeMode ?? "full-access") === "full-access" &&
            (input.runtimeMode ?? "full-access") === "full-access" &&
            (input.interactionMode ?? "default") === "default";
          const project = yield* destination(input, fullAccess, provisioning, id);
          const repoRoot = yield* real(project.workspaceRoot);
          const layout = yield* fs.readFileString(path.join(repoRoot, T3_PROJECT_FILE_NAME)).pipe(
            Effect.map(parseT3ProjectFile),
            Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
            Effect.mapError(() => unavailable),
          );
          if (layout === null || layout?.worktreeLayout !== undefined)
            return yield* invalid(
              "This project's t3.json requires a worktree layout or cannot be read. A temporary delegated checkout cannot run project commands.",
            );
          const current = yield* settings.getSettings.pipe(Effect.mapError(() => unavailable));
          const root = resolveWorktreesDirectory(
            current.worktreesDirectory,
            config.worktreesDir,
            path,
            home,
          );
          if (root === null)
            return yield* invalid("Choose a usable worktree directory in Storage settings.");
          const parent = path.join(root, path.basename(repoRoot));
          yield* fs
            .makeDirectory(parent, { recursive: true })
            .pipe(Effect.mapError(() => unavailable));
          const [managed, worktreesRoot] = yield* Effect.all([real(root), real(parent)]);
          if (isFilesystemRoot(managed, path) || path.dirname(worktreesRoot) !== managed)
            return yield* invalid("The worktree folder is outside managed storage.");
          const worktreePath = path.join(worktreesRoot, HandoffGit.delegatedWorktreeName(id));
          const now = yield* timestamp;
          yield* sql`INSERT INTO delegated_ephemeral_checkouts
        (id, caller_session_id, launch_key, project_id, repo_root, worktree_path, mode, status, created_at, updated_at)
        VALUES (${id},${session},${key},${project.id},${repoRoot},${worktreePath},${input.checkout.mode},'preparing',${now},${now})`.pipe(
            Effect.mapError(() => unavailable),
          );
          let bundlePath = claimedBundle(id);
          if (uploaded !== undefined)
            yield* fs.rename(uploaded, bundlePath).pipe(Effect.mapError(() => unavailable));
          else if (mirrorBundle !== undefined)
            bundlePath = yield* mirror.fetch({
              repoRoot,
              ref: mirrorRef,
              bundle: mirrorBundle,
              sha256: bundleSha256,
              sizeBytes: input.checkout.bundleByteSize,
            });
          yield* sql`UPDATE delegated_ephemeral_checkouts SET status = 'applying', updated_at = ${yield* timestamp} WHERE id = ${id}`.pipe(
            Effect.mapError(() => unavailable),
          );
          const applied = yield* git
            .applyDelegatedCheckout({
              repoRoot,
              worktreesRoot,
              checkoutId: id,
              bundlePath,
              checkout: input.checkout,
              fenced: !fullAccess,
              submodules: resolveProjectSettings(current, project.id).settings.worktreeSubmodules,
            })
            .pipe(Effect.mapError((error) => invalid(error.message)));
          yield* fs
            .remove(claimedBundle(id), { force: true })
            .pipe(Effect.mapError(() => unavailable));
          const threadId = ThreadId.make(`${threadPrefix}${id}`);
          yield* sql`UPDATE delegated_ephemeral_checkouts SET status = 'launching', thread_id = ${threadId},
        git_dir_name = ${applied.gitDirName}, updated_at = ${yield* timestamp} WHERE id = ${id}`.pipe(
            Effect.mapError(() => unavailable),
          );
          const launched = yield* startThread({ projectId: project.id, threadId, worktreePath });
          return { result: yield* record(id, worktreePath, launched), repoRoot };
        }).pipe(Effect.scoped, Effect.ensuring(discard)),
      )
      .pipe(
        Effect.onError(() => reconcile(session, key)),
        // Only once the launch is recorded; a refused one leaves its bundle to the mirror's expiry.
        Effect.tap(({ repoRoot }) => discardMirrored(repoRoot)),
        Effect.map(({ result }) => result),
      );
  });

  return DelegatedCheckoutService.of({ launch, reconcileOnStartup, start });
});

export const layer = Layer.effect(DelegatedCheckoutService, make).pipe(
  Layer.provide(PendingUploadOwners.layer),
  Layer.provide(ProjectionStore.layer),
);
