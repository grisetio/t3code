import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  type ArbiterGenerationConflictError,
  EnvironmentHttpApi,
} from "@t3tools/contracts/environmentHttp";
import {
  CommandId,
  EnvironmentId,
  EventId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2AppThread,
  OrchestrationV2DomainEvent,
  OrchestrationV2ProviderThread,
  OrchestrationV2Run,
  OrchestrationV2Subagent,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { runMigrateDevDb } from "../../scripts/migrate-dev-db.ts";
import * as ProviderReplayHarness from "../../testkit/ProviderReplayHarness.ts";
import * as ServerConfig from "../config.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EffectOutbox from "../orchestration-v2/EffectOutbox.ts";
import * as EffectWorker from "../orchestration-v2/EffectWorker.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as EventStore from "../orchestration-v2/EventStore.ts";
import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectionStore from "../orchestration-v2/ProjectionStore.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRuntimeRecovery from "../orchestration-v2/ProviderRuntimeRecoveryService.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ArbiterAdmission from "./ArbiterAdmissionService.ts";
import * as ArbiterHttp from "./http.ts";

const instanceId = ProviderInstanceId.make("codex");
const driver = ProviderDriverKind.make("codex");
const projectId = ProjectId.make("project:arbiter");
const modelSelection = { instanceId, model: "gpt-5" };
const start = DateTime.makeUnsafe("2026-12-01T10:00:00.000Z");

const layerNoHttp = Layer.succeed(
  HttpClient.HttpClient,
  HttpClient.make(() => Effect.die("no status poll expected")),
);
const layerSink = EventSink.layer.pipe(
  Layer.provideMerge(
    Layer.merge(
      EventStore.layer,
      ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    ),
  ),
);
const layerFenceOn = <E, R>(database: Layer.Layer<SqlClient.SqlClient, E, R>) =>
  Layer.merge(ArbiterAdmission.layer.pipe(Layer.provide(layerNoHttp)), layerSink).pipe(
    Layer.provideMerge(database),
  );
const layerFence = layerFenceOn(SqlitePersistence.layerMemory);

const thread = (id: string): OrchestrationV2AppThread => {
  const threadId = ThreadId.make(id);
  return {
    id: threadId,
    projectId,
    title: id,
    createdBy: "user",
    creationSource: "web",
    providerInstanceId: instanceId,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    activeProviderThreadId: null,
    lineage: { rootThreadId: threadId, parentThreadId: null, relationshipToParent: null },
    forkedFrom: null,
    createdAt: start,
    updatedAt: start,
    archivedAt: null,
    deletedAt: null,
    settledOverride: null,
    settledAt: null,
    snoozedUntil: null,
    snoozedAt: null,
    lastVisitedAt: null,
  };
};

const run = (id: string, status: OrchestrationV2Run["status"]): OrchestrationV2Run => ({
  id: RunId.make(`run:${id}`),
  threadId: ThreadId.make(`thread:${id}`),
  ordinal: 1,
  providerInstanceId: instanceId,
  modelSelection,
  providerThreadId: null,
  userMessageId: MessageId.make(`message:${id}`),
  rootNodeId: null,
  activeAttemptId: null,
  status,
  queuePosition: status === "queued" ? 1 : null,
  requestedAt: start,
  startedAt: null,
  completedAt: null,
  checkpointId: null,
  contextHandoffId: null,
});

let eventCount = 0;
const event = <Type extends OrchestrationV2DomainEvent["type"]>(
  type: Type,
  payload: Extract<OrchestrationV2DomainEvent, { readonly type: Type }>["payload"] & {
    readonly threadId?: ThreadId;
    readonly appThreadId?: ThreadId | null;
    readonly id: string;
  },
) =>
  ({
    id: EventId.make(`event:arbiter:${++eventCount}`),
    type,
    threadId: payload.threadId ?? payload.appThreadId ?? payload.id,
    occurredAt: start,
    payload,
  }) as unknown as OrchestrationV2DomainEvent;

const write = Effect.fn(function* (...events: ReadonlyArray<OrchestrationV2DomainEvent>) {
  const sink = yield* EventSink.EventSinkV2;
  return yield* sink.write({ events });
});

const runStatuses = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const rows = yield* sql<{ readonly run_id: string; readonly status: string }>`
    SELECT run_id, status FROM orchestration_v2_projection_runs
  `;
  return new Map(rows.map((row) => [row.run_id, row.status]));
});

const activeTurns = ArbiterAdmission.ArbiterAdmissionService.use((arbiter) =>
  Effect.map(arbiter.turns, (snapshot) => snapshot.active_turns),
);

const temporaryDatabase = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const directory = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-arbiter-" });
  return SqlitePersistence.layerFromPath(path.join(directory, "statev2.sqlite"));
});

const conflictOf = (error: ArbiterGenerationConflictError | { readonly _tag: string }) => {
  assert.equal(error._tag, "ArbiterGenerationConflictError");
  const { requested, requestedGeneration, currentState, currentGeneration } =
    error as ArbiterGenerationConflictError;
  return [requested, requestedGeneration, currentState, currentGeneration];
};

