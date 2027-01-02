import { expect, it } from "@effect/vitest";
import {
  CommandId,
  EnvironmentId,
  MessageId,
  ProjectId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as McpToolkitSupport from "../../../../testkit/McpToolkitSupport.ts";
import { CodexProviderCapabilities } from "../../../orchestration-v2/Adapters/CodexAdapterSupport.ts";
import * as Orchestrator from "../../../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../../../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderRegistry from "../../../provider/ProviderRegistry.ts";
import * as ProviderRegistryMock from "../../../provider/testUtils/providerRegistryMock.ts";
import * as McpInvocationContext from "../../McpInvocationContext.ts";
import * as McpToolAccess from "../../McpToolAccess.ts";
import { layer as layerHandlers, normalizeAnswerKeys, queueEntry } from "./handlers.ts";
import { ThreadToolkit } from "./tools.ts";

it("queueEntry shows a raw DEL and cuts queued text at a whole grapheme", () => {
  const runId = RunId.make("run-1");
  const entry = (text: string) =>
    queueEntry(
      {
        runs: [{ id: runId, status: "queued", userMessageId: MessageId.make("message-1") }],
        messages: [{ id: MessageId.make("message-1"), text }],
      } as unknown as Pick<OrchestrationV2ThreadProjection, "runs" | "messages">,
      runId,
      1000,
    );

  expect(entry(`${"a".repeat(999)}🇺🇸`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry(`${"a".repeat(999)}ကါ`)).toMatchObject({ text: "a".repeat(999), truncated: true });
  expect(entry("a".repeat(1000))).toMatchObject({ text: "a".repeat(1000), truncated: false });
  // regression: #43474 a raw DEL broke the Claude thread that read it.
  expect(entry("x\u007fy")).toMatchObject({ text: "x␡y", truncated: false });
});

it("normalizeAnswerKeys unwraps a quoted key only when it uniquely matches a question id", () => {
  expect(normalizeAnswerKeys({ '"0"': "Allow" }, new Set(["0"]))).toEqual({ "0": "Allow" });

  const withQuotes = 'Should I update "fs_backend.py"?';
  expect(
    normalizeAnswerKeys({ [JSON.stringify(withQuotes)]: "Yes" }, new Set([withQuotes])),
  ).toEqual({ [withQuotes]: "Yes" });
  expect(normalizeAnswerKeys({ [`"${withQuotes}"`]: "Yes" }, new Set([withQuotes]))).toEqual({
    [withQuotes]: "Yes",
  });

  for (const [answers, ids] of [
    [{ '"0"': "Literal" }, ['"0"']],
    [{ "0": "Direct", '"0"': "Quoted" }, ["0"]],
    [{ '"a\\"b"': "First", '"a"b"': "Second" }, ['a"b']],
    [{ '"99"': "Unknown" }, ["0"]],
  ] as const) {
    expect(normalizeAnswerKeys(answers, new Set(ids))).toBe(answers);
  }
});

it.effect("t3_queue edit keeps the context a person attached to the waiting message", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-5";
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-queue-edit",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    ProviderRegistryMock.layer([]),
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:queue-edit",
      thread: undefined,
      client: { sessionId: "queue-edit", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    const threadId = ThreadId.make("thread:queue-edit");
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:queue-edit"),
      title: "Queue edit",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: null,
      createdBy: "user",
      creationSource: "web",
    });
    const terminal = (id: string) =>
      ({
        version: 1,
        kind: "terminal",
        contextId: ComposerContextId.make(id),
        label: id,
        terminalId: id,
        terminalLabel: id,
        lineStart: 1,
        lineEnd: 1,
        text: `${id} failed`,
      }) as const;
    const [build, tests] = ["build", "tests"].map(
      (id) => `[${id}](t3-context://v1/terminal/${id})`,
    );
    for (const [id, text] of [
      ["active", "Work"],
      [
        "waiting",
        `Fix ${build} and ${tests} on [vps](t3-context://v1/environment/vps), then ${build} again`,
      ],
    ] as const) {
      yield* orchestrator.dispatch({
        type: "message.dispatch",
        commandId: CommandId.make(`send:${id}`),
        threadId,
        messageId: MessageId.make(id),
        text,
        attachments: [],
        // A record whose link was already gone from the text stays out.
        context: {
          version: 1,
          records: [
            ...["build", "tests", "removed"].map(terminal),
            {
              version: 1,
              kind: "environment",
              contextId: ComposerContextId.make("vps"),
              label: "vps",
              environmentId: EnvironmentId.make("vps"),
            },
          ],
        },
        dispatchMode: { type: id === "active" ? "start_immediately" : "queue_after_active" },
        createdBy: "user",
        creationSource: "web",
      });
    }
    const { runs } = yield* orchestrator.getThreadProjection(threadId);
    const queuedRunId = runs.find((run) => run.userMessageId === "waiting")!.id;
    const edit = Effect.fnUntraced(function* (text: string) {
      yield* toolkit
        .handle("t3_queue", { action: "edit", threadId, queuedRunId, text })
        .pipe(Stream.unwrap, Stream.runDrain);
      const { messages } = yield* orchestrator.getThreadProjection(threadId);
      return messages.find((message) => message.id === "waiting")!.text;
    });

    // The machine is a word of the old sentence, so it stays out.
    expect(yield* edit("Run the tests")).toBe(`Run the tests\n\n${build} ${tests}`);
    expect(yield* edit(`Fix ${tests} first`)).toBe(`Fix ${tests} first\n\n${build}`);
    expect(yield* edit(`${build}, then ${tests}`)).toBe(`${build}, then ${tests}`);
    // An empty edit stays refused instead of sending the links alone.
    expect(yield* edit(" ")).toBe(`${build}, then ${tests}`);
    // Compaction runs only when the command is the whole text.
    expect(yield* edit("/compact")).toBe("/compact");
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});

