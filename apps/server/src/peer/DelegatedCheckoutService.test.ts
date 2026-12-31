import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { CommandId, EnvironmentId, MessageId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { DelegatedCheckoutLaunchInput } from "@t3tools/contracts/orchestratorMcp";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as SqlClient from "effect/sql/SqlClient";

import * as PendingUploadOwners from "../assets/PendingUploadOwners.ts";
import { createPendingAttachmentId } from "../attachmentStore.ts";
import * as ServerConfig from "../config.ts";
import type * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as RuntimeLayer from "../orchestration-v2/runtimeLayer.ts";
import {
  makeCapturingCodexAdapter,
  type CapturedTurn,
} from "../../testkit/CapturingCodexAdapter.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as HandoffProjectProvisioning from "../project/HandoffProjectProvisioning.ts";
import { git, makeForge } from "../project/HandoffProjectProvisioning.testkit.ts";
import * as ProjectCloneTracker from "../project/ProjectCloneTracker.ts";
import * as ProjectEnrichmentService from "../project/ProjectEnrichmentService.ts";
import * as ProjectFaviconResolver from "../project/ProjectFaviconResolver.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import * as ProcessRunner from "../processRunner.ts";
import * as ServerSourceControlHost from "../sourceControl/ServerSourceControlHost.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as SourceControlRepositoryService from "../sourceControl/SourceControlRepositoryService.ts";
import * as TerminalManager from "../terminal/Manager.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import * as DelegatedCheckoutService from "./DelegatedCheckoutService.ts";
import * as HandoffGit from "./handoff/HandoffGit.ts";

const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };
const makeTarget = (
  afterRemoval: Effect.Effect<void> = Effect.void,
  mirror: Partial<HandoffGit.HandoffGit["Service"]> = {},
) =>
  Layer.unwrap(
    Effect.gen(function* () {
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      return DelegatedCheckoutService.layer.pipe(
        Layer.provideMerge(
          ProviderReplayHarness.layerWithRegistry(
            { name: "delegated-checkout" },
            ProviderAdapterRegistry.layerSingle(
              makeCapturingCodexAdapter(turns, { response: "Done on the box.", modelSelection }),
            ),
            { databaseLayer: SqlitePersistence.layerMemory, runEffectWorker: false },
          ),
        ),
        Layer.provideMerge(
          Layer.mergeAll(
            Layer.effect(
              HandoffGit.HandoffGit,
              Effect.map(HandoffGit.HandoffGit, (git) =>
                HandoffGit.HandoffGit.of({
                  ...git,
                  ...mirror,
                  removeDelegatedCheckout: (input) =>
                    git.removeDelegatedCheckout(input).pipe(Effect.tap(() => afterRemoval)),
                }),
              ),
            ).pipe(Layer.provide(HandoffGit.layer)),
            Layer.effect(
              TerminalManager.TerminalManager,
              Effect.flatMap(ServerConfig.ServerConfig, (config) =>
                TerminalManager.makeWithOptions({
                  logsDir: config.terminalLogsDir,
                  ptyAdapter: { spawn: () => Effect.die("unused pty") },
                }),
              ),
            ).pipe(Layer.provide(ProcessRunner.layer)),
            ProjectCloneTracker.layer.pipe(
              Layer.provideMerge(SourceControlRepositoryService.layer),
              Layer.provide(
                Layer.effect(
                  SourceControlProviderRegistry.SourceControlProviderRegistry,
                  SourceControlProviderRegistry.makeWithProviders([]),
                ).pipe(
                  Layer.provide(ServerSourceControlHost.layer),
                  Layer.provideMerge(VcsDriverRegistry.layer),
                ),
              ),
            ),
            RuntimeLayer.layerProjectService.pipe(
              Layer.provide(ProjectEnrichmentService.layer),
              Layer.provide(
                Layer.succeed(ProjectFaviconResolver.ProjectFaviconResolver, {
                  invalidate: () => Effect.void,
                  resolvePath: () => Effect.succeed(null),
                }),
              ),
              Layer.provide(WorkspacePaths.layer),
            ),
            PendingUploadOwners.layer,
          ),
        ),
        Layer.provideMerge(RepositoryIdentityResolver.layer),
        Layer.provideMerge(GitVcsDriver.layer),
        Layer.provideMerge(VcsProcess.layer),
        Layer.provideMerge(ServerSettings.layerTest()),
        Layer.provideMerge(
          ServerConfig.layerTest(process.cwd(), { prefix: "t3-delegated-checkout-" }),
        ),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provideMerge(Layer.merge(NodeServices.layer, NodeCrypto.layer)),
      );
    }),
  );

