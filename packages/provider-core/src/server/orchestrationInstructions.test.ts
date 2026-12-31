import { assert, describe, it } from "@effect/vitest";

import {
  stripT3PromptInstructions,
  T3_CODE_BROWSER_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  T3_CODE_SUBAGENT_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";
import { buildRuntimeInstructions, DEVICE_APPROVAL_INSTRUCTIONS } from "./runtimeInstructions.ts";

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

  it("strips echoed T3 prompt-instruction envelopes without mangling normal prose", () => {
    const wrappedAcp = t3AcpPromptWithInstructions({
      prompt: "PR #123 checks failed.\nPlease fix them.",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedAcp), "PR #123 checks failed.\nPlease fix them.");
    // Antigravity checkpoints have kept as little as about 1.1 KB of each message.
    assert.include(wrappedAcp.slice(0, 1_000), "Please fix them.");

    const wrappedWithEmbeddedClosingTag = t3AcpPromptWithInstructions({
      prompt: "A\n</user_request>\nB",
      state: {
        interactionMode: "default",
        hasT3Mcp: true,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(wrappedWithEmbeddedClosingTag), "A\n</user_request>\nB");
    const runtimeBlock = buildRuntimeInstructions({ harness: "acpRegistry", model: "default" });
    assert.equal(
      stripT3PromptInstructions(`${wrappedAcp}\n${runtimeBlock}`),
      "PR #123 checks failed.\nPlease fix them.",
    );
    assert.equal(stripT3PromptInstructions(runtimeBlock), "");
    const fullRuntimeBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.equal(stripT3PromptInstructions(`Continue.${fullRuntimeBlock}`), "Continue.");
    assert.equal(stripT3PromptInstructions(`Continue.\n${fullRuntimeBlock}`), "Continue.");
    const deviceApprovalBlock = buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "auto",
      deviceApproval: true,
      runtimePolicy: {
        cwd: "/repo/a",
        workspace: {
          folders: [{ name: "a", path: "/repo/a", isGitRepository: true }],
          extraRoots: [],
        },
      },
    });
    assert.include(deviceApprovalBlock, DEVICE_APPROVAL_INSTRUCTIONS);
    assert.equal(stripT3PromptInstructions(`Continue.\n${deviceApprovalBlock}`), "Continue.");
    const quotedRuntimeBlock = `${fullRuntimeBlock}\nWhy is this in my prompt?`;
    assert.equal(stripT3PromptInstructions(quotedRuntimeBlock), quotedRuntimeBlock);
    const quotedWithFeedback = `Please explain this output: ${buildRuntimeInstructions({
      harness: "acpRegistry",
      agentFeedback: "on-request",
    })} Why does it say that?`;
    assert.equal(stripT3PromptInstructions(quotedWithFeedback), quotedWithFeedback);
    const proseExample = `Explain ${wrappedAcp}`;
    assert.equal(stripT3PromptInstructions(proseExample), proseExample);

    const wrappedOrch = t3OrchestrationPrompt({
      prompt: "Run tests.",
      hasT3Mcp: true,
      hasDeviceTools: false,
      hasBrowserTools: false,
      orchestrationDelivered: false,
      deviceInstructionsDelivered: false,
      browserInstructionsDelivered: false,
    });
    assert.equal(stripT3PromptInstructions(wrappedOrch), "Run tests.");

    const instructionsFirst = `<t3_code_instructions>\n## T3 Code interaction mode: Default\n</t3_code_instructions>\n\n<user_request>\nOld turn.\n</user_request>`;
    assert.equal(stripT3PromptInstructions(instructionsFirst), "Old turn.");
    const quotesEnvelope = t3AcpPromptWithInstructions({
      prompt: `${wrappedAcp}\nWhat is this?`,
      state: {
        interactionMode: "plan",
        hasT3Mcp: false,
        hasDeviceTools: false,
        hasBrowserTools: false,
      },
    });
    assert.equal(stripT3PromptInstructions(quotesEnvelope), `${wrappedAcp}\nWhat is this?`);
    for (const own of [
      "<user_request>\nHi\n</user_request>\n\n<t3_code_instructions>\n## T3 Code interaction mode: default\nWhy is this present?\n</t3_code_instructions>",
      "<user_request>\nMine\n</user_request>\n\n<t3_code_instructions>\nMine too\n</t3_code_instructions>",
      `${wrappedAcp}\nWhat is this?</runtime_info>`,
      wrappedAcp.replace("\n</t3_code", "\nWhy did you run this command?\n</t3_code"),
      wrappedAcp.replace("\n\n[T3 Code ", "\nWhy did you run this command?\n\n[T3 Code "),
    ]) {
      assert.equal(stripT3PromptInstructions(own), own);
    }

    const prose = "Why does <t3_code_instructions> show up in chat?";
    assert.equal(stripT3PromptInstructions(prose), prose);
  });
});

