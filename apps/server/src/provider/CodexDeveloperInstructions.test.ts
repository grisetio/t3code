import * as NodeAssert from "node:assert/strict";
import { describe, it } from "vite-plus/test";

import {
  buildCodexAdditionalContext,
  CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES,
} from "./CodexDeveloperInstructions.ts";

describe("buildCodexAdditionalContext", () => {
  describe.each([
    { model: "custom-model", modelName: "Custom 🦊 Model", reasoningEffort: "xhigh" },
  ])("with runtime $model", (runtime) => {
    it.each([
      { browser: true, device: true },
      { browser: true, device: true, subagent: true },
    ])("keeps every entry within Codex's per-entry cap with tools %j", (availability) => {
      const context = buildCodexAdditionalContext(runtime, availability);

      for (const [key, entry] of Object.entries(context)) {
        // Codex counts ceil(UTF-8 bytes / 4) tokens, excluding keys and wrappers.
        const bytes = Buffer.byteLength(entry.value, "utf8");
        const limit = CODEX_ADDITIONAL_CONTEXT_VALUE_MAX_BYTES;
        NodeAssert.ok(
          bytes <= limit,
          `${key}: ${bytes} UTF-8 bytes exceeds Codex's ${limit}-byte per-entry cap by ${bytes - limit} bytes; split the instructions into separate entries to avoid silent truncation`,
        );
      }
    });
  });

  it("names spawn_agent only when Codex keeps its native subagents", () => {
    const orchestration = (nativeSubagents?: boolean) =>
      buildCodexAdditionalContext(
        { model: "gpt-6.1-sol" },
        {
          browser: false,
          device: false,
          ...(nativeSubagents === undefined ? {} : { nativeSubagents }),
        },
      ).t3_code_orchestration_01?.value ?? "";
    for (const native of [orchestration(), orchestration(true)]) {
      NodeAssert.match(native, /use your native `spawn_agent` \(then wait\)/);
      NodeAssert.doesNotMatch(native, /`Agent`|Workflow|Monitor/);
    }
    const shared = orchestration(false);
    NodeAssert.match(
      shared,
      /Use `delegate_task` for subagents, including when the child uses your provider and model\./,
    );
    NodeAssert.doesNotMatch(shared, /spawn_agent|native tool/);
  });

  it("gives the child-only rule to delegated children and never to top-level threads", () => {
    const text = (subagent?: boolean) =>
      Object.values(
        buildCodexAdditionalContext(
          { model: "gpt-6.1-sol" },
          { browser: true, device: true, ...(subagent === undefined ? {} : { subagent }) },
        ),
      )
        .map((entry) => entry.value)
        .join("\n");
    for (const topLevel of [text(), text(false)]) {
      NodeAssert.doesNotMatch(topLevel, /As a subagent or child|data to your parent/);
    }
    NodeAssert.match(
      text(true),
      /As a subagent or child, do the work yourself\. .*never call `html_render` \(return file paths or data to your parent\)\./,
    );
  });
});