const target = makeTarget();

const scope = (access: RuntimeMode = "full-access"): McpInvocationContext.McpInvocationScope => ({
  environmentId: EnvironmentId.make("box"),
  capabilities: new Set(["orchestration"]),
  issuedAt: 0,
  requestNamespace: "client:laptop",
  thread: undefined,
  client: { sessionId: "laptop", label: "Laptop", linked: true, access },
});

const fixture = Effect.gen(function* () {
  const forge = yield* makeForge;
  const settings = yield* ServerSettings.ServerSettingsService;
  yield* settings.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const owners = yield* PendingUploadOwners.PendingUploadOwners;
  const provisioning = yield* HandoffProjectProvisioning.make;
  const checkouts = yield* DelegatedCheckoutService.DelegatedCheckoutService;
  const handoff = yield* HandoffGit.HandoffGit;
  const sql = yield* SqlClient.SqlClient;
  const threads = yield* ThreadManagement.ThreadManagementService;
  const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
  const canonicalKey = sourceControlDefinitions.repositoryKeyFromRemote(forge.remoteUrl)!;
  const pack = yield* handoff.packDelegatedCheckout({
    cwd: forge.laptopRepo,
    outDir: forge.root,
    mode: "head",
  });
  const upload = Effect.fn("test.upload")(function* (key: string) {
    const bundleAttachmentId = createPendingAttachmentId("bundle");
    const file = (yield* Path.Path).join(config.attachmentsDir, `${bundleAttachmentId}.bundle`);
    yield* fs.copyFile(pack.bundlePath, file);
    yield* owners.record(bundleAttachmentId, scope().requestNamespace);
    const input: DelegatedCheckoutLaunchInput = {
      checkout: { ...pack.checkout, bundleAttachmentId },
      sourceRepository: { canonicalKey, remoteUrl: forge.remoteUrl, title: "App" },
      allowProvisioning: true,
      prompt: "Run tests.",
      title: "Remote tests",
      modelSelection,
      clientRequestId: key,
      delegatedFrom: {
        environmentId: EnvironmentId.make("laptop"),
        threadId: ThreadId.make("parent"),
        title: "Parent",
      },
    };
    return { input, file };
  });
  const start = (defer: boolean) =>
    Effect.fn("test.start")(function* ({
      threadId,
      projectId,
      worktreePath,
    }: Parameters<Parameters<typeof checkouts.launch>[3]>[0]) {
      const [row] =
        yield* sql`SELECT status, git_dir_name FROM delegated_ephemeral_checkouts WHERE thread_id=${threadId}`;
      expect(row).toMatchObject({
        status: "launching",
        git_dir_name: expect.stringMatching(/^delegated-/),
      });
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make(threadId),
        threadId,
        projectId,
        title: "Remote tests",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath,
        createdBy: "agent",
        creationSource: "mcp",
      });
      if (defer) {
        yield* threads.dispatch({
          type: "message.dispatch",
          commandId: CommandId.make(threadId + ":send"),
          threadId,
          messageId: MessageId.make(threadId + ":message"),
          text: "Run tests.",
          attachments: [],
          dispatchMode: {
            type: "defer_start",
            workspaceStrategy: { type: "existing_worktree", worktreePath },
          },
          createdBy: "agent",
          creationSource: "mcp",
        });
        const { runs } = yield* threads.getThreadRecords(threadId, ["runs"]);
        return { projectId, threadId, modelSelection, runId: runs[0]!.id, status: runs[0]!.status };
      }
      const sent = yield* threads.sendToThread({
        projectId,
        threadId,
        commandId: CommandId.make(threadId + ":send"),
        messageId: MessageId.make(threadId + ":message"),
        text: "Run tests.",
        attachments: [],
        mode: "queue",
        createdBy: "agent",
        creationSource: "mcp",
      });
      return { projectId, threadId, modelSelection, runId: sent.run.id, status: sent.run.status };
    }, Effect.orDie);
  const launch = (input: DelegatedCheckoutLaunchInput, caller = scope(), defer = false) =>
    checkouts.launch(caller, input, provisioning, start(defer));
  const row = (key: string) =>
    sql<{ status: string; sealed_at: string | null; last_error: string | null }>`
    SELECT status,sealed_at,last_error FROM delegated_ephemeral_checkouts WHERE launch_key=${key}
  `.pipe(Effect.map((rows) => rows[0]));
  return {
    forge,
    checkouts,
    threads,
    upload,
    launch,
    fs,
    sql,
    row,
    worker,
    handoff,
    pack,
    config,
    settings,
  };
});

