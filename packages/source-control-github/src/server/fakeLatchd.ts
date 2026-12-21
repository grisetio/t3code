// oxlint-disable effecttsgo/node-builtin-import -- latchd speaks NDJSON on a Unix socket and proxies plain HTTP, which Effect's platform APIs don't serve.
/**
 * A stand-in for latchd: its agent socket (`status`, `request_approval`) and its loopback reverse
 * proxy, each recording what it was sent.
 */
import * as NodeFSP from "node:fs/promises";
import * as NodeHttp from "node:http";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as Effect from "effect/Effect";

export type LatchRequest = Readonly<Record<string, unknown>>;

/** An `ok` reply with `payload`, a refusal with latchd's `code`, or a hang-up without a reply. */
type LatchAnswer =
  | { readonly payload: Readonly<Record<string, unknown>> }
  | { readonly code: string }
  | "hang-up"
  | "silent";

/** latchd's `status` reply: unlocked, with its reverse proxy at `proxyAddress`. */
export const statusReply = (proxyAddress: string, fields?: Readonly<Record<string, unknown>>) => ({
  payload: {
    kind: "status",
    locked: false,
    active_leases: 0,
    reverse_proxy_addr: proxyAddress,
    forward_proxy_addr: "127.0.0.1:919",
    ca_cert_pem: "-----BEGIN CERTIFICATE-----\n-----END CERTIFICATE-----\n",
    last_sync_unix: 0,
    ...fields,
  },
});

/**
 * latchd unlocked with its proxy at `proxyAddress`, granting `tokens` in turn (the last one again
 * once they run out). `lease` overrides fields of each grant's `lease`, e.g. `remaining_ttl_secs`.
 */
export const granting =
  (input: {
    readonly proxyAddress: string;
    readonly tokens: ReadonlyArray<string>;
    readonly lease?: Readonly<Record<string, unknown>>;
  }) =>
  (request: LatchRequest, granted: number): LatchAnswer =>
    request.op === "status"
      ? statusReply(input.proxyAddress)
      : {
          payload: {
            kind: "lease_granted",
            lease_token: input.tokens[Math.min(granted, input.tokens.length - 1)],
            lease: {
              lease_id: `lease_${String(granted + 1).padStart(6, "0")}`,
              cap_id: request.cap_id,
              verb: request.verb,
              thread_id: request.session_id,
              remaining_ttl_secs: 900,
              remaining_uses: null,
              approved_by_key_id: null,
              ...input.lease,
            },
          },
        };

export const socket = Effect.fn("FakeLatchd.socket")(function* (
  answer: (request: LatchRequest, granted: number) => LatchAnswer,
  options?: { readonly mode?: number },
) {
  const directory = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "latchd-"))),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
  const socketPath = NodePath.join(directory, "agent.sock");
  const requests: Array<LatchRequest> = [];
  const waiting: Array<() => void> = [];
  let granted = 0;
  const connections = new Set<NodeNet.Socket>();
  const server = NodeNet.createServer((connection) => {
    connections.add(connection);
    connection.once("close", () => connections.delete(connection));
    let buffered = "";
    connection.on("data", (chunk) => {
      buffered += chunk.toString("utf8");
      const end = buffered.indexOf("\n");
      if (end === -1) return;
      const request = JSON.parse(buffered.slice(0, end)) as LatchRequest;
      requests.push(request);
      for (const wake of waiting.splice(0)) wake();
      const reply = answer(request, granted);
      if (reply === "silent") return;
      if (reply === "hang-up") return void connection.destroy();
      if ("payload" in reply && reply.payload.kind === "lease_granted") granted++;
      connection.end(
        `${JSON.stringify({
          v: 1,
          id: request.id,
          ...("payload" in reply ? { code: "ok", payload: reply.payload } : { code: reply.code }),
        })}\n`,
      );
    });
    connection.on("error", () => connection.destroy());
  });
  yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(socketPath, resolve);
        }),
    ),
    () =>
      Effect.promise(() => {
        for (const connection of connections) connection.destroy();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
  );
  yield* Effect.promise(() => NodeFSP.chmod(socketPath, options?.mode ?? 0o600));
  return {
    socketPath,
    requests,
    /** Resolves once latchd has read `count` requests in all. */
    received: (count: number) =>
      Effect.promise(
        () =>
          new Promise<void>((resolve) => {
            const check = () => (requests.length >= count ? resolve() : waiting.push(check));
            check();
          }),
      ),
  };
});

interface ProxiedRequest {
  readonly method: string | undefined;
  readonly path: string | undefined;
  readonly authorization: string | undefined;
  readonly body: string;
}

interface ProxyAnswer {
  readonly status: number;
  readonly body: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** latchd's reverse proxy on 127.0.0.1, answering each request with `respond`. */
export const reverseProxy = Effect.fn("FakeLatchd.reverseProxy")(function* (
  respond: (request: ProxiedRequest) => ProxyAnswer,
) {
  const requests: Array<ProxiedRequest> = [];
  const server = NodeHttp.createServer(async (request, response) => {
    const chunks: Array<Buffer> = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const proxied = {
      method: request.method,
      path: request.url,
      authorization: request.headers.authorization,
      body: Buffer.concat(chunks).toString("utf8"),
    };
    requests.push(proxied);
    const answer = respond(proxied);
    response.writeHead(answer.status, { "content-type": "application/json", ...answer.headers });
    response.end(JSON.stringify(answer.body));
  });
  const port = yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<number>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => {
            const address = server.address();
            if (address === null || typeof address === "string") {
              reject(new Error("The proxy has no TCP address."));
            } else {
              resolve(address.port);
            }
          });
        }),
    ),
    () =>
      Effect.promise(() => {
        server.closeAllConnections();
        return new Promise<void>((resolve) => server.close(() => resolve()));
      }),
  );
  return { address: `127.0.0.1:${port}`, requests };
});