it.effect("moves the fence only forward, and acknowledges a repeat of the current state", () =>
  Effect.gen(function* () {
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    assert.deepEqual(yield* arbiter.current, { state: "open", generation: 0, source: "default" });
    // Open at 0 already, so the arbiter must close with a higher generation.
    assert.deepEqual(conflictOf(yield* arbiter.close(0).pipe(Effect.flip)), [
      "closed",
      0,
      "open",
      0,
    ]);

    assert.deepEqual(yield* arbiter.close(3), { generation: 3 });
    assert.deepEqual(yield* arbiter.close(3), { generation: 3 });
    assert.deepEqual(yield* arbiter.current, { state: "closed", generation: 3, source: "arbiter" });
    // A late retry of an older open, or an open that reuses the close's generation.
    for (const generation of [2, 3]) {
      assert.deepEqual(conflictOf(yield* arbiter.open(generation).pipe(Effect.flip)), [
        "open",
        generation,
        "closed",
        3,
      ]);
    }
    assert.deepEqual(conflictOf(yield* arbiter.close(2).pipe(Effect.flip)), [
      "closed",
      2,
      "closed",
      3,
    ]);

    assert.deepEqual(yield* arbiter.open(4), { generation: 4 });
    assert.deepEqual(yield* arbiter.open(4), { generation: 4 });
    assert.deepEqual(conflictOf(yield* arbiter.close(4).pipe(Effect.flip)), [
      "closed",
      4,
      "open",
      4,
    ]);
    assert.deepEqual(yield* arbiter.current, { state: "open", generation: 4, source: "arbiter" });
  }).pipe(Effect.provide(layerFence)),
);

