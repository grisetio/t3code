import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ContextTransferId,
  EnvironmentId,
  EventId,
  ProjectId,
  ProviderThreadId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  OrchestratorMcpFailure,
  type OrchestratorMcpThreadWaitResult,
} from "@t3tools/contracts/orchestratorMcp";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import * as McpToolkitSupport from "../../testkit/McpToolkitSupport.ts";
import {
  makeProviderThread,
  makeRun,
  providerThreadUpdatedEvent,
  runEvent,
} from "../../testkit/PersistenceFixtures.ts";
import * as ArbiterAdmission from "../arbiter/ArbiterAdmissionService.ts";
import { CodexProviderCapabilities } from "../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as PeerForwarding from "../peer/PeerForwarding.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as LaunchNotices from "./LaunchNotices.ts";
import { idleThreadProjection, liveThreadShell } from "./McpToolAccess.testkit.ts";

const callerId = ThreadId.make("thread:caller");
const threadId = ThreadId.make("thread:launched");
const runId = RunId.make("run:launched");
const instanceId = ProviderInstanceId.make("codex");

const layerTest = McpToolkitSupport.makeMcpTestBaseLayer({
  name: "launch-notices",
  adapterRegistry: ProviderAdapterRegistry.layerSingle(
    McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver: ProviderDriverKind.make("codex"),
      model: "gpt-5",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    }),
  ),
});

/** Its own database: the base layer's service would follow, and drop, a notice it finds. */
const noticesDatabase = Layer.build(
  SqlitePersistence.layerMemory.pipe(Layer.provide(NodeServices.layer), Layer.fresh),
);

const threadCreated = (id: ThreadId) =>
  ({
    id: EventId.make(`seed:${id}`),
    type: "thread.created",
    threadId: id,
    occurredAt: DateTime.makeUnsafe(0),
    payload: idleThreadProjection(liveThreadShell(id)).thread,
  }) as const;

/** The notices in the caller, once its first run is recorded. */
const noticesOnceDelivered = Effect.gen(function* () {
  yield* (yield* EventSink.EventSinkV2).stream({ afterSequence: 0 }).pipe(
    Stream.filter(({ event }) => event.type === "run.created" && event.threadId === callerId),
    Stream.runHead,
  );
  const threads = yield* ThreadManagement.ThreadManagementService;
  const { messages } = yield* threads.getThreadRecords(callerId, ["messages"]);
  return messages.map(({ text }) => text);
});

it.effect(
  "a restart delivers a linked launch's notice after failed reads and an unreachable environment",
  () =>
    Effect.gen(function* () {
      const database = yield* noticesDatabase;
      const noticesSql = Context.get(database, SqlClient.SqlClient);
      const threadsSql = yield* SqlClient.SqlClient;
      const pendingReadFailed = yield* Deferred.make<void>();
      const dispatchFailed = yield* Deferred.make<void>();
      /** The service as one server run has it, with what the linked machine answers to a wait. */
      const server = (
        answer: Effect.Effect<OrchestratorMcpThreadWaitResult, OrchestratorMcpFailure>,
      ) =>
        LaunchNotices.layer.pipe(
          Layer.provide(
            Layer.effect(
              PeerForwarding.PeerForwarding,
              Effect.map(PeerForwarding.PeerForwarding, (real) =>
                PeerForwarding.PeerForwarding.of({ ...real, waitForThread: () => answer }),
              ),
            ),
          ),
          // Each hidden table comes back after the first failure it causes.
          Layer.provide(
            Layer.effect(
              ThreadManagement.ThreadManagementService,
              Effect.map(ThreadManagement.ThreadManagementService, (real) =>
                ThreadManagement.ThreadManagementService.of({
                  ...real,
                  dispatch: (command) =>
                    real.dispatch(command).pipe(
                      Effect.tapError(() =>
                        threadsSql`
                          ALTER TABLE hidden_transfers
                          RENAME TO orchestration_v2_projection_context_transfers
                        `.pipe(
                          Effect.andThen(Deferred.succeed(dispatchFailed, undefined)),
                          Effect.orDie,
                        ),
                      ),
                    ),
                }),
              ),
            ),
          ),
          Layer.provide(
            Layer.succeed(
              SqlClient.SqlClient,
              new Proxy(noticesSql, {
                apply: (target, thisArg, args) =>
                  Reflect.apply(target, thisArg, args).pipe(
                    Effect.tapError(() =>
                      noticesSql`ALTER TABLE hidden_notices RENAME TO launch_notices`.pipe(
                        Effect.andThen(Deferred.succeed(pendingReadFailed, undefined)),
                      ),
                    ),
                  ),
              }),
            ),
          ),
          Layer.fresh,
        );
      const eventSink = yield* EventSink.EventSinkV2;
      yield* eventSink.write({ events: [threadCreated(callerId)] });

      const waiting = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        yield* (yield* LaunchNotices.LaunchNotices).watch({
          callerId,
          environmentId: EnvironmentId.make("env-linked"),
          threadId,
          projectId: ProjectId.make("project:linked"),
          runId,
          link: null,
        });
        yield* Deferred.await(waiting);
      }).pipe(
        Effect.provide(
          server(Deferred.succeed(waiting, undefined).pipe(Effect.andThen(Effect.never))),
        ),
      );

      yield* noticesSql`ALTER TABLE launch_notices RENAME TO hidden_notices`;
      yield* threadsSql`
        ALTER TABLE orchestration_v2_projection_context_transfers RENAME TO hidden_transfers
      `;
      const refused = yield* Deferred.make<void>();
      yield* Effect.gen(function* () {
        for (const failed of [pendingReadFailed, refused, dispatchFailed]) {
          yield* Deferred.await(failed);
          yield* TestClock.adjust("2 seconds");
        }
        expect(yield* noticesOnceDelivered).toEqual([expect.stringContaining("ended: completed")]);
      }).pipe(
        Effect.provide(
          server(
            Effect.gen(function* () {
              if (yield* Deferred.succeed(refused, undefined))
                return yield* new OrchestratorMcpFailure({
                  code: "orchestration_error",
                  message: "The linked environment did not answer.",
                });
              return { threadId, runId, status: "completed", timedOut: false } as const;
            }),
          ),
        ),
      );
    }).pipe(Effect.provide(layerTest)),
);