it.effect("t3_thread_configure refuses an option value its model does not offer", () => {
  const instanceId = ProviderInstanceId.make("codex");
  const model = "gpt-6.3-astra";
  const cwd = "/repo/configure";
  const threadId = ThreadId.make("thread:configure");
  // What the registry lists once the user hid the efforts above `high`.
  const withAgents = (agents: ReadonlyArray<string>): ServerProvider["models"][number] => ({
    slug: model,
    name: "Astra",
    isCustom: false,
    capabilities: {
      optionDescriptors: [
        {
          id: "reasoningEffort",
          label: "Reasoning",
          type: "select",
          role: "reasoning",
          options: [
            { id: "medium", label: "Medium" },
            { id: "high", label: "High", isDefault: true },
          ],
        },
        {
          id: "agent",
          label: "Agent",
          type: "select",
          options: agents.map((id) => ({ id, label: id })),
        },
      ],
    },
  });
  const provider: ServerProvider = {
    instanceId,
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    status: "ready",
    version: null,
    auth: { status: "authenticated" },
    checkedAt: "2026-01-01T00:00:00Z",
    models: [withAgents(["build"])],
    slashCommands: [],
    skills: [],
  };
  const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
    instanceId,
    driver: provider.driver,
    model,
    cwd: process.cwd(),
    capabilities: CodexProviderCapabilities,
    turns: [],
  });
  const layerRegistry = Layer.effect(
    ProviderRegistry.ProviderRegistry,
    Effect.map(ProviderRegistry.ProviderRegistry, (real) =>
      ProviderRegistry.ProviderRegistry.of({
        ...real,
        refreshWorkspaceSnapshot: () =>
          Effect.succeed([
            {
              ...provider,
              workspaceSnapshots: [
                {
                  cwd,
                  checkedAt: provider.checkedAt,
                  slashCommands: [],
                  skills: [],
                  models: [withAgents(["build", "reviewer"])],
                },
              ],
            },
          ]),
      }),
    ),
  ).pipe(Layer.provide(ProviderRegistryMock.layer([provider])));
  const layerDependencies = Layer.mergeAll(
    McpToolkitSupport.makeMcpTestBaseLayer({
      name: "mcp-thread-configure",
      adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
    }),
    layerRegistry,
    Layer.succeed(McpInvocationContext.McpInvocationContext, {
      environmentId: EnvironmentId.make("env-local"),
      requestNamespace: "client:configure",
      thread: undefined,
      client: { sessionId: "configure", label: "Test", access: "full-access" as const },
      issuedAt: 0,
      capabilities: new Set(["orchestration" as const]),
    }),
  );
  return Effect.gen(function* () {
    const orchestrator = yield* Orchestrator.OrchestratorV2;
    const toolkit = yield* ThreadToolkit;
    yield* orchestrator.dispatch({
      type: "thread.create",
      commandId: CommandId.make("create"),
      threadId,
      projectId: ProjectId.make("project:configure"),
      title: "Configure",
      modelSelection: { instanceId, model },
      runtimeMode: "full-access",
      interactionMode: "default",
      branch: null,
      worktreePath: cwd,
      createdBy: "user",
      creationSource: "web",
    });
    const configure = Effect.fnUntraced(function* (id: string, value: string) {
      const results = yield* toolkit
        .handle("t3_thread_configure", {
          threadId,
          modelSelection: { instanceId, model, options: [{ id, value }] },
        })
        .pipe(Stream.unwrap, Stream.runCollect);
      const { thread } = yield* orchestrator.getThreadProjection(threadId);
      return { result: results.at(-1)?.result, options: thread.modelSelection.options };
    });

    const refused = yield* configure("reasoningEffort", "ultra");
    expect(refused.result).toMatchObject({
      code: "invalid_request",
      message: expect.stringContaining("Option reasoningEffort must be one of: medium, high."),
    });
    expect(refused.options).toBeUndefined();
    expect((yield* configure("reasoningEffort", "medium")).options).toEqual([
      { id: "reasoningEffort", value: "medium" },
    ]);
    // Only this thread's folder lists the agent.
    expect((yield* configure("agent", "reviewer")).options).toEqual([
      { id: "agent", value: "reviewer" },
    ]);
  }).pipe(
    Effect.provide(
      McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(Layer.provideMerge(layerDependencies)),
    ),
  );
});

