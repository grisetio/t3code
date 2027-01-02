import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
  UsageLimitSourceSnapshot,
} from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider } from "@t3tools/contracts/server";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";

import {
  type LimitAccount,
  collectExternalUsageLinks,
  collectLimitNotices,
  collectProviderUsageLimits,
  sameUsageLimitCommandCoverage,
  withUsageLimitsCommands,
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  limitPageWindows,
  elapsedShare,
  exhaustedUsageWindow,
  paceOf,
  paceRemainingPercent,
  usageLimitDisplayPercent,
  resolveNewThreadModelSelection,
  summarizeProviderUsage,
  unshownFailedHubAccounts,
} from "./usageLimits.ts";

const now = Date.parse("2026-09-03T12:00:00.000Z");

const window = {
  id: "five_hour",
  kind: "session",
  label: "Session",
  usedPercent: 40,
  windowDurationMins: 300,
  resetsAt: "2026-09-03T14:00:00.000Z",
} as const;

function provider(overrides: Partial<ServerProvider>): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make("codex"),
    driver: ProviderDriverKind.make("codex"),
    enabled: true,
    installed: true,
    version: null,
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-09-03T11:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

describe("new thread model fallback", () => {
  const selection = { instanceId: ProviderInstanceId.make("codex"), model: "gpt-6.1-sol" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "claude-fable-5-1" };
  const limited = provider({
    usageLimits: {
      checkedAt: "2026-09-03T11:00:00.000Z",
      windows: [{ ...window, usedPercent: 100 }],
    },
  });
  const available = provider({
    instanceId: fallback.instanceId,
    driver: ProviderDriverKind.make("claudeAgent"),
  });

  const defaults = {
    defaultSelection: selection,
    fallbackSelection: fallback,
    providers: [limited, available],
    now,
  };
  it.each([
    ["exhausted default", {}, fallback],
    ["explicit selection", { explicitSelection: selection }, selection],
    ["expired window", { now: Date.parse("2026-09-04T00:00:00Z") }, selection],
    [
      "environment disabled",
      {
        settings: {
          ...DEFAULT_SERVER_SETTINGS,
          providerInstances: {
            [fallback.instanceId]: { driver: available.driver, enabled: false, config: {} },
          },
        },
      },
      selection,
    ],
  ] as const)("resolves %s", (_name, overrides, expected) => {
    expect(resolveNewThreadModelSelection({ ...defaults, ...overrides }).selection).toEqual(
      expected,
    );
  });
  it.each([
    { enabled: false },
    { auth: { status: "unauthenticated" as const } },
    { usageLimits: limited.usageLimits },
  ])("rejects an unusable fallback: %j", (overrides) => {
    expect(
      resolveNewThreadModelSelection({
        ...defaults,
        providers: [limited, { ...available, ...overrides }],
      }).selection,
    ).toEqual(selection);
  });
  const monthlySpend = {
    id: "monthly_spend",
    kind: "monthly",
    label: "Monthly spend",
    usedPercent: 100,
  } as const;
  const spentSession = { ...window, usedPercent: 100 };
  it.each([
    [
      "with room in its plan windows",
      [
        { ...window, usedPercent: 18 },
        { id: "seven_day", kind: "weekly", label: "Weekly", usedPercent: 4 },
        monthlySpend,
      ],
      undefined,
      null,
    ],
    [
      "with an exhausted session",
      [monthlySpend, spentSession],
      spentSession,
      spentSession.resetsAt,
    ],
    ["with only a monthly spend cap", [monthlySpend], monthlySpend, null],
  ] as const)("resolves a Claude default %s", (_name, windows, expectedWindow, resetsAt) => {
    const claude = { ...available, usageLimits: { checkedAt: available.checkedAt, windows } };
    const result = resolveNewThreadModelSelection({
      defaultSelection: fallback,
      fallbackSelection: selection,
      providers: [claude, provider({})],
      now,
    });
    expect(result).toEqual(
      expectedWindow
        ? { selection, fallback: { provider: claude, resetsAt } }
        : { selection: fallback, fallback: null },
    );
    expect(exhaustedUsageWindow(claude, now)).toEqual(expectedWindow);
  });
  it("keeps a full allowance usable when it can go over", () => {
    const windows = [{ ...window, usedPercent: 100, overageAllowed: true }];
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows } }),
        now,
      ),
    ).toBeUndefined();
  });
  it("treats an unknown reset as exhausted", () => {
    const exhausted = { ...window, usedPercent: 100, resetsAt: undefined };
    expect(
      exhaustedUsageWindow(
        provider({ usageLimits: { checkedAt: limited.checkedAt, windows: [exhausted] } }),
        now,
      ),
    ).toEqual(exhausted);
  });
  it.each([
    ["cursor", ["autoPercentUsed"], "claude-opus-5-5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed"], "composer-2.5", false, undefined, undefined],
    ["cursor", ["autoPercentUsed", "apiPercentUsed"], "composer-2.5", true, undefined, undefined],
    ["codex", ["individual"], "gpt-5.5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "gemini-4-carbon", false, undefined, undefined],
    ["antigravity", ["3p-5h"], "claude-opus-5-5", true, undefined, undefined],
    ["antigravity", ["3p-5h"], "antigravity-default", false, undefined, undefined],
    ["antigravity", ["gemini-5h"], "antigravity-default", true, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode/big-pickle", false, undefined, undefined],
    ["opencode", ["go_weekly"], "opencode-go/big-pickle", true, undefined, undefined],
    ["opencode", ["budget_model"], "opencode/other", false, ["opencode/limited"], undefined],
    ["opencode", ["budget_model"], "opencode/limited", true, ["opencode/limited"], undefined],
    [
      "opencode",
      ["budget_all"],
      "anthropic/claude",
      false,
      undefined,
      ["opencode", "console-custom"],
    ],
    ["opencode", ["budget_all"], "opencode/model", true, undefined, ["opencode", "console-custom"]],
  ] as const)(
    "matches %s pools %s to %s",
    (driver, ids, model, usesFallback, modelIds, providerIds) => {
      const defaultSelection = { ...selection, model };
      expect(
        resolveNewThreadModelSelection({
          ...defaults,
          defaultSelection,
          providers: [
            provider({
              driver: ProviderDriverKind.make(driver),
              // Antigravity's saved default is an alias of the model the instance advertises.
              models: [
                {
                  slug: "gemini-4-carbon",
                  name: "Gemini 4 Carbon",
                  isCustom: false,
                  aliases: ["antigravity-default"],
                  capabilities: null,
                },
              ],
              usageLimits: {
                checkedAt: limited.checkedAt,
                windows: ids.map((id) => ({
                  ...window,
                  id,
                  usedPercent: 100,
                  ...(modelIds === undefined ? {} : { modelIds }),
                  ...(providerIds === undefined ? {} : { providerIds }),
                })),
              },
            }),
            available,
          ],
        }).selection,
      ).toEqual(usesFallback ? fallback : defaultSelection);
    },
  );
});

describe("pace", () => {
  it("shows consumed quota and elapsed pace when used display is selected", () => {
    expect(usageLimitDisplayPercent(80, false)).toBe(80);
    expect(usageLimitDisplayPercent(80, true)).toBe(20);
    expect(usageLimitDisplayPercent(40, true)).toBe(60);
    expect(usageLimitDisplayPercent(100, true)).toBe(0);
    expect(usageLimitDisplayPercent(0, true)).toBe(100);
  });
  it("places the clock three fifths through a five-hour window with two hours left", () => {
    expect(elapsedShare(window, now)).toBeCloseTo(0.6);
    expect(paceRemainingPercent(window, now)).toBe(40);
    expect(paceOf(window, now)).toBe("under");
    expect(paceOf({ ...window, usedPercent: 62 }, now)).toBe("on");
    expect(paceOf({ ...window, usedPercent: 80 }, now)).toBe("ahead");
  });
});