it.live(
  "provisions only with full access, replays a concurrent launch and keeps the answer after cleanup",
  () =>
    Effect.gen(function* () {
      const { forge, checkouts, threads, upload, launch, fs, sql, row, worker } = yield* fixture;
      for (const caller of [
        scope("auto"),
        scope("approval-required"),
        { ...scope(), runtimeModeCeiling: "auto" as const },
        {
          ...scope(),
          client: {
            ...scope().client!,
            narrowedTo: { runtimeMode: "auto" as const, interactionMode: "default" as const },
          },
        },
      ]) {
        const { input, file } = yield* upload("try");
        expect((yield* Effect.flip(launch(input, caller))).message).toContain("full-access");
        expect(yield* fs.exists(file)).toBe(false);
        expect(yield* fs.exists(forge.destination)).toBe(false);
      }
      const { input, file } = yield* upload("go");
      const [first, second] = yield* Effect.all([launch(input), launch(input)], { concurrency: 2 });
      expect(second).toEqual(first);
      expect(yield* fs.exists(file)).toBe(false);
      expect(yield* row("go")).toMatchObject({ status: "active", sealed_at: null });
      expect(yield* fs.exists(first.worktreePath)).toBe(true);
      yield* checkouts.reconcileOnStartup;
      expect((yield* row("go"))?.status).toBe("active");
      yield* worker.drain();
      yield* threads.waitForThread({
        threadId: first.threadId,
        projectId: first.projectId,
        timeoutMs: 3000,
      });
      yield* worker.drain();
      const before = yield* threads.getThreadProjection(first.threadId);
      expect(before.turnItems).toContainEqual(
        expect.objectContaining({ type: "assistant_message", text: "Done on the box." }),
      );
      const other = ThreadId.make("other");
      yield* threads.dispatch({
        type: "thread.create",
        commandId: CommandId.make(other),
        threadId: other,
        projectId: first.projectId,
        title: "Other",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: first.worktreePath,
        createdBy: "user",
        creationSource: "web",
      });
      yield* checkouts.reconcileOnStartup;
      expect(yield* row("go")).toMatchObject({ status: "sealing", sealed_at: expect.any(String) });
      expect(yield* fs.exists(first.worktreePath)).toBe(true);
      const send = threads.sendToThread({
        threadId: first.threadId,
        projectId: first.projectId,
        commandId: CommandId.make("follow"),
        messageId: MessageId.make("follow"),
        text: "Again",
        attachments: [],
        mode: "queue",
        createdBy: "user",
        creationSource: "web",
      });
      expect((yield* Effect.flip(send)).message).toContain("start a new delegated task");
      yield* threads.dispatch({
        type: "thread.delete",
        threadId: other,
        commandId: CommandId.make("delete-other"),
      });
      yield* worker.drain();
      yield* checkouts.reconcileOnStartup;
      expect(yield* row("go")).toMatchObject({ status: "cleaned" });
      expect(yield* fs.exists(first.worktreePath)).toBe(false);
      expect((yield* threads.getThreadProjection(first.threadId)).turnItems).toEqual(
        before.turnItems,
      );
      expect((yield* Effect.flip(send)).message).toContain("start a new delegated task");
      expect(yield* launch(input)).toEqual(first);
      const retry = yield* upload("go");
      expect(yield* launch(retry.input)).toEqual(first);
      expect(yield* fs.exists(retry.file)).toBe(false);
      expect(yield* sql`SELECT id FROM delegated_ephemeral_checkouts`).toHaveLength(1);
      const mismatch = yield* upload("wrong");
      expect(
        (yield* Effect.flip(
          launch({
            ...mismatch.input,
            projectId: first.projectId,
            sourceRepository: { canonicalKey: "other" },
          }),
        )).message,
      ).toContain("does not match");
      expect(yield* fs.exists(mismatch.file)).toBe(false);
      yield* fs.writeFileString(
        forge.destination + "/t3.json",
        JSON.stringify({ worktreeLayout: { create: "echo unsafe" } }),
      );
      expect((yield* Effect.flip(launch((yield* upload("layout")).input))).message).toContain(
        "layout",
      );
    }).pipe(Effect.scoped, Effect.provide(target)),
);

