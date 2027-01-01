import {
  ACP_SESSION_MODE_OPTION_ID,
  type ProviderOptionDescriptor,
} from "@t3tools/contracts/model";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider, ServerProviderModel } from "@t3tools/contracts/server";
import type { HiddenOptionValues } from "@t3tools/contracts/settings";
import { describe, expect, it } from "vite-plus/test";

import {
  filterOptionDescriptorsHiddenValues,
  filterProviderHiddenOptionValues,
  resolveEffectiveModelSelectionForHiddenOptions,
  resolveHiddenOptionValuesForModel,
} from "./hiddenOptionValues.ts";
import { getProviderOptionCurrentValue, getProviderOptionDescriptors } from "./model.ts";

type SelectDescriptor = Extract<ProviderOptionDescriptor, { type: "select" }>;

const select = (
  id: string,
  ids: ReadonlyArray<string>,
  extra: Partial<Omit<SelectDescriptor, "id" | "type" | "options">> & { default?: string } = {},
): SelectDescriptor => {
  const { default: defaultId, ...rest } = extra;
  return {
    id,
    label: id,
    type: "select",
    options: ids.map((choice) => ({
      id: choice,
      label: choice,
      ...(choice === defaultId ? { isDefault: true } : {}),
    })),
    ...rest,
  };
};

const model = (
  slug: string,
  optionDescriptors: ReadonlyArray<ProviderOptionDescriptor>,
  aliases?: ReadonlyArray<string>,
): ServerProviderModel => ({
  slug,
  name: slug,
  isCustom: false,
  capabilities: { optionDescriptors: [...optionDescriptors] },
  ...(aliases === undefined ? {} : { aliases: [...aliases] }),
});

const provider = (
  driver: string,
  models: ReadonlyArray<ServerProviderModel>,
  workspaceSnapshots?: ServerProvider["workspaceSnapshots"],
): Pick<ServerProvider, "driver" | "models" | "workspaceSnapshots"> => ({
  driver: ProviderDriverKind.make(driver),
  models,
  ...(workspaceSnapshots === undefined ? {} : { workspaceSnapshots }),
});

const selection = (slug: string, options?: Record<string, string | boolean>): ModelSelection => ({
  instanceId: ProviderInstanceId.make("instance"),
  model: slug,
  ...(options === undefined
    ? {}
    : { options: Object.entries(options).map(([id, value]) => ({ id, value })) }),
});

const hide = (descriptor: ProviderOptionDescriptor, ...values: ReadonlyArray<string>) =>
  filterOptionDescriptorsHiddenValues(
    [descriptor],
    new Map([[descriptor.id, new Set(values)]]),
  )[0]!;
const idsOf = (descriptor: ProviderOptionDescriptor | undefined) =>
  descriptor?.type === "select" ? descriptor.options.map(({ id }) => id) : undefined;
const defaultOf = (descriptor: ProviderOptionDescriptor) =>
  descriptor.type === "select" ? descriptor.options.find((o) => o.isDefault)?.id : undefined;

const claudeOpus = model(
  "claude-opus-5-6",
  [
    select("effort", ["low", "medium", "high", "xhigh", "max"], {
      role: "reasoning",
      default: "high",
    }),
    { id: "ultracode", label: "Ultracode", type: "boolean" },
  ],
  ["opus"],
);
const codexAstra = model("gpt-6.3-astra", [
  select("reasoningEffort", ["persistent", "ultra", "max", "xhigh", "high", "medium", "low"], {
    role: "reasoning",
    default: "xhigh",
    currentValue: "xhigh",
  }),
  select("serviceTier", ["default", "priority"], { default: "default", currentValue: "default" }),
]);
const geminiNeon = model("gemini-4-neon", [
  select("thinking_level", ["low", "medium", "high", "xhigh"], {
    role: "reasoning",
    default: "medium",
  }),
]);

