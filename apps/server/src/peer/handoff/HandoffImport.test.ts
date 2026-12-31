import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { ProjectId, EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as PendingUploadOwners from "../../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../../attachmentStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as McpSchema from "effect/ai/McpSchema";
import * as McpServer from "effect/ai/McpServer";
import { GIT_BUNDLE_MIME_TYPE, MAX_DIRECT_HANDOFF_BUNDLE_BYTES } from "@t3tools/contracts/assets";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../../mcp/McpInvocationContext.ts";
import * as McpToolAccessTestkit from "../../mcp/McpToolAccess.testkit.ts";
import * as RepositoryIdentityResolver from "../../project/RepositoryIdentityResolver.ts";
import * as DocumentText from "../../provider/DocumentText.ts";

const mismatch = new HandoffGit.HandoffMirrorError({
  step: "verify",
  repoSlug: "app",
  reason: "mismatch",
});

const layerImport = Layer.merge(HandoffImport.layer, PendingUploadOwners.layer).pipe(
  Layer.provide(
    // What the mirror holds is never what was sent, so a refusal for it means nothing was applied.
    Layer.effect(
      HandoffGit.HandoffGit,
      Effect.map(HandoffGit.HandoffGit, (git) =>
        HandoffGit.HandoffGit.of({ ...git, fetchFromMirror: () => Effect.fail(mismatch) }),
      ),
    ),
  ),
  Layer.provide(HandoffGit.layer),
  Layer.provide(RepositoryIdentityResolver.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-import-" })),
  Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
);

const mirrorBundle = {
  repoSlug: "app",
  ref: HandoffGit.threadMirrorRef("handoff"),
  sha256: "0".repeat(64),
  sizeBytes: 8,
  branch: null,
  tip: "tip",
  snapshot: "snapshot",
};
const importOf = (repoRoot: string, bundle: typeof mirrorBundle) => ({
  projectId: ProjectId.make("project-1"),
  repoRoot,
  handoffId: "handoff",
  uploadOwner: "client:sender",
  fenced: false,
  bundle,
});

it.effect("fetches a bundle from the Git mirror only when it is this move's", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const settings = yield* ServerSettings.ServerSettingsService;
    const processes = yield* VcsProcess.VcsProcess;
    const cwd = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
    for (const args of [
      ["init", "--quiet"],
      ["remote", "add", "upstream", "https://github.com/acme/app.git"],
      ["remote", "add", "origin", "https://github.com/me/app-fork.git"],
    ]) {
      yield* processes.run({ operation: "HandoffImport.test", command: "git", cwd, args });
    }
    const refusal = (change: Partial<typeof mirrorBundle>) =>
      handoffs.applyBundle(importOf(cwd, { ...mirrorBundle, ...change })).pipe(
        Effect.flip,
        Effect.map((failure) => failure.message),
      );
    const foreign = "The bundle on the Git mirror does not belong to this work's repository.";

    expect(yield* refusal({ repoSlug: "another-app" })).toBe(foreign);
    expect(yield* refusal({ ref: HandoffGit.threadMirrorRef("another") })).toBe(foreign);
    expect(yield* refusal({})).toBe("This environment has no handoff Git mirror. Hand off again.");
    // What the mirror holds is checked before it is applied, in either of a fork's repositories.
    yield* settings.updateSettings({ handoffGitMirrorUrl: "https://mirror.test/git" });
    expect(yield* refusal({})).toBe(mismatch.message);
    expect(yield* refusal({ repoSlug: "app-fork" })).toBe(mismatch.message);
  }).pipe(Effect.scoped, Effect.provide(layerImport)),
);

const mcpClient = McpSchema.McpServerClient.of({
  clientId: 1,
  protocolVersion: "2025-06-18",
  clientCapabilities: {},
  clientInfo: { name: "handoff-import", version: "1" },
  initializePayload: {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "handoff-import", version: "1" },
  },
  getClient: Effect.die("unused"),
});

it.effect("signs an upload over 50 MiB only for a linked environment's Git bundle", () =>
  Effect.gen(function* () {
    const server = yield* McpServer.McpServer;
    const prepare = (linked: boolean, mimeType: string, sizeBytes: number) =>
      server
        .callTool({
          name: "t3_attachment_prepare_upload",
          arguments: { upload: { type: "file", name: "work.bundle", mimeType, sizeBytes } },
        })
        .pipe(
          Effect.provideService(McpInvocationContext.McpInvocationContext, {
            environmentId: EnvironmentId.make("environment-box"),
            requestNamespace: "client:sender",
            thread: undefined,
            client: { sessionId: "sender", label: "Sender", access: "full-access", linked },
            capabilities: new Set(["orchestration"] as const),
            issuedAt: 1,
          }),
          Effect.provideService(McpSchema.McpServerClient, mcpClient),
          Effect.map((result) => result.isError !== true),
          // Arguments the tool's schema refuses never reach the tool.
          Effect.orElseSucceed(() => false),
        );
    const large = 52 * 1024 * 1024;
    expect(yield* prepare(true, GIT_BUNDLE_MIME_TYPE, large)).toBe(true);
    expect(yield* prepare(true, GIT_BUNDLE_MIME_TYPE, MAX_DIRECT_HANDOFF_BUNDLE_BYTES + 1)).toBe(
      false,
    );
    expect(yield* prepare(true, "application/zip", large)).toBe(false);
    expect(yield* prepare(false, GIT_BUNDLE_MIME_TYPE, large)).toBe(false);
    expect(yield* prepare(false, GIT_BUNDLE_MIME_TYPE, 1024)).toBe(true);
  }).pipe(
    Effect.provide(
      McpHttpServer.layerAttachmentToolkit.pipe(
        Layer.provideMerge(McpHttpServer.layerInProcessMcpServer),
        Layer.provide(McpToolAccessTestkit.liveThreadsLayer),
        Layer.provide(AssetSigner.layer.pipe(Layer.provideMerge(ServerSecretStore.layer))),
        Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-handoff-upload-" })),
        Layer.provide(DocumentText.layer),
        Layer.provide(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      ),
    ),
  ),
);

it.effect("checks bundle ownership before looking up the upload", () =>
  Effect.gen(function* () {
    const handoffs = yield* HandoffImport.HandoffImport;
    const owners = yield* PendingUploadOwners.PendingUploadOwners;
    const attachmentId = createPendingAttachmentId("bundle");
    yield* owners.record(attachmentId, "client:sender");

    const failure = yield* handoffs
      .applyBundle({
        projectId: ProjectId.make("project-1"),
        repoRoot: "/unused",
        handoffId: "handoff",
        uploadOwner: "client:other",
        fenced: false,
        bundle: { attachmentId, branch: null, tip: "", snapshot: "" },
      })
      .pipe(Effect.flip);

    expect(failure).toMatchObject({
      code: "invalid_request",
      message: "Only the caller that prepared a pending upload can import it.",
    });
    expect(owners.owns(attachmentId, "client:sender")).toBe(true);
  }).pipe(Effect.provide(layerImport)),
);
