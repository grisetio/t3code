// oxlint-disable effecttsgo/node-builtin-import -- the Git mirror stand-in is a CGI host for `git http-backend`.
import * as NodeChildProcess from "node:child_process";
import * as NodeHttp from "node:http";
import type * as NodeNet from "node:net";
import * as NodeZlib from "node:zlib";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  CommandId,
  EnvironmentId,
  EventId,
  NodeId,
  MessageId,
  PlanId,
  ProjectId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import {
  linkOriginIsFenced,
  OrchestrationV2TurnItem,
  type OrchestrationV2Run,
  type OrchestrationV2ThreadProjection,
} from "@t3tools/contracts/orchestrationV2";
import { OrchestratorMcpFailure } from "@t3tools/contracts/orchestratorMcp";
import type { Project } from "@t3tools/contracts/project";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerSettingsError, ServerSettingsPatch } from "@t3tools/contracts/settings";
import type { TaskFolder } from "@t3tools/contracts/workspaceFolders";
import { expect, it } from "@effect/vitest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as Context from "effect/Context";
import * as Queue from "effect/Queue";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Predicate from "effect/Predicate";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Schedule from "effect/Schedule";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import { ATTACHMENT_UPLOAD_ROUTE_PREFIX } from "../../assets/AttachmentUpload.ts";
import * as AssetSigner from "../../assets/AssetSigner.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerEnvironment from "../../environment/ServerEnvironment.ts";
import * as ServerHttp from "../../http.ts";
import * as McpHttpServer from "../../mcp/McpHttpServer.ts";
import * as CommandReceiptStore from "../../orchestration-v2/CommandReceiptStore.ts";
import * as EventSink from "../../orchestration-v2/EventSink.ts";
import * as EventStore from "../../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../../orchestration-v2/Orchestrator.ts";
import * as ProjectStore from "../../orchestration-v2/ProjectStore.ts";
import * as ProjectionStore from "../../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadImportService from "../../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../../orchestration-v2/ThreadManagementService.ts";
import {
  type CapturedTurn,
  makeCapturingCodexAdapter,
} from "../../../testkit/CapturingCodexAdapter.ts";
import * as McpToolkitSupport from "../../../testkit/McpToolkitSupport.ts";
import * as ProviderReplayHarness from "../../../testkit/ProviderReplayHarness.ts";
import * as SqlitePersistence from "../../persistence/Sqlite.ts";
import * as DocumentText from "../../provider/DocumentText.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as VcsProcess from "../../vcs/VcsProcess.ts";
import * as TaskFolders from "../../workspace/TaskFolders.ts";
import * as PeerForwarding from "../PeerForwarding.ts";
import * as PeerLinks from "../PeerLinks.ts";
import { descriptorOf, layerLinkingEnvironment, linkTo, servePeer } from "../PeerLinks.testkit.ts";
import * as PeerMcpClient from "../PeerMcpClient.ts";
import * as HandoffGit from "./HandoffGit.ts";
import * as HandoffImport from "./HandoffImport.ts";
import * as HandoffScratch from "./HandoffScratch.ts";
import * as ThreadHandoff from "./ThreadHandoff.ts";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { makeForge } from "../../project/HandoffProjectProvisioning.testkit.ts";
import * as Duration from "effect/Duration";
import * as HandoffProjectProvisioning from "../../project/HandoffProjectProvisioning.ts";
import * as ProjectCloneTracker from "../../project/ProjectCloneTracker.ts";
import * as ProjectService from "../../project/ProjectService.ts";

// A thread on the laptop moves to the box: both are real orchestrators, the
// box behind its real /mcp, OAuth and upload route, the laptop linked to it,
// and both with a real clone of the same repository. The thread arrives with
// its conversation and its git work, and only one copy stays live.

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");
const modelSelection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-5.4" };

const git = (cwd: string, args: ReadonlyArray<string>) =>
  VcsProcess.VcsProcess.pipe(
    Effect.flatMap((processes) =>
      processes.run({
        operation: "ThreadHandoff.test",
        command: "git",
        cwd,
        args,
        env: {
          ...process.env,
          GIT_AUTHOR_NAME: "Test",
          GIT_AUTHOR_EMAIL: "test@example.com",
          GIT_COMMITTER_NAME: "Test",
          GIT_COMMITTER_EMAIL: "test@example.com",
        },
      }),
    ),
    Effect.map((result) => result.stdout),
    Effect.orDie,
  );

/** An origin and the laptop's and the box's clones of it. */
const makeRepos = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
  const origin = path.join(root, "origin.git");
  const seed = path.join(root, "seed");
  yield* fileSystem.makeDirectory(seed);
  yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", origin]);
  yield* git(seed, ["init", "--quiet", "--initial-branch=main"]);
  yield* fileSystem.writeFileString(path.join(seed, "app.ts"), "export const version = 1;\n");
  yield* git(seed, ["add", "."]);
  yield* git(seed, ["commit", "--quiet", "-m", "start"]);
  yield* git(seed, ["remote", "add", "origin", origin]);
  yield* git(seed, ["push", "--quiet", "origin", "main"]);
  const laptopRepo = path.join(root, "laptop");
  const boxRepo = path.join(root, "box");
  yield* git(root, ["clone", "--quiet", origin, laptopRepo]);
  yield* git(root, ["clone", "--quiet", origin, boxRepo]);
  // A local remote names no repository to match on, so each clone knows the origin by a
  // forge address that git rewrites to the local one.
  const forgeUrl = "https://github.com/acme/handoff-app.git";
  for (const repo of [laptopRepo, boxRepo]) {
    yield* git(repo, ["remote", "set-url", "origin", forgeUrl]);
    yield* git(repo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
  }
  return { root, laptopRepo, boxRepo, origin, forgeUrl };
});

const MIRROR_TOKEN = "mirror-token-1f0c";

/**
 * The Git mirror as it runs: `git http-backend` behind one bearer token, for one known repository,
 * with a hook that takes only `refs/handoff/*`. `refuse` answers a request with a status instead.
 */
const serveMirror = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-mirror-" });
  const repository = path.join(root, "handoff-app.git");
  const pushes = path.join(repository, "pushes");
  const hook = path.join(repository, "hooks", "pre-receive");
  yield* git(root, ["init", "--quiet", "--bare", repository]);
  yield* git(root, ["--git-dir", repository, "config", "http.receivepack", "true"]);
  yield* fileSystem.makeDirectory(path.dirname(hook), { recursive: true });
  yield* fileSystem.writeFileString(
    hook,
    `#!/bin/sh
while read -r old new ref; do
  case "$ref" in refs/handoff/?*) ;; *) exit 1 ;; esac
  case "$new" in *[!0]*) echo "put $ref" ;; *) echo "delete $ref" ;; esac >> pushes
done
`,
  );
  yield* fileSystem.chmod(hook, 0o755);
  yield* fileSystem.writeFileString(pushes, "");
  const requests: Array<string> = [];
  const mirror: { refuse: (request: string) => number | undefined } = { refuse: () => undefined };
  const server = NodeHttp.createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://mirror");
    const line = `${request.method} ${url.pathname}${url.search}`;
    requests.push(line);
    const logins = request.rawHeaders.filter((name) => name.toLowerCase() === "authorization");
    const status =
      logins.length !== 1 || request.headers.authorization !== `Bearer ${MIRROR_TOKEN}`
        ? 401
        : !url.pathname.startsWith("/git/handoff-app.git/")
          ? 404
          : mirror.refuse(line);
    if (status !== undefined) {
      if (status === 401) response.setHeader("WWW-Authenticate", 'Basic realm="mirror"');
      response.writeHead(status).end();
      request.resume();
      return;
    }
    const backend = NodeChildProcess.spawn("git", ["http-backend"], {
      stdio: ["pipe", "pipe", "ignore"],
      env: {
        PATH: process.env.PATH,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: "1",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_CONFIG_GLOBAL: "/dev/null",
        PATH_INFO: url.pathname.slice("/git".length),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: request.method,
        CONTENT_TYPE: request.headers["content-type"],
        CONTENT_LENGTH: request.headers["content-length"],
        HTTP_CONTENT_ENCODING: request.headers["content-encoding"],
        GIT_PROTOCOL: request.headers["git-protocol"]?.toString(),
      },
    });
    // The backend can answer and leave before it has read a body it refuses.
    backend.stdin.on("error", () => undefined);
    request.pipe(backend.stdin);
    let head: Buffer | undefined = Buffer.alloc(0);
    backend.stdout.on("data", (chunk: Buffer) => {
      if (head === undefined) return void response.write(chunk);
      head = Buffer.concat([head, chunk]);
      const end = head.indexOf("\r\n\r\n");
      if (end === -1) return;
      for (const header of head.subarray(0, end).toString("latin1").split("\r\n")) {
        const [name = "", value = ""] = header.split(": ");
        if (name === "Status") response.statusCode = Number.parseInt(value, 10);
        else response.setHeader(name, value);
      }
      response.write(head.subarray(end + 4));
      head = undefined;
    });
    backend.stdout.on("end", () => response.end());
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(0, "127.0.0.1", () => resume(Effect.void));
    }),
    () =>
      Effect.callback<void>((resume) => {
        server.close(() => resume(Effect.void));
        server.closeAllConnections();
      }),
  );
  const { port } = server.address() as NodeNet.AddressInfo;
  return Object.assign(mirror, {
    url: `http://127.0.0.1:${port}/git`,
    requests,
    /** What its hook let through, in order: `put <ref>` or `delete <ref>`. */
    pushed: fileSystem
      .readFileString(pushes)
      .pipe(Effect.map((lines) => lines.split("\n").filter((line) => line !== ""))),
    /** Drops every ref, as its expiry does. */
    expire: git(root, ["--git-dir", repository, "for-each-ref", "--format=delete %(refname)"]).pipe(
      Effect.flatMap((commands) =>
        VcsProcess.VcsProcess.pipe(
          Effect.flatMap((processes) =>
            processes.run({
              operation: "ThreadHandoff.test",
              command: "git",
              cwd: root,
              args: ["--git-dir", repository, "update-ref", "--stdin"],
              stdin: commands,
            }),
          ),
        ),
      ),
    ),
    refs: git(root, ["--git-dir", repository, "for-each-ref", "--format=%(refname)"]).pipe(
      Effect.map((lines) => lines.trim()),
    ),
  });
});

/** Both machines use the same mirror, each by its own settings. */
const shareMirror = (
  mirror: Pick<Effect.Success<typeof serveMirror>, "url">,
  ...machines: ReadonlyArray<{
    readonly updateSettings: (
      patch: ServerSettingsPatch,
    ) => Effect.Effect<unknown, ServerSettingsError>;
  }>
) =>
  Effect.forEach(
    machines,
    (machine) =>
      machine.updateSettings({
        handoffGitMirrorUrl: mirror.url,
        handoffGitMirrorToken: MIRROR_TOKEN,
      }),
    { discard: true },
  );

const mirrorBox = descriptorOf("environment-box", "Box", { handoffGitMirror: true });
const isPush = (request: string) => request.startsWith("POST") && request.endsWith("receive-pack");
const isRead = (request: string) => request.startsWith("POST") && request.endsWith("upload-pack");
/** Tries again at once: these tests run on the wall clock. */
const retryAtOnce = Effect.provideService(HandoffGit.MirrorRetrySchedule, Schedule.forever);
const LARGE_FILE_BYTES = 52 * 1024 * 1024;

/** Work no compression makes smaller, so its bundle is over 50 MiB too. */
const writeLargeFile = Effect.fn("test.writeLargeFile")(function* (repo: string) {
  const random = yield* SecureRandom.SecureRandom;
  const bytes = yield* random.randomBytes(LARGE_FILE_BYTES).pipe(Effect.orDie);
  yield* (yield* FileSystem.FileSystem).writeFile(`${repo}/large.bin`, bytes);
  return bytes;
});

/** The thread there, once the laptop's says it left. */
const expectMoved = Effect.fn("test.expectMoved")(function* (
  a: Effect.Success<ReturnType<typeof makeLaptop>>,
  b: Effect.Success<ReturnType<typeof serveBox>>,
) {
  const { handoff } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;
  if (handoff?.state !== "departed") return yield* Effect.die(`the move is ${handoff?.state}`);
  const { thread } = yield* b.orchestrator.getThreadProjection(handoff.threadId);
  return { handoffId: handoff.handoffId, worktree: thread.worktreePath! };
});

const projectAt = (id: string, workspaceRoot: string): Project => ({
  id: ProjectId.make(id),
  title: "app",
  workspaceRoot,
  // Blank, as a cold enrichment cache leaves it: both sides resolve the
  // clones' shared origin themselves.
  repositoryIdentity: null,
  defaultModelSelection: null,
  scripts: [],
  createdAt: "2026-10-01T00:00:00.000Z",
  updatedAt: "2026-10-01T00:00:00.000Z",
  deletedAt: null,
});

/** Seeds `projects` into the environment's real ProjectStore so ProjectService resolves them. */
const seedProjects = (projects: ReadonlyArray<Project>) =>
  Layer.effectDiscard(
    Effect.gen(function* () {
      const store = yield* ProjectStore.ProjectStoreV2;
      yield* Effect.forEach(projects, (project, index) =>
        store.apply({
          sequence: index + 1,
          eventId: EventId.make(`seed-project:${project.id}`),
          aggregateKind: "project",
          aggregateId: project.id,
          occurredAt: project.createdAt,
          commandId: null,
          causationEventId: null,
          correlationId: null,
          metadata: {},
          type: "project.created",
          payload: {
            projectId: project.id,
            title: project.title,
            workspaceRoot: project.workspaceRoot,
            defaultModelSelection: project.defaultModelSelection,
            scripts: project.scripts,
            ...(project.trackedFolders === undefined
              ? {}
              : { trackedFolders: project.trackedFolders }),
            createdAt: project.createdAt,
            updatedAt: project.updatedAt,
          },
        }),
      );
      yield* Effect.forEach(
        projects.filter((project) => project.archivedAt != null),
        (project, index) =>
          store.apply({
            sequence: projects.length + index + 1,
            eventId: EventId.make(`archive-project:${project.id}`),
            aggregateKind: "project",
            aggregateId: project.id,
            occurredAt: project.updatedAt,
            commandId: null,
            causationEventId: null,
            correlationId: null,
            metadata: {},
            type: "project.meta-updated",
            payload: {
              projectId: project.id,
              archivedAt: project.archivedAt,
              updatedAt: project.updatedAt,
            },
          }),
      );
    }),
  ).pipe(Layer.provide(ProjectStore.layer));

