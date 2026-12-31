import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import type { ServerConfig, ServerProviderAuthStatus } from "@t3tools/contracts/server";
import { describe, expect, it } from "vite-plus/test";

import {
  buildModelOptions,
  groupByProvider,
  findModelOption,
  isModelSelectionUnavailable,
} from "./modelOptions.ts";

const makeConfig = (hiddenModels: ReadonlyArray<string>) =>
  ({
    providers: [
      {
        instanceId: "codex",
        driver: "codex",
        displayName: "Codex",
        enabled: true,
        installed: true,
        auth: { status: "authenticated" },
        models: ["a", "b", "c"].map((slug) => ({ slug, name: slug, isCustom: false })),
      },
    ],
    settings: {
      providerInstances: {},
      projectSettingsOverrides: {},
      providerModelPreferences: { codex: { hiddenModels, modelOrder: [] } },
    },
  }) as unknown as ServerConfig;

const select = (model: string) => ({ instanceId: "codex", model }) as ModelSelection;
const keys = (options: ReturnType<typeof buildModelOptions>) => options.map((o) => o.key);

describe("buildModelOptions", () => {
  it("reuses one list across visible selections", () => {
    const config = makeConfig(["c"]);
    const first = buildModelOptions(config, select("a"), null);
    expect(buildModelOptions(config, select("b"), null)).toBe(first);
    expect(keys(first)).toEqual(["codex:a", "codex:b"]);
  });

  it("keeps a selected hidden model listed", () => {
    const config = makeConfig(["c"]);
    buildModelOptions(config, select("a"), null);
    expect(keys(buildModelOptions(config, select("c"), null))).toEqual([
      "codex:a",
      "codex:b",
      "codex:c",
    ]);
    expect(keys(buildModelOptions(config, select("b"), null))).toEqual(["codex:a", "codex:b"]);
  });

  it("preserves official ACP provider icon URLs on options and groups", () => {
    const iconUrl = "https://cdn.agentclientprotocol.com/registry/v1/latest/devin.svg";
    const config = {
      providers: [
        {
          instanceId: "acpRegistry_devin",
          driver: "acpRegistry",
          displayName: "Devin",
          iconUrl,
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "swe-2-flash", name: "SWE-2 Flash", isCustom: false }],
        },
        {
          instanceId: "codex",
          driver: "codex",
          displayName: "Codex",
          enabled: true,
          installed: true,
          auth: { status: "authenticated" },
          models: [{ slug: "gpt", name: "GPT", isCustom: false }],
        },
      ],
      settings: {
        providerInstances: {
          acpRegistry_devin: { enabled: true, driver: "acpRegistry" },
        },
        projectSettingsOverrides: {},
        providerModelPreferences: {},
      },
    } as unknown as ServerConfig;

    const options = buildModelOptions(config, null, null);
    expect(options.map((o) => [o.providerKey, o.providerIconUrl])).toEqual([
      ["acpRegistry_devin", iconUrl],
      ["codex", null],
    ]);

    const groups = groupByProvider(options);
    expect(groups.map((g) => [g.providerKey, g.providerIconUrl])).toEqual([
      ["acpRegistry_devin", iconUrl],
      ["codex", null],
    ]);
  });
});

const instanceId = ProviderInstanceId.make("google_work");
const selection = { instanceId, model: "saved" };

function configFor(status: ServerProviderAuthStatus, models: readonly string[]): ServerConfig {
  return {
    settings: {
      ...DEFAULT_SERVER_SETTINGS,
      defaultModelSelection: selection,
      providerInstances: { [instanceId]: { driver: "antigravity", enabled: true } },
    },
    providers: [
      {
        instanceId,
        driver: "antigravity",
        enabled: true,
        installed: true,
        auth: { status },
        models: models.map((slug) => ({
          slug,
          name: slug,
          aliases: [selection.model],
          isCustom: false,
          capabilities: null,
        })),
      },
    ],
  } as unknown as ServerConfig;
}

describe("Nitro model selection", () => {
  it("keeps a saved default while auth is unchecked and rejects it once sign-in is required", () => {
    const checking = configFor("unknown", []);
    expect(isModelSelectionUnavailable(checking, selection, null)).toBe(false);

    const signedOut = configFor("unauthenticated", ["current"]);
    expect(isModelSelectionUnavailable(signedOut, selection, null)).toBe(true);
  });

  it("matches the saved alias to the new catalog row after a refresh", () => {
    expect(isModelSelectionUnavailable(configFor("authenticated", []), selection, null)).toBe(true);
    const refreshed = configFor("authenticated", ["current"]);
    const options = buildModelOptions(refreshed, selection, null);
    expect(isModelSelectionUnavailable(refreshed, selection, null)).toBe(false);
    expect(findModelOption(refreshed, options, selection)?.selection).toEqual({
      instanceId,
      model: "current",
    });
  });
});