it.effect("stays closed at its generation after the server restarts", () =>
  Effect.gen(function* () {
    const database = yield* temporaryDatabase;
    yield* Effect.gen(function* () {
      const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
      yield* write(event("thread.created", thread("thread:kept")));
      yield* write(event("run.created", run("kept", "running")));
      yield* arbiter.close(7);
    }).pipe(Effect.provide(layerFenceOn(database)));

    yield* Effect.gen(function* () {
      const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
      yield* TestClock.setTime(1_766_000_000_000);
      assert.deepEqual(yield* arbiter.current, {
        state: "closed",
        generation: 7,
        source: "arbiter",
      });
      // The arbiter refuses a body with any other field.
      assert.deepEqual(yield* arbiter.turns, {
        active_turns: 1,
        observed_at_unix_ms: 1_766_000_000_000,
        generation: 7,
      });
      assert.deepEqual(yield* arbiter.close(7), { generation: 7 });

      const refused = yield* write(event("run.created", run("late", "starting"))).pipe(Effect.flip);
      assert.equal(refused._tag, "EnvironmentDrainingError");
    }).pipe(Effect.provide(layerFenceOn(database)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect(
  "a dev copy taken during a drain opens at generation 0, and leaves its source closed",
  () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-arbiter-home-" });
      const copy = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-arbiter-copy-" });
      const source = path.join(home, "userdata", "statev2.sqlite");
      yield* fileSystem.makeDirectory(path.dirname(source));
      const sourceFence = layerFenceOn(SqlitePersistence.layerFromPath(source));
      const current = ArbiterAdmission.ArbiterAdmissionService.use((arbiter) => arbiter.current);
      yield* ArbiterAdmission.ArbiterAdmissionService.use((arbiter) => arbiter.close(5)).pipe(
        Effect.provide(sourceFence),
      );

      const { databasePath } = yield* runMigrateDevDb(
        { baseDir: copy, source, projects: 1, threadsPerProject: 1 },
        { sharedHome: home },
      );
      const copied = yield* current.pipe(
        Effect.provide(layerFenceOn(SqlitePersistence.layerFromPath(databasePath))),
      );
      assert.deepEqual(copied, { state: "open", generation: 0, source: "default" });
      assert.deepEqual(yield* current.pipe(Effect.provide(sourceFence)), {
        state: "closed",
        generation: 5,
        source: "arbiter",
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.merge(NodeServices.layer, NodeCrypto.layerDigest))),
);

it.effect("refuses or counts every run start that races a close", () =>
  Effect.gen(function* () {
    const database = yield* temporaryDatabase;
    yield* Effect.gen(function* () {
      const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
      const created = Array.from({ length: 24 }, (_, index) => `created-${index}`);
      const promoted = Array.from({ length: 24 }, (_, index) => `promoted-${index}`);
      yield* write(
        ...[...created, ...promoted].map((id) => event("thread.created", thread(`thread:${id}`))),
        ...promoted.map((id) => event("run.created", run(id, "queued"))),
      );

      const starts = created.flatMap((id, index) => [
        event("run.created", run(id, "preparing")),
        event("run.updated", run(promoted[index]!, "preparing")),
      ]);
      const closeAndCount = Effect.gen(function* () {
        yield* arbiter.close(1);
        return (yield* arbiter.turns).active_turns;
      });
      const race = <A, E, R>(effects: ReadonlyArray<Effect.Effect<A, E, R>>) =>
        Effect.forkChild(Effect.forEach(effects, Effect.result, { concurrency: "unbounded" }));
      const before = yield* race(starts.slice(0, 24).map((started) => write(started)));
      const closed = yield* Effect.forkChild(closeAndCount);
      const after = yield* race(starts.slice(24).map((started) => write(started)));
      const results = [...(yield* Fiber.join(before)), ...(yield* Fiber.join(after))];
      const countedAtClose = yield* Fiber.join(closed);

      const admitted = results.filter(Result.isSuccess).length;
      assert.isAbove(admitted, 0);
      assert.isBelow(admitted, starts.length);
      // The arbiter stops the machine once this count reaches zero, so no start may land after it.
      assert.equal(countedAtClose, admitted);
      assert.equal(yield* activeTurns, admitted);

      const statuses = yield* runStatuses;
      for (const [index, result] of results.entries()) {
        const id = index % 2 === 0 ? created[index >> 1]! : promoted[index >> 1]!;
        const status = statuses.get(`run:${id}`);
        if (Result.isSuccess(result)) {
          assert.equal(status, "preparing");
          continue;
        }
        assert.equal(result.failure._tag, "EnvironmentDrainingError");
        assert.equal(status, index % 2 === 0 ? undefined : "queued");
      }
    }).pipe(Effect.provide(layerFenceOn(database)));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

it.effect("while closed, running turns continue and new work may queue, but nothing starts", () =>
  Effect.gen(function* () {
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    yield* write(
      ...["busy", "waiting", "failed", "queued", "batch"].map((id) =>
        event("thread.created", thread(`thread:${id}`)),
      ),
      event("run.created", run("busy", "preparing")),
      event("run.created", run("failed", "failed")),
    );
    yield* arbiter.close(1);

    for (const status of ["starting", "running", "waiting", "running"] as const) {
      yield* write(event("run.updated", run("busy", status)));
    }
    // One batch that ends a running turn and starts it again.
    const restarted = yield* write(
      event("run.updated", run("busy", "completed")),
      event("run.updated", run("busy", "running")),
    ).pipe(Effect.flip);
    assert.equal(restarted._tag, "EnvironmentDrainingError");
    yield* write(event("run.updated", run("busy", "completed")));
    yield* write(event("run.created", run("queued", "queued")));

    const refusals = [
      [event("run.updated", run("busy", "running"))],
      [event("run.updated", run("failed", "starting"))],
      [event("run.updated", run("queued", "preparing"))],
      [event("run.created", run("waiting", "waiting"))],
      // One batch that queues a run and starts it.
      [event("run.created", run("batch", "queued")), event("run.updated", run("batch", "running"))],
    ];
    for (const events of refusals) {
      const refused = yield* write(...events).pipe(Effect.flip);
      assert.equal(refused._tag, "EnvironmentDrainingError");
      if (refused._tag === "EnvironmentDrainingError") assert.equal(refused.generation, 1);
    }
    assert.deepEqual(Object.fromEntries(yield* runStatuses), {
      "run:busy": "completed",
      "run:failed": "failed",
      "run:queued": "queued",
    });
    assert.equal(yield* activeTurns, 0);

    yield* arbiter.open(2);
    yield* write(event("run.updated", run("queued", "preparing")));
    assert.equal(yield* activeTurns, 1);
  }).pipe(Effect.provide(layerFence)),
);

it.effect("counts active turns and native subagents once each, and no shell task", () =>
  Effect.gen(function* () {
    const threadId = ThreadId.make("thread:background");
    const providerThread: OrchestrationV2ProviderThread = {
      id: ProviderThreadId.make("provider-thread:background"),
      driver,
      providerInstanceId: instanceId,
      providerSessionId: null,
      appThreadId: threadId,
      ownerNodeId: null,
      nativeThreadRef: null,
      nativeConversationHeadRef: null,
      status: "idle",
      firstRunOrdinal: null,
      lastRunOrdinal: null,
      handoffIds: [],
      forkedFrom: null,
      pendingBackgroundTasks: [
        { taskId: "dev-server", kind: "command", description: "vp run dev" },
        { taskId: "watcher", kind: "monitor", description: "tail" },
        { taskId: "review", kind: "subagent", description: "Review the diff" },
      ],
      createdAt: start,
      updatedAt: start,
    };
    const subagent = (
      nativeId: string,
      fields: Partial<OrchestrationV2Subagent> = {},
    ): OrchestrationV2Subagent => ({
      id: NodeId.make(`node:${nativeId}`),
      threadId,
      runId: null,
      parentNodeId: NodeId.make("node:root"),
      origin: "provider_native",
      createdBy: "agent",
      driver,
      providerInstanceId: instanceId,
      providerThreadId: null,
      childThreadId: null,
      nativeTaskRef: { driver, nativeId, strength: "strong" },
      prompt: nativeId,
      title: null,
      model: null,
      status: "running",
      result: null,
      startedAt: start,
      completedAt: null,
      updatedAt: start,
      ...fields,
    });
    yield* write(
      event("thread.created", thread("thread:background")),
      ...["preparing", "starting", "running", "waiting", "queued", "completed", "cancelled"].map(
        (status) => event("run.created", run(status, status as OrchestrationV2Run["status"])),
      ),
      event("provider-thread.updated", providerThread),
      // The same subagent the provider thread lists, then one it does not.
      event("subagent.updated", subagent("review")),
      event("subagent.updated", subagent("search", { status: "waiting" })),
      event("subagent.updated", subagent("finished", { status: "completed" })),
      // This one's own thread has a run, which counts there.
      event("subagent.updated", subagent("delegated", { origin: "app_owned" })),
    );
    assert.equal(yield* activeTurns, 4 + 2);

    yield* write(
      event("provider-thread.updated", {
        ...providerThread,
        pendingBackgroundTasks: providerThread.pendingBackgroundTasks!.slice(0, 2),
      }),
      event("subagent.updated", subagent("review", { status: "completed" })),
      event("subagent.updated", subagent("search", { status: "completed" })),
      ...["preparing", "starting", "running", "waiting"].map((id) =>
        event("run.updated", run(id, "completed")),
      ),
    );
    assert.equal(yield* activeTurns, 0);
  }).pipe(Effect.provide(layerFence)),
);

it.effect("reopens by hand only when the person gives the arbiter up", () =>
  Effect.gen(function* () {
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    yield* arbiter.close(5);
    const refused = yield* arbiter
      .forceReopenBreakGlass({ confirmRelinquishArbiter: false })
      .pipe(Effect.flip);
    assert.equal(refused._tag, "ArbiterRelinquishUnconfirmedError");
    assert.equal((yield* arbiter.current).state, "closed");

    assert.deepEqual(yield* arbiter.forceReopenBreakGlass({ confirmRelinquishArbiter: true }), {
      generation: 6,
    });
    assert.deepEqual(yield* arbiter.current, {
      state: "open",
      generation: 6,
      source: "manual_break_glass",
    });
    // The close this overrode cannot come back, but the arbiter's next one still wins.
    yield* arbiter.close(5).pipe(Effect.flip);
    assert.deepEqual(yield* arbiter.close(7), { generation: 7 });
  }).pipe(Effect.provide(layerFence)),
);

it.effect("lets a polled status add a drain but never lift a closed fence", () => {
  const statusUrl = "http://127.0.0.1:7777/v1/status";
  const serving = {
    state: "serving",
    generation: 9,
    draining: false,
    accepting_turns: true,
    host: "wsl",
  };
  let answer: () => Response | undefined = () => Response.json(serving);
  const layerStatus = Layer.succeed(
    HttpClient.HttpClient,
    HttpClient.make((request) => {
      assert.equal(request.url, statusUrl);
      const response = answer();
      return response === undefined
        ? Effect.never
        : Effect.succeed(HttpClientResponse.fromWeb(request, response));
    }),
  );
  return Effect.gen(function* () {
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const admission = arbiter.effectiveAdmission({ statusUrl });
    assert.deepEqual(yield* arbiter.readPolledArbiterStatus(statusUrl), {
      state: "serving",
      draining: false,
      acceptingTurns: true,
      generation: 9,
    });
    assert.deepEqual(yield* admission, { acceptingTurns: true, draining: false, generation: 0 });

    const draining = { acceptingTurns: false, draining: true, generation: 0 };
    answer = () => Response.json({ ...serving, draining: true });
    assert.deepEqual(yield* admission, draining);
    answer = () => Response.json({ ...serving, accepting_turns: false });
    assert.deepEqual(yield* admission, draining);
    // Neither the poll's word nor its generation reaches the fence.
    assert.deepEqual(yield* arbiter.current, { state: "open", generation: 0, source: "default" });

    yield* arbiter.close(1);
    answer = () => Response.json(serving);
    assert.deepEqual(yield* admission, { ...draining, generation: 1 });
    assert.equal((yield* arbiter.current).state, "closed");
    yield* arbiter.open(2);

    // Without an answer the persisted fence decides alone.
    const unanswered = { acceptingTurns: true, draining: false, generation: 2 };
    for (const broken of [
      () => new Response("gone", { status: 503 }),
      () => new Response("not json"),
      () => Response.json({ draining: true }),
    ]) {
      answer = broken;
      assert.isNull(yield* arbiter.readPolledArbiterStatus(statusUrl));
      assert.deepEqual(yield* admission, unanswered);
    }
    answer = () => undefined;
    const hanging = yield* Effect.forkChild(admission);
    yield* TestClock.adjust(Duration.seconds(2));
    assert.deepEqual(yield* Fiber.join(hanging), unanswered);

    // Clients hear a drain that only the poll reports, on its next tick, and hear it once.
    answer = () => Response.json(serving);
    const told = yield* Queue.unbounded<unknown>();
    const listening = yield* arbiter.streamAdmission({ statusUrl }).pipe(
      Stream.runForEach((state) => Queue.offer(told, state)),
      Effect.forkChild,
    );
    assert.deepEqual(yield* Queue.take(told), unanswered);
    answer = () => Response.json({ ...serving, draining: true });
    yield* TestClock.adjust(Duration.seconds(15));
    assert.deepEqual(yield* Queue.take(told), { ...draining, generation: 2 });
    yield* TestClock.adjust(Duration.seconds(15));
    yield* arbiter.close(3);
    assert.deepEqual(yield* Queue.take(told), { ...draining, generation: 3 });
    yield* Fiber.interrupt(listening);
  }).pipe(
    Effect.provide(
      ArbiterAdmission.layer.pipe(
        Layer.provide(Layer.merge(layerStatus, SqlitePersistence.layerMemory)),
      ),
    ),
  );
});

it.effect("accepts only the configured arbiter token, and no token that is too short", () =>
  Effect.gen(function* () {
    const token = "arbiter-token-with-at-least-32-characters";
    const verify = (authorization: string | undefined, expected = token) =>
      ArbiterAdmission.verifyArbiterBearerToken(authorization, Redacted.make(expected));
    assert.isTrue(yield* verify(`Bearer ${token}`));
    assert.isTrue(yield* verify(`bearer ${token}`));
    for (const refused of [
      undefined,
      "",
      "Bearer ",
      token,
      `Basic ${token}`,
      `Bearer ${token}x`,
      `Bearer ${token.slice(1)}`,
      `Bearer ${token} extra`,
    ]) {
      assert.isFalse(yield* verify(refused), String(refused));
    }
    assert.isFalse(yield* verify("Bearer short", "short"));
    assert.isFalse(yield* verify("Bearer ", ""));
  }).pipe(Effect.provide(NodeCrypto.layerDigest)),
);

class ArbiterApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.arbiter) {}

it.effect("answers only the arbiter's token over HTTP, with exactly the keys it reads", () =>
  Effect.gen(function* () {
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const sql = yield* SqlClient.SqlClient;
    const token = "arbiter-token-with-at-least-32-characters";
    /** The routes as this environment serves them, on a socket of their own. */
    const serve = Effect.fnUntraced(function* (configured: string | undefined) {
      const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
      yield* HttpRouter.serve(
        HttpApiBuilder.layer(ArbiterApi).pipe(
          Layer.provide(ArbiterHttp.layer),
          Layer.provide(
            Layer.effect(
              ServerConfig.ServerConfig,
              Effect.map(ServerConfig.ServerConfig, (config) => ({
                ...config,
                arbiterToken: configured === undefined ? undefined : Redacted.make(configured),
              })),
            ).pipe(Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-arbiter-" }))),
          ),
        ),
        { disableListenLog: true, disableLogger: true },
      ).pipe(Layer.provide(Layer.succeedContext(server)), Layer.build);
      return Effect.fnUntraced(function* (
        path: "admission/close" | "admission/open" | "turns",
        generation?: number,
        authorization?: string,
      ) {
        const request =
          path === "turns"
            ? HttpClientRequest.get(`/api/arbiter/${path}`)
            : HttpClientRequest.post(`/api/arbiter/${path}`).pipe(
                HttpClientRequest.bodyJsonUnsafe({ generation }),
              );
        const response = yield* HttpClient.execute(
          authorization === undefined
            ? request
            : HttpClientRequest.setHeader(request, "authorization", authorization),
        ).pipe(Effect.provideContext(server));
        return { status: response.status, body: yield* response.json };
      });
    });

    const call = yield* serve(token);
    const signedIn = `Bearer ${token}`;
    // Every caller here is on loopback, which earns nothing.
    for (const [refusing, authorization] of [
      [call, undefined],
      [call, `Bearer ${token}x`],
      [yield* serve(undefined), signedIn],
      [yield* serve("too-short"), "Bearer too-short"],
    ] as const) {
      for (const path of ["admission/close", "admission/open", "turns"] as const) {
        assert.equal((yield* refusing(path, 1, authorization)).status, 401);
      }
    }
    assert.deepEqual(yield* arbiter.current, { state: "open", generation: 0, source: "default" });

    assert.deepEqual(yield* call("admission/close", 5, signedIn), {
      status: 200,
      body: { generation: 5 },
    });
    assert.equal((yield* arbiter.current).state, "closed");
    yield* TestClock.setTime(start.epochMilliseconds);
    assert.deepEqual(yield* call("turns", undefined, signedIn), {
      status: 200,
      body: { active_turns: 0, observed_at_unix_ms: start.epochMilliseconds, generation: 5 },
    });
    assert.deepEqual(yield* call("admission/open", 6, signedIn), {
      status: 200,
      body: { generation: 6 },
    });
    const stale = yield* call("admission/close", 5, signedIn);
    assert.equal(stale.status, 409);
    assert.propertyVal(stale.body, "currentGeneration", 6);
    assert.equal((yield* arbiter.current).state, "open");

    yield* sql`DROP TABLE arbiter_admission_state`;
    for (const path of ["admission/close", "admission/open", "turns"] as const) {
      assert.equal((yield* call(path, 9, signedIn)).status, 500);
    }
  }).pipe(
    Effect.scoped,
    Effect.provide(Layer.mergeAll(layerFence, NodeServices.layer, NodeCrypto.layer)),
  ),
);

it.effect("reconciles at startup and after every open, and survives a failed attempt", () =>
  Effect.gen(function* () {
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const reconciled = yield* Queue.unbounded<number>();
    let attempts = 0;
    yield* arbiter.reconcileOnOpen(
      Effect.suspend(() => {
        attempts += 1;
        Queue.offerUnsafe(reconciled, attempts);
        return attempts === 2 ? Effect.fail("database is locked") : Effect.void;
      }),
    );
    assert.equal(yield* Queue.take(reconciled), 1);
    yield* arbiter.close(1);
    yield* arbiter.open(2);
    assert.equal(yield* Queue.take(reconciled), 2);
    // The arbiter repeats an open whose acknowledgement it lost.
    yield* arbiter.open(2);
    assert.equal(yield* Queue.take(reconciled), 3);
    yield* arbiter.forceReopenBreakGlass({ confirmRelinquishArbiter: true });
    assert.equal(yield* Queue.take(reconciled), 4);
    // A refused open changed nothing.
    yield* arbiter.open(1).pipe(Effect.flip);
    yield* arbiter.close(9);
    yield* Effect.yieldNow;
    assert.equal(attempts, 4);
  }).pipe(Effect.scoped, Effect.provide(layerFence)),
);

// Runs while a turn is being planned, between the fence check and the commit.
let whilePlanning: Effect.Effect<void> = Effect.void;
const adapter = {
  instanceId,
  driver,
  getCapabilities: () =>
    Effect.suspend(() => whilePlanning).pipe(Effect.as(CodexProviderCapabilities)),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" as const }),
  openSession: () => Effect.die("No provider process needed to plan a turn"),
} as ProviderAdapter.ProviderAdapter["Service"];

/** The production orchestrator over a real database. Runs end when a test says so. */
const layerServer = (() => {
  const database = SqlitePersistence.layerMemory;
  const layerRuntime = ProviderReplayHarness.layerWithRegistry(
    { name: "arbiter-admission" },
    ProviderAdapterRegistry.layerFromAdapters([adapter]),
    { databaseLayer: database, runEffectWorker: false },
  );
  return Layer.mergeAll(
    ArbiterAdmission.layer.pipe(Layer.provide(layerNoHttp)),
    ThreadImportService.layer.pipe(Layer.provide(Layer.merge(layerRuntime, NodeCrypto.layer))),
    ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest)),
    layerRuntime,
  ).pipe(Layer.provideMerge(database));
})();

const createThread = Effect.fn(function* (id: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = ThreadId.make(`thread:${id}`);
  yield* orchestrator.dispatch({
    type: "thread.create",
    commandId: CommandId.make(`create:${id}`),
    threadId,
    projectId,
    title: id,
    modelSelection,
    runtimeMode: "full-access",
    interactionMode: "default",
    branch: null,
    worktreePath: null,
    createdBy: "user",
    creationSource: "web",
  });
  return threadId;
});

const message = (
  threadId: ThreadId,
  id: string,
  type: "start_immediately" | "queue_after_active" | "defer_start",
) => ({
  type: "message.dispatch" as const,
  commandId: CommandId.make(`send:${threadId}:${id}`),
  threadId,
  messageId: MessageId.make(`message:${threadId}:${id}`),
  text: id,
  attachments: [],
  dispatchMode: { type },
  createdBy: "user" as const,
  creationSource: "web" as const,
});

/** What each message's run is doing, in the order they were sent. */
const runsOf = Effect.fn(function* (threadId: ThreadId) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  return runs
    .toSorted((left, right) => left.ordinal - right.ordinal)
    .map((entry) => [
      entry.userMessageId.replace(`message:${threadId}:`, ""),
      entry.status,
      ...(entry.queueHeld === true ? ["held"] : []),
    ]);
});

const endRun = Effect.fn(function* (threadId: ThreadId, id: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const { runs } = yield* orchestrator.getThreadRecords(threadId, ["runs"]);
  const ended = runs.find((entry) => entry.userMessageId === `message:${threadId}:${id}`)!;
  yield* write(event("run.updated", { ...ended, status: "completed", completedAt: start }));
});

/** A busy thread with a second message waiting behind its turn. */
const busyThread = Effect.fn(function* (id: string) {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const threadId = yield* createThread(id);
  yield* orchestrator.dispatch(message(threadId, "first", "start_immediately"));
  yield* orchestrator.dispatch(message(threadId, "second", "queue_after_active"));
  assert.deepEqual(yield* runsOf(threadId), [
    ["first", "starting"],
    ["second", "queued"],
  ]);
  return threadId;
});

it.effect("a start refused by a drain runs when the same command is sent again", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    yield* arbiter.close(1);
    for (const mode of ["start_immediately", "defer_start"] as const) {
      const threadId = yield* createThread(mode);
      const send = message(threadId, "hello", mode);
      for (const _ of ["first try", "retry while still closed"]) {
        const refused = yield* orchestrator.dispatch(send).pipe(Effect.flip);
        assert.equal(refused._tag, "EnvironmentDrainingError");
      }
      assert.deepEqual(yield* runsOf(threadId), []);
    }

    yield* arbiter.open(2);
    for (const mode of ["start_immediately", "defer_start"] as const) {
      const threadId = ThreadId.make(`thread:${mode}`);
      yield* orchestrator.dispatch(message(threadId, "hello", mode));
      const [run] = yield* runsOf(threadId);
      assert.include(["preparing", "starting"], run?.[1]);
    }

    // The fence closes after the plan read it open, so only the commit can refuse.
    const threadId = yield* createThread("closed-while-planning");
    const send = message(threadId, "hello", "start_immediately");
    whilePlanning = arbiter.close(3).pipe(Effect.orDie);
    const refused = yield* orchestrator.dispatch(send).pipe(Effect.flip);
    whilePlanning = Effect.void;
    assert.equal(refused._tag, "EnvironmentDrainingError");
    assert.deepEqual(yield* runsOf(threadId), []);
    yield* arbiter.open(4);
    yield* orchestrator.dispatch(send);
    assert.deepEqual(yield* runsOf(threadId), [["hello", "starting"]]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("queued messages wait out a drain and start on an open, repeated or not", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const resumed = yield* Queue.unbounded<void>();
    yield* arbiter.reconcileOnOpen(
      orchestrator.onAdmissionOpened.pipe(Effect.ensuring(Queue.offer(resumed, undefined))),
    );
    yield* Queue.take(resumed);

    const threadId = yield* busyThread("drained");
    yield* arbiter.close(1);
    yield* endRun(threadId, "first");
    // Both the end of a turn and a resume try to start the next message.
    yield* orchestrator.resumeQueuedRuns;
    yield* orchestrator.onAdmissionOpened;
    assert.deepEqual(yield* runsOf(threadId), [
      ["first", "completed"],
      ["second", "queued"],
    ]);
    assert.equal(yield* activeTurns, 0);

    yield* arbiter.open(2);
    yield* Queue.take(resumed);
    assert.deepEqual(yield* runsOf(threadId), [
      ["first", "completed"],
      ["second", "starting"],
    ]);

    // An idle thread's message queues instead of failing, and another joins behind it.
    const idleId = yield* createThread("idle");
    yield* arbiter.close(3);
    yield* orchestrator.dispatch(message(idleId, "one", "queue_after_active"));
    yield* orchestrator.dispatch(message(idleId, "two", "queue_after_active"));
    assert.deepEqual(yield* runsOf(idleId), [
      ["one", "queued"],
      ["two", "queued"],
    ]);
    // The server stopped after this open committed and before anything resumed.
    const sql = yield* SqlClient.SqlClient;
    yield* sql`UPDATE arbiter_admission_state SET state = 'open', generation = 4`;
    yield* arbiter.open(4);
    yield* Queue.take(resumed);
    assert.deepEqual(yield* runsOf(idleId), [
      ["one", "starting"],
      ["two", "queued"],
    ]);
  }).pipe(Effect.scoped, Effect.provide(layerServer)),
);

it.effect("a queued start planned before the close stays queued instead of failing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const threadId = yield* createThread("late-close");
    yield* arbiter.close(1);
    yield* orchestrator.dispatch(message(threadId, "one", "queue_after_active"));

    let closes = 0;
    whilePlanning = Effect.suspend(() => {
      closes += 1;
      return closes === 1 ? arbiter.close(3).pipe(Effect.orDie) : Effect.void;
    });
    yield* arbiter.open(2);
    yield* orchestrator.onAdmissionOpened;
    whilePlanning = Effect.void;
    assert.equal((yield* arbiter.current).generation, 3);
    assert.deepEqual(yield* runsOf(threadId), [["one", "queued"]]);

    // A send that may wait takes the same race by queueing.
    const lateId = yield* createThread("late-close-send");
    yield* arbiter.open(4);
    whilePlanning = arbiter.close(5).pipe(Effect.ignore);
    yield* orchestrator.dispatch(message(lateId, "one", "queue_after_active"));
    whilePlanning = Effect.void;
    assert.deepEqual(yield* runsOf(lateId), [["one", "queued"]]);

    yield* arbiter.open(6);
    yield* orchestrator.onAdmissionOpened;
    assert.deepEqual(yield* runsOf(threadId), [["one", "starting"]]);
    assert.deepEqual(yield* runsOf(lateId), [["one", "starting"]]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a server restarted during a drain still starts its queue, unless it cut a turn", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
    const drainedId = yield* busyThread("restart-drained");
    const cutId = yield* busyThread("restart-cut");
    yield* arbiter.close(1);
    yield* endRun(drainedId, "first");

    yield* recovery.reconcile("shutdown");
    yield* recovery.recover;
    // The cut turn's message never reached the provider, so recovery puts it back in the queue.
    assert.deepEqual(yield* runsOf(drainedId), [
      ["first", "completed"],
      ["second", "queued"],
    ]);
    assert.deepEqual(yield* runsOf(cutId), [
      ["first", "queued", "held"],
      ["second", "queued", "held"],
    ]);

    yield* arbiter.open(2);
    yield* orchestrator.onAdmissionOpened;
    assert.deepEqual(yield* runsOf(drainedId), [
      ["first", "completed"],
      ["second", "starting"],
    ]);
    assert.deepEqual(yield* runsOf(cutId), [
      ["first", "queued", "held"],
      ["second", "queued", "held"],
    ]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect(
  "a crash after open commits and before reconciliation still resumes admission-queued work",
  () =>
    Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
      const recovery = yield* ProviderRuntimeRecovery.ProviderRuntimeRecoveryService;
      const drainedId = yield* busyThread("crash-after-open-drained");
      const heldId = yield* busyThread("crash-after-open-held");
      // Cut heldId before the drain so its queue carries an unrelated hold.
      yield* recovery.reconcile("shutdown");
      yield* recovery.recover;
      assert.deepEqual(yield* runsOf(heldId), [
        ["first", "queued", "held"],
        ["second", "queued", "held"],
      ]);

      const waitingId = yield* createThread("crash-after-open-waiting");
      yield* arbiter.close(1);
      yield* orchestrator.dispatch(message(waitingId, "one", "queue_after_active"));
      assert.deepEqual(yield* runsOf(waitingId), [["one", "queued"]]);

      // Open commits, then the process dies before reconcileOnOpen runs.
      yield* arbiter.open(2);
      const sql = yield* SqlClient.SqlClient;
      assert.equal((yield* ArbiterAdmission.readPersistedAdmission(sql)).pendingReconcile, true);

      // Restart runs runtime recovery first, then admission reconciliation.
      yield* recovery.reconcile("shutdown");
      yield* recovery.recover;
      assert.deepEqual(yield* runsOf(waitingId), [["one", "queued"]]);
      assert.deepEqual(yield* runsOf(heldId), [
        ["first", "queued", "held"],
        ["second", "queued", "held"],
      ]);
      assert.deepEqual(yield* runsOf(drainedId), [
        ["first", "queued", "held"],
        ["second", "queued", "held"],
      ]);

      const reconciled = yield* Queue.unbounded<void>();
      yield* arbiter.reconcileOnOpen(
        orchestrator.onAdmissionOpened.pipe(Effect.ensuring(Queue.offer(reconciled, undefined))),
      );
      yield* Queue.take(reconciled);
      assert.deepEqual(yield* runsOf(waitingId), [["one", "starting"]]);
      assert.deepEqual(yield* runsOf(heldId), [
        ["first", "queued", "held"],
        ["second", "queued", "held"],
      ]);
      assert.equal((yield* ArbiterAdmission.readPersistedAdmission(sql)).pendingReconcile, false);
    }).pipe(Effect.scoped, Effect.provide(layerServer)),
);

it.effect("a drain-queued send that races an open promotes itself after committing", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const threadId = yield* createThread("open-before-commit");
    yield* arbiter.close(1);
    let opened = false;
    whilePlanning = Effect.suspend(() => {
      if (opened) return Effect.void;
      opened = true;
      return arbiter.open(2).pipe(Effect.andThen(orchestrator.onAdmissionOpened), Effect.orDie);
    });
    yield* orchestrator.dispatch(message(threadId, "one", "queue_after_active"));
    whilePlanning = Effect.void;
    assert.deepEqual(yield* runsOf(threadId), [["one", "starting"]]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect("a thread moved here during a drain keeps its continuation until admission opens", () =>
  Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const imports = yield* ThreadImportService.ThreadImportService;
    yield* arbiter.close(1);
    const request = {
      source: {
        environmentId: EnvironmentId.make("environment:laptop"),
        threadId: ThreadId.make("thread:on-the-laptop"),
        handoffId: "handoff-1",
      },
      projectId,
      title: "Flaky login test",
      modelSelection,
      runtimeMode: "full-access" as const,
      interactionMode: "default" as const,
      linkOrigin: undefined,
      messages: [
        { role: "user" as const, text: "Fix it.", createdAt: "2026-12-01T09:00:00.000Z" },
        { role: "assistant" as const, text: "On it.", createdAt: "2026-12-01T09:01:00.000Z" },
      ],
      continuationPrompt: "Carry on.",
    };
    const imported = yield* imports.importThread(request);
    const continuation = () =>
      orchestrator
        .getThreadRecords(imported.threadId, ["runs"])
        .pipe(Effect.map(({ runs }) => runs.map((entry) => [entry.id, entry.status])));
    assert.isNotNull(imported.runId);
    assert.deepEqual(yield* continuation(), [[imported.runId, "queued"]]);
    // The other machine retries a handoff whose answer it lost.
    assert.deepEqual(yield* imports.importThread(request), { ...imported, created: false });

    yield* arbiter.open(2);
    yield* orchestrator.onAdmissionOpened;
    assert.deepEqual(yield* continuation(), [[imported.runId, "starting"]]);
  }).pipe(Effect.provide(layerServer)),
);

it.effect(
  "a restart continuation spends no attempt while closed and is never failed by one",
  () => {
    const executed: Array<string> = [];
    let refuse = false;
    const layerWorker = EffectWorker.layer.pipe(
      Layer.provide(
        Layer.succeed(
          EffectWorker.OrchestrationEffectExecutorV2,
          EffectWorker.OrchestrationEffectExecutorV2.of({
            execute: (effect) =>
              Effect.suspend(() => {
                executed.push(effect.id);
                return refuse
                  ? Effect.fail(
                      new EffectWorker.OrchestrationEffectExecutionError({
                        effectId: effect.id,
                        effectType: effect.request.type,
                        cause: new EventSink.EnvironmentDrainingError({ generation: 3 }),
                      }),
                    )
                  : Effect.void;
              }),
          }),
        ),
      ),
    );
    const layerTest = Layer.merge(
      layerWorker,
      ArbiterAdmission.layer.pipe(Layer.provide(layerNoHttp)),
    ).pipe(
      Layer.provideMerge(EffectOutbox.layer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
    );
    return Effect.gen(function* () {
      const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
      const outbox = yield* EffectOutbox.EffectOutboxV2;
      const worker = yield* EffectWorker.OrchestrationEffectWorkerV2;
      const enqueue = (id: string, request: EffectOutbox.OrchestrationEffectRequestV2) =>
        outbox.enqueue([
          {
            id,
            commandId: CommandId.make(`command:${id}`),
            threadId: ThreadId.make(`thread:${id}`),
            request,
          },
        ]);
      const stored = (id: string) =>
        outbox.get(id).pipe(
          Effect.map(Option.getOrThrow),
          Effect.map(({ status, attemptCount }) => [status, attemptCount]),
        );
      yield* enqueue("resume", {
        type: "provider-runtime.continue",
        sourceRunId: RunId.make("run:cut"),
      });
      yield* enqueue("cleanup", { type: "terminal.cleanup" });
      yield* arbiter.close(1);
      assert.equal(yield* worker.drain(), 1);
      assert.deepEqual(executed, ["cleanup"]);
      assert.deepEqual(yield* stored("resume"), ["pending", 0]);
      // The row stays due, and a worker told so would claim in a loop.
      const next = Option.getOrThrow(yield* worker.nextClaimableAt());
      assert.isTrue(DateTime.isGreaterThan(next, yield* DateTime.now));

      // Admission closes again right after each claim, more often than a failing effect may retry.
      yield* arbiter.open(2);
      refuse = true;
      for (let attempt = 1; attempt <= 6; attempt += 1) {
        assert.isTrue(yield* worker.runOnce());
        assert.deepEqual(yield* stored("resume"), ["pending", attempt]);
        yield* TestClock.adjust(Duration.minutes(5));
      }

      refuse = false;
      assert.isTrue(yield* worker.runOnce());
      assert.deepEqual(yield* stored("resume"), ["succeeded", 7]);
    }).pipe(Effect.provide(layerTest));
  },
);