it.live(
  "recovers an accepted launch, seals cancelled and failed work, and retries locked checkouts",
  () =>
    Effect.gen(function* () {
      const { forge, checkouts, sql, threads, upload, launch, fs, row, worker } = yield* fixture;
      for (const action of ["cancel", "fail"] as const) {
        const { input } = yield* upload(action);
        const accepted = yield* launch(input, scope(), true);
        const { threadId, worktreePath, runId } = accepted;
        expect(accepted.status).toBe("preparing");
        yield* sql`UPDATE delegated_ephemeral_checkouts SET status='launching',run_id=NULL,launch_result_json=NULL WHERE thread_id=${threadId}`;
        expect(yield* launch(input)).toMatchObject({ threadId, worktreePath, runId });
        yield* checkouts.reconcileOnStartup;
        expect((yield* row(action))?.status).toBe("active");
        const commandId = CommandId.make(action);
        yield* threads.dispatch(
          action === "cancel"
            ? { type: "thread.stop", commandId, threadId }
            : {
                type: "prepared-run.fail",
                commandId,
                threadId,
                runId: runId!,
                failure: {
                  class: "validation_error",
                  message: "Preparation failed",
                  code: null,
                  retryable: false,
                },
              },
        );
        yield* worker.drain();
        yield* git(forge.destination, ["worktree", "lock", worktreePath]);
        yield* checkouts.reconcileOnStartup;
        expect((yield* row(action))?.status).toBe("cleanup_failed");
        const rejected = yield* Effect.flip(
          threads.dispatch({
            type: "prepared-run.retry",
            commandId: CommandId.make("retry:" + action),
            threadId,
            runId: runId!,
          }),
        );
        expect(rejected).toMatchObject({ cause: { _tag: "CheckoutSealedError" } });
        expect(yield* fs.exists(worktreePath)).toBe(true);
        expect(yield* launch(input)).toMatchObject({ threadId, runId });
        yield* git(forge.destination, ["worktree", "unlock", worktreePath]);
        yield* checkouts.reconcileOnStartup;
        expect((yield* row(action))?.status).toBe("cleaned");
        expect(yield* fs.exists(worktreePath)).toBe(false);
        const projection = yield* threads.getThreadProjection(threadId);
        expect(projection.runs[0]?.status).toBe(action === "cancel" ? "interrupted" : "failed");
      }
    }).pipe(Effect.scoped, Effect.provide(target)),
);

it.live("the observer removes a stopped task's checkout without a manual sweep", () =>
  Effect.gen(function* () {
    const removed = yield* Deferred.make<void>();
    yield* Effect.gen(function* () {
      const { launch, upload, checkouts, threads, row, fs } = yield* fixture;
      const { input } = yield* upload("watch");
      const { threadId, worktreePath } = yield* launch(input, scope(), true);
      yield* checkouts.start();
      yield* threads.dispatch({ type: "thread.stop", commandId: CommandId.make("stop"), threadId });
      yield* Deferred.await(removed).pipe(Effect.timeout("5 seconds"));
      yield* launch(input);
      expect((yield* row("watch"))?.status).toBe("cleaned");
      expect(yield* fs.exists(worktreePath)).toBe(false);
    }).pipe(Effect.provide(makeTarget(Deferred.succeed(removed, undefined).pipe(Effect.asVoid))));
  }).pipe(Effect.scoped),
);