it.effect(
  "t3_thread_configure rejects hidden Antigravity thinking levels on suffixed model IDs",
  () => {
    const instanceId = ProviderInstanceId.make("antigravity");
    const driver = ProviderDriverKind.make("antigravity");
    const threadId = ThreadId.make("thread:configure-antigravity");
    const rawProvider: ServerProvider = {
      instanceId,
      driver,
      enabled: true,
      installed: true,
      status: "ready",
      version: null,
      auth: { status: "authenticated" },
      checkedAt: "2026-01-01T00:00:00Z",
      models: [
        {
          slug: "gemini-4-neon",
          name: "Gemini 4 Neon",
          isCustom: false,
          capabilities: {
            optionDescriptors: [
              {
                id: "thinking_level",
                label: "Thinking",
                type: "select",
                role: "reasoning",
                currentValue: "high",
                options: [
                  { id: "low", label: "Low" },
                  { id: "medium", label: "Medium" },
                  { id: "high", label: "High", isDefault: true },
                ],
              },
            ],
          },
        },
      ],
      slashCommands: [],
      skills: [],
    };
    const adapter = McpToolkitSupport.makeScriptedProviderAdapter({
      instanceId,
      driver,
      model: "gemini-4-neon",
      cwd: process.cwd(),
      capabilities: CodexProviderCapabilities,
      turns: [],
    });
    const layerDependencies = Layer.mergeAll(
      McpToolkitSupport.makeMcpTestBaseLayer({
        name: "mcp-thread-configure-antigravity",
        adapterRegistry: ProviderAdapterRegistry.layerSingle(adapter),
      }),
      ProviderRegistryMock.layer([rawProvider]),
      Layer.succeed(McpInvocationContext.McpInvocationContext, {
        environmentId: EnvironmentId.make("env-local"),
        requestNamespace: "client:configure-antigravity",
        thread: undefined,
        client: {
          sessionId: "configure-antigravity",
          label: "Test",
          access: "full-access" as const,
        },
        issuedAt: 0,
        capabilities: new Set(["orchestration" as const]),
      }),
    );
    return Effect.gen(function* () {
      const orchestrator = yield* Orchestrator.OrchestratorV2;
      const toolkit = yield* ThreadToolkit;
      yield* orchestrator.dispatch({
        type: "thread.create",
        commandId: CommandId.make("create-ag"),
        threadId,
        projectId: ProjectId.make("project:configure-ag"),
        title: "Configure Antigravity",
        modelSelection: { instanceId, model: "gemini-4-neon" },
        runtimeMode: "full-access",
        interactionMode: "default",
        branch: null,
        worktreePath: null,
        createdBy: "user",
        creationSource: "web",
      });
      const configure = Effect.fnUntraced(function* (
        model: string,
        options?: ReadonlyArray<{ readonly id: string; readonly value: string }>,
      ) {
        const results = yield* toolkit
          .handle("t3_thread_configure", {
            threadId,
            modelSelection: { instanceId, model, ...(options ? { options } : {}) },
          })
          .pipe(Stream.unwrap, Stream.runCollect);
        const { thread } = yield* orchestrator.getThreadProjection(threadId);
        return { result: results.at(-1)?.result, selection: thread.modelSelection };
      });

      const suffixedWithHiddenOption = yield* configure("gemini-4-neon-medium", [
        { id: "thinking_level", value: "xhigh" },
      ]);
      expect(suffixedWithHiddenOption.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          "Option thinking_level must be one of: low, medium, high.",
        ),
      });
      expect(suffixedWithHiddenOption.selection).toEqual({ instanceId, model: "gemini-4-neon" });

      const hiddenSuffixOnly = yield* configure("gemini-4-neon-xhigh");
      expect(hiddenSuffixOnly.result).toMatchObject({
        code: "invalid_request",
        message: expect.stringContaining(
          "Option thinking_level must be one of: low, medium, high.",
        ),
      });
      expect(hiddenSuffixOnly.selection).toEqual({ instanceId, model: "gemini-4-neon" });

      const allowedSuffix = yield* configure("gemini-4-neon-medium");
      expect(allowedSuffix.selection).toEqual({ instanceId, model: "gemini-4-neon-medium" });
    }).pipe(
      Effect.provide(
        McpToolAccess.HandlersLayer.layer(layerHandlers).pipe(
          Layer.provideMerge(layerDependencies),
        ),
      ),
    );
  },
);
