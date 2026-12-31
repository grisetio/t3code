/**
 * Reads the unfinished runs a `sudo` could belong to. The module waits three seconds for its
 * reply, so these take only the fields attribution compares: a whole thread read also decodes
 * every command's output. `ProjectionStoreV2` exposes them on its reader connection.
 */
import { NodeId, RunId, ThreadId, TurnItemId } from "@t3tools/contracts/baseSchemas";
import {
  OrchestrationV2PendingBackgroundTask,
  OrchestrationV2ProviderRef,
} from "@t3tools/contracts/orchestrationV2";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import type * as SqlClient from "effect/sql/SqlClient";

import type { LiveRun } from "./attribution.ts";

// Payload fields are read with `->`, which returns JSON text and SQL NULL only for a missing
// key. A JSON null where the contract allows none therefore fails to decode instead of
// passing for a missing one.
const optionalText = Schema.NullOr(Schema.fromJsonString(Schema.String));
const nativeItemRef = Schema.fromJsonString(Schema.NullOr(OrchestrationV2ProviderRef));

const decodeRuns = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      runId: RunId,
      rootNodeId: Schema.fromJsonString(NodeId),
    }),
  ),
);
const decodeItems = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Union([
      Schema.Struct({
        type: Schema.Literal("command_execution"),
        runId: RunId,
        id: TurnItemId,
        status: Schema.Literals(["pending", "running", "waiting", "completed"]),
        updatedAt: Schema.DateTimeUtcFromString,
        input: Schema.fromJsonString(Schema.String),
        description: optionalText,
        nativeItemRef,
      }),
      Schema.Struct({
        type: Schema.Literal("approval_request"),
        runId: RunId,
        reason: optionalText,
        nativeItemRef,
      }),
    ]),
  ),
);
const decodeBackgroundWork = Schema.decodeUnknownEffect(
  Schema.Array(
    Schema.Struct({
      threadId: ThreadId,
      tasks: Schema.fromJsonString(Schema.Array(OrchestrationV2PendingBackgroundTask)),
    }),
  ),
);

/** The provider's own id for a call. Drivers are slugs, so the space can't be part of one. */
const nativeKey = (ref: OrchestrationV2ProviderRef | null) =>
  ref === null || ref.nativeId === null ? null : `${ref.driver} ${ref.nativeId}`;