describe("pools", () => {
  const checkedAt = "2026-09-03T11:00:00.000Z";
  const weekly = {
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
    resetsAt: "2026-09-06T12:00:00.000Z",
  } as const;
  const claude = ProviderDriverKind.make("claudeAgent");
  const source = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "hub",
    checkedAt,
  };
  const laptop = { entry: { target: { label: "Laptop" } } };

  it("merges one account reported natively on two environments and by a hub into one entry", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      displayName: "Claude",
      auth: { status: "authenticated", email: "Same@example.com" },
      usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 40 }] },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [native] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...native,
                displayName: "Work",
                usageLimits: {
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, usedPercent: 55 }],
                },
              },
            ],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    plan: "Claude Subscription",
                    usageLimits: { checkedAt, windows: [{ ...window, usedPercent: 10 }] },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]).toMatchObject({
      key: "env-a:claude",
      displayName: "Work",
      namedBy: { environmentId: "env-b", instanceId: "claude" },
      sourceLabel: null,
      redeem: { environmentId: "env-b", input: { instanceId: "claude" } },
      environments: [
        { environmentId: "env-a", label: "Laptop" },
        { environmentId: "env-b", label: "Desktop" },
      ],
    });
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(55);
  });

  it("merges OpenCode Go limits from machines with the same API key", () => {
    const go = provider({
      driver: ProviderDriverKind.make("opencode"),
      instanceId: ProviderInstanceId.make("opencode"),
      auth: { status: "authenticated" },
      usageLimits: {
        checkedAt,
        credentialFingerprint: "shared-go-key",
        windows: [{ ...window, id: "go_rolling", usedPercent: 3 }],
      },
    });
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [go] } }],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: {
            providers: [
              {
                ...go,
                usageLimits: {
                  ...go.usageLimits!,
                  checkedAt: "2026-09-03T11:30:00.000Z",
                  windows: [{ ...window, id: "go_rolling", usedPercent: 4 }],
                },
              },
            ],
          },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts).toHaveLength(1);
    expect(accounts[0]?.environments).toEqual([
      { environmentId: "env-a", label: "Laptop" },
      { environmentId: "env-b", label: "Desktop" },
    ]);
    expect(collectLimitPools(accounts, now)[0]?.windows[0]?.members).toHaveLength(1);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(4);

    const differentKey = {
      ...go,
      usageLimits: { ...go.usageLimits!, credentialFingerprint: "other-go-key" },
    };
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: { providers: [differentKey] },
    });
    expect(collectLimitAccounts(input)).toHaveLength(2);

    input.set(EnvironmentId.make("env-a"), {
      ...laptop,
      serverConfig: {
        providers: [{ ...go, auth: { status: "authenticated", email: "same@example.com" } }],
      },
    });
    input.set(EnvironmentId.make("env-b"), {
      entry: { target: { label: "Desktop" } },
      serverConfig: {
        providers: [
          { ...differentKey, auth: { status: "authenticated", email: "SAME@example.com" } },
        ],
      },
    });
    expect(collectLimitAccounts(input)).toHaveLength(1);
  });

  it("takes windows from a fresher hub read but credits and redeem from the native instance", () => {
    const native = provider({
      driver: claude,
      instanceId: ProviderInstanceId.make("claude"),
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [{ ...window, usedPercent: 40 }],
        resetCredits: { availableCount: 2 },
      },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [native],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "claude-same@example.com.json",
                    driver: claude,
                    email: "same@example.com",
                    usageLimits: {
                      checkedAt: "2026-09-03T11:30:00.000Z",
                      windows: [{ ...window, usedPercent: 55 }],
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.windows[0]?.usedPercent).toBe(55);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-a", input: { instanceId: "claude" } });
    expect(account?.environments).toEqual([{ environmentId: "env-a", label: "Laptop" }]);
  });

  it("redeems on the environment whose snapshot supplied the credits on show", () => {
    const stale = provider({
      auth: { status: "authenticated", email: "same@example.com" },
      usageLimits: {
        checkedAt,
        windows: [window],
        resetCredits: { availableCount: 0 },
      },
    });
    const fresh = {
      ...stale,
      usageLimits: {
        checkedAt: "2026-09-03T11:30:00.000Z",
        windows: [window],
        resetCredits: { availableCount: 2 },
      },
    };
    const input = new Map([
      [EnvironmentId.make("env-a"), { ...laptop, serverConfig: { providers: [stale] } }],
      [
        EnvironmentId.make("env-b"),
        { entry: { target: { label: "Desktop" } }, serverConfig: { providers: [fresh] } },
      ],
    ]);
    const [account] = collectLimitAccounts(input);
    expect(account?.limits.resetCredits?.availableCount).toBe(2);
    expect(account?.redeem).toEqual({ environmentId: "env-b", input: { instanceId: "codex" } });
  });

  it("keeps one email in two workspaces apart while merging each workspace's duplicates", () => {
    const login = (instanceId: string, workspaceId: string, usedPercent: number) =>
      provider({
        instanceId: ProviderInstanceId.make(instanceId),
        auth: { status: "authenticated", email: "same@example.com", workspaceId },
        usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent }] },
      });
    const hubAccount = (id: string, workspaceId?: string) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      email: "same@example.com",
      ...(workspaceId ? { workspaceId } : {}),
      usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [login("business", "ws-business", 8), login("personal", "ws-plus", 26)],
            usageLimitSources: [
              { ...source, accounts: [hubAccount("plus.json", "ws-plus"), hubAccount("x.json")] },
            ],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [login("personal", "ws-plus", 26)] },
        },
      ],
    ]);
    const accounts = collectLimitAccounts(input);
    expect(accounts.map((account) => account.key)).toEqual([
      "env-a:business",
      "env-a:personal",
      "env-a:hub:x.json",
    ]);
    expect(accounts[0]?.limits.windows[0]?.usedPercent).toBe(8);
    const withoutEmail = (id: string, workspaceId: string) => {
      const { email: _email, ...account } = hubAccount(id, workspaceId);
      return account;
    };
    const sameFile = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-1")] }],
          },
        },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [{ ...source, accounts: [withoutEmail("a.json", "ws-2")] }],
          },
        },
      ],
    ]);
    expect(collectLimitAccounts(sameFile).map((account) => account.key)).toEqual([
      "env-a:hub:a.json:ws-1",
      "env-b:hub:a.json:ws-2",
    ]);
    expect(accounts[1]?.environments.map((environment) => environment.label)).toEqual([
      "Laptop",
      "Desktop",
    ]);
  });

  it("joins a report without a workspace to the only workspace signed in with its email", () => {
    const native = provider({
      driver: claude,
      auth: { status: "authenticated", email: "same@example.com", workspaceId: "org-a" },
      usageLimits: { checkedAt, windows: [window] },
    });
    const hubAccount = {
      id: "claude.json",
      driver: claude,
      email: "same@example.com",
      usageLimits: { checkedAt, windows: [window] },
    };
    const withOther = (other: ServerProvider) =>
      new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: {
              providers: [native, other],
              usageLimitSources: [{ ...source, accounts: [hubAccount] }],
            },
          },
        ],
      ]);
    const unrelated = provider({ instanceId: ProviderInstanceId.make("codex-2") });
    expect(collectLimitAccounts(withOther(unrelated)).map((account) => account.key)).toEqual([
      "env-a:codex",
    ]);
    const unreadable = provider({
      ...native,
      instanceId: ProviderInstanceId.make("team"),
      auth: { ...native.auth, workspaceId: "org-b" },
      usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" } },
    });
    expect(collectLimitAccounts(withOther(unreadable)).map((account) => account.key)).toEqual([
      "env-a:codex",
      "env-a:hub:claude.json",
    ]);
  });

  it.each([
    [
      "one remote hub under environment-local ids",
      "http://hub:8317",
      "laptop-hub",
      "http://hub:8317",
      1,
    ],
    ["two remote hubs under one id", "http://hub:8317", "hub", "http://hub-8317", 2],
    [
      "each machine's own localhost hub",
      "http://localhost:8317",
      "hub",
      "http://localhost:8317",
      2,
    ],
  ] as const)(
    "keeps email-less hub identity across environments: %s",
    (_, firstEndpoint, secondId, secondEndpoint, count) => {
      const seat = {
        id: "claude-team-seat.json",
        driver: claude,
        usageLimits: { checkedAt, windows: [window] },
      };
      const hubAt = (id: string, endpoint: string | undefined) => ({
        ...source,
        id: UsageLimitSourceId.make(id),
        ...(endpoint ? { origin: new URL(endpoint).origin, endpoint } : {}),
        accounts: [seat],
      });
      const input = new Map([
        [
          EnvironmentId.make("env-a"),
          {
            ...laptop,
            serverConfig: { providers: [], usageLimitSources: [hubAt("hub", firstEndpoint)] },
          },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [hubAt(secondId, secondEndpoint)] },
          },
        ],
      ]);
      const accounts = collectLimitAccounts(input);
      expect(accounts).toHaveLength(count);
      expect(accounts[0]?.displayName).toBe("claude-team-seat");
    },
  );

  it.each([
    ["an anonymous remote quota source once", "http://100.64.0.1:8320/quota", ["Gateway"]],
    [
      "a loopback quota source per environment",
      "http://localhost:8320/quota",
      ["Laptop · Gateway", "Desktop · Gateway"],
    ],
  ] as const)("shows %s", (_, endpoint, labels) => {
    const quota = (at: string) => ({
      ...source,
      kind: "http" as const,
      label: "Gateway",
      endpoint,
      checkedAt: at,
      accounts: [],
      quotaAccounts: [{ id: "a", label: at, windows: [window] }],
    });
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        { ...laptop, serverConfig: { providers: [], usageLimitSources: [quota(checkedAt)] } },
      ],
      [
        EnvironmentId.make("env-b"),
        {
          entry: { target: { label: "Desktop" } },
          serverConfig: { providers: [], usageLimitSources: [quota("2026-09-03T11:30:00.000Z")] },
        },
      ],
    ]);
    const sources = collectHttpQuotaSources(input);
    expect(sources.map((quotaSource) => quotaSource.label)).toEqual(labels);
    expect(sources.at(-1)?.quotaAccounts?.[0]?.label).toBe("2026-09-03T11:30:00.000Z");
  });

  it("names a failed account of a hub shared by two environments once", () => {
    const hub = {
      ...source,
      endpoint: "http://100.64.0.1:8317",
      accounts: [
        {
          id: "acct",
          driver: claude,
          email: "failed@example.com",
          usageLimits: { checkedAt, windows: [], unavailable: { reason: "probeFailed" as const } },
        },
      ],
    };
    const failed = unshownFailedHubAccounts(
      new Map([
        [
          EnvironmentId.make("env-a"),
          { ...laptop, serverConfig: { providers: [], usageLimitSources: [hub] } },
        ],
        [
          EnvironmentId.make("env-b"),
          {
            entry: { target: { label: "Desktop" } },
            serverConfig: { providers: [], usageLimitSources: [structuredClone(hub)] },
          },
        ],
      ]),
    );
    expect([...failed.values()]).toEqual(["failed@example.com"]);
  });

  it("pools Codex windows by kind, whichever slot reported them", () => {
    const codexAccount = (id: string, slots: readonly string[]) => ({
      id,
      driver: ProviderDriverKind.make("codex"),
      usageLimits: {
        checkedAt,
        windows: slots.map((slot) => ({ ...weekly, id: slot, usedPercent: 50 })),
      },
    });
    const pooled = (accounts: ReturnType<typeof codexAccount>[]) =>
      collectLimitPools(
        collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                ...laptop,
                serverConfig: { providers: [], usageLimitSources: [{ ...source, accounts }] },
              },
            ],
          ]),
        ),
        now,
      )[0]?.windows ?? [];
    for (const order of [
      [codexAccount("business", ["primary"]), codexAccount("plus", ["secondary"])],
      [codexAccount("plus", ["secondary"]), codexAccount("business", ["primary"])],
    ]) {
      const windows = pooled(order);
      expect(windows.map((window) => window.id)).toEqual(["weekly"]);
      expect(windows[0]?.members).toHaveLength(2);
    }
    expect(
      pooled([codexAccount("a", ["secondary"]), codexAccount("b", ["primary", "secondary"])]).map(
        (window) => window.id,
      ),
    ).toEqual(["weekly", "weekly:secondary"]);
  });

  it("keeps Codex monthly subscription usage separate from individual credit caps", () => {
    const monthly = {
      id: "primary",
      kind: "monthly",
      label: "Monthly",
      usedPercent: 20,
      windowDurationMins: 30 * 24 * 60,
    } as const;
    const individual = {
      id: "individual",
      kind: "monthly",
      label: "Monthly credit limit",
      usedPercent: 100,
    } as const;
    const account = (id: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
      key: id,
      driver: ProviderDriverKind.make("codex"),
      displayName: id,
      email: undefined,
      plan: undefined,
      accentColor: undefined,
      environments: [],
      sourceLabel: null,
      redeem: null,
      limits: { checkedAt, windows },
    });

    for (const accounts of [
      [account("a", [monthly]), account("b", [individual])],
      [account("a", [individual]), account("b", [monthly])],
      [account("a", [monthly, individual]), account("b", [individual])],
      [account("a", [individual, monthly]), account("b", [monthly])],
    ]) {
      const [pool] = collectLimitPools(accounts, now);
      const rows = new Map(pool?.windows.map((row) => [row.id, row]));
      expect(rows.size).toBe(2);
      const subscription = rows.get("monthly");
      const credits = rows.get("monthly:individual");
      expect(subscription).toMatchObject({ label: "Monthly", remainingPercent: 80 });
      expect(credits).toMatchObject({ label: "Monthly credit limit", remainingPercent: 0 });
      expect(subscription?.members.every((member) => member.window.id === "primary")).toBe(true);
      expect(credits?.members.every((member) => member.window.id === "individual")).toBe(true);
    }
  });

  it("weights pooled Codex quota and resets by each account's plan capacity", () => {
    const [pool] = collectLimitPools(
      collectLimitAccounts(
        new Map([
          [
            EnvironmentId.make("env-a"),
            {
              ...laptop,
              serverConfig: {
                providers: [],
                usageLimitSources: [
                  {
                    ...source,
                    accounts: [
                      ["pro", "ChatGPT Pro 200 Subscription", 100],
                      ["plus", "ChatGPT Plus Subscription", 0],
                    ].map(([id, plan, usedPercent]) => ({
                      id: String(id),
                      email: `${id}@example.com`,
                      driver: ProviderDriverKind.make("codex"),
                      plan: String(plan),
                      usageLimits: {
                        checkedAt,
                        windows: [{ ...weekly, id: "secondary", usedPercent: Number(usedPercent) }],
                      },
                    })),
                  },
                ],
              },
            },
          ],
        ]),
      ),
      now,
    );
    const [pooledWeekly] = pool?.windows ?? [];
    // Pro 20x holds 20 of the pool's 21 capacity parts.
    expect(pooledWeekly?.remainingPercent).toBe(5);
    expect(
      pooledWeekly?.resets.map(({ member, restoresPercent }) => [
        member.account.email,
        restoresPercent,
      ]),
    ).toContainEqual(["pro@example.com", 95]);
  });

  it("pools windows by id across accounts and orders resets by when they land", () => {
    const input = new Map([
      [
        EnvironmentId.make("env-a"),
        {
          ...laptop,
          serverConfig: {
            providers: [],
            usageLimitSources: [
              {
                ...source,
                accounts: [
                  {
                    id: "a",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [
                        { ...window, usedPercent: 80, resetsAt: "2026-09-03T13:00:00.000Z" },
                        { ...weekly, usedPercent: 20 },
                      ],
                    },
                  },
                  {
                    id: "b",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [{ ...window, usedPercent: 40 }],
                    },
                  },
                  {
                    id: "c",
                    driver: ProviderDriverKind.make("codex"),
                    usageLimits: { checkedAt, windows: [{ ...weekly, usedPercent: 50 }] },
                  },
                  {
                    id: "unsupported",
                    driver: claude,
                    usageLimits: {
                      checkedAt,
                      windows: [],
                      unavailable: { reason: "unsupported" as const },
                    },
                  },
                ],
              },
            ],
          },
        },
      ],
    ]);
    const pools = collectLimitPools(collectLimitAccounts(input), now);
    expect(pools.map((pool) => [pool.driver, pool.accounts.length])).toEqual([
      ["claudeAgent", 2],
      ["codex", 1],
    ]);
    const [session, week] = pools[0]!.windows;
    const untimed = collectLimitPools(
      collectLimitAccounts(input).map((account) =>
        account.key === "env-a:hub:b"
          ? {
              ...account,
              limits: {
                ...account.limits,
                windows: account.limits.windows.map((w) => ({ ...w, resetsAt: undefined })),
              },
            }
          : account,
      ),
      now,
    );
    expect(untimed[0]?.windows[0]?.pace).toBe("on");
    expect(session).toMatchObject({
      id: "five_hour",
      remainingPercent: 40,
      usedPercent: 60,
      pace: "under",
      paceRemainingPercent: 30,
    });
    expect(
      session?.resets.map((reset) => [reset.member.account.key, reset.restoresPercent]),
    ).toEqual([
      ["env-a:hub:a", 40],
      ["env-a:hub:b", 20],
    ]);
    expect(week).toMatchObject({ id: "seven_day", remainingPercent: 80, members: [{}] });
    // Codex reports `primary` for both its five-hour and (on Go) monthly window.
    const mixed = collectLimitPools(
      [
        ...collectLimitAccounts(input),
        {
          key: "go",
          driver: claude,
          displayName: "Go",
          email: undefined,
          plan: undefined,
          accentColor: undefined,
          environments: [],
          sourceLabel: null,
          redeem: null,
          limits: {
            checkedAt,
            windows: [
              {
                id: "five_hour",
                kind: "monthly",
                label: "Monthly",
                usedPercent: 82,
                windowDurationMins: 30 * 24 * 60,
                resetsAt: "2026-09-14T12:00:00.000Z",
              },
            ],
          },
        },
      ],
      now,
    );
    expect(mixed[0]?.windows.map((window) => [window.kind, window.members.length])).toEqual([
      ["session", 2],
      ["weekly", 1],
      ["monthly", 1],
    ]);
    expect(session?.members.map((member) => member.account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);
    expect(pools[0]?.accounts.map((account) => account.key)).toEqual([
      "env-a:hub:a",
      "env-a:hub:b",
    ]);

    // Changing reset order must preserve the rounded percentages for the same readings.
    for (const { readings, used, left } of [
      { readings: [94, 94.3, 97.9, 99.8], used: 97, left: 4 },
      { readings: [70, 87, 85.50000000000001, 1e-30, 1e-30], used: 49, left: 51 },
    ]) {
      const resetTimes = readings.map((_, index) => `2026-09-03T1${3 + index}:00:00.000Z`);
      for (const order of [resetTimes, [...resetTimes].reverse()]) {
        const [pooled] = collectLimitPools(
          readings.map((usedPercent, index) => ({
            key: `pooled-${index}`,
            driver: claude,
            displayName: `Pooled ${index}`,
            email: undefined,
            plan: undefined,
            accentColor: undefined,
            environments: [],
            sourceLabel: null,
            redeem: null,
            limits: { checkedAt, windows: [{ ...window, usedPercent, resetsAt: order[index] }] },
          })),
          now,
        );
        expect(pooled?.windows[0]).toMatchObject({ usedPercent: used, remainingPercent: left });
      }
    }
  });
});

