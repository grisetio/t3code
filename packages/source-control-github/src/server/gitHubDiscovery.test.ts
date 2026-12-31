import { ServerSettings } from "@t3tools/contracts/settings";
import { SourceControlProviderKind } from "@t3tools/contracts/sourceControl";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import * as FeatureFlags from "@t3tools/shared/FeatureFlags";
import * as SourceControlRateLimit from "@t3tools/source-control-core/server/SourceControlRateLimit";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as SourceControlHost from "@t3tools/source-control-core/server/SourceControlHost";

import * as GitHubCredentials from "./GitHubCredentials.ts";
import * as GitHubHttpClient from "./GitHubHttpClient.ts";
import * as FakeLatchd from "./fakeLatchd.ts";
import * as GitHubAppSignIn from "./GitHubAppSignIn.ts";
import * as GitHubRest from "./GitHubRest.ts";
import * as GitHubSourceControlProvider from "./GitHubSourceControlProvider.ts";

const unknownContext = (baseUrl: string) => ({
  provider: { kind: SourceControlProviderKind.make("unknown"), name: "Unknown", baseUrl },
  remoteName: "origin",
  remoteUrl: "git@code.example.test:team/project.git",
});

// The default host dies on any command, so refinement never reaches `gh`.
const makeDiscovery = (credential: GitHubRest.GitHubRest["Service"]["credential"]) =>
  GitHubSourceControlProvider.makeDiscovery.pipe(
    Effect.provide(
      Layer.mergeAll(
        Layer.mock(GitHubRest.GitHubRest)({ credential }),
        Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({ enabled: false }),
        TestSourceControlHost.layer(),
        FileSystem.layerNoop({}),
      ),
    ),
    Effect.provideService(HostProcess.Environment, {}),
  );

it.effect.each([
  { name: "a credential", credential: "found", claimed: true },
  { name: "a host turned off in Settings", credential: "disabled", claimed: true },
  { name: "no credential", credential: "missing", claimed: false },
] as const)("claims a custom-host remote with $name", (scenario) =>
  Effect.gen(function* () {
    const hosts: Array<string> = [];
    const discovery = yield* makeDiscovery((host) => {
      hosts.push(host);
      return scenario.credential === "found"
        ? Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:fingerprint` })
        : scenario.credential === "disabled"
          ? Effect.fail(new GitHubCredentials.GitHubHostDisabledError({ host }))
          : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host }));
    });
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const provider = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: unknownContext("https://code.example.test"),
    });
    assert.deepStrictEqual(
      provider,
      scenario.claimed
        ? {
            kind: SourceControlProviderKind.make("github"),
            name: "GitHub Self-Hosted",
            baseUrl: "https://code.example.test",
          }
        : null,
    );
    assert.deepStrictEqual(hosts, ["code.example.test"]);
  }),
);

it.effect.each([
  ["github-work", "git@github-work:team/project.git"],
  ["github.com-work", "git@github.com-work:team/project.git"],
] as const)("recognizes a GitHub SSH alias on %s (%s)", ([host, remoteUrl]) =>
  Effect.gen(function* () {
    const discovery = yield* makeDiscovery((host) =>
      host === "github.com"
        ? Effect.succeed({ token: Redacted.make("token"), fingerprint: `${host}:fingerprint` })
        : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host })),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const provider = yield* discovery.refineUnknownRemote({
      cwd: "/repo",
      context: { ...unknownContext(`https://${host}`), remoteUrl },
    });
    assert.deepStrictEqual(provider, {
      kind: SourceControlProviderKind.make("github"),
      name: "GitHub",
      baseUrl: "https://github.com",
    });
  }),
);

const decodeSettings = Schema.decodeSync(ServerSettings);
const referencedTokenSettings = decodeSettings({
  sourceControlHosts: {
    github: { tokens: { "github.com": { provider: "vault", reference: "op://v/gh" } } },
  },
});

