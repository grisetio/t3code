import {
  type ArbiterFenceAck,
  ArbiterGenerationConflictError,
  type ArbiterTurnSnapshot,
} from "@t3tools/contracts/environmentHttp";
import type { ArbiterStatus, PeerLinkAdmissionState } from "@t3tools/contracts/peerLink";
import { NonNegativeInt } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2Run } from "@t3tools/contracts/orchestrationV2";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import { constantTimeEquals } from "../scheduledTasks/webhookVerification.ts";

const STATUS_TIMEOUT = "2 seconds";
/** Nothing announces a drain that only the arbiter's status reports, or its end. */
const STATUS_POLL_INTERVAL = "15 seconds";

export class ArbiterAdmissionStoreError extends Schema.TaggedError<ArbiterAdmissionStoreError>()(
  "ArbiterAdmissionStoreError",
  {
    operation: Schema.Literals(["read", "close", "open", "force-reopen", "count-turns"]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `The admission fence could not finish "${this.operation}" on its database.`;
  }
}

export class ArbiterRelinquishUnconfirmedError extends Schema.TaggedError<ArbiterRelinquishUnconfirmedError>()(
  "ArbiterRelinquishUnconfirmedError",
  {},
) {
  override get message(): string {
    return "Reopening by hand takes admission away from the host arbiter, which may still hold this machine's memory. Confirm that with confirmRelinquishArbiter.";
  }
}

export interface ArbiterAdmissionState {
  readonly state: "open" | "closed";
  readonly generation: number;
  readonly source: string;
}

export interface PersistedArbiterAdmissionState extends ArbiterAdmissionState {
  readonly pendingReconcile: boolean;
}

/** The arbiter's own view, from its `/v1/status`. */
export interface PolledArbiterStatus {
  readonly state: string;
  readonly draining: boolean;
  readonly acceptingTurns: boolean;
  readonly generation: number;
}

/** The runs a drain waits for. The fence refuses a run that enters one of these while closed. */
export const ACTIVE_RUN_STATUSES = [
  "preparing",
  "starting",
  "running",
  "waiting",
] as const satisfies ReadonlyArray<OrchestrationV2Run["status"]>;

/** On the caller's connection, so a write that must obey the fence reads it in its transaction. */
export const readAdmission = (sql: SqlClient.SqlClient) =>
  sql<ArbiterAdmissionState>`
    SELECT state, generation, source FROM arbiter_admission_state WHERE id = 1
  `.pipe(
    Effect.map(
      ([row]): ArbiterAdmissionState => row ?? { state: "open", generation: 0, source: "default" },
    ),
  );

/** Includes the crash-recovery marker for opens that committed before reconciliation finished. */
export const readPersistedAdmission = (sql: SqlClient.SqlClient) =>
  sql<{
    readonly state: "open" | "closed";
    readonly generation: number;
    readonly source: string;
    readonly pending_reconcile: number;
  }>`
    SELECT state, generation, source, pending_reconcile FROM arbiter_admission_state WHERE id = 1
  `.pipe(
    Effect.map(([row]): PersistedArbiterAdmissionState =>
      row === undefined
        ? { state: "open", generation: 0, source: "default", pendingReconcile: false }
        : {
            state: row.state,
            generation: row.generation,
            source: row.source,
            pendingReconcile: row.pending_reconcile === 1,
          },
    ),
  );

/**
 * Checks an `Authorization` header against the arbiter's token. Loopback proves nothing about who
 * is calling, so every arbiter route needs this; a missing or short configured token refuses all.
 */
export const verifyArbiterBearerToken = Effect.fn("ArbiterAdmission.verifyBearerToken")(function* (
  authorization: string | undefined,
  expected: Redacted.Redacted<string>,
) {
  const token = Redacted.value(expected);
  const offered = /^Bearer ([\x21-\x7e]+)$/i.exec(authorization ?? "")?.[1];
  if (offered === undefined || token.length < ServerConfig.MIN_ARBITER_TOKEN_CHARACTERS)
    return false;
  return yield* constantTimeEquals(offered, token);
});

const decodeStatus = HttpClientResponse.schemaBodyJson(
  Schema.Struct({
    state: Schema.String,
    draining: Schema.Boolean,
    accepting_turns: Schema.Boolean,
    generation: NonNegativeInt,
  }),
);

export class ArbiterAdmissionService extends Context.Service<
  ArbiterAdmissionService,
  {
    /** The persisted fence, which is what run starts obey. */
    readonly current: Effect.Effect<ArbiterAdmissionState, ArbiterAdmissionStoreError>;
    /** Refuses new run starts from this commit on, across restarts, until a later `open`. */
    readonly close: (
      generation: number,
    ) => Effect.Effect<
      ArbiterFenceAck,
      ArbiterGenerationConflictError | ArbiterAdmissionStoreError
    >;
    /** Repeating the current generation reconciles again, so a lost acknowledgement is safe to retry. */
    readonly open: (
      generation: number,
    ) => Effect.Effect<
      ArbiterFenceAck,
      ArbiterGenerationConflictError | ArbiterAdmissionStoreError
    >;
    /**
     * Reopens without the arbiter, for a person whose arbiter is gone. Its later close still wins
     * once its generation passes this one. Nothing automatic may call this.
     */
    readonly forceReopenBreakGlass: (input: {
      readonly confirmRelinquishArbiter: boolean;
    }) => Effect.Effect<
      ArbiterFenceAck,
      ArbiterRelinquishUnconfirmedError | ArbiterAdmissionStoreError
    >;
    /** Runs a drain waits for, counted from one database snapshot with the fence's generation. */
    readonly turns: Effect.Effect<ArbiterTurnSnapshot, ArbiterAdmissionStoreError>;
    /** Null when the arbiter does not answer or answers something else. */
    readonly readPolledArbiterStatus: (
      statusUrl: string,
    ) => Effect.Effect<PolledArbiterStatus | null>;
    /**
     * What to tell routers and clients. A polled status can only add a drain: a closed fence
     * reads as draining whatever the arbiter's status says.
     */
    readonly effectiveAdmission: (input?: {
      readonly statusUrl?: string | undefined;
    }) => Effect.Effect<PeerLinkAdmissionState, ArbiterAdmissionStoreError>;
    /** `effectiveAdmission` now and whenever it changes. A failed read is logged and skipped. */
    readonly streamAdmission: (input?: {
      readonly statusUrl?: string | undefined;
    }) => Stream.Stream<PeerLinkAdmissionState>;
    /** The admission, the fence behind it and what a drain waits for, for a person to read. */
    readonly status: (input?: {
      readonly statusUrl?: string | undefined;
    }) => Effect.Effect<ArbiterStatus, ArbiterAdmissionStoreError>;
    /**
     * Runs `reconcile` now, for work an earlier process left waiting, and after every open. Opens
     * that arrive during a run share the next one. `reconcile` must do nothing while closed.
     */
    readonly reconcileOnOpen: <E, R>(
      reconcile: Effect.Effect<void, E, R>,
    ) => Effect.Effect<void, never, R | Scope.Scope>;
  }
>()("t3/arbiter/ArbiterAdmissionService") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const httpClient = yield* HttpClient.HttpClient;
  const moved = yield* PubSub.sliding<ArbiterAdmissionState["state"]>(1);

  const storeError = (operation: ArbiterAdmissionStoreError["operation"]) => (cause: unknown) =>
    new ArbiterAdmissionStoreError({ operation, cause });

  const current = readAdmission(sql).pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(storeError("read")),
    Effect.withSpan("ArbiterAdmissionService.current"),
  );

  // Upserts: a database whose row was removed by hand must still be able to close.
  const store = Effect.fnUntraced(function* (next: PersistedArbiterAdmissionState) {
    const now = yield* Clock.currentTimeMillis;
    const pendingReconcile = next.pendingReconcile ? 1 : 0;
    yield* sql`
      INSERT INTO arbiter_admission_state (
        id,
        generation,
        state,
        source,
        pending_reconcile,
        updated_at_unix_ms
      )
      VALUES (1, ${next.generation}, ${next.state}, ${next.source}, ${pendingReconcile}, ${now})
      ON CONFLICT(id) DO UPDATE SET
        generation = excluded.generation,
        state = excluded.state,
        source = excluded.source,
        pending_reconcile = excluded.pending_reconcile,
        updated_at_unix_ms = excluded.updated_at_unix_ms
    `;
  });

  // The operation that calls this owns the span.
  const move = Effect.fnUntraced(function* (
    requested: ArbiterAdmissionState["state"],
    generation: number,
  ) {
    const operation = requested === "closed" ? "close" : "open";
    const conflict = yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const fence = yield* readPersistedAdmission(sql);
          if (generation > fence.generation) {
            yield* store({
              state: requested,
              generation,
              source: "arbiter",
              pendingReconcile:
                requested === "open" && (fence.state === "closed" || fence.pendingReconcile),
            });
            return undefined;
          }
          return generation === fence.generation && fence.state === requested ? undefined : fence;
        }),
      )
      .pipe(Effect.mapError(storeError(operation)));
    if (conflict !== undefined) {
      return yield* new ArbiterGenerationConflictError({
        requested,
        requestedGeneration: generation,
        currentState: conflict.state,
        currentGeneration: conflict.generation,
      });
    }
    return { generation };
  });

  // An interrupt between a commit and its announcement would leave queued work waiting.
  const announce = <A, E>(state: ArbiterAdmissionState["state"], transition: Effect.Effect<A, E>) =>
    transition.pipe(
      Effect.tap(() => PubSub.publish(moved, state)),
      Effect.uninterruptible,
    );

  const close = Effect.fn("ArbiterAdmissionService.close")((generation: number) =>
    announce("closed", move("closed", generation)),
  );
  const open = Effect.fn("ArbiterAdmissionService.open")((generation: number) =>
    announce("open", move("open", generation)),
  );

  const forceReopenBreakGlass = Effect.fn("ArbiterAdmissionService.forceReopenBreakGlass")(
    function* (input: { readonly confirmRelinquishArbiter: boolean }) {
      if (input.confirmRelinquishArbiter !== true) {
        return yield* new ArbiterRelinquishUnconfirmedError();
      }
      const ack = yield* announce(
        "open",
        sql
          .withTransaction(
            Effect.gen(function* () {
              const fence = yield* readPersistedAdmission(sql);
              const generation = fence.generation + 1;
              yield* store({
                state: "open",
                generation,
                source: "manual_break_glass",
                pendingReconcile: fence.state === "closed" || fence.pendingReconcile,
              });
              return { generation };
            }),
          )
          .pipe(Effect.mapError(storeError("force-reopen"))),
      );
      yield* Effect.logWarning("Admission was reopened by hand, without the host arbiter", ack);
      return ack;
    },
  );

  const turns = Effect.gen(function* () {
    // Before the read: a caller may take this time as the latest one the count can vouch for.
    const observedAt = yield* Clock.currentTimeMillis;
    // One statement reads one snapshot. A provider lists a subagent that outlives its turn on its
    // thread, and the subagent's own row holds the same native id, so UNION counts it once. A
    // subagent that is a thread here has its own run. Shell tasks never count: a dev server
    // would hold every drain.
    const rows = yield* sql<{ readonly generation: number; readonly active_turns: number }>`
      SELECT
        COALESCE((SELECT generation FROM arbiter_admission_state WHERE id = 1), 0) AS generation,
        (
          SELECT COUNT(*) FROM orchestration_v2_projection_runs
          WHERE status IN ${sql.in(ACTIVE_RUN_STATUSES)}
        ) + (
          SELECT COUNT(*) FROM (
            SELECT provider_thread.thread_id, json_extract(task.value, '$.taskId') AS task_id
            FROM orchestration_v2_projection_provider_threads AS provider_thread,
              json_each(CASE WHEN json_valid(provider_thread.payload_json)
                THEN provider_thread.payload_json ELSE '{}' END, '$.pendingBackgroundTasks') AS task
            WHERE CASE WHEN json_valid(provider_thread.payload_json)
                THEN json_array_length(provider_thread.payload_json, '$.pendingBackgroundTasks') > 0
                ELSE 0 END
              AND json_extract(task.value, '$.kind') = 'subagent'
            UNION
            SELECT subagent.thread_id,
              COALESCE(
                json_extract(subagent.payload_json, '$.nativeTaskRef.nativeId'),
                subagent.subagent_id
              ) AS task_id
            FROM orchestration_v2_projection_subagents AS subagent
            WHERE subagent.origin = 'provider_native'
              AND subagent.status IN ('pending', 'running', 'waiting')
          )
        ) AS active_turns
    `;
    return {
      active_turns: rows[0]?.active_turns ?? 0,
      observed_at_unix_ms: observedAt,
      generation: rows[0]?.generation ?? 0,
    };
  }).pipe(
    NodeSqliteClient.readOnly,
    Effect.mapError(storeError("count-turns")),
    Effect.withSpan("ArbiterAdmissionService.turns"),
  );

  const readPolledArbiterStatus = Effect.fn("ArbiterAdmissionService.readPolledArbiterStatus")(
    function* (statusUrl: string) {
      const status = yield* httpClient
        .get(statusUrl)
        .pipe(Effect.flatMap(HttpClientResponse.filterStatusOk), Effect.flatMap(decodeStatus));
      return {
        state: status.state,
        draining: status.draining,
        acceptingTurns: status.accepting_turns,
        generation: status.generation,
      } satisfies PolledArbiterStatus;
    },
    Effect.timeout(STATUS_TIMEOUT),
    Effect.catch((cause) =>
      Effect.logDebug("The host arbiter's status is unavailable", { cause }).pipe(Effect.as(null)),
    ),
  );

  const observe = Effect.fnUntraced(function* (statusUrl: string | undefined) {
    const polled = statusUrl === undefined ? null : yield* readPolledArbiterStatus(statusUrl);
    const fence = yield* current;
    const draining =
      fence.state === "closed" || (polled !== null && (polled.draining || !polled.acceptingTurns));
    return {
      fence,
      admission: { acceptingTurns: !draining, draining, generation: fence.generation },
    };
  });

  const effectiveAdmission: ArbiterAdmissionService["Service"]["effectiveAdmission"] = Effect.fn(
    "ArbiterAdmissionService.effectiveAdmission",
  )(function* (input = {}) {
    return (yield* observe(input.statusUrl)).admission;
  });

  const status: ArbiterAdmissionService["Service"]["status"] = Effect.fn(
    "ArbiterAdmissionService.status",
  )(function* (input = {}) {
    const [{ fence, admission }, counted] = yield* Effect.all([observe(input.statusUrl), turns], {
      concurrency: "unbounded",
    });
    return {
      ...admission,
      state: fence.state,
      source: fence.source,
      activeTurns: counted.active_turns,
    };
  });

  const streamAdmission: ArbiterAdmissionService["Service"]["streamAdmission"] = (input = {}) =>
    Stream.unwrap(
      // Subscribed before the first read, so a move during it is read again.
      Effect.map(PubSub.subscribe(moved), (moves) => {
        const changes = Stream.fromSubscription(moves).pipe(Stream.map(() => undefined));
        // A tick is due at once, which is the first read here.
        return input.statusUrl === undefined
          ? Stream.concat(Stream.succeed(undefined), changes)
          : Stream.merge(Stream.tick(STATUS_POLL_INTERVAL), changes);
      }),
    ).pipe(
      Stream.mapEffect(() =>
        effectiveAdmission(input).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Clients were not told whether runs start here", { cause }).pipe(
              Effect.as(null),
            ),
          ),
        ),
      ),
      Stream.filter((admission) => admission !== null),
      Stream.changesWith(
        (left, right) =>
          left.draining === right.draining &&
          left.acceptingTurns === right.acceptingTurns &&
          left.generation === right.generation,
      ),
    );

  const clearPendingReconcile = Effect.fnUntraced(function* (generation: number) {
    yield* sql`
      UPDATE arbiter_admission_state
      SET pending_reconcile = 0
      WHERE id = 1 AND state = 'open' AND generation = ${generation}
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Could not clear admission reconciliation marker", { cause }),
      ),
    );
  });

  const reconcileOnOpen: ArbiterAdmissionService["Service"]["reconcileOnOpen"] = Effect.fn(
    "ArbiterAdmissionService.reconcileOnOpen",
  )(function* <E, R>(reconcile: Effect.Effect<void, E, R>) {
    // Subscribed before the first run, so an open during it is not missed.
    const moves = yield* PubSub.subscribe(moved);
    const guarded = Effect.gen(function* () {
      const before = yield* readPersistedAdmission(sql).pipe(Effect.orElseSucceed(() => undefined));
      yield* reconcile;
      if (before?.state === "open" && before.pendingReconcile) {
        yield* clearPendingReconcile(before.generation);
      }
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.interrupt
          : Effect.logError("Work that waited for admission could not be resumed", { cause }),
      ),
    );
    yield* guarded.pipe(
      Effect.andThen(
        Effect.forever(
          PubSub.take(moves).pipe(
            Effect.flatMap((state) => (state === "open" ? guarded : Effect.void)),
          ),
          { disableYield: true },
        ),
      ),
      Effect.forkScoped,
    );
  });

  return ArbiterAdmissionService.of({
    current,
    close,
    open,
    forceReopenBreakGlass,
    turns,
    readPolledArbiterStatus,
    effectiveAdmission,
    streamAdmission,
    status,
    reconcileOnOpen,
  });
});

export const layer = Layer.effect(ArbiterAdmissionService, make);
