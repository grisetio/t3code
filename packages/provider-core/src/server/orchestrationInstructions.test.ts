import { assert, describe, it } from "@effect/vitest";

import {
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
  T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH,
  T3_CODE_ORCHESTRATION_INSTRUCTIONS,
  t3AcpPromptWithInstructions,
  t3CodeOrchestrationInstructions,
  t3CodeOrchestrationSections,
  t3OrchestrationPrompt,
  t3OrchestrationSystemPrompt,
} from "./orchestrationInstructions.ts";

describe("T3 device instructions", () => {
  it("route device work through device_open and give Claude the line that loads the tools", () => {
    for (const intent of [
      "`device_list`",
      "`device_open`",
      "`agent-device`",
      "ssh",
      "`hostId`",
      "`deviceId`",
    ]) {
      assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, intent);
    }
    // device_open rejects `id`, which is only device_list's field for the device.
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "`id`");
    assert.notInclude(T3_CODE_DEVICE_TOOL_INSTRUCTIONS, "ToolSearch");
    const loadLine =
      " Load them with ToolSearch `select:mcp__t3-code__device_list,mcp__t3-code__device_open,mcp__t3-code__device_screenshot,mcp__t3-code__device_close`.";
    assert.include(T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH, loadLine);
    assert.equal(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS_WITH_TOOL_SEARCH.replace(loadLine, ""),
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
    );
  });

  it("open the app before the returned command's snapshots, screenshots and input", () => {
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "its snapshots, screenshots and input need `open <app>` first,",
    );
  });

  it("keep the failure rule from taking over or closing a session another thread holds", () => {
    // agent-device's DEVICE_IN_USE advice is to rerun with the owner's --session or close it first.
    assert.include(
      T3_CODE_DEVICE_TOOL_INSTRUCTIONS,
      "follow its advice once, but never reuse or close another session unless the user explicitly asked; if it still fails,",
    );
  });

  it("reach OpenCode and Cursor only when the session holds device access", () => {
    assert.include(t3OrchestrationSystemPrompt(true, true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(t3OrchestrationSystemPrompt(true, false), "## T3 Code devices");
    assert.isUndefined(t3OrchestrationSystemPrompt(false, true));

    const firstRun = (hasDeviceTools: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
      });
    assert.include(firstRun(true), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(firstRun(false), "## T3 Code devices");

    const laterRun = (deviceInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: true,
        orchestrationDelivered: true,
        deviceInstructionsDelivered,
      });
    assert.include(laterRun(false), T3_CODE_DEVICE_TOOL_INSTRUCTIONS);
    assert.notInclude(laterRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(laterRun(true), "Check the login screen.");

    // A provider's own guidance reaches a conversation that already had the rest.
    const providerRun = (providerInstructionsDelivered: boolean) =>
      t3OrchestrationPrompt({
        prompt: "Check the login screen.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: true,
        deviceInstructionsDelivered: false,
        providerInstructions: "Mark awaited shells.",
        providerInstructionsDelivered,
      });
    assert.include(providerRun(false), "Mark awaited shells.");
    assert.notInclude(providerRun(false), T3_CODE_ORCHESTRATION_INSTRUCTIONS.trim());
    assert.equal(providerRun(true), "Check the login screen.");
  });

  it("reach ACP agents again when device access changes mid-thread", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    const withDevices = t3AcpPromptWithInstructions({
      prompt: "Check the login screen.",
      state: { ...state, hasDeviceTools: true },
      previousState: state,
    });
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
    assert.deepEqual(t3CodeOrchestrationSections(true, false), t3CodeOrchestrationSections());
    assert.equal(
      t3OrchestrationSystemPrompt(true, true, false),
      t3OrchestrationSystemPrompt(true, true),
    );
  });

  it("drop only the password-based sudo recipe when device approval is on", () => {
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: true } as const;
    const outputs = [
      t3CodeOrchestrationInstructions(true),
      t3CodeOrchestrationSections(false, true).join("\n\n"),
      t3OrchestrationSystemPrompt(true, true, true)!,
      t3OrchestrationPrompt({
        prompt: "Install it.",
        hasT3Mcp: true,
        hasDeviceTools: false,
        orchestrationDelivered: false,
        deviceInstructionsDelivered: false,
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
    const state = { interactionMode: "default", hasT3Mcp: true, hasDeviceTools: false } as const;
    assert.notEqual(
      t3AcpPromptWithInstructions({
        prompt: "Install it.",
        state: { ...state, deviceApproval: true },
        previousState: { ...state, deviceApproval: false },
      }),
      "Install it.",
    );
  });

  it("tell subagents only the top-level thread is user-facing and keep sections under 4,000 bytes", () => {
    const sections = t3CodeOrchestrationSections(true, true);
    assert.include(
      sections[0],
      "Only the top-level thread is user-facing: never call `html_render` (return file paths or data to your parent).",
    );
    for (const section of sections) {
      assert.isBelow(Buffer.byteLength(section, "utf8"), 4_000);
    }
  });
});