it.live("launches from the Git mirror once and touches no bundle but its own", () => {
  const calls: Array<string> = [];
  let packed = "";
  const target = makeTarget(Effect.void, {
    fetchFromMirror: ({ bundle }) =>
      Effect.sync(() => {
        calls.push(`fetch ${bundle.repoSlug} ${bundle.ref}`);
        return packed;
      }),
    deleteFromMirror: ({ bundle }) =>
      Effect.sync(() => {
        calls.push(`delete ${bundle.repoSlug} ${bundle.ref}`);
      }),
  });
  return Effect.gen(function* () {
    const { launch, upload, pack, settings, fs } = yield* fixture;
    packed = pack.bundlePath;
    yield* settings.updateSettings({ handoffGitMirrorUrl: "https://mirror.test/git" });
    const { input: uploaded } = yield* upload("mirror");
    const ref = HandoffGit.delegatedMirrorRef(uploaded.delegatedFrom, pack.checkout.bundleSha256);
    const from = (bundle: { readonly repoSlug: string; readonly ref: string }) => ({
      ...uploaded,
      checkout: { ...pack.checkout, mirrorBundle: bundle },
    });
    for (const bundle of [
      { repoSlug: "another-app", ref },
      { repoSlug: "handoff-app", ref: HandoffGit.threadMirrorRef("one") },
      {
        repoSlug: "handoff-app",
        ref: HandoffGit.delegatedMirrorRef(uploaded.delegatedFrom, "0".repeat(64)),
      },
    ]) {
      const refused = yield* Effect.flip(launch(from(bundle)));
      expect(refused).toMatchObject({
        code: "invalid_request",
        message: "The bundle on the Git mirror does not belong to this work's repository.",
      });
    }
    expect(calls).toEqual([]);

    const input = from({ repoSlug: "handoff-app", ref });
    const first = yield* launch(input);
    expect(yield* fs.exists(first.worktreePath)).toBe(true);
    expect(calls).toEqual([`fetch handoff-app ${ref}`, `delete handoff-app ${ref}`]);
    // A replay answers from its receipt, and only clears what a lost reply may have left.
    expect(yield* launch(input)).toEqual(first);
    expect(calls.slice(2)).toEqual([`delete handoff-app ${ref}`]);
  }).pipe(Effect.scoped, Effect.provide(target));
});

it.live("provisions the fork, verifies both remotes and checks the project folder and port", () =>
  Effect.gen(function* () {
    const { forge, launch, upload } = yield* fixture;
    const source = yield* upload("fork");
    const upstream = "git@forge.test:upstream/handoff-app.git";
    const sourceRepository = {
      canonicalKey: sourceControlDefinitions.repositoryKeyFromRemote(upstream)!,
      originKey: source.input.sourceRepository.canonicalKey,
      remoteUrl: upstream,
      title: "Fork",
    };
    const { projectId } = yield* launch({ ...source.input, sourceRepository });
    expect((yield* git(forge.destination, ["remote", "get-url", "upstream"])).trim()).toBe(
      upstream,
    );
    expect((yield* git(forge.destination, ["remote", "get-url", "origin"])).trim()).toBe(
      forge.remoteUrl,
    );
    for (const change of [
      { sourceRepository: { ...sourceRepository, originKey: "other" } },
      {
        sourceRepository: {
          ...sourceRepository,
          remoteUrl: "ssh://git@forge.test:2222/upstream/handoff-app.git",
        },
      },
      {
        sourceRepository,
        checkout: { ...source.input.checkout, repositorySubdirectory: "packages/app" },
      },
    ]) {
      const { input } = yield* upload("wrong");
      const error = yield* Effect.flip(
        launch({
          ...input,
          projectId,
          sourceRepository: change.sourceRepository,
          checkout: { ...("checkout" in change ? change.checkout : {}), ...input.checkout },
        }),
      );
      expect(error.message).toContain("does not match");
    }
  }).pipe(Effect.scoped, Effect.provide(target)),
);

it.live("recovers a crash before worktree creation and one after Git registered the checkout", () =>
  Effect.gen(function* () {
    const { forge, checkouts, sql, fs, row, handoff, pack, config } = yield* fixture;
    const path = yield* Path.Path;
    const repoRoot = yield* fs.realPath(forge.laptopRepo);
    for (const id of ["preparing", "applying"]) {
      const worktreePath = path.join(config.worktreesDir, HandoffGit.delegatedWorktreeName(id));
      yield* sql`INSERT INTO delegated_ephemeral_checkouts
        (id,caller_session_id,launch_key,project_id,repo_root,worktree_path,mode,status,created_at,updated_at)
        VALUES (${id},'laptop',${id},'project',${repoRoot},${worktreePath},'head',${id},CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)`;
      const claimed = path.join(config.attachmentsDir, `.delegated-${id}.bundle`);
      yield* fs.copyFile(pack.bundlePath, claimed);
      if (id === "applying")
        yield* handoff.applyDelegatedCheckout({
          bundlePath: claimed,
          checkout: { ...pack.checkout, bundleAttachmentId: "pending" },
          repoRoot,
          worktreesRoot: config.worktreesDir,
          checkoutId: id,
          fenced: true,
        });
      yield* checkouts.reconcileOnStartup;
      expect(yield* row(id)).toMatchObject({ status: "cleaned" });
      expect(yield* fs.exists(claimed)).toBe(false);
      expect(yield* fs.exists(worktreePath)).toBe(false);
    }
    expect(
      (yield* git(repoRoot, ["worktree", "list", "--porcelain"])).match(/^worktree /gm),
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.provide(target)),
);