/** What each test runs on: a test HTTP server, git, and Node. */
const layerTestHost = Layer.mergeAll(NodeHttpServer.layerTest, VcsProcess.layer).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

/** A real orchestrator on an in-memory database, with a capturing provider. */
const layerOrchestration = (
  name: string,
  workspace: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
) => {
  const layerDatabase = SqlitePersistence.layerMemory;
  const layerStores = Layer.mergeAll(
    layerDatabase,
    EventStore.layer.pipe(Layer.provideMerge(layerDatabase)),
    ProjectionStore.layer.pipe(Layer.provideMerge(layerDatabase)),
  );
  const layerOrchestrator = ProviderReplayHarness.layerWithRegistry(
    {
      name,
      runtimePolicyOverride: {
        cwd: workspace,
        approvalPolicy: "never",
        sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
      },
    },
    ProviderAdapterRegistry.layerSingle(
      makeCapturingCodexAdapter(captured, {
        response: `${name} replied.`,
        modelSelection,
        ...(holdTurn === undefined ? {} : { holdTurn }),
      }),
    ),
    { databaseLayer: layerDatabase },
  );
  return ThreadManagement.layer.pipe(
    Layer.provideMerge(CommandReceiptStore.layer.pipe(Layer.provide(layerDatabase))),
    Layer.provideMerge(Layer.merge(layerOrchestrator, ServerSettings.layerTest())),
    Layer.provideMerge(EventSink.layer.pipe(Layer.provide(layerStores))),
    Layer.provideMerge(layerStores),
  );
};

/** The box: its real tools on a real /mcp, with uploads, on its own repo. */
const serveBox = (
  boxRepo: string,
  stateDir: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  projects: ReadonlyArray<Project> = [projectAt("project:box", boxRepo)],
  descriptor = box,
  // How long the box waits on a clone before answering `cloning`.
  cloneWait?: Duration.Input,
) =>
  Effect.gen(function* () {
    const core = yield* Layer.mergeAll(
      ThreadImportService.layer.pipe(
        Layer.provideMerge(layerOrchestration("box", boxRepo, captured)),
      ),
      VcsProcess.layer,
    ).pipe(
      Layer.provide(NodeCrypto.layer),
      // Not merged out: uploads are signed, stored and read with the served peer's own.
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const layerCore = Layer.succeedContext(core);
    // One signer for the tool that signs an upload URL and the route that checks it.
    const layerUploads = Layer.succeedContext(
      yield* Layer.mergeAll(AssetSigner.layer, DocumentText.layer).pipe(
        Layer.provide(
          ServerSecretStore.layer.pipe(
            Layer.provideMerge(ServerConfig.layerTest(process.cwd(), stateDir)),
          ),
        ),
        Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.build,
      ),
    );
    const layerBoxEnv = Layer.succeed(ServerEnvironment.ServerEnvironment, {
      getEnvironmentId: Effect.succeed(descriptor.environmentId),
      getDescriptor: Effect.succeed(descriptor),
    });
    const layerBoxPeerLinks = PeerMcpClient.layer.pipe(
      Layer.provideMerge(PeerLinks.layer),
      Layer.provide(FetchHttpClient.layer),
    );
    const layerBoxSupport = McpToolkitSupport.layerMcpToolkitSupport.pipe(
      Layer.provideMerge(seedProjects(projects)),
      Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
      Layer.provide(layerBoxPeerLinks),
      Layer.provide(layerBoxEnv),
      Layer.provide(FetchHttpClient.layer),
    );
    // The box's own projects and clones, on real git with the real clone rules.
    const support = yield* layerBoxSupport.pipe(
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(
        ServerSecretStore.layer.pipe(
          Layer.provide(ServerConfig.layerTest(process.cwd(), stateDir)),
          Layer.provide(NodeServices.layer),
        ),
      ),
      Layer.provide(NodeCrypto.layer),
      Layer.build,
    );
    // The served peer's own state folder, where its tools keep what a move left there.
    const toolsState = yield* Deferred.make<string>();
    const tools = Layer.mergeAll(
      McpHttpServer.layerOrchestratorToolkit,
      McpHttpServer.layerProjectRegistration,
      McpHttpServer.layerAttachmentToolkit,
      Layer.effectDiscard(
        ServerConfig.ServerConfig.pipe(
          Effect.flatMap((config) => Deferred.succeed(toolsState, config.stateDir)),
        ),
      ),
    ).pipe(
      Layer.provide(
        cloneWait === undefined
          ? Layer.empty
          : Layer.succeed(HandoffProjectProvisioning.CloneWait, cloneWait),
      ),
      Layer.provide(HandoffImport.layer.pipe(Layer.provide(HandoffGit.layer))),
      Layer.provide(Layer.succeedContext(support)),
      Layer.provide(layerCore),
      Layer.provide(layerUploads),
      Layer.provide(NodeCrypto.layer),
    );
    const served = yield* servePeer(descriptor, tools, ServerHttp.layerAttachmentUploadRoute).pipe(
      Effect.provide(Layer.merge(layerCore, layerUploads)),
    );
    return {
      ...served,
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      // Tools read the settings of the route that serves them, apart from the orchestrator's.
      updateSettings: (patch: ServerSettingsPatch) =>
        Effect.forEach(
          [Context.get(core, ServerSettings.ServerSettingsService), served.settings],
          (settings) => settings.updateSettings(patch),
          { discard: true },
        ),
      projects: Context.get(support, ProjectService.ProjectService),
      clones: Context.get(support, ProjectCloneTracker.ProjectCloneTracker),
      stateDir: yield* Deferred.await(toolsState),
    };
  });

/** The laptop: a real orchestrator with a thread mid-conversation, linked to the box. */
const makeLaptop = (
  laptopRepo: string,
  captured: Ref.Ref<ReadonlyArray<CapturedTurn>>,
  holdTurn?: Effect.Effect<void>,
  lostImportReplies?: Ref.Ref<number>,
  pauseFirstPack?: Effect.Effect<void>,
  laptopProjects: ReadonlyArray<Project> = [projectAt("project:laptop", laptopRepo)],
  taskFolder?: TaskFolder,
  // Runs after each settle reads a thread's turns, before it acts on them.
  afterSettleReadsTurns?: Effect.Effect<void>,
  // An import argument the box is too old to know.
  unknownImportArgument?: string,
  // A tool the other machine answers as unknown, as an older version does.
  unknownThere?: string,
) =>
  Effect.gen(function* () {
    const linking = yield* layerLinkingEnvironment(laptop).pipe(Layer.build);
    const path = yield* Path.Path;
    const peerCalls =
      unknownThere === undefined
        ? Layer.empty
        : Layer.effect(
            PeerMcpClient.PeerMcpClient,
            Effect.gen(function* () {
              const peers = yield* PeerMcpClient.PeerMcpClient;
              return PeerMcpClient.PeerMcpClient.of({
                call: (input) =>
                  input.tool === unknownThere
                    ? Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: `Tool '${unknownThere}' not found`,
                        }),
                      )
                    : peers.call(input),
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(linking)));
    const core = yield* layerOrchestration("laptop", laptopRepo, captured, holdTurn).pipe(
      Layer.provideMerge(
        ServerSecretStore.layer.pipe(
          Layer.provideMerge(
            ServerConfig.layerTest(
              process.cwd(),
              path.join(path.dirname(laptopRepo), "laptop-state"),
            ),
          ),
        ),
      ),
      Layer.provideMerge(NodeServices.layer),
      Layer.build,
    );
    const forwarding =
      lostImportReplies === undefined && unknownImportArgument === undefined
        ? PeerForwarding.layer
        : Layer.effect(
            PeerForwarding.PeerForwarding,
            Effect.gen(function* () {
              const peer = yield* PeerForwarding.PeerForwarding;
              return PeerForwarding.PeerForwarding.of({
                ...peer,
                call: (scope, tool, environmentId, input) =>
                  (tool.name === "t3_thread_import" &&
                  unknownImportArgument !== undefined &&
                  Predicate.hasProperty(input, unknownImportArgument)
                    ? Effect.fail(
                        new OrchestratorMcpFailure({
                          code: "invalid_request",
                          message: `Invalid parameters for tool 't3_thread_import': Unknown argument "${unknownImportArgument}". Accepted arguments: source, messages.`,
                        }),
                      )
                    : peer.call(scope, tool, environmentId, input)
                  ).pipe(
                    Effect.result,
                    Effect.tap(() =>
                      tool.name === "t3_thread_import" && lostImportReplies !== undefined
                        ? Ref.getAndUpdate(lostImportReplies, (count) =>
                            Math.max(0, count - 1),
                          ).pipe(
                            Effect.flatMap((count) =>
                              count > 0
                                ? Effect.fail(
                                    new OrchestratorMcpFailure({
                                      code: "orchestration_error",
                                      message: "The linked environment stopped answering.",
                                    }),
                                  )
                                : Effect.void,
                            ),
                          )
                        : Effect.void,
                    ),
                    Effect.flatMap(Effect.fromResult),
                  ),
              });
            }),
          ).pipe(Layer.provide(PeerForwarding.layer));
    const handoffGit =
      pauseFirstPack === undefined
        ? HandoffGit.layer
        : Layer.effect(
            HandoffGit.HandoffGit,
            Effect.gen(function* () {
              const git = yield* HandoffGit.HandoffGit;
              const first = yield* Ref.make(true);
              return HandoffGit.HandoffGit.of({
                ...git,
                pack: (input) =>
                  Ref.getAndSet(first, false).pipe(
                    Effect.flatMap((pause) => (pause ? pauseFirstPack : Effect.void)),
                    Effect.andThen(git.pack(input)),
                  ),
              });
            }),
          ).pipe(Layer.provide(HandoffGit.layer));
    const threadsHere =
      afterSettleReadsTurns === undefined
        ? Layer.empty
        : Layer.effect(
            ThreadManagement.ThreadManagementService,
            Effect.gen(function* () {
              const threads = yield* ThreadManagement.ThreadManagementService;
              return ThreadManagement.ThreadManagementService.of({
                ...threads,
                getThreadRecords: (id, kinds, options) => {
                  const read: ReadonlyArray<string> = kinds;
                  return threads
                    .getThreadRecords(id, kinds, options)
                    .pipe(
                      Effect.tap(() =>
                        read.includes("runs") && read.includes("messages")
                          ? afterSettleReadsTurns
                          : Effect.void,
                      ),
                    );
                },
              });
            }),
          ).pipe(Layer.provide(Layer.succeedContext(core)));
    const layerTaskFolders =
      taskFolder === undefined
        ? Layer.empty
        : Layer.effect(
            TaskFolders.TaskFolders,
            Effect.map(TaskFolders.TaskFolders, (real) =>
              TaskFolders.TaskFolders.of({
                ...real,
                find: (target) =>
                  Effect.succeed(target.startsWith(taskFolder.root) ? taskFolder : null),
              }),
            ),
          );
    const layerHere = ThreadHandoff.layer.pipe(
      Layer.provideMerge(forwarding),
      Layer.provide(handoffGit),
      Layer.provide(layerTaskFolders),
      Layer.provide(McpToolkitSupport.layerMcpToolkitSupport),
      Layer.provide(seedProjects(laptopProjects)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          getEnvironmentId: Effect.succeed(laptop.environmentId),
          getDescriptor: Effect.succeed(laptop),
        }),
      ),
      Layer.provide(peerCalls),
      Layer.provide(Layer.succeedContext(linking)),
      Layer.provide(threadsHere),
      Layer.provide(Layer.succeedContext(core)),
      Layer.provide(VcsProcess.layer),
      Layer.provide(NodeCrypto.layer),
      // Uploads go to the box's own address, not the test server's.
      Layer.provide(FetchHttpClient.layer),
      Layer.provideMerge(NodeServices.layer),
      Layer.fresh,
    );
    const here = yield* Layer.build(layerHere);
    // A move reads the settings of the links it goes over, apart from the orchestrator's.
    const settings = Context.get(linking, ServerSettings.ServerSettingsService);
    return {
      links: Context.get(linking, PeerLinks.PeerLinks),
      updateSettings: (patch: ServerSettingsPatch) => settings.updateSettings(patch),
      sink: Context.get(core, EventSink.EventSinkV2),
      orchestrator: Context.get(core, Orchestrator.OrchestratorV2),
      threads: Context.get(core, ThreadManagement.ThreadManagementService),
      sql: Context.get(core, SqlClient.SqlClient),
      handoff: Context.get(here, ThreadHandoff.ThreadHandoff),
    };
  });

const threadId = ThreadId.make("thread:laptop-login");

/** The laptop's thread: one finished turn about the bug, on the laptop's checkout. */
const createThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  id = threadId,
  runtimeMode: RuntimeMode = "full-access",
) =>
  laptopEnv.orchestrator.dispatch({
    type: "thread.create",
    createdBy: "user",
    creationSource: "web",
    commandId: CommandId.make(`command:create:${id}`),
    threadId: id,
    projectId: ProjectId.make("project:laptop"),
    title: "Flaky login test",
    modelSelection,
    runtimeMode,
    interactionMode: "default",
    branch: null,
    worktreePath: laptopRepo,
  });

const seedThread = (
  laptopEnv: Effect.Success<ReturnType<typeof makeLaptop>>,
  laptopRepo: string,
  runtimeMode: RuntimeMode = "full-access",
) =>
  Effect.gen(function* () {
    yield* createThread(laptopEnv, laptopRepo, threadId, runtimeMode);
    yield* laptopEnv.orchestrator.dispatch({
      type: "message.dispatch",
      createdBy: "user",
      creationSource: "web",
      commandId: CommandId.make("command:send:laptop-login"),
      threadId,
      messageId: MessageId.make("message:laptop-login:1"),
      text: "LAPTOP_QUESTION: why does the login test flake?",
      attachments: [],
      dispatchMode: { type: "start_immediately" },
    });
    yield* idle(laptopEnv.orchestrator, threadId);
  });

/** The thread's projection once `done` holds, read after each of its events. */
const until = (
  orchestrator: Orchestrator.OrchestratorV2["Service"],
  id: ThreadId,
  done: (projection: OrchestrationV2ThreadProjection) => boolean,
) =>
  orchestrator.streamStoredEvents.pipe(
    Stream.filter((stored) => stored.event.threadId === id),
    Stream.mapEffect(() => orchestrator.getThreadProjection(id)),
    Stream.filter(done),
    Stream.runHead,
    Effect.flatMap(Effect.fromOption),
    Effect.orDie,
  );