export const makeLiveRunReads = (sql: SqlClient.SqlClient) => {
  // SQLite uses the partial recovery index only for its exact status list, `queued` included.
  const liveRunsFrom = sql`
    orchestration_v2_projection_runs AS run
      INDEXED BY orchestration_v2_projection_runs_recovery_idx`;
  // A run without a root node has nothing to hang a card from.
  const isLiveRun = sql`
    run.status IN ('queued', 'preparing', 'starting', 'running', 'waiting')
      AND run.status <> 'queued'
      AND json_type(run.payload_json, '$.rootNodeId') IS NOT 'null'`;

  /** Unfinished runs by thread, oldest first in each. */
  const listLiveRuns = Effect.fn("ProjectionStore.listLiveRuns")(function* () {
    const rows = yield* sql`
      SELECT run.thread_id AS threadId, run.run_id AS runId,
        run.payload_json -> '$.rootNodeId' AS rootNodeId
      FROM ${liveRunsFrom}
      WHERE ${isLiveRun}
      ORDER BY run.thread_id ASC, run.ordinal ASC`;
    return yield* decodeRuns(rows);
  });

  // CROSS JOIN keeps the few live runs outermost, whatever ANALYZE measured.
  const listItems = Effect.gen(function* () {
    const rows = yield* sql`
      SELECT item.type, item.run_id AS runId, item.turn_item_id AS id, item.status,
        item.updated_at AS updatedAt,
        item.payload_json -> '$.input' AS input,
        item.payload_json -> '$.description' AS description,
        item.payload_json -> '$.reason' AS reason,
        item.payload_json -> '$.nativeItemRef' AS nativeItemRef
      FROM ${liveRunsFrom}
      CROSS JOIN orchestration_v2_projection_turn_items AS item
        INDEXED BY orchestration_v2_projection_turn_items_thread_run_idx
        ON item.thread_id = run.thread_id AND item.run_id = run.run_id
      WHERE ${isLiveRun}
        AND (item.type = 'approval_request'
          OR (item.type = 'command_execution'
            AND item.status IN ('pending', 'running', 'waiting', 'completed')))
      ORDER BY item.ordinal ASC, item.turn_item_id ASC`;
    return yield* decodeItems(rows);
  });

  /**
   * The live threads whose provider reports background work. A thread's provider threads are its
   * own, those its nodes own, and those its subagents run in, as in `getThreadRecords`.
   */
  const listThreadsWithBackgroundWork = Effect.gen(function* () {
    const rows = yield* sql`
      WITH live AS MATERIALIZED (
        SELECT DISTINCT run.thread_id FROM ${liveRunsFrom} WHERE ${isLiveRun}
      ), linked AS (
        SELECT live.thread_id, direct.rowid AS provider_rowid
        FROM live
        CROSS JOIN orchestration_v2_projection_provider_threads AS direct
          INDEXED BY orchestration_v2_projection_provider_threads_thread_idx
          ON direct.thread_id = live.thread_id
        UNION
        -- Starts from the few owned provider threads; a thread can have a large node history.
        SELECT owner.thread_id, owner.provider_rowid
        FROM (
          SELECT owned.rowid AS provider_rowid, COALESCE(
            (
              SELECT owner_task.thread_id FROM orchestration_v2_projection_subagents AS owner_task
                INDEXED BY orchestration_v2_projection_subagents_id_thread_idx
              WHERE owner_task.subagent_id = owned.owner_node_id
            ),
            (
              SELECT owner_node.thread_id FROM orchestration_v2_projection_nodes AS owner_node
              WHERE owner_node.node_id = owned.owner_node_id
            )
          ) AS thread_id
          FROM orchestration_v2_projection_provider_threads AS owned
            INDEXED BY orchestration_v2_projection_provider_threads_owner_idx
          WHERE owned.owner_node_id IS NOT NULL
        ) AS owner
        WHERE owner.thread_id IN (SELECT thread_id FROM live)
        UNION
        SELECT live.thread_id, referenced.rowid
        FROM live
        CROSS JOIN orchestration_v2_projection_subagents AS subagent
          INDEXED BY orchestration_v2_projection_subagents_thread_idx
          ON subagent.thread_id = live.thread_id
        CROSS JOIN orchestration_v2_projection_provider_threads AS referenced
          ON referenced.provider_thread_id = subagent.provider_thread_id
      )
      SELECT linked.thread_id AS threadId,
        provider.payload_json -> '$.pendingBackgroundTasks' AS tasks
      FROM linked
      CROSS JOIN orchestration_v2_projection_provider_threads AS provider
        ON provider.rowid = linked.provider_rowid
      WHERE provider.payload_json -> '$.pendingBackgroundTasks' <> '[]'`;
    return new Set((yield* decodeBackgroundWork(rows)).map((row) => row.threadId));
  });

  /** The same runs with what tells a call's sudo apart: its text, its reason, and when it ended. */
  const listLiveRunsWithCommands = Effect.fn("ProjectionStore.listLiveRunsWithCommands")(
    function* () {
      const runs = yield* listLiveRuns();
      if (runs.length === 0) return [];
      const items = Map.groupBy(yield* listItems, (item) => item.runId);
      const backgroundThreads = yield* listThreadsWithBackgroundWork;
      return runs.map((run): LiveRun => {
        const ofRun = items.get(run.runId) ?? [];
        // Codex states its reason on the approval for the command, not on the command.
        const reasons = new Map<string, string>();
        for (const item of ofRun) {
          if (item.type !== "approval_request" || item.reason === null) continue;
          const key = nativeKey(item.nativeItemRef);
          if (key !== null && !reasons.has(key)) reasons.set(key, item.reason);
        }
        const reasonFor = (ref: OrchestrationV2ProviderRef | null) => {
          const key = nativeKey(ref);
          return key === null ? null : (reasons.get(key) ?? null);
        };
        const commands = ofRun.flatMap((item) =>
          item.type === "command_execution"
            ? [{ ...item, updatedAt: DateTime.toEpochMillis(item.updatedAt) }]
            : [],
        );
        return {
          ...run,
          commands: commands
            .toSorted((left, right) => right.updatedAt - left.updatedAt)
            .map((item) => ({
              id: item.id,
              text: item.input,
              explanation: item.description ?? reasonFor(item.nativeItemRef),
              finishedAt: item.status === "completed" ? item.updatedAt : null,
            })),
          backgroundWork: backgroundThreads.has(run.threadId),
        };
      });
    },
    // One transaction, so a run and its calls come from the same moment.
    sql.withTransaction,
  );

  return { listLiveRuns, listLiveRunsWithCommands };
};