it.effect.each([
  {
    name: "a readable",
    token: "resolved-token",
    status: "authenticated",
    detail: "the token saved in Settings",
  },
  // getWithSecrets leaves a reference its secret provider could not read in place.
  {
    name: "an unreadable",
    token: { provider: "vault", reference: "op://v/gh" },
    status: "unauthenticated",
    detail: 'secret provider "vault"',
  },
])("reports $name saved GitHub token instead of another credential", (scenario) =>
  Effect.gen(function* () {
    const paths: Array<string> = [];
    const discovery = yield* GitHubSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(GitHubRest.GitHubRest)({
            rest: (input) => {
              paths.push(input.path);
              return Effect.succeed({
                status: 200,
                headers: {},
                body: JSON.stringify({ login: "octocat" }),
                truncated: false,
                invalidUtf8: false,
              });
            },
          }),
          Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({ enabled: false }),
          FileSystem.layerNoop({}),
          Layer.effect(
            SourceControlHost.SourceControlHost,
            Effect.gen(function* () {
              const host = yield* SourceControlHost.SourceControlHost;
              return {
                ...host,
                settings: {
                  ...host.settings,
                  getWithSecrets: () =>
                    Effect.succeed(
                      decodeSettings({
                        sourceControlHosts: {
                          github: { tokens: { "github.com": scenario.token } },
                        },
                      }),
                    ),
                },
              };
            }),
          ).pipe(
            Layer.provide(
              TestSourceControlHost.layer({
                settings: referencedTokenSettings,
                process: {
                  run: () =>
                    Effect.succeed(
                      TestSourceControlHost.processOutput("", {
                        exitCode: ChildProcessSpawner.ExitCode(1),
                      }),
                    ),
                },
              }),
            ),
          ),
        ),
      ),
      Effect.provideService(HostProcess.Environment, { GH_TOKEN: "environment-token" }),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const item = yield* discovery.probe("/repo");
    const authenticated = scenario.status === "authenticated";
    assert.deepStrictEqual(paths, authenticated ? ["user"] : []);
    assert.strictEqual(item.auth.status, scenario.status);
    assert.deepStrictEqual(
      item.auth.account,
      authenticated ? Option.some("octocat") : Option.none(),
    );
    assert.include(Option.getOrThrow(item.auth.detail), scenario.detail);
  }),
);

const latchCredential = (host: string) =>
  Effect.succeed({
    token: Redacted.make("lease"),
    fingerprint: `${host}:latch`,
    source: "latch" as const,
    account: "github.read",
    reverseProxyBaseUrl: "http://127.0.0.1:918/github-read",
  });

it.effect.each([
  { name: "gh is missing", gh: "missing", credential: "latch", status: "authenticated" },
  { name: "gh is signed out", gh: "signed-out", credential: "latch", status: "authenticated" },
  {
    name: "github.com is turned off",
    gh: "signed-out",
    credential: "latch",
    status: "unauthenticated",
    disabled: true,
  },
  { name: "latch is not set up", gh: "signed-out", credential: "none", status: "unauthenticated" },
  {
    name: "latch is not set up and gh is missing",
    gh: "missing",
    credential: "none",
    status: "unknown",
  },
] as const)("reports GitHub through a latch lease when $name", (scenario) =>
  Effect.gen(function* () {
    const asked: Array<{ readonly host: string; readonly personal: boolean }> = [];
    const paths: Array<string> = [];
    const discovery = yield* GitHubSourceControlProvider.makeDiscovery.pipe(
      Effect.provide(
        Layer.mergeAll(
          Layer.mock(GitHubRest.GitHubRest)({
            credential: (host, options) => {
              asked.push({ host, personal: options?.personal === true });
              return scenario.credential === "latch"
                ? latchCredential(host)
                : Effect.fail(new GitHubCredentials.GitHubNotSignedInError({ host }));
            },
            rest: (input) => {
              paths.push(input.path);
              return Effect.succeed({
                status: 200,
                headers: {},
                body: JSON.stringify({ login: "octocat" }),
                truncated: false,
                invalidUtf8: false,
              });
            },
          }),
          Layer.mock(GitHubAppSignIn.GitHubAppSignIn)({ enabled: false }),
          FileSystem.layerNoop({}),
          TestSourceControlHost.layer({
            settings: decodeSettings(
              "disabled" in scenario
                ? {
                    sourceControlHosts: { github: { hosts: { "github.com": { enabled: false } } } },
                  }
                : {},
            ),
            process: {
              run: (input) =>
                Effect.succeed(
                  input.args[0] === "--version"
                    ? TestSourceControlHost.processOutput("gh version 2.90.0\n")
                    : TestSourceControlHost.processOutput('{"hosts":{}}', {
                        exitCode: ChildProcessSpawner.ExitCode(1),
                      }),
                ),
            },
          }),
        ),
      ),
      Effect.provideService(HostProcess.Environment, {}),
    );
    if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
    const item = yield* discovery
      .probe("/repo")
      .pipe(
        Effect.provideService(SpawnExecutableResolution, () =>
          scenario.gh === "missing" ? undefined : "/usr/bin/gh",
        ),
      );
    assert.strictEqual(item.auth.status, scenario.status);
    if (scenario.status === "authenticated") {
      assert.strictEqual(item.status, "available");
      assert.deepStrictEqual(item.auth.account, Option.some("octocat"));
      assert.deepStrictEqual(item.auth.host, Option.some("github.com"));
      assert.include(Option.getOrThrow(item.auth.detail), "latch");
    }
    assert.deepStrictEqual(
      asked,
      "disabled" in scenario ? [] : [{ host: "github.com", personal: true }],
    );
    assert.deepStrictEqual(paths, scenario.status === "authenticated" ? ["user"] : []);
  }),
);