const idle = (orchestrator: Orchestrator.OrchestratorV2["Service"], id: ThreadId) =>
  until(
    orchestrator,
    id,
    (projection) =>
      projection.runs.length > 0 &&
      projection.runs.every(
        (run) => !["queued", "starting", "running", "waiting", "preparing"].includes(run.status),
      ),
  );

it.live("picks the active clone of the fork over its upstream and an archived clone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
      const oldRepo = path.join(root, "old");
      yield* git(root, ["clone", "--quiet", origin, oldRepo]);
      yield* git(oldRepo, ["remote", "set-url", "origin", forgeUrl]);
      const upstream = path.join(root, "upstream");
      const upstreamUrl = "https://github.com/company/handoff-app.git";
      yield* git(laptopRepo, ["remote", "add", "upstream", upstreamUrl]);
      yield* git(root, ["clone", "--quiet", origin, upstream]);
      yield* git(upstream, ["remote", "set-url", "origin", upstreamUrl]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const active = projectAt("project:box", boxRepo);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:upstream", upstream),
        active,
        { ...projectAt("project:old", oldRepo), title: "old", archivedAt: active.updatedAt },
      ]);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);

      expect((yield* a.handoff.options(threadId)).options).toMatchObject([
        { environmentId: box.environmentId, projectId: active.id, reason: null },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("finishes the original thread move after disconnecting during packaging", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const packaging = yield* Deferred.make<void>();
      const resume = yield* Deferred.make<void>();
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        Deferred.succeed(packaging, undefined).pipe(Effect.andThen(Deferred.await(resume))),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);

      const request = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.forkScoped);
      yield* Deferred.await(packaging);
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      // A WebSocket disconnect interrupts its outstanding request.
      const disconnect = yield* Fiber.interrupt(request).pipe(
        Effect.forkScoped({ startImmediately: true }),
      );
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.join(disconnect);

      const after = yield* until(
        a.orchestrator,
        threadId,
        ({ thread }) => thread.handoff?.state === "departed",
      );
      expect(after.thread.handoff?.handoffId).toBe(source.thread.handoff?.handoffId);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { lost: 0, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: false },
  { lost: 2, checkoutRemoved: true },
])(
  "a thread moves with its conversation and work after $lost lost import replies (checkout removed: $checkoutRemoved)",
  ({ lost, checkoutRemoved }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
        const dropped = yield* Ref.make(lost);
        const a = yield* makeLaptop(laptopRepo, laptopTurns, undefined, dropped);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* a.orchestrator.dispatch({
          type: "thread.pin",
          commandId: CommandId.make("command:pin:laptop-login"),
          threadId,
          orderKey: "gm",
        });
        const reviewComment = {
          version: 1,
          kind: "review-comment",
          contextId: ComposerContextId.make("comment"),
          label: "cart.js L2",
          sectionId: "section",
          sectionTitle: "Changes",
          filePath: "cart.js",
          startIndex: 1,
          endIndex: 1,
          rangeLabel: "L2",
          text: "Rename this to grandTotal73.",
          diff: "+const total = 0;".padEnd(30_000),
        } as const;
        const context = { version: 1 as const, records: [reviewComment] };
        const seeded = yield* a.orchestrator.getThreadProjection(threadId);
        const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
        const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            // More text than a move carries; what is left over is smaller than the comment.
            ...(lost === 0
              ? Array.from({ length: 220 }, () => ({ text: "OLD_HISTORY ".padEnd(20_000, "a") }))
              : []),
            {
              text: "Fix [cart.js L2](t3-context://v1/review-comment/comment)",
              context,
            },
            ...(lost === 0
              ? [
                  {
                    text: "OVERSIZED_CONTEXT",
                    context: {
                      version: 1 as const,
                      records: Array.from({ length: 64 }, (_, index) => ({
                        version: 1 as const,
                        kind: "terminal" as const,
                        contextId: ComposerContextId.make(`terminal-${index}`),
                        label: "Terminal",
                        terminalId: "terminal",
                        terminalLabel: "Terminal",
                        lineStart: 1,
                        lineEnd: 1,
                        text: "x".repeat(64_000),
                      })),
                    },
                  },
                ]
              : []),
          ].map((message, index) => ({
            type: "turn-item.updated" as const,
            id: EventId.make(`event:context:${index}`),
            threadId,
            occurredAt: now,
            payload: {
              ...asked,
              ...message,
              id: TurnItemId.make(`turn-item:context:${index}`),
              messageId: MessageId.make(`message:context:${index}`),
              ordinal: lastOrdinal + index + 1,
            },
          })),
        });
        const { pinnedAt } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;

        // The thread's work on the laptop: an unpushed commit, then uncommitted edits.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 3;\n",
        );
        yield* fileSystem.writeFileString(path.join(laptopRepo, "notes.md"), "# findings\n");

        expect((yield* a.handoff.options(threadId)).options).toEqual([
          {
            environmentId: box.environmentId,
            label: "Box",
            projectId: "project:box",
            reason: null,
          },
        ]);
        const start = a.handoff.start({ threadId, environmentId: box.environmentId });
        if (lost > 0) {
          yield* Effect.flip(start);
          const before = yield* a.orchestrator.getThreadProjection(threadId);
          expect(before.thread.handoff?.state).toBe("departing");
          if (checkoutRemoved) {
            expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(1);
            yield* fileSystem.remove(laptopRepo, { recursive: true });
          }
          yield* a.handoff.settle(threadId);
        } else {
          yield* start;
        }
        const source = yield* a.orchestrator.getThreadProjection(threadId);
        const moved = source.thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;

        // On the box: the thread, its history, its first run with that context.
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.historyOrigin).toBe("v1_import");
        expect(pinnedAt).toBeDefined();
        expect(there.thread).toMatchObject({ pinnedAt, pinOrderKey: "gm" });
        expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(
          lost > 0,
        );
        expect(there.messages.find(({ text }) => text.includes("cart.js"))?.context).toEqual(
          context,
        );
        expect(
          there.turnItems.find(
            (item) => item.type === "user_message" && item.text.includes("cart.js"),
          ),
        ).toMatchObject({ context });
        if (lost === 0) {
          expect(
            there.messages.filter(({ text }) => text.startsWith("OLD_HISTORY ")).length,
          ).toBeGreaterThan(200);
          const oversized = there.messages.find(({ text }) => text === "OVERSIZED_CONTEXT");
          expect(oversized).toBeDefined();
          expect(oversized?.context).toBeUndefined();
        }
        const [firstTurn] = yield* Ref.get(boxTurns);
        if (lost > 0) expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
        expect(firstTurn?.text).toContain("grandTotal73");
        expect(firstTurn?.text).toContain("Continue where it left off.");
        // ...in a new worktree on the branch, with the commit and the edits.
        const worktree = there.thread.worktreePath!;
        expect(there.thread.branch).toBe("fix/login");
        expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
        expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
          "export const version = 3;\n",
        );
        expect(yield* fileSystem.readFileString(path.join(worktree, "notes.md"))).toBe(
          "# findings\n",
        );

        // On the laptop: read-only, pointing at the box.
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "departed", threadId: moved.threadId });
        const refused = yield* a.orchestrator
          .dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make("command:send:after-move"),
            threadId,
            messageId: MessageId.make("message:after-move"),
            text: "Still here?",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          })
          .pipe(Effect.flip);
        expect(refused.message).toBe("This thread moved to Box. Continue it there.");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move to an older machine leaves the context behind, not the messages", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const a = yield* makeLaptop(
        laptopRepo,
        laptopTurns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "messageContext",
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const seeded = yield* a.orchestrator.getThreadProjection(threadId);
      const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
      const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
      const now = yield* DateTime.now;
      // All of the text fits in a move, but not together with the excerpt.
      const messages = [
        ...Array.from({ length: 207 }, (_, index) => ({
          text: `HISTORY_${index} `.padEnd(20_000, "a"),
        })),
        {
          text: "Explain [Terminal](t3-context://v1/terminal/excerpt)",
          context: {
            version: 1 as const,
            records: [
              {
                version: 1 as const,
                kind: "terminal" as const,
                contextId: ComposerContextId.make("excerpt"),
                label: "Terminal",
                terminalId: "terminal",
                terminalLabel: "Terminal",
                lineStart: 1,
                lineEnd: 1,
                text: "x".repeat(64_000),
              },
            ],
          },
        },
      ];
      yield* a.sink.write({
        events: messages.map((message, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:older:${index}`),
          threadId,
          occurredAt: now,
          payload: {
            ...asked,
            ...message,
            id: TurnItemId.make(`turn-item:older:${index}`),
            messageId: MessageId.make(`message:older:${index}`),
            ordinal: lastOrdinal + index + 1,
          },
        })),
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const arrived = new Set(there.messages.map(({ text }) => text));
      expect(messages.filter(({ text }) => !arrived.has(text))).toEqual([]);
      const [firstTurn] = yield* Ref.get(boxTurns);
      expect(firstTurn?.text).toContain("T3 Code on this machine is older");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moves with the conversation it shows, across forks and rewinds", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      const forkId = ThreadId.make("thread:laptop-login:fork");
      const send = Effect.fnUntraced(function* (id: ThreadId, text: string) {
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`command:send:${text}`),
          threadId: id,
          messageId: MessageId.make(`message:${text}`),
          text,
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        return (yield* idle(a.orchestrator, id)).runs.at(-1)!;
      });
      // What "Edit from here" records for each turn it takes back.
      const rewind = Effect.fnUntraced(function* (run: OrchestrationV2Run) {
        const now = yield* DateTime.now;
        yield* a.sink.write({
          events: [
            {
              type: "run.updated",
              id: EventId.make(`event:rewind:${run.id}`),
              threadId: run.threadId,
              runId: run.id,
              occurredAt: now,
              payload: { ...run, status: "rolled_back", completedAt: now },
            },
          ],
        });
      });
      const moved = Effect.fnUntraced(function* (id: ThreadId) {
        const handoff = yield* a.handoff.start({ threadId: id, environmentId: box.environmentId });
        if (handoff.state !== "departed") return yield* Effect.die("the thread did not move");
        const { messages } = yield* idle(b.orchestrator, handoff.threadId);
        return messages.flatMap((message) =>
          message.runId === null ? [`${message.role}: ${message.text}`] : [],
        );
      });

      yield* createThread(a, laptopRepo);
      yield* send(threadId, "BEFORE_FORK");
      const later = yield* send(threadId, "REWOUND_AFTER_FORK");
      yield* a.orchestrator.dispatch({
        type: "thread.fork",
        commandId: CommandId.make("command:fork:laptop-login"),
        sourceThreadId: threadId,
        targetThreadId: forkId,
        sourcePoint: { type: "run", runId: later.id },
        createdBy: "user",
        creationSource: "web",
      });
      yield* rewind(later);
      yield* send(forkId, "IN_FORK");
      const planTime = yield* DateTime.now;
      const projection = yield* a.orchestrator.getThreadProjection(forkId);
      const replied = projection.turnItems.find((item) => item.type === "assistant_message")!;
      const lastOrdinal = Math.max(...projection.turnItems.map((item) => item.ordinal));
      yield* a.sink.write({
        events: Array.from({ length: 1_995 }, (_, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:plan:${index}`),
          threadId: forkId,
          occurredAt: planTime,
          payload: {
            ...replied,
            id: TurnItemId.make(`turn-item:plan:${index}`),
            nativeItemRef: null,
            ordinal: lastOrdinal + index + 1,
            type: "proposed_plan" as const,
            planId: PlanId.make(`plan:${index}`),
            markdown: "A plan that is not part of the conversation.",
            streaming: false,
            startedAt: planTime,
            completedAt: planTime,
            updatedAt: planTime,
          },
        })),
      });
      yield* rewind(yield* send(forkId, "REWOUND_IN_FORK"));

      const asked = yield* send(threadId, "TO_CAPTAIN");
      const source = yield* a.orchestrator.getThreadProjection(threadId);
      const hidden = source.turnItems.findLast((item) => item.type === "assistant_message")!;
      const promoted = {
        ...source.thread,
        captain: { promotedAt: DateTime.formatIso(asked.requestedAt) },
      };
      yield* a.sink.write({
        events: [
          {
            type: "thread.metadata-updated",
            id: EventId.make("event:captain"),
            threadId,
            occurredAt: asked.requestedAt,
            payload: promoted,
          },
          {
            type: "turn-item.updated",
            id: EventId.make("event:sent"),
            threadId,
            occurredAt: hidden.updatedAt,
            payload: {
              ...hidden,
              id: TurnItemId.make("turn-item:sent"),
              ordinal: hidden.ordinal + 1,
              type: "dynamic_tool",
              toolName: "mcp__t3-code__message_user",
              input: { message: "SENT_BY_CAPTAIN" },
              output: { sentMessage: "SENT_BY_CAPTAIN" },
            },
          },
        ],
      });

      const reply = "assistant: laptop replied.";
      // A fork keeps showing a turn its source rewound later, so that turn moves too.
      expect(yield* moved(forkId)).toEqual([
        "user: BEFORE_FORK",
        reply,
        "user: REWOUND_AFTER_FORK",
        reply,
        "user: IN_FORK",
        reply,
      ]);
      // A captain's own text stays hidden. What it sent the user moves.
      expect(yield* moved(threadId)).toEqual([
        "user: BEFORE_FORK",
        reply,
        "user: TO_CAPTAIN",
        "assistant: SENT_BY_CAPTAIN",
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  // More than the history handed to a new session holds.
  { limit: "session history", count: 40, length: 3_000 },
  // More than a move carries.
  { limit: "move", count: 215, length: 20_000 },
])("a moved thread keeps the user's instructions ahead of automated prompts: $limit", (automated) =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const boxTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const laptopTurns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), boxTurns);
      const a = yield* makeLaptop(laptopRepo, laptopTurns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const seeded = yield* a.orchestrator.getThreadProjection(threadId);
      const asked = seeded.turnItems.find((item) => item.type === "user_message")!;
      const lastOrdinal = Math.max(...seeded.turnItems.map((item) => item.ordinal));
      const now = yield* DateTime.now;
      const scheduled = { scheduledTaskId: ScheduledTaskId.make("scheduled-task:nightly") };
      const fromAgent = {
        createdBy: "agent" as const,
        senderThreadId: ThreadId.make("thread:laptop-reviewer"),
      };
      const messages = [
        { text: "SCHEDULED_BRIEF", ...scheduled },
        // As long as the others, so it cannot slip into room they leave over.
        { text: "USER_CORRECTION: edit only the new migration ".padEnd(3_000, "a") },
        ...Array.from({ length: automated.count }, (_, index) => ({
          text: `AUTOMATED_${index} `.padEnd(automated.length, "a"),
          ...(index % 2 === 0 ? scheduled : fromAgent),
        })),
      ];
      yield* a.sink.write({
        events: messages.map((message, index) => ({
          type: "turn-item.updated" as const,
          id: EventId.make(`event:automated:${index}`),
          threadId,
          occurredAt: now,
          payload: {
            ...asked,
            ...message,
            id: TurnItemId.make(`turn-item:automated:${index}`),
            messageId: MessageId.make(`message:automated:${index}`),
            ordinal: lastOrdinal + index + 1,
          },
        })),
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("the thread did not move");
      yield* idle(b.orchestrator, moved.threadId);
      const [firstTurn] = yield* Ref.get(boxTurns);
      // The history was cut, and what was cut is not what the user typed first or last.
      expect(firstTurn?.text).not.toContain("AUTOMATED_0 ");
      expect(firstTurn?.text).toContain("LAPTOP_QUESTION");
      expect(firstTurn?.text).toContain("USER_CORRECTION");
      expect(firstTurn?.text).toContain('scheduled task "scheduled-task:nightly" sent this prompt');
      expect(firstTurn?.text).toContain(
        'the agent in T3 thread "thread:laptop-reviewer" on another environment "environment-laptop" sent this message to this top-level thread (not a delegated subagent), not the user. You are running on "Box"',
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves over 50 MiB through the Git mirror, then takes it off the mirror", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const mirror = yield* serveMirror;
      const state = path.join(root, "box-state");
      const b = yield* serveBox(boxRepo, state, turns, undefined, mirrorBox);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* shareMirror(mirror, a, b);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const large = yield* writeLargeFile(laptopRepo);

      yield* a.handoff.start({ threadId, environmentId: box.environmentId });

      const { handoffId, worktree } = yield* expectMoved(a, b);
      const arrived = yield* fileSystem.readFile(path.join(worktree, "large.bin"));
      expect(Buffer.compare(arrived, large)).toBe(0);
      const ref = `refs/handoff/thread/${handoffId}/bundle`;
      expect(yield* mirror.pushed).toEqual([`put ${ref}`, `delete ${ref}`]);
      expect(yield* mirror.refs).toBe("");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a user move checks for unfinished work without reading finished runs", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:prepare"),
        threadId,
        messageId: MessageId.make("message:prepare"),
        text: "Prepare the workspace.",
        attachments: [],
        dispatchMode: { type: "defer_start" },
      });
      // Decoding this finished run would report the whole thread as missing.
      yield* a.sql`INSERT INTO orchestration_v2_projection_runs
        (run_id, thread_id, ordinal, provider, status, requested_at, payload_json)
        VALUES ('run:finished', ${threadId}, 0, 'codex', 'completed', '2026-01-01T00:00:00Z', '{}')`;

      const refused = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        })
        .pipe(Effect.flip);
      expect(refused.message).toContain("The thread is running a turn");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([
  { when: "the first import reply is lost", lost: 1 },
  { when: "it answers 503 at first", busy: 3 },
  { when: "it refuses to delete", keeps: true },
  { when: "it lacks the repository, by upload", unknown: true },
])(
  "a thread moves through the Git mirror when $when",
  ({ lost = 0, busy = 0, keeps = false, unknown = false }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const mirror = yield* serveMirror;
        const state = path.join(root, "box-state");
        const b = yield* serveBox(boxRepo, state, turns, undefined, mirrorBox);
        const a = yield* makeLaptop(laptopRepo, turns, undefined, yield* Ref.make(lost));
        yield* shareMirror(mirror, a, b);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        yield* writeWork(laptopRepo);
        mirror.refuse = () => {
          if (unknown) return 404;
          if (mirror.requests.length <= busy) return 503;
          return keeps && mirror.requests.filter(isPush).length > 1 ? 500 : undefined;
        };

        yield* a.handoff.start({ threadId, environmentId: box.environmentId });

        yield* expectWorkArrived((yield* expectMoved(a, b)).worktree);
        // One to see that the mirror answers, then two for the one fetch there.
        expect(mirror.requests.filter(isRead)).toHaveLength(unknown ? 0 : 3);
        expect((yield* mirror.refs) === "").toBe(!keeps);
      }),
    ).pipe(retryAtOnce, Effect.provide(layerTestHost)),
);