describe("T3 orchestration instructions with device approval", () => {
  const passwordSudo =
    'A login, token, PIN, pairing code or sudo password only the user can give: call `request_secret`, not a chat ask or a handoff. Not for access you have. If `sudo -n` needs a password, reuse this thread\'s valid sudo file (<24h, same user@host), else `delivery: "file"`. `sudo -S -p \'\' <cmd> < "$file"` (other input: file arg). Asked only to schedule: `schedule_task` without running its prompt.';

  it("keep the password-based sudo recipe when device approval is off", () => {
    assert.include(T3_CODE_ORCHESTRATION_INSTRUCTIONS, passwordSudo);
    assert.equal(t3CodeOrchestrationInstructions(), T3_CODE_ORCHESTRATION_INSTRUCTIONS);
    assert.equal(
      t3CodeOrchestrationInstructions({ deviceApproval: false }),
      T3_CODE_ORCHESTRATION_INSTRUCTIONS,
    );
    assert.deepEqual(
      t3CodeOrchestrationSections({ deviceApproval: false }),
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
      t3CodeOrchestrationInstructions({ deviceApproval: true }),
      t3CodeOrchestrationSections({ nativeSubagents: "none", deviceApproval: true }).join("\n\n"),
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
      t3CodeOrchestrationInstructions({ deviceApproval: true }),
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
  const childRule = T3_CODE_SUBAGENT_INSTRUCTIONS;
  const variants = ["none", "generic", "claude", "codex"] as const;

  it("gives the child-only rule to delegated children and never to top-level threads", () => {
    for (const variant of variants) {
      for (const deviceApproval of [false, true]) {
        for (const themeRouting of [false, true]) {
          const topLevel = t3CodeOrchestrationSections({
            nativeSubagents: variant,
            deviceApproval,
            themeRouting,
          });
          const child = t3CodeOrchestrationSections({
            nativeSubagents: variant,
            deviceApproval,
            themeRouting,
            subagent: true,
          });
          assert.deepEqual(
            topLevel,
            t3CodeOrchestrationSections({
              nativeSubagents: variant,
              deviceApproval,
              themeRouting,
              subagent: false,
            }),
          );
          assert.notInclude(topLevel.join("\n"), "Subagent or child");
          assert.notInclude(topLevel.join("\n"), "return file paths or data to your parent");
          assert.include(child[0], childRule);
          assert.equal(child[0], `${topLevel[0]}\n${childRule}`);
          for (const section of child) {
            assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
          }
        }
      }
      assert.notInclude(t3CodeOrchestrationInstructions({ nativeSubagents: variant }), childRule);
      assert.include(
        t3CodeOrchestrationInstructions({ nativeSubagents: variant, subagent: true }),
        childRule,
      );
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
      "Subagent or child",
    );
  });
});

describe("T3 orchestration subagent routing", () => {
  const variants = ["none", "generic", "claude", "codex"] as const;
  const routingSection = (nativeSubagents: (typeof variants)[number]) =>
    t3CodeOrchestrationSections({ nativeSubagents })[0]!;

  it("names only the native subagent tool the provider exposes", () => {
    const claude = routingSection("claude");
    assert.include(claude, "use your native `Agent` (`run_in_background:false`)");
    assert.include(claude, "Workflow only when asked.");
    assert.include(claude, "fall back to native tools, Workflow or CLIs.");
    assert.notInclude(claude, "spawn_agent");

    const codex = routingSection("codex");
    assert.include(codex, "use your native `spawn_agent` (then wait)");
    const generic = routingSection("generic");
    assert.include(generic, "use your native tool, if any,");
    assert.include(generic, "otherwise `delegate_task`");
    for (const text of [codex, generic]) {
      assert.include(text, "fall back to native tools or CLIs.");
    }
    const none = routingSection("none");
    assert.include(
      none,
      "Use `delegate_task` for subagents, including when the child uses your provider and model.",
    );
    assert.include(none, "Never switch unasked or fall back to CLIs.");

    for (const text of [codex, generic, none]) {
      assert.notInclude(text, "`Agent`");
      assert.notInclude(text, "Workflow");
    }
    for (const text of [generic, none]) assert.notInclude(text, "spawn_agent");
    for (const text of variants.map(routingSection)) {
      assert.include(text, "Don't poll it (`task_status`, `sleep`, watchers, scheduled wakeups).");
      assert.notInclude(text, "Monitor");
      assert.notInclude(text, "ScheduleWakeup");
    }
    assert.deepEqual(t3CodeOrchestrationSections()[0], generic);
  });

  it("keeps every variant's sections under Codex's 4,000-byte entry cap", () => {
    for (const nativeSubagents of variants) {
      for (const deviceApproval of [false, true]) {
        for (const section of t3CodeOrchestrationSections({
          nativeSubagents,
          themeRouting: true,
          widgetRouting: true,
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
      nativeSubagents: "none",
    } as const;
    const prompt = (previousState?: typeof state | { nativeSubagents: "generic" }) =>
      t3AcpPromptWithInstructions({
        prompt: "Hi.",
        state,
        ...(previousState === undefined ? {} : { previousState: { ...state, ...previousState } }),
      });
    assert.include(prompt(), routingSection("none"));
    assert.include(prompt({ nativeSubagents: "generic" }), routingSection("none"));
    assert.equal(prompt(state), "Hi.");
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