describe("pooled account columns", () => {
  const weekly = {
    ...window,
    id: "seven_day",
    kind: "weekly",
    label: "Weekly",
    windowDurationMins: 7 * 24 * 60,
  } as const;
  const account = (key: string, windows: LimitAccount["limits"]["windows"]): LimitAccount => ({
    key,
    driver: ProviderDriverKind.make("claudeAgent"),
    displayName: key,
    email: undefined,
    plan: undefined,
    accentColor: undefined,
    environments: [],
    sourceLabel: "Hub",
    redeem: null,
    limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
  });

  // regression: #20349 sessions stay visible while the weekly quota is exhausted
  it.each([
    ["claudeAgent", "13:00", 40, "14:00", 100],
    ["claudeAgent", "15:00", 100, "15:00", 100],
    ["codex", "15:00", 40, "14:00", 60],
  ] as const)(
    "%s session resetting at %s with %i percent spent becomes usable at %s with %i percent restored",
    (driver, sessionReset, usedPercent, usableAt, restoresPercent) => {
      const at = (time: string) => `2026-09-03T${time}:00.000Z`;
      const a = {
        ...account("a", [
          {
            ...window,
            id: driver === "codex" ? "primary" : window.id,
            usedPercent,
            resetsAt: at(sessionReset),
          },
          {
            ...weekly,
            id: driver === "codex" ? "secondary" : weekly.id,
            usedPercent: 100,
            resetsAt: at("14:00"),
          },
        ]),
        driver: ProviderDriverKind.make(driver),
      };
      const [session] = collectLimitPools([a], now)[0]!.windows;
      expect.soft(session?.remainingPercent).toBe(0);
      expect(session?.resets[0]).toMatchObject({
        at: Date.parse(at(usableAt)),
        restoresPercent,
      });
    },
  );

  it("excludes weekly-blocked sessions from the pool without changing snapshots or model allowances", () => {
    const blocked = account("blocked", [
      window,
      { ...weekly, usedPercent: 100 },
      { ...weekly, id: "seven_day_fable", usedPercent: 20 },
    ]);
    const accounts = [
      blocked,
      account("available", [
        { ...window, usedPercent: 20 },
        { ...weekly, usedPercent: 99 },
        { ...weekly, id: "seven_day_fable", usedPercent: 40 },
      ]),
      { ...blocked, key: "cursor", driver: ProviderDriverKind.make("cursor") },
    ];
    const snapshot = structuredClone(accounts);
    const [claude, cursor] = collectLimitPools(accounts, now);
    expect.soft(claude?.windows.map((row) => row.remainingPercent)).toEqual([40, 1, 70]);
    expect.soft(cursor?.windows.map((row) => row.remainingPercent)).toEqual([60, 0, 80]);
    expect(accounts).toEqual(snapshot);
  });

  it.each([false, true])("groups Antigravity model families (unnamed: %s)", (unnamed) => {
    const firstId = unnamed ? "alpha" : "zeta";
    const firstLabel = unnamed ? "Antigravity" : "Gemini Models";
    const secondId = "beta";
    const secondLabel = unnamed ? "Antigravity" : "Claude and GPT models";
    const antigravity = ProviderDriverKind.make("antigravity");
    const interleaved = [
      {
        id: `${firstId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Weekly",
        usedPercent: 55,
        windowDurationMins: 10_080,
      },
      {
        id: `${secondId}-5h`,
        kind: "session" as const,
        label: `${secondLabel} · 5-hour`,
        usedPercent: 10,
        windowDurationMins: 300,
      },
      {
        id: `${firstId}-5h`,
        kind: "session" as const,
        label: `${firstLabel} · 5-hour`,
        usedPercent: 80,
        windowDurationMins: 300,
      },
      {
        id: `${secondId}-weekly`,
        kind: "weekly" as const,
        label: unnamed ? "Antigravity weekly" : "Claude and GPT weekly",
        usedPercent: 25,
        windowDurationMins: 10_080,
      },
    ];
    const [pool] = collectLimitPools(
      [
        {
          key: "antigravity:a@example.com",
          driver: antigravity,
          displayName: "Antigravity",
          email: "a@example.com",
          plan: undefined,
          accentColor: undefined,
          environments: [{ environmentId: EnvironmentId.make("env-a"), label: "Laptop" }],
          sourceLabel: null,
          redeem: null,
          limits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
        },
      ],
      now,
    );
    expect(pool?.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);

    const agyInstance = provider({
      driver: antigravity,
      instanceId: ProviderInstanceId.make("antigravity"),
      usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: interleaved },
    });
    const report = collectProviderUsageLimits(agyInstance.instanceId, [agyInstance], [], now);
    expect(report?.accounts[0]?.limits.windows.map((row) => row.id)).toEqual([
      `${firstId}-5h`,
      `${firstId}-weekly`,
      `${secondId}-5h`,
      `${secondId}-weekly`,
    ]);
  });

  it("hides Antigravity's other models only while untouched beside Gemini", () => {
    const shown = (
      gemini: readonly number[],
      other: readonly number[],
      showOther = false,
      reset: { readonly resetsAt?: string } = {},
    ) => {
      const windows = [
        ...gemini.map((usedPercent, index) => ({ id: `gemini-${index}`, usedPercent })),
        ...other.map((usedPercent, index) => ({ id: `3p-${index}`, usedPercent, ...reset })),
      ].map((entry) => ({ ...entry, kind: "weekly" as const, label: "Quota" }));
      const agy = provider({
        driver: ProviderDriverKind.make("antigravity"),
        instanceId: ProviderInstanceId.make("antigravity"),
        usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows },
      });
      const report = new Map([
        [
          EnvironmentId.make("env-a"),
          { entry: { target: { label: "A" } }, serverConfig: { providers: [agy] } },
        ],
      ]);
      const [pool] = collectLimitPools(collectLimitAccounts(report), now);
      const page = limitPageWindows(pool!, showOther);
      return [page.windows.length, page.hasOtherModels];
    };
    // agy reports float dust such as 0.0003% on quotas nobody has touched.
    expect(shown([40, 10], [0, 0.0003])).toEqual([2, true]);
    expect(shown([40, 10], [0, 0.0003], true)).toEqual([4, true]);
    expect(shown([40, 10], [0, 12])).toEqual([4, false]);
    // A weekly window that rounds to 100% left has still started once it has a reset time.
    const started = { resetsAt: "2026-09-08T11:00:00.000Z" };
    expect(shown([40, 10], [0, 0.2], false, started)).toEqual([4, false]);
    expect(shown([], [0, 0])).toEqual([2, false]);
  });
});

describe("/usage-limits", () => {
  const limits = { checkedAt: "2026-09-03T11:00:00.000Z", windows: [window] };
  const selected = provider({
    usageLimits: limits,
    auth: { status: "authenticated", email: "same@example.com" },
  });
  const sources = [
    {
      id: UsageLimitSourceId.make("hub"),
      kind: "cliproxy" as const,
      label: "Accounts",
      origin: "http://hub:8317",
      checkedAt: limits.checkedAt,
      accounts: [
        {
          id: "duplicate",
          driver: selected.driver,
          email: "SAME@example.com",
          usageLimits: limits,
        },
        { id: "oss", driver: selected.driver, plan: "Codex OSS", usageLimits: limits },
        { id: "other-provider", driver: ProviderDriverKind.make("claude"), usageLimits: limits },
      ],
    },
  ];

  it("uses hub credit balances and redemption targets in the composer, including native duplicates", () => {
    const hubs = sources.map((source) => ({
      ...source,
      accounts: source.accounts.map((account) => ({
        ...account,
        usageLimits: {
          ...account.usageLimits,
          resetCredits: { availableCount: 2, nextCreditId: `${account.id}-credit` },
        },
      })),
    }));
    const report = collectProviderUsageLimits(selected.instanceId, [selected], hubs, now);
    expect(report?.accounts[0]?.limits.resetCredits?.availableCount).toBe(2);
    expect(report?.accounts[0]?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "duplicate",
      creditId: "duplicate-credit",
    });
    expect(report?.accounts.find((account) => account.id === "hub:oss")?.resetCreditInput).toEqual({
      sourceId: "hub",
      accountId: "oss",
      creditId: "oss-credit",
    });
  });

  it("keeps unidentified custom instances separate, filtering by driver", () => {
    const report = collectProviderUsageLimits(
      selected.instanceId,
      [
        selected,
        provider({
          instanceId: ProviderInstanceId.make("codex-work"),
          displayName: "Work",
          usageLimits: { ...limits, resetCredits: { availableCount: 2 } },
        }),
        provider({
          driver: ProviderDriverKind.make("claude"),
          instanceId: ProviderInstanceId.make("claude"),
          usageLimits: limits,
        }),
      ],
      sources,
      now,
    );
    expect(report?.createdAt).toBe("2026-09-03T12:00:00.000Z");
    expect(report?.accounts.map((account) => account.id)).toEqual([
      "codex",
      "codex-work",
      "hub:oss",
    ]);
    expect(report?.accounts[0]).toMatchObject({
      instanceId: selected.instanceId,
      email: selected.auth.email,
    });
    expect(report?.accounts[1]).toMatchObject({
      displayName: "Work",
      limits: { resetCredits: { availableCount: 2 } },
    });
    expect(report?.accounts[2]).toMatchObject({
      label: "Accounts · oss",
      sourceLabel: "CLI Proxy",
      plan: "Codex OSS",
    });
    expect(report?.notices).toEqual([]);
  });

  it("supports a source-only provider and keeps duplicates when the native probe failed", () => {
    expect(
      collectProviderUsageLimits(selected.instanceId, [provider({})], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["hub:duplicate", "hub:oss"]);
    const failed = provider({ usageLimits: { ...limits, unavailable: { reason: "probeFailed" } } });
    expect(
      collectProviderUsageLimits(selected.instanceId, [failed], sources, now)?.accounts.map(
        (account) => account.id,
      ),
    ).toEqual(["codex", "hub:duplicate", "hub:oss"]);
    expect(collectProviderUsageLimits(selected.instanceId, [provider({})], [], now)).toBeNull();
    expect(
      collectProviderUsageLimits(
        selected.instanceId,
        [provider({ enabled: false, usageLimits: limits })],
        [],
        now,
      ),
    ).toBeNull();
  });

  it("advertises global and workspace commands only for providers present in Limits", () => {
    const withWorkspace = provider({
      workspaceSnapshots: [
        { cwd: "/tmp/project", checkedAt: limits.checkedAt, slashCommands: [], skills: [] },
      ],
    });
    const [supported] = withUsageLimitsCommands([withWorkspace], sources);
    expect(supported?.slashCommands.map((command) => command.name)).toEqual(["usage-limits"]);
    expect(
      supported?.workspaceSnapshots?.[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    expect(withUsageLimitsCommands([withWorkspace], [])[0]?.slashCommands).toEqual([]);
    const ownCommand = provider({
      slashCommands: [{ name: "usage-limits", description: "Provider's own" }],
    });
    expect(withUsageLimitsCommands([ownCommand], [])[0]?.slashCommands).toEqual([
      { name: "usage-limits", description: "Provider's own" },
    ]);
    const unreadable = { ...sources[0]!, accounts: [], error: "token expired" };
    expect(
      withUsageLimitsCommands([withWorkspace], [unreadable])[0]?.slashCommands.map(
        (command) => command.name,
      ),
    ).toEqual(["usage-limits"]);
    expect(
      withUsageLimitsCommands([selected], [])[0]?.slashCommands.map((command) => command.name),
    ).toEqual(["usage-limits"]);
    const unrelated = provider({ driver: ProviderDriverKind.make("claudeAgent") });
    const disabled = provider({ ...unrelated, enabled: false, usageLimits: limits });
    const mixed = withUsageLimitsCommands([selected, withWorkspace, unrelated, disabled], []);
    expect(mixed.map((entry) => entry.slashCommands.map((command) => command.name))).toEqual([
      ["usage-limits"],
      ["usage-limits"],
      [],
      [],
    ]);
    expect(mixed[2]).toBe(unrelated);
    expect(mixed[3]).toBe(disabled);
  });
});

describe("sameUsageLimitCommandCoverage", () => {
  const codexAccount = {
    id: "a",
    driver: ProviderDriverKind.make("codex"),
    usageLimits: { checkedAt: "2026-09-03T11:00:00.000Z", windows: [] },
  };
  const base = {
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy" as const,
    label: "Accounts",
    checkedAt: "2026-09-03T11:00:00.000Z",
  };
  it("ignores quota movement but not the drivers offered the command", () => {
    const withCodex = [{ ...base, accounts: [codexAccount] }];
    const withCodexLater = [
      {
        ...base,
        accounts: [
          {
            ...codexAccount,
            usageLimits: { ...codexAccount.usageLimits, checkedAt: "2026-09-03T12:00:00.000Z" },
          },
        ],
      },
    ];
    expect(sameUsageLimitCommandCoverage(withCodex, withCodexLater)).toBe(true);
    expect(sameUsageLimitCommandCoverage(withCodex, [{ ...base, accounts: [] }])).toBe(false);
  });
});

describe("external usage links", () => {
  const managed = (auth: ServerProvider["auth"]) =>
    new Map([
      [
        EnvironmentId.make("env-a"),
        {
          entry: { target: { label: "Laptop" } },
          serverConfig: {
            providers: [
              provider({
                auth,
                usageLimits: {
                  checkedAt: "2026-09-03T11:00:00.000Z",
                  windows: [],
                  unavailable: { reason: "unsupported", message: "Ask your administrator." },
                  externalUsage: { label: "Quota", url: "https://example.com/quota" },
                },
              }),
            ],
          },
        },
      ],
    ]);

  it.each([
    ["authenticated", 1, 0],
    ["unknown", 1, 0],
    ["unauthenticated", 0, 1],
  ] as const)("shows a %s account's guidance exactly once", (status, links, notices) => {
    const presentations = managed({ status });
    expect(collectExternalUsageLinks(presentations)).toHaveLength(links);
    expect(collectLimitNotices(presentations)).toHaveLength(notices);
  });
});

describe("provider usage for agents", () => {
  const checkedAt = "2026-09-03T11:55:00.000Z";
  const HOUR = 60;
  const DAY = 24 * HOUR;
  const iso = (ms: number) => DateTime.formatIso(DateTime.makeUnsafe(ms));

  /** A window spent `used` percent, `elapsed` percent of the way to its reset. */
  function timed(
    id: string,
    mins: number,
    used: number,
    elapsed: number,
    overrides: Partial<ServerProviderUsageWindow> = {},
  ): ServerProviderUsageWindow {
    const left = mins * 60_000 * (1 - elapsed / 100);
    return {
      id,
      kind: mins > DAY ? "weekly" : "session",
      label: id,
      usedPercent: used,
      windowDurationMins: mins,
      resetsAt: iso(now + left),
      ...overrides,
    };
  }
  const session = (used: number, elapsed: number, overrides?: Partial<ServerProviderUsageWindow>) =>
    timed("five_hour", 5 * HOUR, used, elapsed, overrides);
  const weekly = (used: number, elapsed: number, overrides?: Partial<ServerProviderUsageWindow>) =>
    timed("seven_day", 7 * DAY, used, elapsed, overrides);
  const expired = (used: number) => session(used, 0, { resetsAt: iso(now - 1_000) });

  const claude = (overrides: Partial<ServerProvider> = {}) =>
    provider({
      instanceId: ProviderInstanceId.make("claude"),
      driver: ProviderDriverKind.make("claudeAgent"),
      ...overrides,
    });
  const metered = (
    driver: string,
    windows: readonly ServerProviderUsageWindow[],
    limits: Partial<ServerProviderUsageLimits> = {},
  ) =>
    provider({
      driver: ProviderDriverKind.make(driver),
      usageLimits: { checkedAt, windows, ...limits },
    });
  const summarize = (
    entry: ServerProvider,
    options: Omit<Parameters<typeof summarizeProviderUsage>[1], "now"> = {},
  ) => summarizeProviderUsage(entry, { now, ...options });
  const verdict = ({ exhausted, surplus, band }: ReturnType<typeof summarize>) => ({
    exhausted,
    surplus,
    band,
  });
  const bandOf = (driver: string, ...windows: readonly ServerProviderUsageWindow[]) =>
    verdict(summarize(metered(driver, windows)));

  const surplus = { exhausted: false, surplus: true, band: "surplus" };
  const normal = { exhausted: false, surplus: false, band: "normal" };
  const tight = { exhausted: false, surplus: false, band: "tight" };
  const exhausted = { exhausted: true, surplus: false, band: "exhausted" };
  const unknown = { exhausted: false, surplus: false, band: "unknown" };

  it.each([
    ["15 points under pace", [session(35, 50)], surplus],
    ["just short of 15 points under pace", [session(35.1, 50)], normal],
    ["80% used", [session(80, 96)], tight],
    ["just short of 80% used, on pace", [session(79.96, 80)], normal],
    ["half used and ahead of pace", [session(50, 40)], tight],
    ["ahead of pace with most of it left", [session(49.9, 40)], normal],
    ["99.6% used", [session(99.6, 99)], tight],
    ["spent", [session(100, 50)], exhausted],
    ["spent where extra usage is allowed", [session(100, 50, { overageAllowed: true })], tight],
    // The tighter window decides, because it stops the work first.
    ["tight session, spare week", [session(85, 90), weekly(20, 70)], tight],
    ["session ahead of pace, spare week", [session(40, 10), weekly(20, 70)], normal],
    ["session on pace, spare week", [session(10, 10), weekly(20, 70)], surplus],
    ["no reset clock", [session(5, 0, { resetsAt: undefined })], normal],
    // A window past its reset holds the previous period's numbers.
    ["spent, then reset", [expired(100)], unknown],
    ["barely used, then reset", [expired(1)], unknown],
    ["reset session, tight week", [expired(1), weekly(90, 95)], tight],
  ] as const)("reads a plan with %s", (_name, windows, expected) => {
    expect(bandOf("claudeAgent", ...windows)).toEqual(expected);
  });

  it("reports shares that add up to 100 and never rounds a window up to spent", () => {
    const { windows } = summarize(
      metered("claudeAgent", [
        session(99.6, 90),
        weekly(99.97, 50, { overageAllowed: true }),
        timed("seven_day_opus", 7 * DAY, 33.333, 50),
        session(12, 0, { id: "clockless", resetsAt: "soon" }),
        { ...expired(40), id: "expired" },
      ]),
    );
    expect(windows).toEqual([
      {
        id: "five_hour",
        kind: "session",
        label: "five_hour",
        usedPercent: 99.6,
        remainingPercent: 0.4,
        elapsedPercent: 90,
        paceRemainingPercent: 10,
        pace: "ahead",
        resetsAt: "2026-09-03T12:30:00.000Z",
        resetsInMs: 30 * 60_000,
      },
      expect.objectContaining({ usedPercent: 99.9, remainingPercent: 0.1, overageAllowed: true }),
      expect.objectContaining({ usedPercent: 33.3, remainingPercent: 66.7, scoped: true }),
      expect.objectContaining({
        usedPercent: 12,
        remainingPercent: 88,
        elapsedPercent: null,
        paceRemainingPercent: null,
        pace: null,
        resetsAt: null,
        resetsInMs: null,
      }),
      expect.objectContaining({ resetsInMs: 0 }),
    ]);
  });

  it("keeps exact milliseconds in the last minute before a reset", () => {
    const resetsAt = iso(now + 12_345);
    expect(summarize(metered("codex", [session(5, 0, { resetsAt })])).windows).toMatchObject([
      { resetsAt, resetsInMs: 12_345 },
    ]);
  });

  it("lets only account-wide windows decide a provider's band", () => {
    const monthlySpend = {
      id: "monthly_spend",
      kind: "monthly",
      label: "Monthly spend",
      usedPercent: 100,
    } as const;
    const opus = timed("seven_day_opus", 7 * DAY, 100, 50);
    const entry = summarize(metered("claudeAgent", [session(10, 50), opus, monthlySpend]));
    expect(verdict(entry)).toEqual(surplus);
    expect(entry.windows.map(({ id, scoped }) => [id, scoped])).toEqual([
      ["five_hour", undefined],
      ["seven_day_opus", true],
      ["monthly_spend", undefined],
    ]);
    // Alone, the spend cap is the account's limit.
    expect(bandOf("claudeAgent", monthlySpend)).toEqual(exhausted);
    expect(bandOf("claudeAgent", opus)).toEqual(unknown);

    // Credits are spent only after a seat's plan windows.
    const credits = { ...monthlySpend, id: "individual" };
    const primary = session(10, 50, { id: "primary" });
    expect(bandOf("codex", primary, credits)).toEqual(surplus);
    expect(bandOf("codex", credits)).toEqual(exhausted);

    const budget = { ...monthlySpend, id: "budget_1", providerIds: ["console"] };
    expect(bandOf("opencode", budget, session(10, 50, { id: "go_rolling" }))).toEqual(unknown);
    // A spent OpenCode Go allowance alone does not block non-Go models.
    const spentGo = summarize(metered("opencode", [session(100, 50, { id: "go_rolling" })]));
    expect(verdict(spentGo)).toEqual(unknown);
    expect(spentGo.windows).toMatchObject([{ id: "go_rolling", scoped: true, usedPercent: 100 }]);
    expect(bandOf("opencode", session(100, 50, { id: "go_rolling" }), session(10, 50))).toEqual(
      surplus,
    );
  });

  const spare = { used: 20, elapsed: 60 };
  const spent = { used: 100, elapsed: 60 };
  const onPace = { used: 10, elapsed: 10 };
  const early = { used: 30, elapsed: 10 };
  it.each([
    ["spare, spent", spare, spent, tight, "surplus", "exhausted"],
    ["spent, spare", spent, spare, tight, "exhausted", "surplus"],
    ["spent, spent", spent, spent, exhausted, "exhausted", "exhausted"],
    ["spare, spare", spare, spare, surplus, "surplus", "surplus"],
    ["spare, on pace", spare, onPace, surplus, "surplus", "normal"],
    ["spare, ahead of pace", spare, early, normal, "surplus", "normal"],
  ] as const)(
    "judges Antigravity's pools apart when Gemini and 3p are %s",
    (_name, gemini, thirdParty, expected, geminiBand, thirdPartyBand) => {
      const entry = summarize(
        metered("antigravity", [
          timed("3p-weekly", 7 * DAY, thirdParty.used, thirdParty.elapsed),
          timed("gemini-5h", 5 * HOUR, 10, 10),
          timed("gemini-weekly", 7 * DAY, gemini.used, gemini.elapsed),
        ]),
      );
      expect(verdict(entry)).toEqual(expected);
      expect(entry.pools).toMatchObject([
        { id: "gemini", band: geminiBand, windowIds: ["gemini-5h", "gemini-weekly"] },
        { id: "3p", band: thirdPartyBand, windowIds: ["3p-weekly"] },
      ]);
      expect(entry.windows.map(({ id, pool }) => [id, pool])).toEqual([
        ["gemini-5h", "gemini"],
        ["gemini-weekly", "gemini"],
        ["3p-weekly", "3p"],
      ]);
    },
  );

  it("omits pools for a provider with only one", () => {
    const entry = summarize(
      metered("antigravity", [
        timed("gemini-weekly", 7 * DAY, spent.used, spent.elapsed),
        expired(5),
      ]),
    );
    expect(verdict(entry)).toEqual(exhausted);
    expect(entry).not.toHaveProperty("pools");
    expect(entry.windows[0]).not.toHaveProperty("pool");
  });

  it.each([
    ["spare, spent", spare, spent, tight, "surplus", "exhausted"],
    // Cursor's own models fall back to the other allowance, so theirs runs out last.
    ["spent, spare", spent, spare, tight, "tight", "surplus"],
    ["spent, spent", spent, spent, exhausted, "exhausted", "exhausted"],
  ] as const)(
    "judges Cursor's pools apart when auto and API are %s",
    (_name, auto, api, expected, autoBand, apiBand) => {
      const entry = summarize(
        metered("cursor", [
          timed("apiPercentUsed", 30 * DAY, api.used, api.elapsed),
          timed("autoPercentUsed", 30 * DAY, auto.used, auto.elapsed),
          timed("totalPercentUsed", 30 * DAY, 100, 60),
        ]),
      );
      expect(verdict(entry)).toEqual(expected);
      expect(entry.pools).toMatchObject([
        { id: "auto", band: autoBand, windowIds: ["autoPercentUsed"] },
        { id: "api", band: apiBand, windowIds: ["apiPercentUsed"] },
      ]);
      expect(entry.windows.map(({ id }) => id)).toEqual(["apiPercentUsed", "autoPercentUsed"]);
    },
  );

  it("shows a Cursor total once when the auto allowance repeats it", () => {
    const auto = timed("autoPercentUsed", 30 * DAY, 100, 60);
    const total = { ...auto, id: "totalPercentUsed" };
    const repeated = summarize(metered("cursor", [auto, total]));
    expect(repeated.windows.map(({ id }) => id)).toEqual(["autoPercentUsed"]);
    expect(verdict(repeated)).toEqual(exhausted);
    const distinct = summarize(metered("cursor", [auto, { ...total, usedPercent: 40 }]));
    expect(distinct.windows).toHaveLength(2);
    expect(verdict(distinct)).toEqual(tight);
  });

  it("withholds a surplus once the last probe is five hours old", () => {
    const spareWeek = metered("claudeAgent", [weekly(20, 70)]);
    const probedAgo = (ms: number) => summarize(spareWeek, { probeCheckedAt: iso(now - ms) });
    const maxAge = 5 * 60 * 60_000;
    expect(verdict(probedAgo(maxAge - 1))).toEqual(surplus);
    // The display timestamp is minutes old here: a token tick moved it without a probe.
    expect(probedAgo(maxAge)).toMatchObject({ ...unknown, checkedAt: "2026-09-03T07:00:00.000Z" });
    const old = { probeCheckedAt: iso(now - maxAge) };
    expect(verdict(summarize(metered("claudeAgent", [weekly(90, 95)]), old))).toEqual(tight);
  });

  const LOCAL = "http://127.0.0.1:8080";
  const unsupported = { checkedAt, windows: [], unavailable: { reason: "unsupported" } } as const;
  const probeFailed = { checkedAt, windows: [], unavailable: { reason: "probeFailed" } } as const;
  const localAuth = { status: "authenticated", type: "customEndpoint", endpoint: LOCAL } as const;
  const unmetered = {
    metered: false,
    status: "unmetered",
    exhausted: false,
    surplus: false,
    band: "unmetered",
    windows: [],
  };

  it.each([undefined, unsupported, probeFailed])(
    "reads a local endpoint as unmetered whatever its probe said: %j",
    (usageLimits) => {
      const entry = summarize(claude({ auth: localAuth, usageLimits }));
      expect(entry).toMatchObject(unmetered);
      expect(entry).not.toHaveProperty("reason");
    },
  );

  it.each([
    ["an API key", { type: "apiKey" }],
    ["Bedrock", { type: "bedrock" }],
    ["a public endpoint", { type: "customEndpoint", endpoint: "https://api.example.com" }],
    ["an unread endpoint", { type: "customEndpoint" }],
  ])("never reads %s as free", (_name, auth) => {
    expect(
      summarize(claude({ auth: { status: "authenticated", ...auth }, usageLimits: unsupported })),
    ).toMatchObject({ metered: true, status: "unavailable", reason: "unsupported", ...unknown });
  });

  const account = (id: string, usageLimits: ServerProviderUsageLimits, driver = "claudeAgent") => ({
    id,
    driver: ProviderDriverKind.make(driver),
    usageLimits,
  });
  const readable = { checkedAt: "2026-09-03T11:30:00.000Z", windows: [weekly(20, 70)] };
  const hub = (overrides: Partial<UsageLimitSourceSnapshot>): UsageLimitSourceSnapshot => ({
    id: UsageLimitSourceId.make("hub"),
    kind: "cliproxy",
    label: "Hub",
    origin: LOCAL,
    checkedAt: "2026-09-03T11:45:00.000Z",
    accounts: [],
    ...overrides,
  });

  it("reads the one account a private hub can route to, and refuses to pick between two", () => {
    const behindHub = claude({ auth: localAuth, usageLimits: unsupported });
    const through = (overrides: Partial<UsageLimitSourceSnapshot>) =>
      summarize(behindHub, { sources: [hub(overrides)] });
    expect(
      through({
        accounts: [
          account("a", readable),
          account("codex", readable, "codex"),
          { ...account("disabled", readable), models: [] },
        ],
      }),
    ).toMatchObject({
      metered: true,
      status: "ok",
      checkedAt: readable.checkedAt,
      ...surplus,
      windows: [{ id: "seven_day" }],
    });
    const unread = { metered: true, status: "unavailable", ...unknown, windows: [] };
    // A second routable account whose probe failed still shares traffic, so surplus must not be claimed.
    expect(
      through({ accounts: [account("a", readable), account("unread", probeFailed)] }),
    ).toMatchObject({
      ...unread,
      reason: "hub_ambiguous",
    });
    expect(through({ accounts: [account("unread", probeFailed)] })).toMatchObject({
      ...unread,
      reason: "probe_failed",
    });
    expect(through({ accounts: [account("a", readable), account("b", readable)] })).toMatchObject({
      ...unread,
      reason: "hub_ambiguous",
    });
    expect(through({ error: "401 from http://127.0.0.1:8080" })).toMatchObject({
      ...unread,
      reason: "probe_failed",
    });
  });

  it("reads a linked HTTP quota account only for its own instance", () => {
    const quota = {
      id: "team",
      label: "Team",
      providerInstanceId: ProviderInstanceId.make("claude"),
      windows: [{ id: "daily", kind: "session", label: "Daily", usedPercent: 85 }],
    } as const;
    const sources = [hub({ kind: "http", origin: undefined, quotaAccounts: [quota] })];
    const local = claude({ auth: localAuth });
    expect(summarize(local, { sources })).toMatchObject({
      metered: true,
      status: "ok",
      checkedAt: "2026-09-03T11:45:00.000Z",
      ...tight,
    });
    const other = { ...local, instanceId: ProviderInstanceId.make("claude-local") };
    expect(summarize(other, { sources })).toMatchObject(unmetered);
  });

  it.each([
    ["unauthenticated", { auth: { status: "unauthenticated" } }],
    // Signed-out CLIs report both; the agent should hear about the sign-in.
    ["unauthenticated", { auth: { status: "unauthenticated" }, status: "error" }],
    ["provider_error", { status: "error" }],
    ["provider_error", { status: "disabled" }],
    ["usage_access_required", { usageLimits: { checkedAt, windows: [], needsUsageAccess: true } }],
    [
      "usage_access_denied",
      {
        usageLimits: { checkedAt, windows: [], needsUsageAccess: true, usageAccessDenied: true },
      },
    ],
    ["probe_failed", { usageLimits: probeFailed }],
    ["unsupported", { usageLimits: unsupported }],
    ["no_snapshot", {}],
    ["no_snapshot", { usageLimits: { checkedAt, windows: [] } }],
  ] as const)("says why limits are missing: %s from %j", (reason, overrides) => {
    expect(summarize(claude(overrides))).toMatchObject({
      metered: true,
      status: "unavailable",
      reason,
      ...unknown,
      windows: [],
    });
  });

  it("shows the last good windows of a failed probe without judging them", () => {
    const entry = summarize(
      claude({ usageLimits: { ...probeFailed, windows: [session(100, 50), weekly(5, 90)] } }),
    );
    expect(entry).toMatchObject({ status: "unavailable", reason: "probe_failed", ...unknown });
    expect(entry.windows.map(({ usedPercent }) => usedPercent)).toEqual([100, 5]);
  });

  it("keeps account identity, addresses, and provider messages out of what agents read", () => {
    const secrets = ["maya@example.com", "fingerprint-1", "workspace-1", LOCAL, "raw message"];
    const auth = { ...localAuth, email: secrets[0]!, workspaceId: secrets[2]! };
    const limits = { checkedAt, windows: [weekly(20, 70)], credentialFingerprint: secrets[1]! };
    const failed = {
      ...limits,
      unavailable: { reason: "probeFailed", message: secrets[4]! },
      externalUsage: { label: "Usage", url: `${LOCAL}/usage` },
    } as const;
    const accounts = [
      { ...account(secrets[0]!, limits), email: secrets[0]!, workspaceId: secrets[2]! },
    ];
    const seen = JSON.stringify([
      summarize(claude({ auth, usageLimits: limits, message: secrets[4]! })),
      summarize(claude({ auth, usageLimits: failed })),
      summarize(claude({ auth, status: "error", message: secrets[4]! })),
      summarize(claude({ auth }), { sources: [hub({ accounts })] }),
      summarize(claude({ auth }), { sources: [hub({ error: secrets[4]! })] }),
    ]);
    for (const secret of secrets) expect(seen).not.toContain(secret);
  });
});
