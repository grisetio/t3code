import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it.each([
    ["device", "## T3 Code devices"],
    ["browser", "## T3 Code browser"],
  ] as const)(
    "reach OpenCode and Cursor only when the session holds %s access",
    (tool, heading) => {
      const prompt = (input: {
        readonly granted: boolean;
        readonly orchestrationDelivered: boolean;
        readonly delivered: boolean;
      }) =>
        t3OrchestrationPrompt({
          prompt: "Check the login screen.",
          hasT3Mcp: true,
          hasDeviceTools: tool === "device" && input.granted,
          hasBrowserTools: tool === "browser" && input.granted,
          orchestrationDelivered: input.orchestrationDelivered,
          deviceInstructionsDelivered: tool === "device" && input.delivered,
          browserInstructionsDelivered: tool === "browser" && input.delivered,
        });
      const block =
        tool === "device"
          ? T3_CODE_DEVICE_TOOL_INSTRUCTIONS
          : T3_CODE_BROWSER_TOOL_INSTRUCTIONS.trim();
      assert.include(
        t3OrchestrationSystemPrompt(true, tool === "device", tool === "browser"),
        block,
      );
      assert.notInclude(t3OrchestrationSystemPrompt(true, false, false), heading);
      assert.isUndefined(t3OrchestrationSystemPrompt(false, true, true));

      assert.include(
        prompt({ granted: true, orchestrationDelivered: false, delivered: false }),
        block,
      );
      assert.notInclude(
        prompt({ granted: false, orchestrationDelivered: false, delivered: false }),
        heading,
      );

      const late = prompt({ granted: true, orchestrationDelivered: true, delivered: false });
      assert.include(late, block);
      assert.notInclude(late, T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
      assert.equal(
        prompt({ granted: true, orchestrationDelivered: true, delivered: true }),
        "Check the login screen.",
      );
    },
  );

  it("send a provider's own guidance to a conversation that already had the rest", () => {
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        browserInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
    for (const hasBrowserTools of [false, true]) {
      const next = { ...state, hasBrowserTools };
      const text = t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state: next,
        previousState: state,
      });
      assert.equal(text.includes("## T3 Code browser"), hasBrowserTools);
      assert.equal(
        t3AcpPromptWithInstructions({ prompt: "Again.", state: next, previousState: next }),
        "Again.",
      );
      assert.notInclude(
        t3AcpPromptWithInstructions({
          prompt: "No browser.",
          state,
          previousState: { ...state, hasBrowserTools: true },
        }),
        "## T3 Code browser",
      );
    }
    assert.include(withDevices, T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.equal(
      t3AcpPromptWithInstructions({ prompt: "Again.", state, previousState: state }),
      "Again.",
    );
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "## T3 Code devices");
    const withProxy = t3AcpPromptWithInstructions({
      prompt: "Render a chart.",
      state: { ...state, toolExposure: "deferred-proxy" },
    });
    assert.include(withProxy, "including `delegate_task`");
    assert.include(withProxy, "tool_call({ name, arguments })");
    assert.notInclude(t3AcpPromptWithInstructions({ prompt: "Hi.", state }), "tool_call(");
  });
});