describe("filterProviderHiddenOptionValues", () => {
  it.each([
    {
      driver: "claudeAgent",
      listed: claudeOpus,
      hidden: { "claude-opus-5-6": { effort: ["max"] } },
      left: ["low", "medium", "high", "xhigh"],
      becomes: "high",
    },
    {
      driver: "claudeAgent",
      listed: claudeOpus,
      // An alias, in any case, names the same model.
      hidden: { OPUS: { effort: ["high", "max"] } },
      left: ["low", "medium", "xhigh"],
      becomes: "xhigh",
    },
    {
      driver: "codex",
      listed: codexAstra,
      hidden: { "gpt-6.3-astra": { reasoningEffort: ["xhigh", "max", "ultra", "persistent"] } },
      left: ["high", "medium", "low"],
      becomes: "high",
    },
    {
      driver: "antigravity",
      listed: geminiNeon,
      hidden: { "gemini-4-neon": { thinking_level: ["xhigh"] } },
      left: ["low", "medium", "high"],
      becomes: "medium",
    },
    {
      driver: "acpRegistry",
      listed: model("agent/model", [
        select("thought_level", ["Low", "High", "Max"], { currentValue: "Max" }),
      ]),
      hidden: { "agent/model": { thought_level: ["Max"] } },
      left: ["Low", "High"],
      becomes: "High",
    },
    {
      driver: "openaiCompatible",
      listed: model("local/model", [select("reasoning", ["off", "on"], { default: "on" })]),
      hidden: { "local/model": { reasoning: [" on ", ""] } },
      left: ["off"],
      becomes: "off",
    },
  ])("leaves hidden values of $driver out, as $becomes", ({ driver, listed, hidden, ...want }) => {
    const other = model("other-model", listed.capabilities!.optionDescriptors!);
    const raw = provider(driver, [listed, other]);
    const shown = filterProviderHiddenOptionValues(raw, hidden);
    const descriptor = shown.models[0]!.capabilities!.optionDescriptors![0]!;
    expect(idsOf(descriptor)).toEqual(want.left);
    expect(getProviderOptionCurrentValue(descriptor)).toBe(want.becomes);
    expect(shown.models[1]).toBe(other);
    expect(idsOf(listed.capabilities!.optionDescriptors![0])).not.toEqual(want.left);
  });

  it("covers a folder's own models and returns an unaffected provider as it is", () => {
    const untouched = { cwd: "/plain", checkedAt: "", slashCommands: [], skills: [] };
    const raw = provider(
      "claudeAgent",
      [model("sonnet", [])],
      [untouched, { ...untouched, cwd: "/repo", models: [claudeOpus] }],
    );
    const shown = filterProviderHiddenOptionValues(raw, { opus: { effort: ["max"] } });
    expect(shown.models).toBe(raw.models);
    expect(shown.workspaceSnapshots?.[0]).toBe(untouched);
    expect(
      idsOf(shown.workspaceSnapshots?.[1]?.models?.[0]?.capabilities?.optionDescriptors?.[0]),
    ).toEqual(["low", "medium", "high", "xhigh"]);

    for (const hidden of [
      undefined,
      {},
      { opus: {} },
      { opus: { effort: [] } },
      { opus: { effort: ["nothing-listed"], ultracode: ["true"] } },
      { unlisted: { effort: ["max"] } },
    ] satisfies ReadonlyArray<HiddenOptionValues | undefined>) {
      expect(filterProviderHiddenOptionValues(raw, hidden)).toBe(raw);
    }
  });

  it("unions the values hidden under every name of a model", () => {
    const hidden = resolveHiddenOptionValuesForModel(claudeOpus, "claudeAgent", {
      "claude-opus-5-6": { effort: ["max"] },
      Opus: { effort: ["xhigh"] },
      sonnet: { effort: ["low"] },
    });
    expect([...hidden]).toEqual([["effort", new Set(["max", "xhigh"])]]);
  });
});

