import { assert, describe, it } from "@effect/vitest";
import {
  ComposerContextId,
  EventId,
  MessageId,
  type ModelSelection,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ScheduledTaskId,
  ThreadId,
  TurnItemId,
} from "@t3tools/contracts";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import {
  loadPostCompactionSkills,
  postCompactionSkillReminder,
  skillRefsFromDynamicTool,
  skillRefsFromShellCommand,
  skillRefsFromUserMessage,
} from "./PostCompactionSkills.ts";
import * as ProjectionStore from "./ProjectionStore.ts";

describe("skill extraction", () => {
  it("reads Claude Read and Skill calls", () => {
    assert.deepEqual(
      skillRefsFromDynamicTool("Read", { file_path: "/home/me/.claude/skills/pdf/SKILL.md" }),
      [{ path: "/home/me/.claude/skills/pdf/SKILL.md" }],
    );
    assert.deepEqual(skillRefsFromDynamicTool("Skill", { skill: "frontend-design" }), [
      { name: "frontend-design" },
    ]);
    assert.deepEqual(skillRefsFromDynamicTool("Skill", { skill: "  " }), []);
    assert.deepEqual(skillRefsFromDynamicTool("Read", { file_path: "/repo/README.md" }), []);
  });

  it("reads ACP and Pi read calls by any path key", () => {
    assert.deepEqual(skillRefsFromDynamicTool("Read", { path: "/skills/review/SKILL.md" }), [
      { path: "/skills/review/SKILL.md" },
    ]);
    assert.deepEqual(
      skillRefsFromDynamicTool("view_file", { absolute_path: "C:\\skills\\x\\SKILL.md" }),
      [{ path: "C:\\skills\\x\\SKILL.md" }],
    );
    assert.deepEqual(skillRefsFromDynamicTool("read", { path: "skills/a/SKILL.md" }), [
      { path: "skills/a/SKILL.md" },
    ]);
    assert.deepEqual(skillRefsFromDynamicTool("mcp__fs__open", { target_file: "/s/b/SKILL.md" }), [
      { path: "/s/b/SKILL.md" },
    ]);
    assert.deepEqual(skillRefsFromDynamicTool("Read", { filePath: "/s/acp/SKILL.md" }), [
      { path: "/s/acp/SKILL.md" },
    ]);
    assert.deepEqual(skillRefsFromDynamicTool("read_file", { Path: "/s/agy/SKILL.md" }), [
      { path: "/s/agy/SKILL.md" },
    ]);
    assert.deepEqual(skillRefsFromDynamicTool("view_file", { AbsolutePath: "/s/agy2/SKILL.md" }), [
      { path: "/s/agy2/SKILL.md" },
    ]);
  });

  it("ignores writes, edits, deletes, searches and globbed paths", () => {
    for (const tool of ["Write", "Edit", "MultiEdit", "NotebookEdit", "Delete", "Grep", "Glob"]) {
      assert.deepEqual(skillRefsFromDynamicTool(tool, { file_path: "/s/pdf/SKILL.md" }), [], tool);
    }
    assert.deepEqual(skillRefsFromDynamicTool("Read", { file_path: "/s/*/SKILL.md" }), []);
    assert.deepEqual(skillRefsFromDynamicTool(null, { file_path: "/s/pdf/SKILL.md" }), []);
    assert.deepEqual(skillRefsFromDynamicTool("Read", "/s/pdf/SKILL.md"), []);
  });

  it("reads Codex shell reads and rejects listings, searches and writes", () => {
    const read = (command: string) => skillRefsFromShellCommand(command).map((ref) => ref.path);
    assert.deepEqual(read("cat /s/pdf/SKILL.md"), ["/s/pdf/SKILL.md"]);
    assert.deepEqual(read(`/bin/zsh -lc "sed -n '1,200p' '/s/my skill/SKILL.md'"`), [
      "/s/my skill/SKILL.md",
    ]);
    assert.deepEqual(read("cd /s && head -50 a/SKILL.md | nl; tail b/SKILL.md"), [
      "a/SKILL.md",
      "b/SKILL.md",
    ]);
    assert.deepEqual(read("ls /s/pdf/SKILL.md\nfind . -name SKILL.md"), []);
    for (const command of [
      "rg foo /s/pdf/SKILL.md",
      "grep -n x /s/pdf/SKILL.md",
      "echo hi > /s/pdf/SKILL.md",
      "cat notes.md >> /s/pdf/SKILL.md",
      "cat > /s/pdf/SKILL.md <<'EOF'\ncat /s/other/SKILL.md\nEOF",
      "sed -i 's/a/b/' /s/pdf/SKILL.md",
      "cp /s/pdf/SKILL.md /tmp/x",
      "rm /s/pdf/SKILL.md",
      "git diff /s/pdf/SKILL.md",
      "cat /s/*/SKILL.md",
    ]) {
      assert.deepEqual(read(command), [], command);
    }
  });

  it("reads composer skill records and a leading Pi /skill: command", () => {
    assert.deepEqual(
      skillRefsFromUserMessage({
        text: "please use it",
        contextRecords: [
          { kind: "skill", name: "pdf" },
          { kind: "file", name: "notes.md" },
        ],
      }),
      [{ name: "pdf" }],
    );
    assert.deepEqual(skillRefsFromUserMessage({ text: "/skill:review now", contextRecords: [] }), [
      { name: "review" },
    ]);
    assert.deepEqual(
      skillRefsFromUserMessage({ text: "echo $PDF_SKILL /skill:x", contextRecords: undefined }),
      [],
    );
  });

  it("orders newest first, keeps skills from before the compaction, drops re-loads after it", () => {
    const tool = (ordinal: number, path: string) => ({
      ordinal,
      type: "dynamic_tool" as const,
      toolName: "Read",
      input: { file_path: path },
    });
    const reminder = postCompactionSkillReminder({
      compaction: { id: TurnItemId.make("item:compaction"), ordinal: 50, runId: RunId.make("r") },
      toolItems: [
        tool(60, "/s/reread/SKILL.md"),
        tool(40, "/s/newer/SKILL.md"),
        tool(30, "/s/reread/SKILL.md"),
        tool(10, "/s/older/SKILL.md"),
      ],
      userMessages: [
        { ordinal: 55, text: "/skill:byname", contextRecords: undefined },
        { ordinal: 20, text: "", contextRecords: [{ kind: "skill", name: "byname" }] },
        { ordinal: 5, text: "", contextRecords: [{ kind: "skill", name: "older" }] },
      ],
    });
    assert.deepEqual(reminder, {
      skills: [{ path: "/s/newer/SKILL.md" }, { path: "/s/older/SKILL.md" }],
    });
  });

  it("leaves out skills the thread has turned off, ignoring case", () => {
    const sources = {
      compaction: { id: TurnItemId.make("item:compaction"), ordinal: 50, runId: RunId.make("r") },
      toolItems: [
        {
          ordinal: 40,
          type: "dynamic_tool" as const,
          toolName: "Read",
          input: { file_path: "/s/PDF/SKILL.md" },
        },
        {
          ordinal: 30,
          type: "dynamic_tool" as const,
          toolName: "Skill",
          input: { skill: "review" },
        },
      ],
      userMessages: [
        { ordinal: 20, text: "", contextRecords: [{ kind: "skill", name: "Design" }] },
      ],
    };
    assert.deepEqual(postCompactionSkillReminder(sources, ["pdf", "REVIEW"]), {
      skills: [{ name: "Design" }],
    });
    assert.isUndefined(postCompactionSkillReminder(sources, ["pdf", "review", "design"]));
  });
});

