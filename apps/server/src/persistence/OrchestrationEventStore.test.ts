import {
  EventId,
  MessageId,
  NodeId,
  ProviderDriverKind,
  ProviderInstanceId,
  ThreadId,
  TurnItemId,
  type OrchestrationV2DomainEvent,
  type OrchestrationV2StoredEvent,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SqlClient from "effect/sql/SqlClient";
import { PersistenceDecodeError } from "./Errors.ts";
import { toShellApplicationEvent } from "../orchestration-v2/ShellStream.ts";
import * as OrchestrationEventStore from "./OrchestrationEventStore.ts";
import * as SqlitePersistence from "./Sqlite.ts";
import { traceSqlRouting } from "./testkit/SqliteRouting.ts";
const isPersistenceDecodeError = Schema.is(PersistenceDecodeError);

const layerTest = OrchestrationEventStore.layer.pipe(
  Layer.provideMerge(SqlitePersistence.layerMemory),
);
const layer = it.layer(layerTest);

const itemFields = (threadId: ThreadId, id: string, now: DateTime.Utc) => ({
  id: TurnItemId.make(id),
  threadId,
  runId: null,
  nodeId: null,
  providerThreadId: null,
  providerTurnId: null,
  nativeItemRef: null,
  parentItemId: null,
  ordinal: 1,
  status: "running" as const,
  title: null,
  startedAt: now,
  completedAt: null,
  updatedAt: now,
});

const toolOutput = (threadId: ThreadId, id: string, output: unknown, now: DateTime.Utc) =>
  ({
    id: EventId.make(`event:${id}`),
    type: "turn-item.updated",
    threadId,
    occurredAt: now,
    payload: {
      ...itemFields(threadId, `tool:${id}`, now),
      type: "dynamic_tool",
      toolName: "read",
      input: {},
      output,
    },
  }) satisfies OrchestrationV2DomainEvent;

/** One delta of a streamed reply: its message, its transcript item, and its reasoning. */
const replySnapshot = (
  threadId: ThreadId,
  revision: number,
  now: DateTime.Utc,
  streaming = true,
) => {
  const messageId = MessageId.make(`message:${threadId}`);
  const text = "word ".repeat(revision + 1);
  return [
    {
      id: EventId.make(`${threadId}:message:${revision}`),
      type: "message.updated",
      threadId,
      occurredAt: now,
      payload: {
        createdBy: "agent",
        creationSource: "server",
        id: messageId,
        threadId,
        runId: null,
        nodeId: null,
        role: "assistant",
        text,
        attachments: [],
        streaming,
        createdAt: now,
        updatedAt: now,
      },
    },
    {
      id: EventId.make(`${threadId}:item:${revision}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...itemFields(threadId, `item:${threadId}`, now),
        type: "assistant_message",
        messageId,
        text,
        streaming,
      },
    },
    {
      id: EventId.make(`${threadId}:reasoning:${revision}`),
      type: "turn-item.updated",
      threadId,
      occurredAt: now,
      payload: {
        ...itemFields(threadId, `reasoning:${threadId}`, now),
        type: "reasoning",
        text,
        streaming,
      },
    },
  ] satisfies ReadonlyArray<OrchestrationV2DomainEvent>;
};

const storedEventIds = (threadId: ThreadId) =>
  Effect.flatMap(
    SqlClient.SqlClient,
    (sql) => sql<{ readonly event_id: string }>`
      SELECT event_id FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
    `,
  ).pipe(Effect.map((rows) => rows.map((row) => row.event_id)));

layer("OrchestrationEventStore", (it) => {
  it.effect("retains only shell metadata from oversized replay and live application events", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:large-shell-body");
      const input = "x".repeat(9 * 1024 * 1024);
      const event: OrchestrationV2DomainEvent = {
        id: EventId.make("event:large-shell-body:replay"),
        type: "turn-item.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: TurnItemId.make("tool:large-shell-body"),
          type: "command_execution",
          threadId,
          runId: null,
          nodeId: null,
          providerThreadId: null,
          providerTurnId: null,
          nativeItemRef: null,
          parentItemId: null,
          ordinal: 1,
          status: "running",
          title: "Large command",
          input,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      };
      const [replayed] = yield* store.appendAgentEvents({ events: [event] });
      const pull = yield* Stream.toPull(
        store.streamProjectedApplicationEvents({
          afterSequence,
          project: toShellApplicationEvent,
        }),
      );
      assert.deepEqual(yield* pull, [{ sequence: replayed!.sequence, event: { threadId } }]);
      const [live] = yield* store.appendAgentEvents({
        events: [
          {
            ...event,
            id: EventId.make("event:large-shell-body:live"),
            payload: { ...event.payload, status: "completed", completedAt: now },
          },
        ],
      });
      yield* store.publishCommitted([live!]);
      assert.deepEqual(yield* pull, [{ sequence: live!.sequence, event: { threadId } }]);
      const durable = yield* store
        .readAgentEvents({ threadId, afterSequence })
        .pipe(Stream.runCollect);
      assert.lengthOf(durable, 2);
      for (const stored of durable) {
        assert.equal(stored.event.type, "turn-item.updated");
        if (stored.event.type !== "turn-item.updated") return;
        assert.equal(stored.event.payload.type, "command_execution");
        if (stored.event.payload.type !== "command_execution") return;
        assert.equal(stored.event.payload.input, input);
      }
    }),
  );

  it.effect("stores an unchanged subagent prompt once and replays it on every update", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:subagent-prompt");
      const id = NodeId.make("node:subagent-prompt");
      const driver = ProviderDriverKind.make("claudeAgent");
      const providerInstanceId = ProviderInstanceId.make("claudeAgent");
      const prompt = "Audit the repository. ".repeat(200);
      const subagent = (index: number, progress: string, nextPrompt = prompt) =>
        ({
          id: EventId.make(`event:subagent-prompt:subagent:${index}`),
          type: "subagent.updated",
          threadId,
          occurredAt: now,
          payload: {
            id,
            threadId,
            runId: null,
            parentNodeId: NodeId.make("node:subagent-prompt-parent"),
            origin: "provider_native",
            createdBy: "agent",
            driver,
            providerInstanceId,
            providerThreadId: null,
            childThreadId: null,
            nativeTaskRef: { driver, nativeId: "subagent-prompt", strength: "strong" },
            prompt: nextPrompt,
            progress,
            title: "Audit",
            model: null,
            status: "running",
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const item = (index: number, progress: string, nextPrompt = prompt) =>
        ({
          id: EventId.make(`event:subagent-prompt:item:${index}`),
          type: "turn-item.updated",
          threadId,
          occurredAt: now,
          payload: {
            id: TurnItemId.make("item:subagent-prompt"),
            type: "subagent",
            threadId,
            runId: null,
            nodeId: null,
            providerThreadId: null,
            providerTurnId: null,
            nativeItemRef: null,
            parentItemId: null,
            ordinal: 1,
            status: "running",
            title: "Audit",
            subagentId: id,
            origin: "provider_native",
            driver,
            providerInstanceId,
            childThreadId: null,
            prompt: nextPrompt,
            progress,
            result: null,
            startedAt: now,
            completedAt: null,
            updatedAt: now,
          },
        }) satisfies OrchestrationV2DomainEvent;
      const events = [
        subagent(0, "Reading files"),
        item(0, "Reading files"),
        subagent(1, "Running tests"),
        item(1, "Running tests"),
        subagent(2, "Writing report"),
        item(2, "Writing report"),
        subagent(3, "Retrying", "Audit again."),
        item(3, "Retrying", "Audit again."),
      ];
      yield* store.appendAgentEvents({ events });

      const stored = yield* sql<{ readonly payload_json: string }>`
        SELECT payload_json FROM orchestration_events
        WHERE stream_id = ${threadId} ORDER BY sequence ASC
      `;
      assert.deepEqual(
        stored.map((row) => row.payload_json.includes(prompt)),
        [true, true, false, false, false, false, false, false],
      );
      const replayed = yield* store
        .readAgentEvents({ threadId, afterSequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(
        replayed.map((entry) => entry.event),
        events,
      );
      const stats = yield* store.getAgentReplayStats({
        threadId,
        afterSequence,
        throughSequence: yield* store.latestApplicationSequence,
        maxEvents: events.length,
      });
      assert.isAbove(stats.rawPayloadBytes, prompt.length * 6);
      const applicationStats = yield* store.getReplayStats({
        afterSequence,
        throughSequence: yield* store.latestApplicationSequence,
      });
      assert.isAbove(applicationStats.rawPayloadBytes, prompt.length * 6);
    }),
  );

  it.effect("stores the full subagent prompt when its hint row was rolled back", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:subagent-rollback");
      const event = {
        id: EventId.make("event:subagent-rollback"),
        type: "subagent.updated",
        threadId,
        occurredAt: now,
        payload: {
          id: NodeId.make("node:subagent-rollback"),
          threadId,
          runId: null,
          parentNodeId: NodeId.make("node:subagent-rollback-parent"),
          origin: "provider_native",
          createdBy: "agent",
          driver: ProviderDriverKind.make("claudeAgent"),
          providerInstanceId: ProviderInstanceId.make("claudeAgent"),
          providerThreadId: null,
          childThreadId: null,
          nativeTaskRef: null,
          prompt: "Audit the repository. ".repeat(200),
          progress: "Reading files",
          title: "Audit",
          model: null,
          status: "running",
          result: null,
          startedAt: now,
          completedAt: null,
          updatedAt: now,
        },
      } satisfies OrchestrationV2DomainEvent;
      const rolledBack = yield* sql
        .withTransaction(
          store
            .appendAgentEvents({ events: [event] })
            .pipe(Effect.andThen(Effect.fail("rollback"))),
        )
        .pipe(Effect.flip);
      assert.equal(rolledBack, "rollback");
      const rowsAfterRollback = yield* sql`
        SELECT sequence FROM orchestration_events WHERE stream_id = ${threadId}
      `;
      assert.deepEqual(rowsAfterRollback, []);

      const events = [event, { ...event, id: EventId.make("event:subagent-after-rollback") }];
      const appended = yield* store.appendAgentEvents({ events });
      assert.deepEqual(
        appended.map((entry) => entry.event),
        events,
      );
      const stored = yield* sql<{
        readonly prompt: string | null;
        readonly prompt_sequence: number | null;
      }>`
        SELECT json_extract(payload_json, '$.prompt') AS prompt,
          json_extract(payload_json, '$.promptSequence') AS prompt_sequence
        FROM orchestration_events WHERE stream_id = ${threadId} ORDER BY sequence
      `;
      assert.deepEqual(stored, [
        { prompt: event.payload.prompt, prompt_sequence: null },
        { prompt: "", prompt_sequence: appended[0]!.sequence },
      ]);
      const replayed = yield* store.readAgentEvents({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(replayed, appended);
      const applicationEvents = yield* store
        .readApplicationEvents({
          afterSequence,
          throughSequence: appended[1]!.sequence,
        })
        .pipe(Stream.runCollect);
      assert.deepEqual(applicationEvents, [...appended]);
    }),
  );
  it.effect("stores a large tool output once, compressed, and replays it exactly", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const afterSequence = yield* store.latestApplicationSequence;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:tool-output");
      const large = [{ type: "text", text: "line é 🦊 \ud800 \u0000\n".repeat(4_000) }, null, 1.5];
      // A JSON string adds two quotes, so these sit exactly on the threshold and one byte past it.
      const atThreshold = "x".repeat(16 * 1024 - 2);
      const events = [
        toolOutput(threadId, "first", large, now),
        toolOutput(threadId, "same-output", large, now),
        toolOutput(threadId, "at-threshold", atThreshold, now),
        toolOutput(threadId, "past-threshold", `${atThreshold}x`, now),
        toolOutput(threadId, "null-output", null, now),
      ];
      const appended = yield* store.appendAgentEvents({ events });

      const rows = yield* sql<{
        readonly offloaded: number;
        readonly inline_type: string | null;
        readonly raw_bytes: number | null;
        readonly zstd_bytes: number | null;
      }>`
        SELECT output_blob_sha256 IS NOT NULL AS offloaded,
          json_type(payload_json, '$.output') AS inline_type,
          raw_bytes, length(zstd_blob) AS zstd_bytes
        FROM orchestration_events
        LEFT JOIN orchestration_v2_content_blobs ON sha256 = output_blob_sha256
        WHERE stream_id = ${threadId} ORDER BY sequence
      `;
      assert.deepEqual(
        rows.map((row) => [row.offloaded, row.inline_type]),
        [
          [1, null],
          [1, null],
          [0, "text"],
          [1, null],
          [0, "null"],
        ],
      );
      const largeBytes = Buffer.byteLength(JSON.stringify(large));
      assert.equal(rows[0]?.raw_bytes, largeBytes);
      assert.isBelow(rows[0]?.zstd_bytes ?? Infinity, largeBytes);
      const blobs = yield* sql`SELECT sha256 FROM orchestration_v2_content_blobs`;
      assert.lengthOf(blobs, 2);

      const replayed = yield* store.readAgentEvents({ threadId }).pipe(Stream.runCollect);
      assert.deepEqual(replayed, appended);
      const applicationEvents = yield* store
        .readApplicationEvents({ afterSequence, throughSequence: appended.at(-1)!.sequence })
        .pipe(Stream.runCollect);
      assert.deepEqual(applicationEvents, [...appended]);

      // An event from before blobs existed keeps its large output inline.
      yield* sql`
        UPDATE orchestration_events
        SET output_blob_sha256 = NULL,
          payload_json = json_set(payload_json, '$.output', json(${JSON.stringify(large)}))
        WHERE event_id = 'event:same-output'
      `;
      assert.deepEqual(
        yield* store.readAgentEvents({ threadId }).pipe(Stream.runCollect),
        replayed,
      );

      // Replay limits must see what is sent, not what is stored.
      const throughSequence = yield* store.latestApplicationSequence;
      const sentBytes = largeBytes * 2 + 16 * 1024 * 2;
      const threadStats = yield* store.getAgentReplayStats({
        threadId,
        afterSequence,
        throughSequence,
        maxEvents: events.length,
      });
      const applicationStats = yield* store.getReplayStats({ afterSequence, throughSequence });
      assert.isAtLeast(threadStats.rawPayloadBytes, sentBytes);
      assert.isAtLeast(applicationStats.rawPayloadBytes, sentBytes);
    }),
  );

  it.effect.each([
    ["missing", "DELETE FROM orchestration_v2_content_blobs"],
    ["corrupt", "UPDATE orchestration_v2_content_blobs SET zstd_blob = x'00'"],
    [
      "mismatched",
      `UPDATE orchestration_v2_content_blobs SET zstd_blob = (
        SELECT zstd_blob FROM orchestration_v2_content_blobs AS other
        WHERE other.sha256 <> orchestration_v2_content_blobs.sha256 LIMIT 1
      )`,
    ],
  ] as const)("fails a replay whose tool output blob is %s", ([reason, damage]) =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make(`thread:tool-output-${reason}`);
      yield* store.appendAgentEvents({
        events: ["a", "b"].map((letter) =>
          toolOutput(threadId, `${reason}:${letter}`, letter.repeat(20_000), now),
        ),
      });
      yield* sql.unsafe(damage);
      const error = yield* store.readAgentEvents({ threadId }).pipe(Stream.runCollect, Effect.flip);
      assert.isTrue(isPersistenceDecodeError(error));
      assert.include(error.message, `ToolOutputBlob(${reason})`);
    }).pipe(Effect.provide(Layer.fresh(layerTest))),
  );

  it.effect("keeps only the first and last snapshot of a streamed reply", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:streamed-reply");
      const start = yield* store.latestApplicationSequence;
      const { queries, trace } = traceSqlRouting();
      const append = Effect.fnUntraced(function* (
        events: ReadonlyArray<OrchestrationV2DomainEvent>,
      ) {
        const stored = yield* trace(store.appendAgentEvents({ events }));
        // The stream's head never steps back, not even while snapshots are replaced.
        assert.equal(yield* store.latestAgentSequence(threadId), stored.at(-1)!.sequence);
        return stored;
      });
      const all: Array<OrchestrationV2StoredEvent> = [];
      for (let revision = 0; revision < 10; revision++) {
        all.push(...(yield* append(replySnapshot(threadId, revision, now))));
        // Work reported mid-reply, whose place between the snapshots must survive.
        if (revision === 4) {
          all.push(...(yield* append([toolOutput(threadId, "mid-reply", "done", now)])));
        }
      }
      all.push(...(yield* append(replySnapshot(threadId, 10, now, false))));

      const versions = yield* sql<{ readonly stream_version: number }>`
        SELECT stream_version FROM orchestration_events WHERE stream_id = ${threadId}
        ORDER BY sequence
      `;
      assert.deepEqual(yield* storedEventIds(threadId), [
        `${threadId}:message:0`,
        `${threadId}:item:0`,
        `${threadId}:reasoning:0`,
        "event:mid-reply",
        `${threadId}:message:10`,
        `${threadId}:item:10`,
        `${threadId}:reasoning:10`,
      ]);
      assert.equal(versions.at(-1)?.stream_version, all.length - 1);

      // Whatever a client had already applied, resuming ends in the state and order of a client
      // that saw every snapshot.
      const applied = (events: Iterable<OrchestrationV2StoredEvent>) => {
        const state = new Map<string, unknown>();
        for (const { event } of events) {
          if (event.type !== "message.updated" && event.type !== "turn-item.updated") continue;
          state.set(`${event.type}:${event.payload.id}`, event.payload);
        }
        return [...state];
      };
      for (let cursor = start; cursor <= all.at(-1)!.sequence; cursor++) {
        const rest = yield* store
          .readAgentEvents({ threadId, afterSequence: cursor })
          .pipe(Stream.runCollect);
        const seen = all.filter((stored) => stored.sequence <= cursor);
        assert.deepEqual(applied([...seen, ...rest]), applied(all), `resumed after ${cursor}`);
      }

      const replace = queries.find(({ query }) =>
        query.includes("DELETE FROM orchestration_events AS superseded"),
      );
      assert.isDefined(replace);
      const plan = (yield* sql.unsafe<{ readonly detail: string }>(
        `EXPLAIN QUERY PLAN ${replace.query}`,
      )).map((row) => row.detail);
      assert.isTrue(
        plan.some((detail) =>
          /SEARCH caused .*idx_orchestration_events_causation_event_id/.test(detail),
        ),
        plan.join("\n"),
      );
      assert.isFalse(
        plan.some((detail) => detail.includes("SCAN")),
        plan.join("\n"),
      );
    }),
  );

  it.effect("keeps a snapshot that another event names as its cause", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const threadId = ThreadId.make("thread:causing-snapshot");
      const append = (revision: number) =>
        store.appendAgentEvents({ events: replySnapshot(threadId, revision, now).slice(0, 1) });
      yield* append(0);
      yield* append(1);
      yield* store.appendAgentEvents({ events: [toolOutput(threadId, "caused", "done", now)] });
      yield* sql`
        UPDATE orchestration_events SET causation_event_id = ${`${threadId}:message:1`}
        WHERE event_id = 'event:caused'
      `;
      yield* append(2);
      yield* append(3);
      assert.deepEqual(yield* storedEventIds(threadId), [
        `${threadId}:message:0`,
        `${threadId}:message:1`,
        "event:caused",
        `${threadId}:message:2`,
        `${threadId}:message:3`,
      ]);
    }),
  );

  it.effect("a rolled-back snapshot never costs a committed one", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const now = yield* DateTime.now;
      const append = (threadId: ThreadId, revision: number) =>
        store.appendAgentEvents({ events: replySnapshot(threadId, revision, now).slice(0, 1) });
      const rollBack = <E>(effect: Effect.Effect<unknown, E>) =>
        sql.withTransaction(Effect.andThen(effect, Effect.fail("rollback"))).pipe(Effect.flip);

      // SQLite hands the rolled-back sequences out again, so both hints now name the new rows.
      const started = ThreadId.make("thread:rollback-first");
      yield* rollBack(Effect.andThen(append(started, 0), append(started, 1)));
      yield* append(started, 2);
      yield* append(started, 3);
      assert.deepEqual(yield* storedEventIds(started), [
        `${started}:message:2`,
        `${started}:message:3`,
      ]);

      const replaced = ThreadId.make("thread:rollback-anchor-taken");
      yield* rollBack(append(replaced, 0));
      yield* store.appendAgentEvents({ events: [toolOutput(replaced, "taken", "done", now)] });
      yield* append(replaced, 1);
      yield* append(replaced, 2);
      yield* append(replaced, 3);
      assert.include(yield* storedEventIds(replaced), `${replaced}:message:1`);

      const streaming = ThreadId.make("thread:rollback-later");
      yield* append(streaming, 0);
      yield* append(streaming, 1);
      yield* rollBack(append(streaming, 2));
      yield* append(streaming, 3);
      assert.include(yield* storedEventIds(streaming), `${streaming}:message:3`);
      yield* append(streaming, 4);
      yield* append(streaming, 5);
      const kept = yield* storedEventIds(streaming);
      assert.equal(kept[0], `${streaming}:message:0`);
      assert.equal(kept.at(-1), `${streaming}:message:5`);
    }),
  );

  it.effect("measures only a bounded thread replay before decoding its payloads", () =>
    Effect.gen(function* () {
      const store = yield* OrchestrationEventStore.OrchestrationEventStore;
      const sql = yield* SqlClient.SqlClient;
      const threadId = ThreadId.make("measured-replay-thread");
      const baseline = yield* store.latestApplicationSequence;
      const unicodePayload = '{"text":"🦊"}';
      const oversizedPayload = "{" + "x".repeat(1_048_576);
      let streamVersion = 0;
      const insert = Effect.fn(function* (input: {
        readonly id: string;
        readonly payload: string;
        readonly type?: string;
        readonly threadId?: string;
        readonly version?: number;
      }) {
        const rows = yield* sql<{ readonly sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${input.id}, 'thread', ${input.threadId ?? threadId},
            ${streamVersion++}, ${input.type ?? "thread.metadata-updated"},
            '2026-09-04T00:00:00.000Z', 'server', ${input.payload}, '{}', ${input.version ?? 2}
          ) RETURNING sequence
        `;
        return rows[0]!.sequence;
      });
      const first = yield* insert({
        id: "measured-replay-1",
        payload: unicodePayload,
        type: "thread.created",
      });
      yield* insert({
        id: "measured-unrelated",
        threadId: "other-replay-thread",
        payload: oversizedPayload,
      });
      yield* insert({ id: "measured-legacy", payload: oversizedPayload, version: 1 });
      const head = yield* insert({ id: "measured-replay-02", payload: oversizedPayload });
      const later = yield* insert({ id: "measured-replay-003", payload: "{}" });
      const range = { threadId, afterSequence: baseline, throughSequence: head, maxEvents: 128 };
      assert.deepEqual(yield* store.getAgentReplayStats(range), {
        eventCount: 2,
        rawPayloadBytes: Buffer.byteLength(unicodePayload) + Buffer.byteLength(oversizedPayload),
        hasCreateEvent: true,
      });
      assert.deepEqual(yield* store.getAgentReplayStats({ ...range, afterSequence: first }), {
        eventCount: 1,
        rawPayloadBytes: Buffer.byteLength(oversizedPayload),
        hasCreateEvent: false,
      });
      assert.equal(
        (yield* store.getAgentReplayStats({ ...range, throughSequence: later, maxEvents: 1 }))
          .eventCount,
        2,
      );
      assert.deepEqual(yield* store.getAgentReplayStats({ ...range, afterSequence: later }), {
        eventCount: 0,
        rawPayloadBytes: 0,
        hasCreateEvent: false,
      });
      assert.deepEqual(
        yield* store.getReplayStats({ afterSequence: baseline, throughSequence: head }),
        {
          eventCount: 3,
          rawPayloadBytes:
            Buffer.byteLength(unicodePayload) + 2 * Buffer.byteLength(oversizedPayload),
        },
      );
    }),
  );

  it.effect.each([
    ["agent", "thread"],
    ["application", "project"],
  ] as const)(
    "%s replay skips unknown %s types but rejects malformed known payloads",
    ([reader, aggregateKind]) =>
      Effect.gen(function* () {
        const store = yield* OrchestrationEventStore.OrchestrationEventStore;
        const sql = yield* SqlClient.SqlClient;
        const streamId = ThreadId.make(`skip-unknown:${reader}:${aggregateKind}`);
        const now = "2026-01-05T00:00:00.000Z";
        const insertRow = Effect.fnUntraced(function* (
          version: number,
          eventType: string,
          payload: string,
        ) {
          const [row] = yield* sql<{ sequence: number }>`
          INSERT INTO orchestration_events (
            event_id, aggregate_kind, stream_id, stream_version, event_type,
            occurred_at, actor_kind, payload_json, metadata_json, application_event_version
          ) VALUES (
            ${`${streamId}:${version}`}, ${aggregateKind}, ${streamId}, ${version}, ${eventType},
            ${now}, 'server', ${payload}, '{}', 2
          ) RETURNING sequence
        `;
          return row!.sequence;
        });
        const read = (
          afterSequence: number,
          throughSequence: number,
          skipUnknownEventTypes = false,
          limit?: number,
        ) => {
          const input = { afterSequence, throughSequence, skipUnknownEventTypes };
          return reader === "agent"
            ? store
                .readAgentEvents({
                  ...input,
                  threadId: streamId,
                  ...(limit === undefined ? {} : { limit }),
                })
                .pipe(
                  Stream.map((event) => event.sequence),
                  Stream.runCollect,
                )
            : store.readApplicationEvents(input).pipe(
                Stream.map((event) => event.sequence),
                Stream.runCollect,
              );
        };
        const knownType =
          aggregateKind === "thread" ? "provider-session.detached" : "project.meta-updated";
        const knownPayload = JSON.stringify(
          aggregateKind === "thread"
            ? { providerSessionId: "session:known", detachedAt: now }
            : { projectId: streamId, updatedAt: now },
        );
        const baseline = yield* store.latestApplicationSequence;
        const before = yield* insertRow(0, knownType, knownPayload);
        yield* Effect.forEach(
          Array.from({ length: 1_000 }, (_, i) => i + 1),
          (version) => insertRow(version, "future.event", "not JSON"),
          { discard: true },
        );
        yield* insertRow(
          1_001,
          aggregateKind === "thread" ? "project.meta-updated" : "provider-session.detached",
          "{}",
        );
        const after = yield* insertRow(1_002, knownType, knownPayload);
        const highWater = yield* insertRow(1_003, "future.trailing", "{}");
        yield* insertRow(1_004, knownType, knownPayload);
        assert.deepEqual(yield* read(baseline, highWater, true), [before, after]);
        assert.isTrue(isPersistenceDecodeError(yield* read(baseline, highWater).pipe(Effect.flip)));
        if (reader === "agent") {
          assert.deepEqual(yield* read(baseline, highWater, true, 2), [before]);
        }
        const beforeBroken = yield* store.latestApplicationSequence;
        const broken = yield* insertRow(
          1_005,
          aggregateKind === "thread" ? "thread.metadata-updated" : "project.created",
          "{}",
        );
        assert.isTrue(
          isPersistenceDecodeError(yield* read(beforeBroken, broken, true).pipe(Effect.flip)),
        );
      }),
  );
});