describe("filterOptionDescriptorsHiddenValues", () => {
  it.each([
    { ids: ["low", "medium", "high", "max"], order: "ascending" },
    { ids: ["max", "high", "medium", "low"], order: "descending" },
  ])("moves a hidden default effort to the strongest one left ($order)", ({ ids }) => {
    const filtered = hide(select("effort", ids, { default: "max", currentValue: "max" }), "max");
    expect(defaultOf(filtered)).toBe("high");
    expect(filtered.currentValue).toBe("high");
  });

  it("moves another hidden default to its nearest neighbour", () => {
    const windows = (hiddenDefault: string) =>
      select("contextWindow", ["200k", "500k", "1m"], { default: hiddenDefault });
    expect(defaultOf(hide(windows("1m"), "1m"))).toBe("500k");
    expect(defaultOf(hide(windows("200k"), "200k"))).toBe("500k");
  });

  it("keeps a visible default, and lets it replace a hidden current value", () => {
    const filtered = hide(
      select("effort", ["low", "medium", "high", "max"], { default: "low", currentValue: "max" }),
      "max",
    );
    expect(defaultOf(filtered)).toBe("low");
    expect(filtered.currentValue).toBe("low");
  });

  it("never falls back to a value that only works from the prompt", () => {
    const filtered = hide(
      select("effort", ["low", "high", "max", "ultra"], {
        default: "max",
        promptInjectedValues: ["max", "ultra"],
      }),
      "max",
    );
    expect(filtered).toMatchObject({ promptInjectedValues: ["ultra"] });
    expect(defaultOf(filtered)).toBe("high");
  });

  it("ignores a rule that would leave nothing to pick", () => {
    const efforts = select("effort", ["low", "high"], { default: "high" });
    expect(hide(efforts, "low", "high")).toBe(efforts);
    const prompted = select("effort", ["low", "ultra"], { promptInjectedValues: ["ultra"] });
    expect(hide(prompted, "low")).toBe(prompted);
  });

  it.each([
    select("agent_mode", ["ask", "yolo"], { role: "mode", default: "ask", currentValue: "ask" }),
    select(ACP_SESSION_MODE_OPTION_ID, ["ask", "yolo"], { default: "ask", currentValue: "ask" }),
  ])("never picks another agent mode for a hidden one ($id)", (modes) => {
    const filtered = hide(modes, "ask");
    expect(idsOf(filtered)).toEqual(["yolo"]);
    expect(defaultOf(filtered)).toBeUndefined();
    expect(filtered).not.toHaveProperty("currentValue");
    expect(hide(modes, "yolo").currentValue).toBe("ask");
  });
});