describe("T3 orchestration instructions with device approval", () => {
  const passwordSudo =
    'A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Sudo: if `sudo -n <cmd>` needs a password, use `delivery: "file"` and run `sudo -S -p \'\' <cmd> < "$file"`; the password takes stdin, so give other input as a file argument. Asked only to schedule: `schedule_task` without running its prompt.';

  it("keep the password-based sudo recipe when device approval is off", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, passwordSudo);
    assert.equal(t3CodeOrchestrationInstructions(), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.equal(t3CodeOrchestrationInstructions(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.deepEqual(
      t3CodeOrchestrationSections(true, { deviceApproval: false }),
      t3CodeOrchestrationSections(),
    );
    assert.equal(
      t3OrchestrationSystemPrompt(true, true, false),
      t3OrchestrationSystemPrompt(true, true, false, false),
    );
  });

  it("drop only the password-based sudo recipe when device approval is on", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: true,
      hasBrowserTools: true,
    } as const;
    const outputs = [
      t3CodeOrchestrationInstructions(true),
      t3CodeOrchestrationSections(false, { deviceApproval: true }).join("\n\n"),
      t3OrchestrationSystemPrompt(true, true, true, true)!,
      t3OrchestrationPrompt({
        prompt: "Install it.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
        hasBrowserTools: false,
        browserInstructionsDelivered: false,
        deviceApproval: true,
      }),
      t3AcpPromptWithInstructions({
        prompt: "Install it.",
        state: { ...state, deviceApproval: true },
      }),
    ];
    for (const output of outputs) {
      assert.notInclude(output, "sudo -S");
      assert.notInclude(output, "sudo password");
      assert.include(
        output,
        "A login, token, PIN or pairing code only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Asked only to schedule: `schedule_task` without running its prompt.",
      );
    }
    assert.equal(
      t3CodeOrchestrationInstructions(true),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS.replace(
        passwordSudo,
        "A login, token, PIN or pairing code only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. Asked only to schedule: `schedule_task` without running its prompt.",
      ),
    );
  });

  it("reach ACP agents again when device approval changes mid-thread", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    assert.notEqual(
      t3AcpPromptWithInstructions({
        prompt: "Install it.",
        state: { ...state, deviceApproval: true },
        previousState: { ...state, deviceApproval: false },
      }),
      "Install it.",
    );
  });
});

describe("T3 orchestration thread role", () => {
  const childRule =
    "- As a subagent or child, do the work yourself. Start no subagents unless your task says to. Only the top-level thread is user-facing: never call `html_render` (return file paths or data to your parent).";
  const variants = ["none", "generic", "claude", "codex"] as const;

  it("gives the child-only rule to delegated children and never to top-level threads", () => {
    for (const variant of variants) {
      for (const deviceApproval of [false, true]) {
        for (const themeRouting of [false, true]) {
          const topLevel = t3CodeOrchestrationSections(variant, { deviceApproval, themeRouting });
          const child = t3CodeOrchestrationSections(variant, {
            deviceApproval,
            themeRouting,
            subagent: true,
          });
          assert.deepEqual(
            topLevel,
            t3CodeOrchestrationSections(variant, {
              deviceApproval,
              themeRouting,
              subagent: false,
            }),
          );
          assert.notInclude(topLevel.join("\n"), "As a subagent or child");
          assert.notInclude(topLevel.join("\n"), "return file paths or data to your parent");
          assert.include(child[0], childRule);
          assert.equal(child[0], `${topLevel[0]}\n${childRule}`);
          for (const section of child) {
            assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
          }
        }
      }
      assert.notInclude(t3CodeOrchestrationInstructions(false, variant), childRule);
      assert.include(t3CodeOrchestrationInstructions(false, variant, true), childRule);
    }
  });

  it("reaches every prompt helper only for delegated children", () => {
    for (const subagent of [false, true]) {
      const texts = [
        t3OrchestrationSystemPrompt(true, false, false, false, subagent)!,
        t3OrchestrationPrompt({
          prompt: "Hi.",
          hasT3Mcp: true,
          hasDeviceTools: false,
          hasBrowserTools: false,
          orchestrationDelivered: false,
          deviceInstructionsDelivered: false,
          browserInstructionsDelivered: false,
          subagent,
        }),
        t3AcpPromptWithInstructions({
          prompt: "Hi.",
          state: {
            interactionMode: "default",
            hasT3Mcp: true,
            hasDeviceTools: false,
            hasBrowserTools: false,
            subagent,
          },
        }),
      ];
      for (const text of texts) assert.equal(text.includes(childRule), subagent);
    }
    assert.notInclude(t3OrchestrationSystemPrompt(true, false, false)!, childRule);
    assert.notInclude(T3_CODE_ORCHESTRATION_INSTRUCTIONS, childRule);
  });

  it("resends ACP instructions when the thread role changes", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state: { ...state, subagent: false },
        previousState: state,
      }),
      "Again.",
    );
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state: { ...state, subagent: true },
        previousState: state,
      }),
      childRule,
    );
    assert.notInclude(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state,
        previousState: { ...state, subagent: true },
      }),
      "As a subagent or child",
    );
  });
});