it.live("a thread stays when the Git mirror does not answer, and says so without its address", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const mirror = yield* serveMirror;
      const state = path.join(root, "box-state");
      const b = yield* serveBox(boxRepo, state, turns, undefined, mirrorBox);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* shareMirror(mirror, a, b);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      mirror.refuse = () => 503;

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);

      expect(failure.message).toBe(
        "The handoff Git mirror did not answer. Check that it is running and reachable, then hand off again.",
      );
      expect(mirror.requests).toHaveLength(4);
      const { handoff } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;
      expect(handoff).toMatchObject({ state: "failed", lastError: failure.message });
      expect((yield* b.orchestrator.getShellSnapshot()).threads).toHaveLength(0);
    }),
  ).pipe(retryAtOnce, Effect.provide(layerTestHost)),
);

it.live("uploads over 50 MiB straight to a machine that takes it, and to no older one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      const large = yield* writeLargeFile(laptopRepo);
      const start = a.handoff.start({ threadId, environmentId: box.environmentId });

      const refused = yield* start.pipe(Effect.flip);
      expect(refused.message).toContain("over the 50 MiB a handoff to that machine carries");

      yield* Ref.set(
        b.descriptor,
        descriptorOf("environment-box", "Box", { largeHandoffBundles: true }),
      );
      yield* start;
      const { worktree } = yield* expectMoved(a, b);
      const arrived = yield* fileSystem.readFile(path.join(worktree, "large.bin"));
      expect(Buffer.compare(arrived, large)).toBe(0);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("refuses what the Git mirror cannot carry or does not hold, and keeps the token out", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-git-mirror-client-" });
      const server = yield* serveMirror;
      const commandLines: Array<string> = [];
      const handoff = yield* HandoffGit.HandoffGit.pipe(
        Effect.provide(
          HandoffGit.layer.pipe(
            Layer.provide(
              Layer.effect(
                VcsProcess.VcsProcess,
                Effect.map(VcsProcess.VcsProcess, (processes) =>
                  VcsProcess.VcsProcess.of({
                    ...processes,
                    run: (input) => {
                      commandLines.push(input.args.join(" "));
                      return processes.run(input);
                    },
                  }),
                ),
              ),
            ),
          ),
        ),
      );
      const mirror = { url: server.url, token: Redacted.make(MIRROR_TOKEN) };
      const ref = "refs/handoff/thread/one/bundle";
      const bundle = { repoSlug: "handoff-app", ref };
      const bundlePath = path.join(root, "work.bundle");
      yield* fileSystem.writeFileString(bundlePath, "the work");
      const send = { mirror, bundle, bundlePath };
      const sent = yield* handoff.sendToMirror(send);
      const fetchInto = Effect.fn("test.fetchInto")(function* (change: object) {
        const outDir = yield* fileSystem
          .makeTempDirectoryScoped({ directory: root })
          .pipe(Effect.orDie);
        return yield* handoff.fetchFromMirror({ mirror, bundle, ...sent, outDir, ...change });
      });
      expect(yield* fileSystem.readFileString(yield* fetchInto({}))).toBe("the work");

      expect(yield* handoff.mirrorServes(mirror, "handoff-app")).toBe(true);
      expect(yield* handoff.mirrorServes(mirror, "another-app")).toBe(false);

      const wrongToken = { ...mirror, token: Redacted.make("another-token") };
      const otherRef = (ref: string) => ({ bundle: { ...bundle, ref } });
      const refusesPush = (request: string) => (isPush(request) ? 413 : undefined);
      const failures: Array<HandoffGit.HandoffGitError> = [];
      for (const { attempt, reason, requests, refuse } of [
        {
          attempt: Effect.flip(handoff.sendToMirror({ ...send, mirror: wrongToken })),
          reason: "unauthorized",
          requests: 1,
        },
        {
          attempt: Effect.flip(handoff.sendToMirror({ ...send, ...otherRef("refs/heads/main") })),
          reason: "rejected",
          requests: 2,
        },
        {
          attempt: Effect.flip(handoff.sendToMirror({ ...send, ...otherRef(`${ref}/too-large`) })),
          reason: "too-large",
          requests: 2,
          refuse: refusesPush,
        },
        {
          attempt: Effect.flip(fetchInto(otherRef(`${ref}/other`))),
          reason: "missing",
          requests: 2,
        },
        {
          attempt: Effect.flip(fetchInto({ sizeBytes: sent.sizeBytes + 1 })),
          reason: "mismatch",
          requests: 3,
        },
        {
          attempt: Effect.flip(fetchInto({ sha256: "0".repeat(64) })),
          reason: "mismatch",
          requests: 3,
        },
      ]) {
        server.refuse = refuse ?? (() => undefined);
        server.requests.length = 0;
        const failure = yield* attempt;
        expect(failure).toMatchObject({ _tag: "HandoffMirrorError", reason });
        // None of these passes on its own, so none is tried again.
        expect(server.requests, reason).toHaveLength(requests);
        failures.push(failure);
      }
      server.refuse = () => undefined;
      yield* handoff.deleteFromMirror({ mirror, bundle });
      yield* handoff.deleteFromMirror({ mirror, bundle });
      expect(yield* server.refs).toBe("");

      const seen = [...commandLines, ...failures.map((failure) => `${failure} ${failure.message}`)];
      expect(seen.join("\n")).not.toContain(MIRROR_TOKEN);
      expect(seen.join("\n")).not.toContain(server.url);
    }),
  ).pipe(retryAtOnce, Effect.provide(layerTestHost)),
);

it.effect.each([
  { url: "http://127.0.0.1:3773", largeHandoffBundles: true, mebibytes: 256 },
  { url: "https://box.tail0000.ts.net", largeHandoffBundles: true, mebibytes: 256 },
  { url: "https://box.relay.example.com", largeHandoffBundles: true, mebibytes: 50 },
  { url: "http://127.0.0.1:3773", largeHandoffBundles: false, mebibytes: 50 },
])(
  "packs up to $mebibytes MiB for $url, large bundles taken there: $largeHandoffBundles",
  ({ url, largeHandoffBundles, mebibytes }) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const root = yield* (yield* FileSystem.FileSystem).makeTempDirectoryScoped();
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const now = yield* DateTime.now;
      const layerLinks = Layer.effect(
        PeerLinks.PeerLinks,
        Effect.map(PeerLinks.PeerLinks, (links) =>
          PeerLinks.PeerLinks.of({
            ...links,
            resolve: () =>
              Effect.succeed({
                link: {
                  environmentId: box.environmentId,
                  label: box.label,
                  urls: [url],
                  access: "full-access",
                  linkedAt: now,
                  expiresAt: now,
                  lastReachedAt: now,
                  lastError: null,
                },
                url,
                token: "unused",
                capabilities: { repositoryIdentity: true, largeHandoffBundles },
              }),
          }),
        ),
      );
      const bundles = yield* ThreadHandoff.makeBundleTransport.pipe(
        Effect.provide(
          Layer.merge(PeerForwarding.layer, HandoffGit.layer).pipe(
            Layer.provideMerge(layerLinks),
            Layer.provideMerge(layerLinkingEnvironment(laptop)),
            Layer.provide(layerOrchestration("laptop", root, turns)),
            Layer.provide(ServerSecretStore.layer),
            Layer.provide(ServerConfig.layerTest(process.cwd(), path.join(root, "state"))),
            Layer.provideMerge(FetchHttpClient.layer),
          ),
        ),
      );
      const route = yield* bundles.routeTo(box.environmentId, Effect.undefined);
      expect(route.maxBundleBytes).toBe(mebibytes * 1024 * 1024);
    }).pipe(Effect.scoped, Effect.provide(layerTestHost)),
);

it.live("a retry sends its work again when the Git mirror no longer holds it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const mirror = yield* serveMirror;
      const state = path.join(root, "box-state");
      const b = yield* serveBox(boxRepo, state, turns, undefined, mirrorBox);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, yield* Ref.make(2));
      yield* shareMirror(mirror, a, b);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* writeWork(laptopRepo);
      // The import there cannot read what was sent, and its answer never arrives.
      mirror.refuse = (request) =>
        isRead(request) && mirror.requests.some(isPush) ? 404 : undefined;
      yield* a.handoff.start({ threadId, environmentId: box.environmentId }).pipe(Effect.flip);
      const before = yield* a.orchestrator.getThreadProjection(threadId);
      expect(before.thread.handoff?.state).toBe("departing");
      mirror.refuse = () => undefined;
      yield* mirror.expire;

      yield* a.handoff.settle(threadId);

      yield* expectWorkArrived((yield* expectMoved(a, b)).worktree);
      expect(yield* mirror.pushed).toHaveLength(3);
    }),
  ).pipe(retryAtOnce, Effect.provide(layerTestHost)),
);