describe("resolveEffectiveModelSelectionForHiddenOptions", () => {
  const resolve = (
    driver: string,
    listed: ServerProviderModel,
    picked: ModelSelection,
    hidden: Record<string, ReadonlyArray<string>>,
  ) =>
    resolveEffectiveModelSelectionForHiddenOptions({
      selection: picked,
      rawProvider: provider(driver, [listed]),
      hiddenOptionValues: { [listed.slug]: hidden },
    });

  it.each([
    {
      name: "a hidden pick runs the strongest effort left, in place",
      driver: "codex",
      listed: codexAstra,
      hidden: { reasoningEffort: ["xhigh", "max", "ultra", "persistent"] },
      picked: selection("gpt-6.3-astra", { reasoningEffort: "ultra", serviceTier: "priority" }),
      runs: selection("gpt-6.3-astra", { reasoningEffort: "high", serviceTier: "priority" }),
    },
    {
      name: "a hidden native default is named, since the adapter would fill it in",
      driver: "codex",
      listed: codexAstra,
      hidden: { reasoningEffort: ["xhigh", "max", "ultra", "persistent"] },
      picked: selection("gpt-6.3-astra"),
      runs: selection("gpt-6.3-astra", { reasoningEffort: "high" }),
    },
    {
      name: "Fast saved as `fast` is the hidden `priority`",
      driver: "codex",
      listed: codexAstra,
      hidden: { serviceTier: ["priority"] },
      picked: selection("gpt-6.3-astra", { serviceTier: "fast" }),
      runs: selection("gpt-6.3-astra", { serviceTier: "default" }),
    },
    {
      name: "Fast saved as the older toggle is too",
      driver: "codex",
      listed: codexAstra,
      hidden: { serviceTier: ["priority"] },
      picked: selection("gpt-6.3-astra", { fastMode: true }),
      runs: selection("gpt-6.3-astra", { serviceTier: "default" }),
    },
    {
      name: "the older Ultracode effort ran at a hidden xhigh",
      driver: "claudeAgent",
      listed: claudeOpus,
      hidden: { effort: ["xhigh", "max"] },
      picked: selection("opus", { effort: "ultracode" }),
      runs: selection("opus", { effort: "high" }),
    },
    {
      name: "an older Antigravity id ends in a hidden level",
      driver: "antigravity",
      listed: geminiNeon,
      hidden: { thinking_level: ["xhigh"] },
      picked: selection("gemini-4-neon-xhigh", { other: true }),
      runs: selection("gemini-4-neon", { other: true, thinking_level: "medium" }),
    },
    {
      name: "a hidden agent mode is dropped, not swapped",
      driver: "acpRegistry",
      listed: model("agent/model", [
        select(ACP_SESSION_MODE_OPTION_ID, ["ask", "yolo"], { currentValue: "ask" }),
      ]),
      hidden: { [ACP_SESSION_MODE_OPTION_ID]: ["yolo"] },
      picked: selection("agent/model", { [ACP_SESSION_MODE_OPTION_ID]: "yolo" }),
      runs: selection("agent/model"),
    },
  ])("$name", ({ driver, listed, hidden, picked, runs }) => {
    expect(resolve(driver, listed, picked, hidden)).toEqual(runs);
  });

  it.each([
    {
      name: "a visible pick",
      driver: "claudeAgent",
      listed: claudeOpus,
      picked: selection("opus", { effort: "low" }),
      hidden: { effort: ["max"] },
    },
    {
      name: "an unset option whose own default is visible",
      driver: "claudeAgent",
      listed: claudeOpus,
      picked: selection("opus"),
      hidden: { effort: ["max"] },
    },
    {
      name: "a visible Antigravity level in the model id",
      driver: "antigravity",
      listed: geminiNeon,
      picked: selection("gemini-4-neon-high"),
      hidden: { thinking_level: ["medium", "xhigh"] },
    },
    {
      name: "a model the provider does not list",
      driver: "claudeAgent",
      listed: claudeOpus,
      picked: selection("claude-unlisted", { effort: "max" }),
      hidden: { effort: ["max"] },
    },
    {
      name: "a hidden agent mode the selection does not name",
      driver: "acpRegistry",
      listed: model("agent/model", [
        select("mode", ["ask", "yolo"], { role: "mode", currentValue: "ask" }),
      ]),
      picked: selection("agent/model"),
      hidden: { mode: ["ask"] },
    },
  ])("returns $name unchanged", ({ driver, listed, picked, hidden }) => {
    expect(resolve(driver, listed, picked, hidden)).toBe(picked);
  });

  it("reads the options of the folder the work runs in", () => {
    const here = model("opencode/model", [select("variant", ["low", "high"], { default: "high" })]);
    const machine = model("opencode/model", [select("variant", ["low", "high"])]);
    const rawProvider = provider(
      "opencode",
      [machine],
      [{ cwd: "/repo", checkedAt: "", slashCommands: [], skills: [], models: [here] }],
    );
    const picked = selection("opencode/model");
    const input = {
      selection: picked,
      rawProvider,
      hiddenOptionValues: { "opencode/model": { variant: ["high"] } },
    };
    expect(resolveEffectiveModelSelectionForHiddenOptions(input)).toBe(picked);
    expect(resolveEffectiveModelSelectionForHiddenOptions({ ...input, cwd: "/repo" })).toEqual(
      selection("opencode/model", { variant: "low" }),
    );
  });
});

it("shows a saved thread on the default left when its own pick is now hidden", () => {
  const shown = filterProviderHiddenOptionValues(provider("claudeAgent", [claudeOpus]), {
    opus: { effort: ["high", "max"] },
  });
  const [effort] = getProviderOptionDescriptors({
    caps: shown.models[0]!.capabilities!,
    selections: selection("opus", { effort: "max" }).options,
  });
  expect(getProviderOptionCurrentValue(effort)).toBe("xhigh");
});
