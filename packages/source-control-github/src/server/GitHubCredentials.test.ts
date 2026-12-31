import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { SecretProviderId } from "@t3tools/contracts/secretReference";
import { DEFAULT_SERVER_SETTINGS, SecretProviderKind } from "@t3tools/contracts/settings";
import { VcsProcessSpawnError, VcsProcessTimeoutError } from "@t3tools/contracts/vcs";
import type * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";
import { applyServerSettingsPatch } from "@t3tools/shared/serverSettings";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as FakeLatchd from "./fakeLatchd.ts";
import * as GitHubCredentials from "./GitHubCredentials.ts";

const TOKEN_VARIABLES = [
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "LATCH_AGENT_SOCKET",
  "T3CODE_LATCH_GITHUB_CAP",
] as const;

const ENTERPRISE_TOKEN_VARIABLES = ["GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"] as const;

type HostChoice = {
  readonly account?: string;
  readonly enabled?: boolean;
  readonly owners?: Record<string, string>;
  readonly repositories?: Record<string, string>;
};

const hostSettings = (hosts: Record<string, HostChoice>) =>
  Object.fromEntries(
    Object.entries(hosts).map(([host, choice]) => [host, { enabled: true, ...choice }]),
  );

function harness(
  hosts: Record<string, HostChoice> = {},
  signedOut: ReadonlyArray<string> = [],
  tokens: Record<string, string> = {},
  activeLogin: string | null = "personal",
  tokenFailure?: "timeout" | "missing" | "signed-out" | "--hostname" | "--user",
  loginAtDefaultLookup = activeLogin,
) {
  const calls: Array<ReadonlyArray<string>> = [];
  const answer: SourceControlHost.SourceControlHost["Service"]["process"]["run"] = (input) =>
    Effect.sync(() => {
      calls.push(input.args);
      if (input.args[0] === "config") {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: activeLogin === null ? "" : `${activeLogin}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      if (tokenFailure && input.args.includes(tokenFailure)) {
        expect(input.allowNonZeroExit).toBe(true);
        return {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr: `unknown flag: ${tokenFailure}\n\nUsage:  gh auth <command> [flags]\n`,
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      if (!input.args.includes("--user")) activeLogin = loginAtDefaultLookup;
      const user = input.args[input.args.indexOf("--user") + 1];
      if (
        tokenFailure === "signed-out" ||
        (input.args.includes("--user") && user !== undefined && signedOut.includes(user))
      ) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(1),
          stdout: "",
          stderr: "no oauth token found",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      // gh hands the enterprise variables to every host but github.com.
      const fromEnterpriseEnv = input.args.includes("github.com")
        ? undefined
        : ENTERPRISE_TOKEN_VARIABLES.map(
            (name) =>
              (input.env !== undefined && name in input.env ? input.env : process.env)[name],
          ).find(Boolean);
      if (fromEnterpriseEnv !== undefined) {
        return {
          exitCode: ChildProcessSpawner.ExitCode(0),
          stdout: `${fromEnterpriseEnv}\n`,
          stderr: "",
          stdoutTruncated: false,
          stderrTruncated: false,
        };
      }
      return {
        exitCode: ChildProcessSpawner.ExitCode(0),
        // The active login's token is the one gh hands over when no login is named.
        stdout:
          !input.args.includes("--user") || user === activeLogin
            ? "active-token\n"
            : `token-for-${user}\n`,
        stderr: "",
        stdoutTruncated: false,
        stderrTruncated: false,
      };
    });
  const run: typeof answer = (input) =>
    (tokenFailure === "timeout" || tokenFailure === "missing") && input.args[0] === "auth"
      ? Effect.sync(() => calls.push(input.args)).pipe(
          Effect.andThen(
            Effect.fail<VcsProcessTimeoutError | VcsProcessSpawnError>(
              tokenFailure === "timeout"
                ? new VcsProcessTimeoutError({
                    operation: input.operation,
                    command: "gh",
                    cwd: "/",
                    timeoutMs: 10_000,
                  })
                : new VcsProcessSpawnError({
                    operation: input.operation,
                    command: "gh",
                    cwd: "/",
                    cause: PlatformError.systemError({
                      _tag: "NotFound",
                      module: "ChildProcess",
                      method: "spawn",
                    }),
                  }),
            ),
          ),
        )
      : answer(input);
  const layer = GitHubCredentials.layer.pipe(
    Layer.provideMerge(
      TestSourceControlHost.layer({
        settings: applyServerSettingsPatch(DEFAULT_SERVER_SETTINGS, {
          sourceControlHosts: { github: { hosts: hostSettings(hosts), tokens } },
        }),
        process: { run },
      }),
    ),
    Layer.provide(NodeCrypto.layer),
    Layer.provide(FileSystem.layerNoop({})),
    Layer.provide(
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) => Effect.die(`Unexpected request to ${request.url}`)),
      ),
    ),
  );
  return { layer, calls };
}

describe("GitHubCredentials", () => {
  beforeEach(() => {
    for (const name of TOKEN_VARIABLES) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.effect("lets an environment token win over a pinned account, as gh does", () => {
    vi.stubEnv("GH_TOKEN", "from-env");
    const { layer, calls } = harness({ "github.com": { account: "work" } });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("from-env");
      expect(credential.source).toBe("env");
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("picks up a changed account on the next request without a restart", () => {
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const active = yield* credentials.get("github.com");
      expect(Redacted.value(active.token)).toBe("active-token");
      expect(calls.filter((args) => args[0] === "auth")).toEqual([
        ["auth", "token", "--hostname", "github.com"],
      ]);
      // gh names its active login, so an error can say whose token was refused.
      expect(active.account).toBe("personal");
      expect(GitHubCredentials.credentialAccessHint(active)).toContain(
        "the gh account personal for github.com",
      );

      yield* settings.update({
        sourceControlHosts: {
          github: { hosts: { "github.com": { account: "work", enabled: true } } },
        },
      });
      const picked = yield* credentials.get("github.com");
      expect(Redacted.value(picked.token)).toBe("token-for-work");
      expect(picked.account).toBe("work");
      const hint = GitHubCredentials.credentialAccessHint(picked);
      expect(hint).toContain("the gh account work for github.com");
      expect(hint).not.toContain(Redacted.value(picked.token));

      yield* settings.update({
        sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
      });
      expect((yield* Effect.flip(credentials.get("github.com")))._tag).toBe(
        "GitHubHostDisabledError",
      );

      yield* settings.update({ sourceControlHosts: { github: { hosts: {} } } });
      expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("active-token");
      expect(calls).toHaveLength(4);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "resolves repository, owner, host and active credentials in order, skipping stale rules",
    () => {
      const { layer } = harness(
        {
          "github.com": {
            account: "personal",
            owners: { acme: "work", departed: "gone", same: "personal" },
            repositories: { "acme/handbook": "docs", "acme/legacy": "gone" },
          },
          "ghe.example.test": { account: "gone", owners: { acme: "gone" } },
        },
        ["gone"],
        {},
        "me",
      );
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const tokenFor = (host: string, repository: string) =>
          credentials
            .get(host, repository)
            .pipe(Effect.map((credential) => Redacted.value(credential.token)));
        expect(yield* tokenFor("GitHub.com", "Acme/Handbook")).toBe("token-for-docs");
        expect(yield* tokenFor("github.com", "acme/web")).toBe("token-for-work");
        expect(yield* tokenFor("github.com", "acme/legacy")).toBe("token-for-work");
        expect(yield* tokenFor("github.com", "departed/web")).toBe("token-for-personal");
        expect(yield* tokenFor("github.com", "other/web")).toBe("token-for-personal");
        expect(yield* tokenFor("github.com", "constructor/repo")).toBe("token-for-personal");
        expect(yield* tokenFor("ghe.example.test", "acme/web")).toBe("active-token");
        // A rule is the reason a login acts, even one naming the host's own login.
        const ruledFor = (repository: string) =>
          credentials.get("github.com", repository).pipe(Effect.map((held) => held.ruled === true));
        expect(yield* ruledFor("acme/web")).toBe(true);
        expect(yield* ruledFor("departed/web")).toBe(false);
        expect(yield* ruledFor("other/web")).toBe(false);
        expect(yield* ruledFor("same/web")).toBe(true);
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("recommends updating gh when auth token rejects --hostname", () => {
    const { layer } = harness({}, [], {}, "personal", "--hostname");
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("GitHubCliOutdatedError");
      expect(error.message).toMatch(/update|upgrade/i);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses the active login when gh rejects --user for a repository rule", () => {
    const { layer } = harness(
      { "github.com": { repositories: { "acme/web": "work" } } },
      [],
      {},
      "personal",
      "--user",
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com", "acme/web");
      expect(Redacted.value(credential.token)).toBe("active-token");
      expect(credential.account).toBe("personal");
      expect(credential.ruled).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect("falls back to the active login when the pinned one is no longer signed in", () => {
    const { layer, calls } = harness({ "github.com": { account: "gone" } }, ["gone"]);
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("active-token");
      // The active login served the token, so the pinned one must not be reported as used.
      expect(credential.account).toBe("personal");
      expect(calls).toEqual([
        ["auth", "token", "--hostname", "github.com", "--user", "gone"],
        ["config", "get", "user", "--host", "github.com"],
        ["auth", "token", "--hostname", "github.com"],
        ["config", "get", "user", "--host", "github.com"],
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("does not attribute a fallback token to a rule if gh switches accounts", () => {
    const { layer } = harness(
      { "github.com": { owners: { acme: "work" } } },
      ["work"],
      {},
      "work",
      undefined,
      "personal",
    );
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const credential = yield* credentials.get("github.com", "acme/web");
      expect(Redacted.value(credential.token)).toBe("active-token");
      expect(credential.account).toBeUndefined();
      expect(credential.ruled).toBeUndefined();
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(["active-token", "ghp_0123456789abcdefghijklmnopqrstuvwxyz"])(
    "hands over the token without a name when gh answers %s for its active login",
    (answer) => {
      const { layer } = harness({}, [], {}, answer);
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const credential = yield* credentials.get("github.com");
        expect(credential.account).toBeUndefined();
        expect(GitHubCredentials.credentialAccessHint(credential)).toContain(
          "the active gh account for github.com",
        );
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("remembers a gh that timed out, so the next readers do not each wait on it", () => {
    const { layer, calls } = harness({}, [], {}, "personal", "timeout");
    const tokenRuns = () => calls.filter((args) => args[0] === "auth").length;
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (let i = 0; i < 3; i++) {
        const error = yield* Effect.flip(credentials.get("github.com"));
        expect(error._tag).toBe("GitHubCliTimeoutError");
      }
      expect(tokenRuns()).toBe(1);

      yield* TestClock.adjust("10 seconds");
      yield* Effect.flip(credentials.get("github.com"));
      expect(tokenRuns()).toBe(2);
    }).pipe(Effect.provide(layer));
  });

  it.effect("uses a token saved in Settings before GH_TOKEN and gh", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness({}, [], { "github.com": "saved-token" });
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      const settings = yield* TestSourceControlHost.TestSourceControlHostSettings;
      const credential = yield* credentials.get("github.com");
      expect(Redacted.value(credential.token)).toBe("saved-token");
      expect(credential.source).toBe("settings");

      // A reference left in place by getWithSecrets is one its secret provider could not read.
      yield* settings.update({
        secretProviders: {
          [SecretProviderId.make("vault")]: {
            kind: SecretProviderKind.make("one_password"),
            label: "Work vault",
            config: {},
          },
        },
        sourceControlHosts: {
          github: {
            tokens: {
              "github.com": { provider: SecretProviderId.make("vault"), reference: "gh#token" },
            },
          },
        },
      });
      const error = yield* Effect.flip(credentials.get("github.com"));
      expect(error._tag).toBe("SettingsSecretUnresolvedError");
      expect(error.message).toContain('"Work vault"');
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });

  it.effect.each(ENTERPRISE_TOKEN_VARIABLES)(
    "keeps %s away from a host other than GH_HOST",
    (name) => {
      vi.stubEnv("GH_HOST", "ghe.corp.example");
      vi.stubEnv(name, "enterprise-secret");
      const { layer } = harness();
      return Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const other = yield* credentials.get("git.other.example");
        expect(Redacted.value(other.token)).toBe("active-token");
        const own = yield* credentials.get("ghe.corp.example");
        expect(Redacted.value(own.token)).toBe("enterprise-secret");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("never hands a token to a host that is not a plain hostname", () => {
    vi.stubEnv("GH_TOKEN", "env-token");
    const { layer, calls } = harness();
    return Effect.gen(function* () {
      const credentials = yield* GitHubCredentials.GitHubCredentials;
      for (const host of ["evil.com#.ghe.com", "evil.com/.ghe.com", "user@x.ghe.com"]) {
        expect(GitHubCredentials.environmentToken(host, { GH_TOKEN: "env-token" })).toBeNull();
        expect((yield* Effect.flip(credentials.get(host)))._tag).toBe("GitHubNotSignedInError");
      }
      expect(calls).toEqual([]);
    }).pipe(Effect.provide(layer));
  });
});

describe("GitHubCredentials with latch", () => {
  beforeEach(() => {
    for (const name of TOKEN_VARIABLES) vi.stubEnv(name, "");
  });
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const PROXY = "127.0.0.1:918";
  const grant = FakeLatchd.granting({ proxyAddress: PROXY, tokens: ["lease-1", "lease-2"] });

  /** latchd answering with `answer`, configured for this server before its credentials start. */
  const withLatch = (
    answer: Parameters<typeof FakeLatchd.socket>[0],
    options?: { readonly capability?: string; readonly mode?: number },
  ) =>
    Effect.gen(function* () {
      const latchd = yield* FakeLatchd.socket(answer, options);
      vi.stubEnv("LATCH_AGENT_SOCKET", latchd.socketPath);
      vi.stubEnv("T3CODE_LATCH_GITHUB_CAP", options?.capability ?? " github.read ");
      return latchd;
    });

  it.effect.each(["signed-out", "missing"] as const)("leases through latch when gh is %s", (gh) =>
    Effect.gen(function* () {
      const latchd = yield* withLatch(grant);
      const { layer } = harness({}, [], {}, "personal", gh);
      const credential = yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        return yield* credentials.get("github.com");
      }).pipe(Effect.provide(layer));
      expect(Redacted.value(credential.token)).toBe("lease-1");
      expect(credential).toMatchObject({
        source: "latch",
        account: "github.read",
        reverseProxyBaseUrl: "http://127.0.0.1:918/github-read",
        expiresAtMs: 900_000,
      });
      expect(credential.fingerprint).toMatch(/^github\.com:[0-9a-f]{64}$/);
      expect(GitHubCredentials.credentialAccessHint(credential)).toContain(
        "a latch lease for github.com (account github.read)",
      );
      // Its own session, never a thread's, so thread revocation cannot reach it.
      expect(latchd.requests).toEqual([
        { v: 1, id: expect.any(String), session_id: "t3-server-github", op: "status" },
        {
          v: 1,
          id: expect.any(String),
          session_id: "t3-server-github",
          op: "request_approval",
          cap_id: "github.read",
          verb: "http",
          purpose: "T3 Code GitHub API",
        },
      ]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      name: "a host account",
      hosts: { "github.com": { account: "work" } },
    },
    {
      name: "an owner rule",
      hosts: { "github.com": { owners: { acme: "work" } } },
      repository: "acme/web",
    },
    {
      name: "a repository rule",
      hosts: { "github.com": { repositories: { "acme/web": "docs" } } },
      repository: "acme/web",
    },
  ])("does not fall back to latch when $name is configured", (scenario) =>
    Effect.gen(function* () {
      const latchd = yield* withLatch(grant);
      const { layer } = harness(scenario.hosts, [], {}, "personal", "signed-out");
      const error = yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        return yield* Effect.flip(credentials.get("github.com", scenario.repository));
      }).pipe(Effect.provide(layer));
      expect(error._tag).toBe("GitHubNotSignedInError");
      expect(latchd.requests).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "a token saved in Settings", source: "settings" },
    { name: "GH_TOKEN", source: "env" },
    { name: "a gh login", source: "gh" },
  ] as const)("prefers $name over latch", ({ source }) =>
    Effect.gen(function* () {
      const latchd = yield* withLatch(grant);
      if (source === "env") vi.stubEnv("GH_TOKEN", "env-token");
      const { layer } = harness(
        {},
        [],
        source === "settings" ? { "github.com": "saved-token" } : {},
        "personal",
        source === "gh" ? undefined : "signed-out",
      );
      const credential = yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        return yield* credentials.get("github.com");
      }).pipe(Effect.provide(layer));
      expect(credential.source).toBe(source);
      expect(credential.reverseProxyBaseUrl).toBeUndefined();
      expect(latchd.requests).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    { name: "an enterprise host", host: "ghe.corp.example" },
    { name: "an invalid capability", capability: "GitHub Read" },
    { name: "a capability with an empty segment", capability: "github..read" },
    { name: "a capability past 128 characters", capability: `github.${"r".repeat(122)}` },
  ])("leaves latch alone for $name", (scenario) =>
    Effect.gen(function* () {
      const latchd = yield* withLatch(
        grant,
        scenario.capability === undefined ? {} : { capability: scenario.capability },
      );
      const { layer } = harness({}, [], {}, "personal", "signed-out");
      const error = yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        return yield* Effect.flip(credentials.get(scenario.host ?? "github.com"));
      }).pipe(Effect.provide(layer));
      expect(error._tag).toBe("GitHubNotSignedInError");
      expect(latchd.requests).toEqual([]);
    }).pipe(Effect.scoped),
  );

  it.effect.each([
    {
      name: "locked",
      answer: (request: FakeLatchd.LatchRequest) =>
        request.op === "status"
          ? FakeLatchd.statusReply(PROXY, { locked: true })
          : { code: "broker_down" },
    },
    {
      name: "answering status with another kind of payload",
      answer: (request: FakeLatchd.LatchRequest) =>
        request.op === "status"
          ? FakeLatchd.statusReply(PROXY, { kind: "lease_granted" })
          : grant(request, 0),
    },
    {
      name: "serving its proxy off loopback",
      answer: FakeLatchd.granting({ proxyAddress: "10.0.0.5:918", tokens: ["lease"] }),
    },
    {
      name: "serving its proxy on port 0",
      answer: FakeLatchd.granting({ proxyAddress: "127.0.0.1:0", tokens: ["lease"] }),
    },
    {
      name: "naming a host that only resolves to loopback",
      answer: FakeLatchd.granting({ proxyAddress: "localhost:918", tokens: ["lease"] }),
    },
    ...["broker_down", "needs_approval", "denied", "no_capability", "forbidden"].map((code) => ({
      name: `answering ${code}`,
      answer: (request: FakeLatchd.LatchRequest) =>
        request.op === "status" ? grant(request, 0) : { code },
    })),
    {
      name: "granting a token that could split a header",
      answer: FakeLatchd.granting({ proxyAddress: PROXY, tokens: ["lease\r\nx-evil: 1"] }),
    },
    {
      name: "granting a lease that already expired",
      answer: FakeLatchd.granting({
        proxyAddress: PROXY,
        tokens: ["lease"],
        lease: { remaining_ttl_secs: 0 },
      }),
    },
    { name: "hanging up without a reply", answer: () => "hang-up" as const },
    { name: "on a world-writable socket", answer: grant, mode: 0o666 },
  ])("keeps gh's own error when latchd is $name", (scenario) =>
    Effect.gen(function* () {
      yield* withLatch(scenario.answer, scenario.mode === undefined ? {} : { mode: scenario.mode });
      const { layer } = harness({}, [], {}, "personal", "signed-out");
      const error = yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        return yield* Effect.flip(credentials.get("github.com"));
      }).pipe(Effect.provide(layer));
      expect(error._tag).toBe("GitHubNotSignedInError");
    }).pipe(Effect.scoped),
  );

  it.effect("gives up on a latchd that never answers after five seconds", () =>
    Effect.gen(function* () {
      const latchd = yield* withLatch(() => "silent");
      const { layer } = harness({}, [], {}, "personal", "missing");
      yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const pending = yield* Effect.forkChild(Effect.flip(credentials.get("github.com")));
        yield* latchd.received(1);
        yield* TestClock.adjust("5 seconds");
        expect((yield* Fiber.join(pending))._tag).toBe("GitHubCliMissingError");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("leases again after a refused lease is invalidated", () =>
    Effect.gen(function* () {
      const latchd = yield* withLatch(grant);
      const { layer } = harness({}, [], {}, "personal", "signed-out");
      yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const first = yield* credentials.get("github.com");
        expect(Redacted.value((yield* credentials.get("github.com")).token)).toBe("lease-1");
        expect(latchd.requests).toHaveLength(2);

        yield* credentials.invalidate("github.com");
        const second = yield* credentials.get("github.com");
        expect(Redacted.value(second.token)).toBe("lease-2");
        // Same capability, same identity: a new lease does not look like an account switch.
        expect(second.fingerprint).toBe(first.fingerprint);
        expect(latchd.requests).toHaveLength(4);
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );

  it.effect("drops a lease a minute before latchd expires it", () =>
    Effect.gen(function* () {
      yield* withLatch(
        FakeLatchd.granting({
          proxyAddress: PROXY,
          tokens: ["lease-1", "lease-2"],
          lease: { remaining_ttl_secs: 150 },
        }),
      );
      const { layer } = harness({}, [], {}, "personal", "signed-out");
      yield* Effect.gen(function* () {
        const credentials = yield* GitHubCredentials.GitHubCredentials;
        const token = () => credentials.get("github.com").pipe(Effect.map((c) => c.token));
        expect((yield* credentials.get("github.com")).expiresAtMs).toBe(150_000);
        yield* TestClock.adjust("89 seconds");
        expect(Redacted.value(yield* token())).toBe("lease-1");
        yield* TestClock.adjust("2 seconds");
        expect(Redacted.value(yield* token())).toBe("lease-2");
      }).pipe(Effect.provide(layer));
    }).pipe(Effect.scoped),
  );
});