it.live("a thread stays when the two machines use different Git mirrors", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const state = path.join(root, "box-state");
      const b = yield* serveBox(boxRepo, state, turns, undefined, mirrorBox);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* shareMirror(yield* serveMirror, a);
      yield* shareMirror(yield* serveMirror, b);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* writeWork(laptopRepo);

      const failure = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);

      expect(failure.message).toContain("Check that both machines use the same mirror");
      const { handoff } = (yield* a.orchestrator.getThreadProjection(threadId)).thread;
      expect(handoff?.state).toBe("failed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each(["upload", "mirror"])("moves a stopped subagent's task and work by %s", (route) =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const descriptor = route === "mirror" ? mirrorBox : box;
      const state = path.join(root, "box-state");
      const b = yield* serveBox(boxRepo, state, turns, undefined, descriptor);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
      const mirror = yield* serveMirror;
      yield* shareMirror(mirror, a, b);
      yield* linkTo(a.links, b, "full-access");
      const seeding = yield* seedThread(a, laptopRepo).pipe(Effect.forkScoped);
      const asked = (yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      )).runs.at(-1)!;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.request",
        commandId: CommandId.make("command:delegate:laptop-login"),
        parentThreadId: threadId,
        parentRunId: asked.id,
        parentNodeId: asked.rootNodeId!,
        task: "SUBAGENT_TASK: bisect the flake",
        modelSelection,
        runtimeMode: "full-access",
        interactionMode: "default",
        completionWake: "always",
        createdBy: "agent",
        creationSource: "mcp",
      });
      // The thread's own turn ends; its subagent is still at work.
      yield* Queue.offer(releases, undefined);
      yield* Fiber.join(seeding);
      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("subagents are still working");

      // Dispose before stopping so the completion cannot wake the parent during the move.
      const [task] = (yield* a.orchestrator.getThreadProjection(threadId)).subagents;
      yield* a.orchestrator.dispatch({
        type: "delegated_task.completion-delivery.dispose",
        commandId: CommandId.make("command:delegate:laptop-login:dispose"),
        parentThreadId: threadId,
        taskId: task!.id,
      });
      yield* a.threads.stopDelegatedTasks({
        threadId,
        commandId: CommandId.make("command:delegate:laptop-login:stop"),
      });
      // The subagent worked in a checkout of its own, and left a file there.
      const child = task!.childThreadId!;
      const own = path.join(root, "laptop-subagent");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "sub/bisect", own]);
      // Only the subagent branch uses LFS.
      yield* fileSystem.writeFileString(
        path.join(own, "asset.bin"),
        `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 123\n`,
      );
      yield* git(own, ["add", "asset.bin"]);
      yield* git(own, ["commit", "--quiet", "-m", "Add LFS asset"]);
      yield* git(own, ["push", "--quiet", "--no-verify", "origin", "HEAD"]);
      yield* fileSystem.writeFileString(path.join(own, "bisect.md"), "# first bad commit\n");
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:delegate:laptop-login:checkout"),
        threadId: child,
        branch: "sub/bisect",
        worktreePath: own,
      });
      const [stopped] = (yield* until(a.orchestrator, threadId, (projection) =>
        ["cancelled", "interrupted"].includes(projection.subagents[0]?.status ?? ""),
      )).subagents;
      const answer = "LAPTOP_ANSWER: retry race. " + "trace ".repeat(1000);
      const replied = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "assistant_message",
      )!;
      // The newest result alone exceeds one report chunk. Older reports exhaust both budgets.
      const newest = "結果".repeat(3900) + " NEWEST_RESULT";
      yield* a.sink.write({
        events: [
          {
            type: "message.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer"),
            occurredAt: stopped!.updatedAt,
            payload: {
              id: MessageId.make("message:laptop:answer"),
              threadId,
              runId: asked.id,
              nodeId: asked.rootNodeId,
              role: "assistant",
              text: answer,
              attachments: [],
              streaming: false,
              createdBy: "agent",
              creationSource: "provider",
              createdAt: stopped!.updatedAt,
              updatedAt: stopped!.updatedAt,
            },
          },
          {
            type: "turn-item.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:laptop:answer:item"),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...replied,
              id: TurnItemId.make("turn-item:laptop:answer"),
              messageId: MessageId.make("message:laptop:answer"),
              text: answer,
              ordinal: replied.ordinal + 1,
            },
          },
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:report:latest"),
            occurredAt: stopped!.updatedAt,
            payload: { ...stopped!, startedAt: stopped!.updatedAt, result: newest },
          },
          ...Array.from({ length: 21 }, (_, index) => ({
            type: "subagent.updated" as const,
            threadId,
            id: EventId.make(`event:report:${index}`),
            occurredAt: stopped!.updatedAt,
            payload: {
              ...stopped!,
              id: NodeId.make(`node:report:${index}`),
              childThreadId: null,
              startedAt: null,
              origin: "provider_native" as const,
              status: "completed" as const,
              prompt: `Check log ${index} for retries`,
              result: `LOG_RESULT ${index} found retries ` + "x".repeat(7900),
            },
          })),
        ],
      });
      yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      if (moved?.state !== "departed") return yield* Effect.die("the thread did not move");
      const there = yield* idle(b.orchestrator, moved.threadId);
      const reports = there.messages.find((message) =>
        message.text.includes("Task: SUBAGENT_TASK: bisect the flake"),
      );
      expect(reports?.role).toBe("assistant");
      expect(reports?.text).toContain("(interrupted)");
      const branch = `t3code/moved/${moved.handoffId.slice(0, 8)}/1-sub-bisect`;
      expect(there.thread.movedSubagentBranches).toEqual([branch]);
      expect(yield* mirror.pushed).toHaveLength(route === "mirror" ? 2 : 0);
      const first = (yield* Ref.get(turns)).find((turn) => turn.threadId === moved.threadId);
      expect(first?.text).toContain(`${branch} (Git LFS pointers)`);
      expect(first?.text).toContain("LFS endpoint already trusted on this machine");
      expect(first?.text).toContain("LOG_RESULT");
      expect(first?.text).toContain("SUBAGENT_TASK");
      expect(first?.text).toContain("NEWEST_RESULT");
      expect(first?.text).toContain("LAPTOP_QUESTION");
      expect(first?.text).toContain("LAPTOP_ANSWER");
      const summary = there.contextHandoffs[0]?.summaryText;
      expect(summary).toContain("LAPTOP_QUESTION");
      expect(summary).toContain("LAPTOP_ANSWER");
      const history = there.messages.map((message) => message.text).join("\n");
      expect(history).toContain("Check log 0 for retries");
      expect(history).toContain("LOG_RESULT 0 found retries");
      expect(reports?.text).toContain(`here as the branch ${branch}, whose last commit holds`);
      expect((yield* git(boxRepo, ["show", `${branch}:bisect.md`])).trim()).toBe(
        "# first bad commit",
      );

      // A result still owed to the copy left behind follows the thread after a restart, archived or not.
      const left = yield* a.orchestrator.getThreadProjection(threadId);
      const owed = left.subagents.find((subagent) => subagent.id === task!.id)!;
      yield* a.sink.write({
        events: [
          {
            type: "subagent.updated",
            threadId,
            id: EventId.make("event:late:task"),
            occurredAt: owed.updatedAt,
            payload: {
              ...owed,
              status: "completed",
              result: "LATE_RESULT",
              completedAt: yield* DateTime.now,
              completionDelivery: { state: "claimed", observedByRunId: null },
            },
          },
          {
            type: "run.updated",
            threadId,
            runId: asked.id,
            id: EventId.make("event:late:delivery"),
            occurredAt: owed.updatedAt,
            payload: {
              ...left.runs.find((run) => run.id === asked.id)!,
              delegatedCompletion: {
                disposition: "open",
                nextGeneration: 2,
                delivery: {
                  generation: 1,
                  messageId: MessageId.make("message:late:delivery"),
                  taskIds: [owed.id],
                },
              },
            },
          },
        ],
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:late:archive"),
        threadId,
      });
      yield* a.handoff.start_();
      yield* until(b.orchestrator, moved.threadId, (projection) =>
        projection.messages.some((message) => message.text.includes("LATE_RESULT")),
      );
      const closed = yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.delegatedCompletion?.delivery == null),
      );
      expect(
        closed.subagents.find((subagent) => subagent.id === owed.id)?.completionDelivery?.state,
      ).toBe("acknowledged");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const moveScratch = (format: "tar" | "gzip") =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-scratch-handoff-" });
      const scratch = path.join(root, "laptop-state", "scratch");
      const folder = path.join(scratch, "login");
      yield* fs.makeDirectory(path.join(folder, "results"), { recursive: true });
      const notes = "# findings\n".repeat(100_000);
      yield* fs.writeFileString(path.join(folder, "results", "notes.md"), notes);
      yield* fs.writeFileString(path.join(folder, ".gitignore"), "private.txt");
      yield* fs.writeFileString(path.join(folder, "private.txt"), "private");
      yield* fs.writeFileString(path.join(scratch, "other-thread.txt"), "other");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const boxState = path.join(root, "box-state");
      const peer =
        format === "gzip"
          ? descriptorOf(box.environmentId, box.label, { scratchHandoffGzip: true })
          : box;
      const b = yield* serveBox(root, boxState, turns, [], peer);
      const a = yield* makeLaptop(
        path.join(root, "laptop"),
        turns,
        undefined,
        yield* Ref.make(2),
        undefined,
        [projectAt("project:laptop", scratch)],
      );
      yield* seedThread(a, folder);
      // Link and move needs the transfer kind before the first machine is linked.
      expect(yield* a.handoff.options(threadId)).toEqual({ scratch: true, options: [] });
      const checkout = path.join(scratch, "checkout");
      yield* fs.makeDirectory(checkout);
      yield* git(checkout, ["init", "--quiet", "--initial-branch=main"]);
      yield* git(checkout, ["commit", "--quiet", "--allow-empty", "-m", "initial"]);
      const checkoutId = ThreadId.make("thread:checkout");
      yield* createThread(a, checkout, checkoutId);
      expect((yield* a.handoff.options(checkoutId)).scratch).toBe(false);
      yield* linkTo(a.links, b, "auto");
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        { environmentId: box.environmentId, label: "Box", projectId: null, reason: null },
      ]);
      const link = path.join(folder, "hardlink");
      yield* fs.link(path.join(folder, "results", "notes.md"), link);
      const refused = yield* Effect.flip(
        a.handoff.start({ threadId, environmentId: box.environmentId }),
      );
      expect(refused.reason).toBe("refused");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "failed",
      );
      yield* fs.remove(link);
      const nativeFetch = yield* FetchHttpClient.Fetch;
      const uploads: number[][] = [];
      yield* Effect.flip(a.handoff.start({ threadId, environmentId: box.environmentId })).pipe(
        Effect.provideService(FetchHttpClient.Fetch, (input, init) => {
          if (
            new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`) &&
            init?.body instanceof Uint8Array
          ) {
            uploads.push([...init.body.subarray(0, 2)]);
          }
          return nativeFetch(input, init);
        }),
      );
      expect(uploads).toEqual([format === "gzip" ? [0x1f, 0x8b] : [0x2e, 0x2f]]);
      yield* fs.remove(folder, { recursive: true });
      yield* a.handoff.settle(threadId);
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      expect(moved?.state).toBe("departed");
      if (moved?.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.runtimeMode).toBe("auto");
      expect(there.messages.some((message) => message.text.includes("LAPTOP_QUESTION"))).toBe(true);
      const cwd = there.thread.worktreePath!;
      const destination = path.join(boxState, "scratch");
      expect(path.dirname(cwd)).toBe(destination);
      expect(yield* fs.readDirectory(destination)).toEqual([path.basename(cwd)]);
      expect(yield* fs.readFileString(path.join(cwd, "results", "notes.md"))).toBe(notes);
      expect(yield* fs.exists(path.join(cwd, "private.txt"))).toBe(false);
      expect(yield* fs.exists(path.join(cwd, "other-thread.txt"))).toBe(false);
      expect(there.runs).toHaveLength(1);
    }),
  ).pipe(Effect.provide(layerTestHost));

it.live.each(["tar", "gzip"] as const)(
  "moves only this No project folder and resumes once after a lost reply (%s)",
  moveScratch,
);

it.live("rejects corrupt, nested and oversized No project archives before extraction", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const folder = path.join(root, "source");
      const destination = path.join(root, "destination");
      yield* fs.makeDirectory(folder);
      yield* fs.makeDirectory(destination);
      yield* fs.writeFileString(path.join(folder, "note"), "hello");
      const { bundlePath } = yield* HandoffScratch.pack(root, folder, root);
      const tar = yield* fs.readFile(bundlePath);
      const gzip = NodeZlib.gzipSync(tar);
      // A valid tar with trailing padding would extract successfully without the size limit.
      const oversized = Buffer.alloc(HandoffGit.MAX_HANDOFF_BUNDLE_BYTES + 1);
      oversized.set(tar);
      for (const upload of [
        gzip.subarray(0, -1),
        NodeZlib.gzipSync(gzip),
        NodeZlib.gzipSync(oversized, { level: 1 }),
        oversized,
      ]) {
        yield* fs.writeFile(bundlePath, upload);
        const error = yield* Effect.flip(HandoffScratch.unpack(bundlePath, destination));
        expect(error.code).toBe("invalid_request");
        expect(yield* fs.readDirectory(destination)).toEqual([]);
      }
    }),
  ).pipe(Effect.provide(NodeServices.layer)),
);

it.live("a thread outside git does not arrive without its files", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopFolder, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopFolder);

      // The picker offers no destination it would refuse once accepted.
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: null,
          reason: "This thread's folder is not a Git repository with a commit, so it cannot move.",
        },
      ]);
      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the thread arrives with the folder's files.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const there = yield* idle(b.orchestrator, moved.threadId);
      const cwd = there.thread.worktreePath ?? boxFolder;
      expect(yield* fileSystem.exists(path.join(cwd, "notes.md"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** A second repository each side's project tracks beside its root, cloned from one origin. */
const makeLib = (root: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const libOrigin = path.join(root, "lib-origin.git");
    const libSeed = path.join(root, "lib-seed");
    const laptopLib = path.join(root, "laptop-lib");
    const boxLib = path.join(root, "box-lib");
    yield* fileSystem.makeDirectory(libSeed);
    yield* git(root, ["init", "--quiet", "--bare", "--initial-branch=main", libOrigin]);
    yield* git(libSeed, ["init", "--quiet", "--initial-branch=main"]);
    yield* fileSystem.writeFileString(path.join(libSeed, "lib.ts"), "export const lib = 1;\n");
    yield* git(libSeed, ["add", "."]);
    yield* git(libSeed, ["commit", "--quiet", "-m", "start"]);
    yield* git(libSeed, ["push", "--quiet", libOrigin, "main"]);
    yield* git(root, ["clone", "--quiet", libOrigin, laptopLib]);
    yield* git(root, ["clone", "--quiet", libOrigin, boxLib]);
    return { laptopLib, boxLib };
  });

const trackLib = (project: Project, lib: string): Project => ({
  ...project,
  trackedFolders: [{ path: lib, name: "lib" }],
});

it.live("a thread does not arrive without the edits in its project's tracked repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, [
        trackLib(projectAt("project:laptop", laptopRepo), laptopLib),
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* fileSystem.writeFileString(
        path.join(laptopLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );

      const started = yield* Effect.result(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
        }),
      );
      const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
      // Either the move is refused, or the sibling's edit reaches a checkout on the box.
      if (moved?.state !== "departed") {
        expect(started._tag).toBe("Failure");
        return;
      }
      const boxFiles = yield* fileSystem.readDirectory(root, { recursive: true });
      const carried = yield* Effect.forEach(
        boxFiles.filter(
          (file) => file.endsWith("lib.ts") && !file.startsWith("laptop") && !file.includes(".git"),
        ),
        (file) => fileSystem.readFileString(path.join(root, file)),
      );
      expect(carried.some((text) => text.includes("SIBLING_EDIT"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a worktree thread is held to its own task folder's repositories", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const { laptopLib, boxLib } = yield* makeLib(root);
      // The thread's task folder: a worktree of the project folder and one of the tracked lib.
      const taskRoot = path.join(root, "task");
      const taskApp = path.join(taskRoot, "app");
      const taskLib = path.join(taskRoot, "lib");
      yield* git(laptopRepo, ["worktree", "add", "--quiet", "-b", "t3/task", taskApp]);
      yield* git(laptopLib, ["worktree", "add", "--quiet", "-b", "t3/task", taskLib]);
      const taskFolder: TaskFolder = {
        root: taskRoot,
        projectId: ProjectId.make("project:laptop"),
        projectRoot: laptopRepo,
        anchor: root,
        projectPath: taskApp,
        projectIsWorktree: true,
        repositories: [{ repositoryPath: laptopLib, worktreePath: taskLib, name: "lib" }],
      };

      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        trackLib(projectAt("project:box", boxRepo), boxLib),
      ]);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        [trackLib(projectAt("project:laptop", laptopRepo), laptopLib)],
        taskFolder,
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, taskApp);
      // Someone else's work in the lib's own checkout is not this thread's to carry.
      yield* fileSystem.writeFileString(path.join(laptopLib, "notes.md"), "unrelated\n");
      yield* fileSystem.writeFileString(
        path.join(taskLib, "lib.ts"),
        "export const lib = 'SIBLING_EDIT';\n",
      );
      const move = a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
      });

      const refused = yield* Effect.flip(move);
      expect(refused.message).toContain("Tracked repository lib has uncommitted changes");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).not.toBe(
        "departed",
      );

      // A stash is saved work, not a change left in the working tree.
      yield* git(taskLib, ["config", "status.showStash", "true"]);
      yield* git(taskLib, ["stash", "push", "--quiet"]);
      yield* move;
      const departed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
      expect(departed.thread.handoff?.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread moved over a limited link stays fenced until its user there adopts it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "auto");
      yield* seedThread(a, laptopRepo);
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      if (moved.state !== "departed") return yield* Effect.die("not departed");
      const origin = b.orchestrator
        .getThreadProjection(moved.threadId)
        .pipe(Effect.map((projection) => projection.thread.linkOrigin));
      // The box cannot tell that a person accepted the move, so the link's fence holds.
      const arrived = yield* origin;
      // The thread ran in full access on the laptop; here it gets the most its link allows.
      expect((yield* b.orchestrator.getThreadProjection(moved.threadId)).thread.runtimeMode).toBe(
        "auto",
      );
      expect(arrived?.access).toBe("auto");
      expect(arrived !== undefined && linkOriginIsFenced(arrived)).toBe(true);

      const adopt = b.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt"),
        threadId: moved.threadId,
      });
      yield* adopt;
      const adopted = yield* origin;
      expect(adopted).toMatchObject({ access: "auto", adopted: true });
      expect(adopted !== undefined && linkOriginIsFenced(adopted)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a thread still held to a limited link cannot be moved on until it is adopted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      // The link onward is broader than the one this thread came in over.
      yield* linkTo(a.links, b, "full-access");
      yield* a.orchestrator.dispatch({
        type: "thread.create",
        createdBy: "agent",
        creationSource: "mcp",
        commandId: CommandId.make("command:create:fenced"),
        threadId,
        projectId: ProjectId.make("project:laptop"),
        title: "Came over a limited link",
        modelSelection,
        runtimeMode: "auto",
        interactionMode: "default",
        branch: null,
        worktreePath: laptopRepo,
        linkOrigin: { sessionId: "session-elsewhere", label: "Elsewhere", access: "auto" },
      });

      const refused = yield* a.handoff
        .start({ threadId, environmentId: box.environmentId })
        .pipe(Effect.flip);
      expect(refused.message).toContain("started over a limited link");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();

      yield* a.orchestrator.dispatch({
        type: "thread.link-origin.adopt",
        commandId: CommandId.make("command:adopt:fenced"),
        threadId,
      });
      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live.each([{ lost: 0 }, { lost: 1 }])(
  "a move refused because the branch diverged releases the source thread after $lost lost import replies",
  ({ lost }) =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const a = yield* makeLaptop(laptopRepo, turns, undefined, yield* Ref.make(lost));
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, laptopRepo);
        // The box has its own commit on the branch the laptop's thread is on.
        yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(
          path.join(laptopRepo, "app.ts"),
          "export const version = 2;\n",
        );
        yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
        yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
        yield* git(boxRepo, ["add", "."]);
        yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
        yield* git(boxRepo, ["checkout", "--quiet", "main"]);

        const failed = yield* a.handoff
          .start({ threadId, environmentId: box.environmentId })
          .pipe(Effect.flip);
        expect(failed.message).toContain("commits the handed-off work lacks");
        const here = yield* a.orchestrator.getThreadProjection(threadId);
        expect(here.thread.handoff).toMatchObject({ state: "failed" });
        // Released: the thread takes turns here again.
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:after-failure"),
          threadId,
          messageId: MessageId.make("message:after-failure"),
          text: "Keep going here then.",
          attachments: [],
          dispatchMode: { type: "start_immediately" },
        });
        // Nothing was created on the box.
        expect(
          (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
            shell.title.includes("Flaky"),
          ),
        ).toEqual([]);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a refused retry of a move whose import reply was lost releases the source thread", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      // The box has its own commit on the branch, so it refuses every import.
      yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(laptopRepo, "app.ts"), "export const v = 2;\n");
      yield* git(laptopRepo, ["commit", "--quiet", "-am", "laptop fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "-b", "fix/login"]);
      yield* fileSystem.writeFileString(path.join(boxRepo, "box.ts"), "export const b = 1;\n");
      yield* git(boxRepo, ["add", "."]);
      yield* git(boxRepo, ["commit", "--quiet", "-m", "box fix"]);
      yield* git(boxRepo, ["checkout", "--quiet", "main"]);
      // What an earlier attempt whose import reply was lost leaves behind.
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:fenced"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "fenced-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state === "failed");
      expect(
        (yield* b.orchestrator.getShellSnapshot()).threads.filter((shell) =>
          shell.title.includes("Flaky"),
        ),
      ).toEqual([]);

      // Dismissing the failure clears it on the thread, so it closes on every client.
      yield* a.handoff.cancel({ threadId, handoffId: "fenced-move" });
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff).toBeUndefined();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move a restart left on an archived thread settles once it is unarchived", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:archived"),
        threadId,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "archived-move",
          environmentId: box.environmentId,
          label: "Box",
          projectId: ProjectId.make("project:box"),
          confirmingImport: true,
        },
      });
      // A move to an environment that is gone fails at once, which marks the sweep's pass.
      const active = ThreadId.make("thread:laptop-active");
      yield* createThread(a, laptopRepo, active);
      yield* a.orchestrator.dispatch({
        type: "thread.handoff.update",
        commandId: CommandId.make("command:handoff:active"),
        threadId: active,
        expected: null,
        handoff: {
          state: "departing",
          handoffId: "active-move",
          environmentId: EnvironmentId.make("environment-gone"),
          label: "Gone",
        },
      });
      yield* a.orchestrator.dispatch({
        type: "thread.archive",
        commandId: CommandId.make("command:archive"),
        threadId,
      });

      yield* a.handoff.start_();
      yield* until(a.orchestrator, active, ({ thread }) => thread.handoff?.state !== "departing");
      expect((yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff?.state).toBe(
        "departing",
      );
      yield* a.orchestrator.dispatch({
        type: "thread.unarchive",
        commandId: CommandId.make("command:unarchive"),
        threadId,
      });
      yield* until(a.orchestrator, threadId, ({ thread }) => thread.handoff?.state !== "departing");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a stalled upload does not block another thread's accepted move", () =>
  Effect.gen(function* () {
    const nativeFetch = yield* FetchHttpClient.Fetch;
    const uploadStarted = Promise.withResolvers<void>();
    let stalled = false;
    const fetch: typeof nativeFetch = (input, init) => {
      if (
        !stalled &&
        new URL(String(input)).pathname.startsWith(`${ATTACHMENT_UPLOAD_ROUTE_PREFIX}/`)
      ) {
        stalled = true;
        uploadStarted.resolve();
        return new Promise((_, reject) => {
          const signal = init?.signal;
          signal?.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return nativeFetch(input, init);
    };
    yield* Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo, origin, forgeUrl } = yield* makeRepos;
        yield* git(laptopRepo, ["checkout", "-qb", "move-branch"]);
        const healthyRepo = path.join(root, "healthy");
        yield* git(root, ["clone", "--quiet", origin, healthyRepo]);
        yield* git(healthyRepo, ["remote", "set-url", "origin", forgeUrl]);
        yield* git(healthyRepo, ["config", `url.${origin}.insteadOf`, forgeUrl]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        const healthy = descriptorOf("environment-healthy", "Healthy box");
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          healthyRepo,
          path.join(root, "healthy-state"),
          turns,
          undefined,
          healthy,
        ).pipe(Effect.provideContext(secondServer));
        const releases = yield* Queue.unbounded<void>();
        const a = yield* makeLaptop(laptopRepo, turns, Queue.take(releases));
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "full-access");
        yield* a.handoff.start_();

        const acceptDuringTurn = Effect.fnUntraced(function* (
          id: ThreadId,
          environmentId: EnvironmentId,
        ) {
          yield* createThread(a, laptopRepo, id);
          yield* a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId: id,
            messageId: MessageId.make(`message:${id}`),
            text: "Move this thread after you finish.",
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
          yield* until(a.orchestrator, id, (p) => p.runs.some((run) => run.status === "running"));
          yield* a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: id,
              thread: {
                threadId: id,
                providerSessionId: id,
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            { environmentId },
          );
          const { turnItems } = yield* a.orchestrator.getThreadProjection(id);
          const card = turnItems.find((item) => item.type === "handoff_request");
          if (card === undefined) return yield* Effect.die("No move card");
          const move = yield* a.handoff.start({
            threadId: id,
            environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId: card.id,
          });
          expect(move.state).toBe("pending");
          yield* Queue.offer(releases, undefined);
        });

        yield* acceptDuringTurn(threadId, box.environmentId);
        yield* Effect.promise(() => uploadStarted.promise);
        const probesBefore = yield* Ref.get(b.probes);
        yield* Ref.set(c.descriptor, { ...healthy, label: "Renamed box" });
        const second = ThreadId.make("thread:laptop-other");
        yield* acceptDuringTurn(second, healthy.environmentId);
        expect(yield* Ref.get(b.probes)).toBe(probesBefore);
        yield* idle(a.orchestrator, second);
        yield* until(a.orchestrator, second, (p) => p.thread.handoff?.state === "departed").pipe(
          Effect.timeoutOption("10 seconds"),
        );
        const { thread } = yield* a.orchestrator.getThreadProjection(second);
        expect(thread.handoff).toMatchObject({ state: "departed", label: "Renamed box" });
      }),
    ).pipe(Effect.provideService(FetchHttpClient.Fetch, fetch));
  }).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "an agent's move waits for the user to accept and for its turn to end, and a message before then cancels it",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const { root, laptopRepo, boxRepo } = yield* makeRepos;
        yield* git(boxRepo, ["remote", "remove", "origin"]);
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
        // The laptop's turns stay open until the test lets one finish; each
        // release lets exactly one waiting turn end.
        const releases = yield* Queue.unbounded<void>();
        const hold = Queue.take(releases);
        const releaseTurn = Queue.offer(releases, undefined);
        const a = yield* makeLaptop(laptopRepo, turns, hold);
        yield* linkTo(a.links, b, "full-access");
        yield* a.handoff.start_();
        yield* createThread(a, laptopRepo);
        expect((yield* a.handoff.options(threadId)).options).toMatchObject([
          { environmentId: box.environmentId, projectId: null, projectSelectionRequired: true },
        ]);
        const send = (id: string, text: string) =>
          a.orchestrator.dispatch({
            type: "message.dispatch",
            createdBy: "user",
            creationSource: "web",
            commandId: CommandId.make(`command:send:${id}`),
            threadId,
            messageId: MessageId.make(`message:${id}`),
            text,
            attachments: [],
            dispatchMode: { type: "start_immediately" },
          });
        const handoffState = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(Effect.map((projection) => projection.thread.handoff?.state ?? null));
        // The agent only asks, with a card in its turn; the user answers it in a client.
        const propose = (input: Parameters<typeof a.handoff.propose>[1]) =>
          a.handoff.propose(
            {
              environmentId: laptop.environmentId,
              requestNamespace: "test",
              thread: {
                threadId,
                providerSessionId: "session",
                providerInstanceId: modelSelection.instanceId,
              },
              client: undefined,
              capabilities: new Set(["orchestration"]),
              issuedAt: 0,
            },
            input,
          );
        const askToMove = propose({
          environmentId: EnvironmentId.make("unlinked-suggestion"),
          continuationPrompt: "SELF_HANDOFF_CONTINUE: run the e2e suite there.",
        });
        const cards = a.orchestrator
          .getThreadProjection(threadId)
          .pipe(
            Effect.map((projection) =>
              projection.turnItems.flatMap((item) =>
                item.type === "handoff_request"
                  ? [{ id: item.id, status: item.handoffStatus }]
                  : [],
              ),
            ),
          );
        const openCard = cards.pipe(
          Effect.map((all) => all.filter((card) => card.status === "pending")),
          Effect.flatMap((open) =>
            open.length === 1 ? Effect.succeed(open[0]!.id) : Effect.die("not one open card"),
          ),
        );
        const accept = Effect.flatMap(openCard, (turnItemId) =>
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            projectId: ProjectId.make("project:box"),
            turnItemId,
          }),
        );
        const runTurn = (id: string, text: string) =>
          send(id, text).pipe(
            Effect.andThen(
              until(a.orchestrator, threadId, (projection) =>
                projection.runs.some((run) => run.status === "running"),
              ),
            ),
          );

        // Mid-turn, the agent asks to move: nothing moves yet.
        yield* runTurn("turn-1", "Wrap up and move this to the box.");
        // A project here is not a move between machines: no card, and the agent hears why.
        for (const input of [
          { projectId: ProjectId.make("project:laptop") },
          { environmentId: laptop.environmentId },
        ]) {
          const refused = yield* propose(input).pipe(Effect.flip);
          expect(refused).toMatchObject({ reason: "refused" });
          expect(refused.message).toContain("Move to project");
        }
        expect(yield* cards).toEqual([]);
        expect(yield* askToMove).toMatchObject({ environmentId: "unlinked-suggestion" });
        expect(yield* handoffState).toBe(null);
        expect((yield* accept).state).toBe("pending");
        expect((yield* cards).map((card) => card.status)).toEqual(["accepted"]);
        const [accepted] = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.filter(
          (item) => item.type === "handoff_request",
        );
        if (accepted?.runId == null || accepted.nodeId == null) {
          return yield* Effect.die("The accepted card lost its run or node.");
        }
        const lateDecline = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "handoff_request.record",
            commandId: CommandId.make("command:handoff:late-decline"),
            threadId,
            runId: accepted.runId,
            nodeId: accepted.nodeId,
            turnItemId: accepted.id,
            handoffStatus: "declined",
          }),
        );
        expect(lateDecline).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        // An agent the user works through steers the same turn before it ends:
        // new instructions win.
        yield* until(a.orchestrator, threadId, (projection) =>
          projection.providerTurns.some((turn) => turn.status === "running"),
        );
        const running = (yield* a.orchestrator.getThreadProjection(threadId)).runs.find(
          (run) => run.status === "running",
        );
        if (running === undefined) return yield* Effect.die("no running turn");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "agent",
          creationSource: "web",
          commandId: CommandId.make("command:send:steer"),
          threadId,
          messageId: MessageId.make("message:steer"),
          text: "Actually, stay here.",
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId: running.id },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff === undefined,
        );
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);

        // A message queued behind the turn calls the move off too, and then gets its turn.
        yield* runTurn("turn-queued", "Ask once more.");
        yield* askToMove;
        expect((yield* accept).state).toBe("pending");
        yield* a.orchestrator.dispatch({
          type: "message.dispatch",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("command:send:queued"),
          threadId,
          messageId: MessageId.make("message:queued"),
          text: "Do this here instead.",
          attachments: [],
          dispatchMode: { type: "queue_after_active" },
        });
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) =>
            projection.thread.handoff === undefined &&
            projection.runs.some(
              (run) => run.userMessageId === "message:queued" && run.status === "running",
            ),
        );
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);

        // Declined, the thread stays and the card cannot be answered again. A newer ask
        // replaces one still open.
        yield* runTurn("turn-2", "Ask again.");
        yield* askToMove;
        const declined = yield* openCard;
        yield* a.handoff.cancel({ threadId, turnItemId: declined });
        const rejectedMove = yield* Effect.flip(
          a.orchestrator.dispatch({
            type: "thread.handoff.update",
            commandId: CommandId.make("command:handoff:declined"),
            threadId,
            expected: null,
            handoff: {
              state: "pending",
              handoffId: "declined-move",
              environmentId: box.environmentId,
              label: "Box",
              projectId: ProjectId.make("project:box"),
              acceptedAt: "2026-01-01T00:00:00.000Z",
            },
            acceptRequestId: declined,
          }),
        );
        expect(rejectedMove).toMatchObject({
          cause: "This request to move the thread was already answered.",
        });
        expect(yield* handoffState).toBe(null);
        expect(
          yield* Effect.flip(a.handoff.cancel({ threadId, turnItemId: declined })),
        ).toMatchObject({ reason: "refused" });
        yield* askToMove;
        yield* askToMove;
        expect((yield* cards).map((card) => card.status)).toEqual([
          "accepted",
          "accepted",
          "declined",
          "cancelled",
          "pending",
        ]);
        // An unanswered ask moves nothing and holds nothing up: the thread still takes turns.
        yield* releaseTurn;
        yield* idle(a.orchestrator, threadId);
        expect(yield* handoffState).toBe(null);
        yield* runTurn("turn-3", "Now move it.");
        // Accepted with nothing after it: it moves once the turn ends.
        expect((yield* accept).state).toBe("pending");
        // Settling it while the turn still runs, as a restart's sweep does, leaves it waiting.
        yield* a.handoff.settle(threadId);
        expect(yield* handoffState).toBe("pending");
        yield* releaseTurn;
        yield* until(
          a.orchestrator,
          threadId,
          (projection) => projection.thread.handoff?.state === "departed",
        );
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        if (moved?.state !== "departed") return yield* Effect.die("not departed");
        yield* idle(b.orchestrator, moved.threadId);
        // The box's first turn is the agent's own continuation.
        expect((yield* Ref.get(turns)).at(-1)?.text).toContain("SELF_HANDOFF_CONTINUE");
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move accepted while startup recovery runs departs when its turn ends", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      yield* git(boxRepo, ["remote", "remove", "origin"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const turnEnds = yield* Deferred.make<void>();
      // The startup sweep stops once it has seen the turn still running.
      const sweepSawTurn = yield* Deferred.make<void>();
      const sweepResumes = yield* Deferred.make<void>();
      const pauseSweep = yield* Ref.make(false);
      const a = yield* makeLaptop(
        laptopRepo,
        turns,
        Deferred.await(turnEnds),
        undefined,
        undefined,
        undefined,
        undefined,
        Ref.getAndSet(pauseSweep, false).pipe(
          Effect.flatMap((pause) =>
            pause
              ? Deferred.succeed(sweepSawTurn, undefined).pipe(
                  Effect.andThen(Deferred.await(sweepResumes)),
                )
              : Effect.void,
          ),
        ),
      );
      yield* linkTo(a.links, b, "full-access");
      yield* createThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:startup"),
        threadId,
        messageId: MessageId.make("message:startup"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId, continuationPrompt: "SELF_HANDOFF_CONTINUE" },
      );
      const card = (yield* a.orchestrator.getThreadProjection(threadId)).turnItems.find(
        (item) => item.type === "handoff_request",
      );
      if (card === undefined) return yield* Effect.die("no card");
      const accepted = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        projectId: ProjectId.make("project:box"),
        turnItemId: card.id,
      });
      expect(accepted.state).toBe("pending");

      yield* Ref.set(pauseSweep, true);
      // The turn ends after the sweep looked and before the server watches turns end.
      yield* a.handoff.start_();
      yield* Deferred.await(sweepSawTurn);
      yield* Deferred.succeed(turnEnds, undefined);
      // Its checkpoint lands too: that settles the run once more, and a watcher would see it.
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.every((run) => run.checkpointId != null),
      );
      yield* Deferred.succeed(sweepResumes, undefined);
      yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "departed",
      );
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

const encodeTurnItem = Schema.encodeUnknownEffect(OrchestrationV2TurnItem);
/** A move card as clients built before `failure` decode it. */
const decodeBeforeFailure = Schema.decodeUnknownEffect(
  Schema.Struct({
    type: Schema.Literal("handoff_request"),
    handoffStatus: Schema.Literals(["pending", "accepted", "declined", "cancelled"]),
  }),
);

it.live("an agent's accepted move that then fails does not read as accepted", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-thread-handoff-" });
      // A folder with no commit: the move is refused only once it departs.
      const laptopFolder = path.join(root, "laptop-scratch");
      const boxFolder = path.join(root, "box-scratch");
      yield* fileSystem.makeDirectory(laptopFolder);
      yield* fileSystem.makeDirectory(boxFolder);
      yield* git(laptopFolder, ["init", "--quiet", "--initial-branch=main"]);
      yield* fileSystem.writeFileString(path.join(laptopFolder, "notes.md"), "# findings\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxFolder, path.join(root, "box-state"), turns);
      const releases = yield* Queue.unbounded<void>();
      const a = yield* makeLaptop(laptopFolder, turns, Queue.take(releases));
      yield* linkTo(a.links, b, "full-access");
      yield* a.handoff.start_();
      yield* createThread(a, laptopFolder);
      yield* a.orchestrator.dispatch({
        type: "message.dispatch",
        createdBy: "user",
        creationSource: "web",
        commandId: CommandId.make("command:send:move-fails"),
        threadId,
        messageId: MessageId.make("message:move-fails"),
        text: "Move this to the box.",
        attachments: [],
        dispatchMode: { type: "start_immediately" },
      });
      yield* until(a.orchestrator, threadId, (projection) =>
        projection.runs.some((run) => run.status === "running"),
      );
      yield* a.handoff.propose(
        {
          environmentId: laptop.environmentId,
          requestNamespace: "test",
          thread: {
            threadId,
            providerSessionId: "session",
            providerInstanceId: modelSelection.instanceId,
          },
          client: undefined,
          capabilities: new Set(["orchestration"]),
          issuedAt: 0,
        },
        { environmentId: box.environmentId },
      );
      const card = a.orchestrator.getThreadProjection(threadId).pipe(
        Effect.map((projection) =>
          projection.turnItems.find((item) => item.type === "handoff_request"),
        ),
        Effect.filterOrElse(
          (item) => item !== undefined,
          () => Effect.die("no card"),
        ),
      );
      expect(
        (yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          projectId: ProjectId.make("project:box"),
          turnItemId: (yield* card).id,
        })).state,
      ).toBe("pending");
      yield* Queue.offer(releases, undefined);
      const failed = yield* until(
        a.orchestrator,
        threadId,
        (projection) => projection.thread.handoff?.state === "failed",
      );
      expect(failed.thread.handoff).toMatchObject({ state: "failed" });
      // The agent that asked reads the card, not the thread's move: it must carry the failure.
      const lastError =
        failed.thread.handoff?.state === "failed" ? failed.thread.handoff.lastError : "";
      expect(yield* card).toMatchObject({ handoffStatus: "accepted", failure: lastError });
      // Clients built before `failure` existed still decode the card: they knew only these statuses.
      const encoded = yield* encodeTurnItem(yield* card);
      expect(yield* decodeBeforeFailure(encoded)).toEqual({
        type: "handoff_request",
        handoffStatus: "accepted",
      });
      // The agent ended its turn waiting for the move, so the failure wakes it.
      const woken = yield* until(a.orchestrator, threadId, (projection) =>
        projection.messages.some((message) => message.notification?.outcome === "failed"),
      );
      expect(
        woken.messages.find((message) => message.notification?.outcome === "failed")?.text,
      ).toContain(lastError);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

/** The laptop's thread's unpushed work on a branch, and edits it never committed. */
const writeWork = (laptopRepo: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    yield* git(laptopRepo, ["checkout", "--quiet", "-b", "fix/login"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 2;\n",
    );
    yield* git(laptopRepo, ["commit", "--quiet", "-am", "unpushed fix"]);
    yield* fileSystem.writeFileString(
      path.join(laptopRepo, "app.ts"),
      "export const version = 3;\n",
    );
  });

const expectWorkArrived = (worktree: string) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    expect((yield* git(worktree, ["log", "-1", "--format=%s"])).trim()).toBe("unpushed fix");
    expect(yield* fileSystem.readFileString(path.join(worktree, "app.ts"))).toBe(
      "export const version = 3;\n",
    );
  });

it.live(
  "a thread in a restricted mode moves to a machine without its repository, which clones it only after the checkout packs",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const forge = yield* makeForge;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
        yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
        // What the box held when the laptop packed: nothing may be cloned for a move yet.
        const clonedBeforePack = yield* Ref.make<boolean | undefined>(undefined);
        const a = yield* makeLaptop(
          forge.laptopRepo,
          turns,
          undefined,
          undefined,
          fileSystem.exists(forge.baseDirectory).pipe(
            Effect.orElseSucceed(() => true),
            Effect.flatMap((exists) => Ref.set(clonedBeforePack, exists)),
          ),
        );
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, forge.laptopRepo, "approval-required");
        yield* writeWork(forge.laptopRepo);

        const [option] = (yield* a.handoff.options(threadId)).options;
        expect(option).toMatchObject({
          projectId: null,
          projectSelectionRequired: true,
          canProvisionProject: true,
        });
        expect(option?.reason).toContain("No project there has this repository");
        const preview = yield* a.handoff.previewProvision({
          threadId,
          environmentId: box.environmentId,
        });
        expect(preview).toEqual({
          action: "clone",
          projectId: null,
          repository: forge.remoteUrl,
          workspaceRoot: forge.destination,
          repositoryRoot: forge.destination,
        });
        // Previewing made nothing there, not even the folder clones go in.
        expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);

        const moved = yield* a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          provisionProject: {
            action: preview.action === "existing" ? "clone" : preview.action,
            repository: preview.repository,
            workspaceRoot: preview.workspaceRoot,
          },
        });
        expect(yield* Ref.get(clonedBeforePack)).toBe(false);
        expect(moved.state).toBe("departed");
        if (moved.state !== "departed") return;
        const project = Option.getOrThrow(yield* b.projects.getByWorkspaceRoot(forge.destination));
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.projectId).toBe(project.id);
        expect(there.thread.runtimeMode).toBe("approval-required");
        expect((yield* git(forge.destination, ["remote", "get-url", "origin"])).trim()).toBe(
          forge.remoteUrl,
        );
        yield* expectWorkArrived(there.thread.worktreePath!);
        expect(yield* b.clones.get(project.id)).toMatchObject({ phase: "done" });
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a move clones nothing unless its user accepted a preview, and never over a link below full access",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const forge = yield* makeForge;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const limited = descriptorOf("environment-limited", "Limited");
        const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
        const secondServer = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
        const c = yield* serveBox(
          forge.root,
          path.join(forge.root, "limited-state"),
          turns,
          [],
          limited,
        ).pipe(Effect.provideContext(secondServer));
        for (const server of [b, c]) {
          yield* server.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
        }
        const a = yield* makeLaptop(forge.laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* linkTo(a.links, c, "approval-required");
        yield* seedThread(a, forge.laptopRepo);
        const accepted = {
          action: "clone" as const,
          repository: forge.remoteUrl,
          workspaceRoot: forge.destination,
        };

        const { options } = yield* a.handoff.options(threadId);
        expect(
          options.find((option) => option.environmentId === limited.environmentId),
        ).not.toHaveProperty("canProvisionProject");
        const previewThere = yield* Effect.flip(
          a.handoff.previewProvision({ threadId, environmentId: limited.environmentId }),
        );
        expect(previewThere.message).toContain("full access");
        const startThere = yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: limited.environmentId,
            provisionProject: accepted,
          }),
        );
        expect(startThere.message).toContain("full access");

        // An older client names no repository to provision, so nothing is cloned.
        const older = yield* Effect.flip(
          a.handoff.start({ threadId, environmentId: box.environmentId }),
        );
        expect(older.reason).toBe("project_required");
        // A preview of another repository is not this one's.
        const stale = yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            provisionProject: { ...accepted, repository: "git@forge.test:acme/other.git" },
          }),
        );
        expect(stale.message).toContain("changed since");
        expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a destination too old to clone says so instead of failing the move later", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
      const a = yield* makeLaptop(
        forge.laptopRepo,
        turns,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        "t3_project_clone_for_move",
      );
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      const refused = yield* Effect.flip(
        a.handoff.previewProvision({ threadId, environmentId: box.environmentId }),
      );
      expect(refused.message).toContain("Update T3 Code on the other machine");
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "a move whose import reply was lost imports into the project it cloned, at its subfolder, and clones once",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const forge = yield* makeForge;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
        yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
        const dropped = yield* Ref.make(2);
        const a = yield* makeLaptop(forge.laptopRepo, turns, undefined, dropped, undefined, [
          projectAt("project:laptop", path.join(forge.laptopRepo, "packages", "app")),
        ]);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, forge.laptopRepo);
        yield* writeWork(forge.laptopRepo);

        const preview = yield* a.handoff.previewProvision({
          threadId,
          environmentId: box.environmentId,
        });
        const nested = path.join(forge.destination, "packages", "app");
        expect(preview).toMatchObject({
          action: "clone",
          workspaceRoot: nested,
          repositoryRoot: forge.destination,
          subdirectory: "packages/app",
        });
        yield* Effect.flip(
          a.handoff.start({
            threadId,
            environmentId: box.environmentId,
            provisionProject: {
              action: "clone",
              repository: preview.repository,
              workspaceRoot: preview.workspaceRoot,
              subdirectory: "packages/app",
            },
          }),
        );
        const project = Option.getOrThrow(yield* b.projects.getByWorkspaceRoot(nested));
        // The project there was kept before the import went out; the accepted clone is spent.
        const waiting = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        expect(waiting).toMatchObject({
          state: "departing",
          projectId: project.id,
          confirmingImport: true,
        });
        expect(waiting).not.toHaveProperty("provisionProject");

        yield* a.handoff.settle(threadId);
        const moved = (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff;
        expect(moved?.state).toBe("departed");
        if (moved?.state !== "departed") return;
        const there = yield* idle(b.orchestrator, moved.threadId);
        expect(there.thread.projectId).toBe(project.id);
        yield* expectWorkArrived(there.thread.worktreePath!);
        expect((yield* b.projects.snapshot).projects).toHaveLength(1);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live(
  "cancelling a move while its repository clones there keeps the thread here and removes the clone",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const forge = yield* makeForge;
        const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
        const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
        yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
        const a = yield* makeLaptop(forge.laptopRepo, turns);
        yield* linkTo(a.links, b, "full-access");
        yield* seedThread(a, forge.laptopRepo);

        yield* fileSystem.writeFileString(forge.hold, "");
        const moving = yield* a.handoff
          .start({
            threadId,
            environmentId: box.environmentId,
            provisionProject: {
              action: "clone",
              repository: forge.remoteUrl,
              workspaceRoot: forge.destination,
            },
          })
          .pipe(Effect.forkChild);
        yield* b.clones.stream.pipe(
          Stream.filter((clones) => clones.some((clone) => clone.phase === "running")),
          Stream.runHead,
        );
        yield* a.handoff.cancel({ threadId });
        expect(
          (yield* a.orchestrator.getThreadProjection(threadId)).thread.handoff,
        ).toBeUndefined();
        yield* Fiber.await(moving);

        // The box lets go of the clone no one else needs, and of everything it made for it.
        yield* b.clones.stream.pipe(
          Stream.filter((clones) => clones.length === 0),
          Stream.runHead,
        );
        expect((yield* b.projects.snapshot).projects).toEqual([]);
        expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
      }),
    ).pipe(Effect.provide(layerTestHost)),
);

it.live("a clone of the repository already in place there is adopted as it is", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      yield* git(forge.root, ["clone", "--quiet", forge.origin, forge.destination]);
      yield* git(forge.destination, ["remote", "set-url", "origin", forge.remoteUrl]);
      yield* fileSystem.writeFileString(path.join(forge.destination, "local.txt"), "mine\n");
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      yield* writeWork(forge.laptopRepo);

      const preview = yield* a.handoff.previewProvision({
        threadId,
        environmentId: box.environmentId,
      });
      expect(preview).toMatchObject({ action: "adopt", workspaceRoot: forge.destination });
      // The user accepted a clone, but the folder holds one now: the move asks again.
      const drifted = yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          provisionProject: {
            action: "clone",
            repository: forge.remoteUrl,
            workspaceRoot: forge.destination,
          },
        }),
      );
      expect(drifted.message).toContain("Review the move again");
      yield* a.handoff.cancel({ threadId });

      const moved = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        provisionProject: {
          action: "adopt",
          repository: forge.remoteUrl,
          workspaceRoot: forge.destination,
        },
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      const project = Option.getOrThrow(yield* b.projects.getByWorkspaceRoot(forge.destination));
      expect(there.thread.projectId).toBe(project.id);
      expect(yield* fileSystem.readFileString(path.join(forge.destination, "local.txt"))).toBe(
        "mine\n",
      );
      expect(yield* b.clones.get(project.id)).toBeNull();
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a project there at the thread's own folder of the repository wins over its siblings", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      for (const repo of [laptopRepo, boxRepo]) {
        yield* fileSystem.makeDirectory(path.join(repo, "packages", "app"), { recursive: true });
      }
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns, [
        projectAt("project:box", boxRepo),
        projectAt("project:box-app", path.join(boxRepo, "packages", "app")),
      ]);
      const a = yield* makeLaptop(laptopRepo, turns, undefined, undefined, undefined, [
        projectAt("project:laptop", path.join(laptopRepo, "packages", "app")),
      ]);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        {
          environmentId: box.environmentId,
          label: "Box",
          projectId: "project:box-app",
          reason: null,
        },
      ]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a fork moves to a machine without it by cloning the remote its work builds on", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      // The laptop's fork: `upstream` is the original, `origin` holds a commit the original lacks.
      const forkUrl = "git@forge.test:me/handoff-app.git";
      const fork = path.join(forge.root, "forge", "me", "handoff-app.git");
      yield* git(forge.root, ["clone", "--quiet", "--bare", forge.origin, fork]);
      yield* git(forge.laptopRepo, ["remote", "rename", "origin", "upstream"]);
      yield* git(forge.laptopRepo, ["remote", "add", "origin", forkUrl]);
      yield* fileSystem.writeFileString(path.join(forge.laptopRepo, "fork.ts"), "export {};\n");
      yield* git(forge.laptopRepo, ["add", "fork.ts"]);
      yield* git(forge.laptopRepo, ["commit", "--quiet", "-m", "only on the fork"]);
      yield* git(forge.laptopRepo, ["push", "--quiet", "-u", "origin", "main"]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      yield* writeWork(forge.laptopRepo);

      const preview = yield* a.handoff.previewProvision({
        threadId,
        environmentId: box.environmentId,
      });
      expect(preview).toMatchObject({ action: "clone", repository: forkUrl });
      const moved = yield* a.handoff.start({
        threadId,
        environmentId: box.environmentId,
        provisionProject: {
          action: "clone",
          repository: preview.repository,
          workspaceRoot: preview.workspaceRoot,
        },
      });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      yield* expectWorkArrived(there.thread.worktreePath!);
      expect(yield* fileSystem.exists(path.join(there.thread.worktreePath!, "fork.ts"))).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a clone that fails there fails the move at once, without cloning again", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      const preview = yield* a.handoff.previewProvision({
        threadId,
        environmentId: box.environmentId,
      });
      const attempts = yield* Ref.make<ReadonlySet<ProjectId>>(new Set());
      yield* b.clones.stream.pipe(
        Stream.runForEach((clones) =>
          Ref.update(attempts, (seen) => new Set([...seen, ...clones.map((c) => c.projectId)])),
        ),
        Effect.forkScoped,
      );
      // The repository is gone from the forge: git fails for good.
      yield* fileSystem.remove(forge.origin, { recursive: true });
      const failed = yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          provisionProject: {
            action: "clone",
            repository: preview.repository,
            workspaceRoot: preview.workspaceRoot,
          },
        }),
      );
      expect(failed.message).toContain("could not be cloned here");
      expect((yield* Ref.get(attempts)).size).toBe(1);
      expect((yield* b.projects.snapshot).projects).toEqual([]);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move notices its repository's remote changed since the preview", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      const preview = yield* a.handoff.previewProvision({
        threadId,
        environmentId: box.environmentId,
      });
      yield* git(forge.laptopRepo, [
        "remote",
        "set-url",
        "origin",
        "git@forge.test:acme/renamed-app.git",
      ]);
      const drifted = yield* Effect.flip(
        a.handoff.start({
          threadId,
          environmentId: box.environmentId,
          provisionProject: {
            action: "clone",
            repository: preview.repository,
            workspaceRoot: preview.workspaceRoot,
          },
        }),
      );
      expect(drifted.message).toContain("changed since");
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a fork's work moves by the exact remote it was built on, port and all", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      // Two remotes of the same repository that differ only by port: the bundle builds on origin.
      const originUrl = "ssh://git@forge.test:1443/acme/handoff-app.git";
      yield* git(forge.laptopRepo, ["remote", "set-url", "origin", originUrl]);
      yield* git(forge.laptopRepo, [
        "remote",
        "add",
        "upstream",
        "ssh://git@forge.test:8443/acme/handoff-app.git",
      ]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, []);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      const preview = yield* a.handoff.previewProvision({
        threadId,
        environmentId: box.environmentId,
      });
      expect(preview).toMatchObject({ action: "clone", repository: originUrl });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a move that fails while its repository clones there lets go of that clone", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(
        forge.root,
        path.join(forge.root, "box-state"),
        turns,
        [],
        box,
        Duration.millis(200),
      );
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      yield* fileSystem.writeFileString(forge.hold, "");
      const moving = yield* a.handoff
        .start({
          threadId,
          environmentId: box.environmentId,
          provisionProject: {
            action: "clone",
            repository: forge.remoteUrl,
            workspaceRoot: forge.destination,
          },
        })
        .pipe(Effect.flip, Effect.forkChild);
      yield* b.clones.stream.pipe(
        Stream.filter((clones) => clones.some((clone) => clone.phase === "running")),
        Stream.runHead,
      );
      // New projects there go elsewhere now: the move, asking after its clone, fails.
      yield* b.updateSettings({ addProjectBaseDirectory: path.join(forge.root, "elsewhere") });
      expect((yield* Fiber.join(moving)).message).toContain("Review the move again");

      // The box lets go of the clone no one needs now, and of everything it made for it.
      yield* b.clones.stream.pipe(
        Stream.filter((clones) => clones.length === 0),
        Stream.runHead,
      );
      expect((yield* b.projects.snapshot).projects).toEqual([]);
      expect(yield* fileSystem.exists(forge.baseDirectory)).toBe(false);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a project a restart left without its clone there is no project to move into", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      // A move's clone there was cut short: its project at the empty folder, its record, and
      // git's half-written staging folder beside the folder.
      yield* fileSystem.makeDirectory(forge.destination, { recursive: true });
      const staging = path.join(forge.baseDirectory, ".t3-clone-cutshort");
      const partial = path.join(staging, "handoff-app");
      yield* fileSystem.makeDirectory(partial, { recursive: true });
      yield* git(partial, ["init", "--quiet"]);
      yield* git(partial, ["remote", "add", "origin", forge.remoteUrl]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, [
        projectAt("project-cut-short", forge.destination),
      ]);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      yield* fileSystem.makeDirectory(path.join(b.stateDir, "handoff-clones"), {
        recursive: true,
      });
      yield* fileSystem.writeFileString(
        path.join(b.stateDir, "handoff-clones", "project-cut-short.json"),
        JSON.stringify({
          projectId: "project-cut-short",
          handoffId: "earlier",
          remoteUrl: forge.remoteUrl,
          repositoryRoot: forge.destination,
          workspaceRoot: forge.destination,
          stagingPath: staging,
        }),
      );
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        expect.objectContaining({ projectId: null, canProvisionProject: true }),
      ]);
      expect(
        yield* a.handoff.previewProvision({ threadId, environmentId: box.environmentId }),
      ).toMatchObject({ action: "clone", projectId: null, workspaceRoot: forge.destination });
      // Previewing changes nothing: the staging folder waits for the move that clones.
      expect(yield* fileSystem.exists(partial)).toBe(true);
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("a project there on another port of the repository's host is not the thread's", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const forge = yield* makeForge;
      yield* git(forge.laptopRepo, [
        "remote",
        "set-url",
        "origin",
        "ssh://git@forge.test:1443/acme/handoff-app.git",
      ]);
      const other = path.join(forge.root, "box-8443", "handoff-app");
      yield* git(forge.root, ["clone", "--quiet", forge.origin, other]);
      yield* git(other, [
        "remote",
        "set-url",
        "origin",
        "ssh://git@forge.test:8443/acme/handoff-app.git",
      ]);
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(forge.root, path.join(forge.root, "box-state"), turns, [
        projectAt("project:8443", other),
      ]);
      yield* b.updateSettings({ addProjectBaseDirectory: forge.baseDirectory });
      const a = yield* makeLaptop(forge.laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, forge.laptopRepo);
      expect((yield* a.handoff.options(threadId)).options).toEqual([
        expect.objectContaining({ projectId: null, canProvisionProject: true }),
      ]);
      expect(
        yield* a.handoff.previewProvision({ threadId, environmentId: box.environmentId }),
      ).toMatchObject({ action: "clone", projectId: null, workspaceRoot: forge.destination });
    }),
  ).pipe(Effect.provide(layerTestHost)),
);

it.live("moves a thread whose title is longer than the import accepts", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const { root, laptopRepo, boxRepo } = yield* makeRepos;
      const turns = yield* Ref.make<ReadonlyArray<CapturedTurn>>([]);
      const b = yield* serveBox(boxRepo, path.join(root, "box-state"), turns);
      const a = yield* makeLaptop(laptopRepo, turns);
      yield* linkTo(a.links, b, "full-access");
      yield* seedThread(a, laptopRepo);
      yield* a.orchestrator.dispatch({
        type: "thread.metadata.update",
        commandId: CommandId.make("command:rename:long-title"),
        threadId,
        // The flag straddles the limit.
        title: `${"a".repeat(509)} 🇺🇸 tail`,
      });

      const moved = yield* a.handoff.start({ threadId, environmentId: box.environmentId });
      expect(moved.state).toBe("departed");
      if (moved.state !== "departed") return;
      const there = yield* idle(b.orchestrator, moved.threadId);
      expect(there.thread.title).toBe("a".repeat(509));
    }),
  ).pipe(Effect.provide(layerTestHost)),
);