describe("T3 orchestration subagent routing", () => {
  const variants = ["none", "generic", "claude", "codex"] as const;
  const routingSection = (nativeSubagents: (typeof variants)[number]) =>
    t3CodeOrchestrationSections(nativeSubagents)[0]!;

  it("names only the native subagent tool the provider exposes", () => {
    const claude = routingSection("claude");
    assert.include(claude, "use your native `Agent` (`run_in_background:false`)");
    assert.include(claude, "never a background `Agent`. Workflow only when asked.");
    assert.include(claude, "fall back to native tools, Workflow or CLIs.");
    assert.notInclude(claude, "spawn_agent");

    const codex = routingSection("codex");
    assert.include(codex, "use your native `spawn_agent` (then wait)");
    assert.include(codex, "fall back to native tools or CLIs.");

    const generic = routingSection("generic");
    assert.include(generic, "use your native tool (if available)");
    assert.include(generic, "otherwise use `delegate_task`");
    assert.include(generic, "fall back to native tools or CLIs.");

    const none = routingSection("none");
    assert.include(
      none,
      "Use `delegate_task` for subagents, including when the child uses your provider and model.",
    );
    assert.include(none, "Never switch unasked or fall back to CLIs.");
    assert.notInclude(none, "native");

    for (const text of [codex, generic, none]) {
      assert.notInclude(text, "`Agent`");
      assert.notInclude(text, "Workflow");
    }
    for (const text of [generic, none]) assert.notInclude(text, "spawn_agent");
  });

  it("keeps the polling rule free of provider tool names", () => {
    for (const variant of variants) {
      const text = routingSection(variant);
      assert.include(text, "Don't poll it (`task_status`, `sleep`, watchers, scheduled wakeups).");
      assert.notInclude(text, "Monitor");
      assert.notInclude(text, "ScheduleWakeup");
    }
  });

  it("maps the boolean form and defaults to generic", () => {
    assert.deepEqual(t3CodeOrchestrationSections(), t3CodeOrchestrationSections("generic"));
    assert.deepEqual(t3CodeOrchestrationSections(true), t3CodeOrchestrationSections("generic"));
    assert.deepEqual(t3CodeOrchestrationSections(false), t3CodeOrchestrationSections("none"));
    assert.equal(
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
      t3CodeOrchestrationInstructions(false, "generic"),
    );
  });

  it("keeps every variant's sections under Codex's 4,000-byte entry cap", () => {
    for (const variant of variants) {
      for (const deviceApproval of [false, true]) {
        for (const section of t3CodeOrchestrationSections(variant, {
          themeRouting: true,
          deviceApproval,
        })) {
          assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
        }
      }
    }
  });

  it("injects the ACP agent's variant and resends only when it changes", () => {
    const state = {
      interactionMode: "default",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
    } as const;
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state: { ...state, nativeSubagents: "none" } }),
      routingSection("none"),
    );
    assert.include(
      t3AcpPromptWithInstructions({ prompt: "Hi.", state }),
      routingSection("generic"),
    );
    assert.equal(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state: { ...state, nativeSubagents: "generic" },
        previousState: state,
      }),
      "Again.",
    );
    const switched = t3AcpPromptWithInstructions({
      prompt: "Again.",
      state: { ...state, nativeSubagents: "none" },
      previousState: { ...state, nativeSubagents: "generic" },
    });
    assert.include(switched, routingSection("none"));
    assert.include(
      t3AcpPromptWithInstructions({
        prompt: "Again.",
        state,
        previousState: { ...state, nativeSubagents: "none" },
      }),
      routingSection("generic"),
    );
  });
});

it("distinguishes committed and dirty uploads for remote delegates", () => {
  for (const field of [
    "hostCapabilities",
    "platform",
    "tags",
    'syncCheckout:"head"',
    '"working-tree"',
  ]) {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, field);
  }
});