it.live("checks a latch lease with GitHub through latchd's proxy before reporting it", () =>
  Effect.gen(function* () {
    let answer: { readonly status: number; readonly body: unknown } = {
      status: 200,
      body: { login: "octocat" },
    };
    const proxy = yield* FakeLatchd.reverseProxy(() => answer);
    const latchd = yield* FakeLatchd.socket(
      FakeLatchd.granting({ proxyAddress: proxy.address, tokens: ["lease"] }),
    );
    const offLoopback: Array<string> = [];
    const loopbackOnly = Layer.effect(
      HttpClient.HttpClient,
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        return HttpClient.make((request, url) => {
          if (url.hostname === "127.0.0.1") return client.execute(request);
          offLoopback.push(url.href);
          return Effect.die(`Unexpected request to ${url.href}`);
        });
      }),
    ).pipe(Layer.provide(FetchHttpClient.layer));
    // gh is installed but signed out of every host.
    const host = TestSourceControlHost.layer({
      process: {
        run: (input) =>
          Effect.succeed(
            input.args[0] === "--version"
              ? TestSourceControlHost.processOutput("gh version 2.90.0\n")
              : TestSourceControlHost.processOutput(
                  input.args[1] === "status" ? '{"hosts":{}}' : "",
                  { exitCode: ChildProcessSpawner.ExitCode(1) },
                ),
          ),
      },
    });
    const layer = GitHubRest.layerWithDependencies.pipe(
      Layer.provideMerge(GitHubHttpClient.layer),
      Layer.provideMerge(
        Layer.mergeAll(
          host,
          loopbackOnly,
          NodeServices.layer,
          NodeCrypto.layer,
          SourceControlRateLimit.layer,
          FeatureFlags.layerTest(),
        ),
      ),
    );
    yield* Effect.gen(function* () {
      const discovery = yield* GitHubSourceControlProvider.makeDiscovery;
      if (discovery.type !== "managed-cli") return assert.fail("expected a managed CLI");
      const probe = discovery
        .probe("/repo")
        .pipe(Effect.provideService(SpawnExecutableResolution, () => "/usr/bin/gh"));

      const verified = yield* probe;
      assert.strictEqual(verified.auth.status, "authenticated");
      assert.deepStrictEqual(verified.auth.account, Option.some("octocat"));
      assert.include(Option.getOrThrow(verified.auth.detail), "latch lease");

      // A token revoked behind latchd.
      answer = { status: 401, body: { message: "Bad credentials" } };
      const revoked = yield* probe;
      assert.strictEqual(revoked.auth.status, "unauthenticated");
      assert.include(Option.getOrThrow(revoked.auth.detail), "GitHub refused the latch lease");

      answer = { status: 502, body: { message: "Bad gateway" } };
      const transient = yield* probe;
      assert.strictEqual(transient.auth.status, "unknown");
      assert.include(Option.getOrThrow(transient.auth.detail), "Could not check the latch lease:");

      assert.deepStrictEqual(
        proxy.requests.map((request) => `${request.path} ${request.authorization}`),
        [
          "/github-read/user Bearer lease",
          "/github-read/user Bearer lease",
          "/github-read/user Bearer lease",
        ],
      );
      assert.deepStrictEqual(offLoopback, []);
    }).pipe(
      Effect.provide(layer),
      Effect.provideService(HostProcess.Environment, {
        LATCH_AGENT_SOCKET: latchd.socketPath,
        T3CODE_LATCH_GITHUB_CAP: "github.read",
      }),
    );
  }).pipe(Effect.scoped),
);
