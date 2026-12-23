import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { NodeHttpServer } from "@effect/platform-node";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  AgentOutcomeRecordError,
  type AgentOutcomeRecordInput,
  AuthOrchestrationOperateScope,
  RunId,
  WS_METHODS,
  WsRpcGroup,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NetService from "@t3tools/shared/Net";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import { Command } from "effect/cli";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpServer, HttpServerRequest } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import * as TestConsole from "effect/testing/TestConsole";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as RpcAuthorization from "../auth/RpcAuthorization.ts";
import { cli } from "../binCli.ts";
import * as ServerConfig from "../config.ts";
import {
  makePersistedServerRuntimeState,
  persistServerRuntimeState,
} from "../serverRuntimeState.ts";
import { resolveCliAuthConfig } from "./config.ts";

const outcomeRpcs = WsRpcGroup.omit(
  ...[...WsRpcGroup.requests.keys()].filter(
    (
      tag,
    ): tag is Exclude<
      keyof typeof RpcAuthorization.RPC_REQUIRED_SCOPES,
      typeof WS_METHODS.feedbackRecordOutcome
    > => tag !== WS_METHODS.feedbackRecordOutcome,
  ),
);

/** A server on a socket of its own that signs clients in as the product does. */
const serveOutcomes = Effect.fn("test.serveOutcomes")(function* (baseDir: string) {
  const config = yield* resolveCliAuthConfig({ baseDir: Option.some(baseDir) }, Option.none());
  const auth = yield* Layer.build(
    EnvironmentAuth.layerRuntime.pipe(Layer.provide(ServerConfig.layer(config))),
  );
  const environmentAuth = yield* EnvironmentAuth.EnvironmentAuth.pipe(Effect.provideContext(auth));
  const received: Array<AgentOutcomeRecordInput> = [];
  const grantedScopes: Array<ReadonlyArray<string>> = [];
  const http = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  yield* HttpServer.serveEffect(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const session = yield* environmentAuth.authenticateWebSocketUpgrade(request, "rpc");
      grantedScopes.push(session.scopes);
      const { protocol, httpEffect } = yield* RpcServer.makeProtocolWithHttpEffectWebsocket.pipe(
        Effect.provide(RpcSerialization.layerJson),
      );
      yield* RpcServer.make(outcomeRpcs).pipe(
        Effect.provideService(RpcServer.Protocol, protocol),
        Effect.provide(
          Layer.merge(
            RpcAuthorization.layer(session.scopes),
            outcomeRpcs.toLayer({
              [WS_METHODS.feedbackRecordOutcome]: (input) =>
                input.runId === "run:missing"
                  ? Effect.fail(new AgentOutcomeRecordError({ reason: "run_not_found" }))
                  : Effect.sync(() => {
                      received.push(input);
                      return { id: "outcome:1", runId: RunId.make("run:1") };
                    }),
            }),
          ),
        ),
        Effect.forkScoped,
      );
      return yield* httpEffect;
    }),
  ).pipe(Effect.provideContext(http));
  const { address } = yield* HttpServer.HttpServer.pipe(Effect.provideContext(http));
  if (address._tag === "UnixPathAddress") return yield* Effect.die("the test server has no port");
  yield* persistServerRuntimeState({
    path: config.serverRuntimeStatePath,
    state: yield* makePersistedServerRuntimeState({
      config: { host: "127.0.0.1", devUrl: undefined },
      port: address.port,
    }),
  });
  return { received, grantedScopes, liveSessions: environmentAuth.listSessions() };
});

it.live("outcome records through the running server's RPC and leaves no session behind", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-feedback-cli-" });
    const outcome = (args: ReadonlyArray<string>, env: NodeJS.ProcessEnv = {}) =>
      Command.runWith(cli, { version: "0.0.0" })([
        "feedback",
        "outcome",
        "--base-dir",
        baseDir,
        "--workflow",
        "council",
        "--options",
        "A, B",
        "--picked",
        "A",
        ...args,
      ]).pipe(
        // Not this process's own: a test run inside an agent's thread would record for it.
        Effect.provideService(HostProcess.Environment, env),
        Effect.as("recorded"),
        Effect.catch((error) =>
          Effect.succeed(error instanceof Error ? error.message : String(error)),
        ),
      );
    const said = { workflow: "council", options: "A, B", picked: "A" };

    assert.include(yield* outcome(["--thread", "thread:1"]), "No running T3 Code server");
    const server = yield* serveOutcomes(baseDir);
    assert.include(yield* outcome([]), "Pass --thread");
    assert.include(yield* outcome(["--thread", "thread:1", "--run", ""]), "Invalid outcome");
    assert.deepEqual(server.received, []);

    // An agent's own shell names its thread; --thread wins over it.
    assert.equal(yield* outcome([], { T3CODE_THREAD_ID: "thread:own" }), "recorded");
    assert.equal(
      yield* outcome(["--thread", "thread:1", "--run", "run:1"], {
        T3CODE_THREAD_ID: "thread:own",
      }),
      "recorded",
    );
    assert.deepEqual(server.received, [
      { threadId: "thread:own", ...said },
      { threadId: "thread:1", runId: "run:1", ...said },
    ] as never);
    assert.include(
      (yield* TestConsole.logLines).join("\n"),
      JSON.stringify({ id: "outcome:1", runId: "run:1" }),
    );
    assert.equal(
      yield* outcome(["--thread", "thread:1", "--run", "run:missing"]),
      "This thread has no such run, so the outcome was not recorded.",
    );

    assert.deepEqual(
      server.grantedScopes,
      Array.from({ length: 3 }, () => [AuthOrchestrationOperateScope]),
    );
    assert.deepEqual(yield* server.liveSessions, []);
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(
        NodeServices.layer,
        NodeCrypto.layer,
        NetService.layer,
        FetchHttpClient.layer,
        TestConsole.layer,
      ),
    ),
  ),
);