it.effect("a notice refused by a drain stays stored and arrives once the host reopens", () =>
  Effect.gen(function* () {
    const database = yield* noticesDatabase;
    const arbiter = yield* ArbiterAdmission.ArbiterAdmissionService;
    const side = ThreadId.make("thread:side");
    const sideRunId = RunId.make("run:side");
    const sideProviderThreadId = ProviderThreadId.make("provider-thread:side");
    const at = DateTime.makeUnsafe(0);
    yield* (yield* EventSink.EventSinkV2).write({
      events: [
        threadCreated(callerId),
        threadCreated(side),
        runEvent(
          "seed:side-run",
          "run.created",
          makeRun(side, sideRunId, at, {
            status: "completed",
            completedAt: at,
            providerThreadId: sideProviderThreadId,
          }),
        ),
        providerThreadUpdatedEvent(
          "seed:side-provider-thread",
          makeProviderThread(side, sideProviderThreadId, at),
        ),
        {
          // A message that would read a merge cannot wait in the queue, so a drain refuses it.
          id: EventId.make("seed:merge"),
          type: "context-transfer.created",
          threadId: callerId,
          occurredAt: at,
          payload: {
            id: ContextTransferId.make("transfer:side"),
            type: "merge_back",
            sourceThreadId: side,
            targetThreadId: callerId,
            sourcePoint: { threadId: side, runId: sideRunId },
            basePoint: null,
            sourceProviderInstanceId: instanceId,
            targetProviderInstanceId: instanceId,
            targetRunId: null,
            status: "pending",
            resolution: null,
            createdBy: "user",
            error: null,
            createdAt: at,
            updatedAt: at,
            consumedAt: null,
          },
        },
      ],
    });
    const refused = yield* Deferred.make<string>();
    const layerNotices = LaunchNotices.layer.pipe(
      Layer.provide(
        Layer.effect(
          PeerForwarding.PeerForwarding,
          Effect.map(PeerForwarding.PeerForwarding, (real) =>
            PeerForwarding.PeerForwarding.of({
              ...real,
              waitForThread: () =>
                Effect.succeed({ threadId, runId, status: "completed", timedOut: false }),
            }),
          ),
        ),
      ),
      Layer.provide(
        Layer.effect(
          ThreadManagement.ThreadManagementService,
          Effect.map(ThreadManagement.ThreadManagementService, (real) =>
            ThreadManagement.ThreadManagementService.of({
              ...real,
              dispatch: (command) =>
                real
                  .dispatch(command)
                  .pipe(Effect.tapError((error) => Deferred.succeed(refused, error._tag))),
            }),
          ),
        ),
      ),
      Layer.provide(Layer.succeedContext(database)),
      Layer.fresh,
    );
    const stored = Context.get(
      database,
      SqlClient.SqlClient,
    )`SELECT notice_key FROM launch_notices`;

    yield* arbiter.close(1);
    yield* Effect.gen(function* () {
      yield* (yield* LaunchNotices.LaunchNotices).watch({
        callerId,
        environmentId: EnvironmentId.make("env-linked"),
        threadId,
        projectId: ProjectId.make("project:linked"),
        runId,
        link: null,
      });
      expect(yield* Deferred.await(refused)).toBe("EnvironmentDrainingError");
      // Refused again on each retry while the drain lasts.
      yield* TestClock.adjust("2 minutes");
      expect(yield* stored).toHaveLength(1);

      yield* arbiter.open(2);
      yield* TestClock.adjust("5 minutes");
      expect(yield* noticesOnceDelivered).toEqual([expect.stringContaining("ended: completed")]);
    }).pipe(Effect.provide(layerNotices));
  }).pipe(
    Effect.provide(
      ArbiterAdmission.layer.pipe(
        Layer.provide(FetchHttpClient.layer),
        Layer.provideMerge(layerTest),
      ),
    ),
  ),
);