const layerTest = Layer.mergeAll(
  ProjectionStore.layer.pipe(
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(NodeCrypto.layerDigest),
  ),
  SqlitePersistence.layerMemory,
);
const providerInstanceId = ProviderInstanceId.make("claudeAgent");
const driver = ProviderDriverKind.make("claudeAgent");
const modelSelection = { instanceId: providerInstanceId, model: "haiku" } satisfies ModelSelection;
const mainProviderThread = ProviderThreadId.make("provider-thread:main");

type RunStatus = "completed" | "failed" | "cancelled" | "interrupted" | "rolled_back" | "running";

/** One thread whose run `n` starts at minute `n` and ends half a minute later. */
const makeThread = Effect.fn("makeThread")(function* (suffix: string) {
  const store = yield* ProjectionStore.ProjectionStoreV2;
  const created = DateTime.makeUnsafe("2026-01-01T00:00:00.000Z");
  const at = (minutes: number) => DateTime.add(created, { seconds: Math.round(minutes * 60) });
  const threadId = ThreadId.make(`thread:${suffix}`);
  const runId = (ordinal: number) => RunId.make(`run:${suffix}:${ordinal}`);
  const rootNodeId = (ordinal: number) => NodeId.make(`node:${suffix}:${ordinal}`);
  const attemptId = (ordinal: number) => RunAttemptId.make(`attempt:${suffix}:${ordinal}`);
  const authored = { createdBy: "user", creationSource: "web" } as const;
  let itemSequence = 0;

  yield* store.apply({
    id: EventId.make(`event:${suffix}:thread`),
    type: "thread.created",
    threadId,
    occurredAt: created,
    payload: {
      ...authored,
      id: threadId,
      projectId: ProjectId.make(`project:${suffix}`),
      title: "Post-compaction skills",
      providerInstanceId,
      modelSelection,
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      activeProviderThreadId: null,
      lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
      forkedFrom: null,
      createdAt: created,
      updatedAt: created,
      archivedAt: null,
      settledOverride: null,
      settledAt: null,
      lastVisitedAt: null,
      deletedAt: null,
    },
  });

  const itemBase = (ordinal: number, nodeId: NodeId = rootNodeId(ordinal)) => {
    itemSequence += 1;
    return {
      threadId,
      runId: runId(ordinal),
      nodeId,
      providerThreadId: null,
      providerTurnId: null,
      nativeItemRef: null,
      parentItemId: null,
      ordinal: ordinal * 100 + itemSequence,
      status: "completed" as const,
      title: null,
      startedAt: at(ordinal + 0.1),
      completedAt: at(ordinal + 0.1 + itemSequence / 10_000),
      updatedAt: at(ordinal + 0.1 + itemSequence / 10_000),
    };
  };

  const run = Effect.fn("run")(function* (
    ordinal: number,
    options: {
      readonly status?: RunStatus;
      readonly text?: string;
      readonly skillRecord?: string;
      readonly fresh?: boolean;
      readonly scheduled?: boolean;
      readonly providerThreadId?: ProviderThreadId;
      readonly promptDropped?: boolean;
      readonly restartContinuation?: boolean;
      readonly providerWake?: boolean;
    } = {},
  ) {
    const status = options.status ?? "completed";
    const providerThreadId = options.providerThreadId ?? mainProviderThread;
    const nodeId = rootNodeId(ordinal);
    const messageId = MessageId.make(`message:${suffix}:${ordinal}`);
    const text = options.text ?? `Prompt ${ordinal}`;
    const ended = status === "running" ? null : at(ordinal + 0.5);
    const messageAuthored =
      options.providerWake === true
        ? ({ createdBy: "agent", creationSource: "provider" } as const)
        : authored;
    yield* store.apply({
      id: EventId.make(`event:${suffix}:run-${ordinal}`),
      type: "run.created",
      threadId,
      runId: runId(ordinal),
      nodeId,
      driver,
      providerInstanceId,
      occurredAt: at(ordinal),
      payload: {
        id: runId(ordinal),
        threadId,
        ordinal,
        providerInstanceId,
        modelSelection,
        providerThreadId,
        userMessageId: messageId,
        rootNodeId: nodeId,
        activeAttemptId: attemptId(ordinal),
        status,
        requestedAt: at(ordinal),
        startedAt: at(ordinal),
        completedAt: ended,
        checkpointId: null,
        contextHandoffId: null,
        ...(options.fresh === true ? { freshContext: true } : {}),
        ...(options.restartContinuation === true
          ? { restartContinuationOfRunId: runId(Math.max(1, ordinal - 1)) }
          : {}),
      },
    });
    yield* store.apply({
      id: EventId.make(`event:${suffix}:node-${ordinal}`),
      type: "node.updated",
      threadId,
      runId: runId(ordinal),
      nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: {
        id: nodeId,
        threadId,
        runId: runId(ordinal),
        rootNodeId: nodeId,
        parentNodeId: null,
        kind: "root_turn",
        status: status === "rolled_back" ? "completed" : status,
        countsForRun: true,
        providerThreadId,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: at(ordinal),
        completedAt: ended,
      },
    });
    if (options.promptDropped === true) {
      yield* store.apply({
        id: EventId.make(`event:${suffix}:turn-${ordinal}`),
        type: "provider-turn.updated",
        threadId,
        nodeId,
        driver,
        occurredAt: at(ordinal),
        payload: {
          id: ProviderTurnId.make(`turn:${suffix}:${ordinal}`),
          providerThreadId,
          nodeId,
          runAttemptId: attemptId(ordinal),
          nativeTurnRef: null,
          ordinal,
          status: "completed",
          startedAt: at(ordinal),
          completedAt: ended,
          promptDropped: true,
        },
      });
    }
    const context =
      options.skillRecord === undefined
        ? {}
        : {
            context: {
              version: 1 as const,
              records: [
                {
                  version: 1 as const,
                  contextId: ComposerContextId.make(`context-${suffix}-${ordinal}`),
                  label: options.skillRecord,
                  kind: "skill" as const,
                  name: options.skillRecord,
                },
              ],
            },
          };
    const scheduled =
      options.scheduled === true ? { scheduledTaskId: ScheduledTaskId.make("schedule:1") } : {};
    yield* store.apply({
      id: EventId.make(`event:${suffix}:message-${ordinal}`),
      type: "message.updated",
      threadId,
      runId: runId(ordinal),
      occurredAt: at(ordinal),
      payload: {
        ...messageAuthored,
        ...context,
        ...scheduled,
        id: messageId,
        threadId,
        runId: runId(ordinal),
        nodeId,
        role: "user",
        text,
        attachments: [],
        streaming: false,
        createdAt: at(ordinal),
        updatedAt: at(ordinal),
      },
    });
    yield* store.apply({
      id: EventId.make(`event:${suffix}:prompt-${ordinal}`),
      type: "turn-item.updated",
      threadId,
      runId: runId(ordinal),
      nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: {
        ...messageAuthored,
        ...context,
        ...scheduled,
        ...itemBase(ordinal),
        id: TurnItemId.make(`item:${suffix}:prompt-${ordinal}`),
        type: "user_message",
        messageId,
        inputIntent: "turn_start",
        text,
        attachments: [],
        ...(options.fresh === true ? { freshContext: true } : {}),
      },
    });
  });

  const createChildNode = Effect.fn("createChildNode")(function* (
    ordinal: number,
    parentNodeId: NodeId,
    kind: "tool_call" | "subagent" | "system",
  ) {
    itemSequence += 1;
    const nodeId = NodeId.make(`node:${suffix}:${ordinal}:${kind}:${itemSequence}`);
    yield* store.apply({
      id: EventId.make(`event:${suffix}:node-${kind}-${ordinal}-${itemSequence}`),
      type: "node.updated",
      threadId,
      runId: runId(ordinal),
      nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: {
        id: nodeId,
        threadId,
        runId: runId(ordinal),
        rootNodeId: rootNodeId(ordinal),
        parentNodeId,
        kind,
        status: "completed",
        countsForRun: false,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        runtimeRequestId: null,
        checkpointScopeId: null,
        startedAt: at(ordinal),
        completedAt: at(ordinal),
      },
    });
    return nodeId;
  });

  const read = Effect.fn("read")(function* (
    ordinal: number,
    path: string,
    options: { readonly subagent?: boolean; readonly childItem?: boolean } = {},
  ) {
    // Production adapters attach root tool calls to a tool_call child node of rootNodeId,
    // and subagent tool calls to a subagent node (or a tool_call node under a subagent node).
    let nodeId: NodeId;
    if (options.subagent === true) {
      const subagentNode = yield* createChildNode(ordinal, rootNodeId(ordinal), "subagent");
      nodeId = yield* createChildNode(ordinal, subagentNode, "tool_call");
    } else {
      nodeId = yield* createChildNode(ordinal, rootNodeId(ordinal), "tool_call");
    }
    const base = itemBase(ordinal, nodeId);
    yield* store.apply({
      id: EventId.make(`event:${suffix}:read-${base.ordinal}`),
      type: "turn-item.updated",
      threadId,
      runId: runId(ordinal),
      nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: {
        ...base,
        ...(options.childItem === true
          ? { parentItemId: TurnItemId.make(`item:${suffix}:task-${ordinal}`) }
          : {}),
        id: TurnItemId.make(`item:${suffix}:read-${base.ordinal}`),
        type: "dynamic_tool",
        toolName: "Read",
        input: { file_path: path },
      },
    });
  });

  const shell = Effect.fn("shell")(function* (ordinal: number, command: string) {
    const nodeId = yield* createChildNode(ordinal, rootNodeId(ordinal), "tool_call");
    const base = itemBase(ordinal, nodeId);
    yield* store.apply({
      id: EventId.make(`event:${suffix}:shell-${base.ordinal}`),
      type: "turn-item.updated",
      threadId,
      runId: runId(ordinal),
      nodeId: base.nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: {
        ...base,
        id: TurnItemId.make(`item:${suffix}:shell-${base.ordinal}`),
        type: "command_execution",
        input: command,
        output: "skill text",
      },
    });
  });

  const compaction = Effect.fn("compaction")(function* (
    ordinal: number,
    options: { readonly childNode?: "system" | "tool_call" } = {},
  ) {
    const nodeId =
      options.childNode === undefined
        ? rootNodeId(ordinal)
        : yield* createChildNode(ordinal, rootNodeId(ordinal), options.childNode);
    const base = itemBase(ordinal, nodeId);
    const id = TurnItemId.make(`item:${suffix}:compaction-${base.ordinal}`);
    yield* store.apply({
      id: EventId.make(`event:${suffix}:compaction-${base.ordinal}`),
      type: "turn-item.updated",
      threadId,
      runId: runId(ordinal),
      nodeId: base.nodeId,
      driver,
      occurredAt: at(ordinal),
      payload: { ...base, id, type: "compaction", driver },
    });
    return id;
  });

  /** What a turn of run `ordinal` would be reminded of. */
  const pending = (
    ordinal: number,
    providerThreadId: ProviderThreadId = mainProviderThread,
    reader?: ProjectionStore.ProjectionStoreV2Shape,
    disabledSkills: ReadonlyArray<string> = [],
  ) =>
    Effect.gen(function* () {
      const reminder = yield* loadPostCompactionSkills(
        reader ?? (yield* ProjectionStore.ProjectionStoreV2),
        { threadId, providerThreadId, currentRunId: runId(ordinal), disabledSkills },
      );
      return reminder?.skills.map((skill) => skill.path ?? `name:${skill.name}`);
    });

  return { run, read, shell, compaction, pending };
});

describe("stored post-compaction skills", () => {
  it.effect("fires once after a compaction and never without one", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("once");
      yield* thread.run(1);
      yield* thread.read(1, "/s/pdf/SKILL.md");
      yield* thread.shell(1, "cat /s/review/SKILL.md");
      // No compaction yet: the fast path returns nothing.
      assert.isUndefined(yield* thread.pending(2));

      yield* thread.run(2, { text: "/compact" });
      yield* thread.compaction(2, { childNode: "system" });
      const store = yield* ProjectionStore.ProjectionStoreV2;
      const reminder = yield* loadPostCompactionSkills(store, {
        threadId: ThreadId.make("thread:once"),
        providerThreadId: mainProviderThread,
        currentRunId: RunId.make("run:once:3"),
        disabledSkills: [],
      });
      assert.deepEqual(reminder, {
        skills: [{ path: "/s/review/SKILL.md" }, { path: "/s/pdf/SKILL.md" }],
      });

      // Run 3 got the reminder and completed, so run 4 gets none.
      yield* thread.run(3);
      assert.isUndefined(yield* thread.pending(4));
      // Another provider thread never sees this compaction.
      assert.isUndefined(yield* thread.pending(4, ProviderThreadId.make("provider-thread:other")));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("survives a restart and does not fire for a thread that was never compacted", () =>
    Effect.gen(function* () {
      const compacted = yield* makeThread("restart");
      yield* compacted.run(1);
      yield* compacted.read(1, "/s/pdf/SKILL.md");
      yield* compacted.run(2, { text: "/compact" });
      yield* compacted.compaction(2);
      const plain = yield* makeThread("plain");
      yield* plain.run(1);
      yield* plain.read(1, "/s/pdf/SKILL.md");

      // A new store over the same database stands in for a restarted server.
      const reopened = yield* ProjectionStore.ProjectionStoreV2.pipe(
        Effect.provide(ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layerDigest))),
      );
      assert.deepEqual(yield* compacted.pending(3, mainProviderThread, reopened), [
        "/s/pdf/SKILL.md",
      ]);
      assert.isUndefined(yield* plain.pending(2, mainProviderThread, reopened));
      yield* compacted.run(3);
      assert.isUndefined(yield* compacted.pending(4, mainProviderThread, reopened));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("stays pending through failed turns, slash commands and dropped prompts", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("retry");
      yield* thread.run(1);
      yield* thread.read(1, "/s/pdf/SKILL.md");
      yield* thread.run(2);
      // An automatic compaction inside a turn: that turn's own completion does not deliver it.
      yield* thread.compaction(2);
      let ordinal = 3;
      for (const options of [
        { status: "failed" },
        { status: "cancelled" },
        { status: "interrupted" },
        { status: "rolled_back" },
        { text: "/compact" },
        { text: "  /review now" },
        { promptDropped: true },
        { restartContinuation: true },
        { providerWake: true },
      ] as const) {
        yield* thread.run(ordinal, options);
        assert.deepEqual(yield* thread.pending(ordinal + 1), ["/s/pdf/SKILL.md"], `run ${ordinal}`);
        ordinal += 1;
      }
      // A path is not a command, so this prompt received the reminder.
      yield* thread.run(ordinal, { text: "/Users/me/notes.md has the plan" });
      assert.isUndefined(yield* thread.pending(ordinal + 1));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a held run that ended before the compaction does not deliver it", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("held");
      yield* thread.run(1);
      yield* thread.read(1, "/s/pdf/SKILL.md");
      // Run 2 completes at minute 2.5, before run 3's compaction at minute 3.1.
      yield* thread.run(3, { text: "/compact" });
      yield* thread.compaction(3);
      yield* thread.run(2);
      assert.deepEqual(yield* thread.pending(4), ["/s/pdf/SKILL.md"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("a second compaction still remembers skills loaded before the first", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("second");
      yield* thread.run(1);
      yield* thread.read(1, "/s/old/SKILL.md");
      yield* thread.run(2, { text: "/compact" });
      yield* thread.compaction(2);
      yield* thread.run(3, { skillRecord: "composer-skill" });
      yield* thread.run(4, { text: "/compact" });
      yield* thread.compaction(4, { childNode: "tool_call" });
      assert.deepEqual(yield* thread.pending(5), ["name:composer-skill", "/s/old/SKILL.md"]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("does not remind of a skill turned off for the thread", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("disabled");
      yield* thread.run(1);
      yield* thread.read(1, "/s/pdf/SKILL.md");
      yield* thread.run(2, { skillRecord: "review" });
      yield* thread.run(3, { text: "/compact" });
      yield* thread.compaction(3);
      assert.deepEqual(yield* thread.pending(4, mainProviderThread, undefined, ["Review"]), [
        "/s/pdf/SKILL.md",
      ]);
      assert.isUndefined(
        yield* thread.pending(4, mainProviderThread, undefined, ["pdf", "review"]),
      );
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("leaves out a skill the agent loaded again after the compaction", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("reread");
      yield* thread.run(1);
      yield* thread.read(1, "/s/pdf/SKILL.md");
      yield* thread.read(1, "/s/review/SKILL.md");
      yield* thread.run(2, { text: "/compact" });
      yield* thread.compaction(2);
      // A failed turn re-read one of them before ending.
      yield* thread.run(3, { status: "failed" });
      yield* thread.shell(3, "sed -n '1,80p' /s/pdf/SKILL.md");
      assert.deepEqual(yield* thread.pending(4), ["/s/review/SKILL.md"]);
      yield* thread.read(3, "/s/review/SKILL.md");
      assert.isUndefined(yield* thread.pending(4));
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reads only the current conversation of the root agent", () =>
    Effect.gen(function* () {
      const thread = yield* makeThread("scope");
      yield* thread.run(1);
      yield* thread.read(1, "/s/before-clear/SKILL.md");
      // `/clear`: run 2 starts a new conversation on the same provider thread.
      yield* thread.run(2, { fresh: true });
      yield* thread.read(2, "/s/kept/SKILL.md");
      yield* thread.read(2, "/s/subagent/SKILL.md", { subagent: true });
      yield* thread.read(2, "/s/child-item/SKILL.md", { childItem: true });
      yield* thread.run(3, { status: "rolled_back" });
      yield* thread.read(3, "/s/rolled-back/SKILL.md");
      // A scheduled fresh-session run is a side conversation and does not move the boundary.
      yield* thread.run(4, { fresh: true, scheduled: true });
      yield* thread.read(4, "/s/scheduled/SKILL.md");
      yield* thread.run(5, { text: "/compact" });
      yield* thread.compaction(5);
      assert.deepEqual(yield* thread.pending(6), ["/s/kept/SKILL.md"]);

      // A compaction before the latest boundary is out of scope.
      yield* thread.run(7, { fresh: true });
      assert.isUndefined(yield* thread.pending(8));
    }).pipe(Effect.provide(layerTest)),
  );
});
