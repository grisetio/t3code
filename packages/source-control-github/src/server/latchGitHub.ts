// oxlint-disable effecttsgo/node-builtin-import -- latchd's agent socket is a Unix socket, which Effect's platform APIs don't cover.
/**
 * Leases a GitHub credential from latchd for a server with no token of its own. latchd keeps the
 * real token; T3 Code gets a lease that only latchd's loopback reverse proxy accepts, and every
 * API request goes through that proxy, which swaps the lease for the token on its way to GitHub.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";

import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Schema from "effect/Schema";

const EXCHANGE_TIMEOUT = "5 seconds";
const MAX_REPLY_BYTES = 65536;
const MAX_CAPABILITY_LENGTH = 128;
const CAPABILITY = /^[a-z0-9_-]+(\.[a-z0-9_-]+)*$/;
/** Its own session, so revoking a thread's leases or tainting a `latch run` never reaches it. */
const SESSION_ID = "t3-server-github";
const LOOPBACK_ADDRESS = /^(?:127\.0\.0\.1|\[::1\]):(\d{1,5})$/;
/** Sent as a bearer header, so nothing that could split or end the header line. */
const LEASE_TOKEN = /^[\x21-\x7e]+$/;

export interface LatchGitHubConfig {
  readonly socketPath: string;
  readonly capability: string;
}

/** Latch applies only when both variables are set and the capability reads as a latch id. */
export function latchGitHubConfig(
  env: Readonly<Record<string, string | undefined>>,
): LatchGitHubConfig | null {
  const capability = env.T3CODE_LATCH_GITHUB_CAP?.trim() ?? "";
  const socketPath = env.LATCH_AGENT_SOCKET?.trim() ?? "";
  if (
    socketPath === "" ||
    capability.length > MAX_CAPABILITY_LENGTH ||
    !CAPABILITY.test(capability)
  ) {
    return null;
  }
  return { socketPath, capability };
}

export interface LatchGitHubLease {
  readonly token: string;
  /** latchd's proxy for the capability, e.g. `http://127.0.0.1:918/github-read`. */
  readonly reverseProxyBaseUrl: string;
  readonly expiresAtMs?: number;
}

export class LatchGitHubLeaseError extends Schema.TaggedError<LatchGitHubLeaseError>()(
  "LatchGitHubLeaseError",
  {
    reason: Schema.Literals([
      "socket-unusable",
      "unreachable",
      "malformed-reply",
      "locked",
      "no-reverse-proxy",
      "refused",
      "expired",
    ]),
    /** latchd's own code for a refusal, such as `needs_approval` or `denied`. */
    code: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return `latchd did not lease a GitHub credential (${this.reason}${this.code === undefined ? "" : `: ${this.code}`}).`;
  }
}

/** A socket itself rather than a link to one, and not open to every user. */
const usable = (path: string) =>
  NodeFSP.lstat(path).then(
    (stat) => stat.isSocket() && (stat.mode & 0o002) === 0,
    () => false,
  );

/**
 * Collects latchd's reply as bytes, so a character split across chunks decodes whole: the first
 * line once it arrives, null once it runs past `max` bytes, undefined until either.
 */
const replyLineReader = (max: number = MAX_REPLY_BYTES) => {
  const chunks: Array<Buffer> = [];
  let size = 0;
  return (chunk: Buffer): string | null | undefined => {
    const end = chunk.indexOf(0x0a);
    const length = size + (end === -1 ? chunk.length : end);
    if (length > max) return null;
    if (end === -1) {
      chunks.push(chunk);
      size = length;
      return undefined;
    }
    chunks.push(chunk.subarray(0, end));
    return Buffer.concat(chunks, length).toString("utf8");
  };
};

/** Writes one line and reads latchd's one-line reply; null when there is none in time. */
const exchange = (path: string, line: string) =>
  Effect.callback<string | null>((resume) => {
    let settled = false;
    const read = replyLineReader();
    const socket = NodeNet.createConnection(path);
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(value));
    };
    socket.once("connect", () => socket.write(line));
    socket.on("data", (chunk: Buffer) => {
      const reply = read(chunk);
      if (reply !== undefined) finish(reply);
    });
    socket.once("error", () => finish(null));
    socket.once("close", () => finish(null));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  }).pipe(Effect.timeoutOption(EXCHANGE_TIMEOUT), Effect.map(Option.getOrNull));

const requestLine = (id: string, request: Record<string, unknown>): string =>
  `${JSON.stringify({ v: 1, id, session_id: SESSION_ID, ...request })}\n`;

const parseJson = (text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
};

/** The `ok` payload of the reply to request `id`, or why there is none. */
const ask = Effect.fnUntraced(function* (path: string, request: Record<string, unknown>) {
  const id = NodeCrypto.randomUUID();
  const reply = yield* exchange(path, requestLine(id, request));
  if (reply === null) return yield* new LatchGitHubLeaseError({ reason: "unreachable" });
  const parsed = parseJson(reply);
  if (!Predicate.isObject(parsed) || parsed.v !== 1 || parsed.id !== id) {
    return yield* new LatchGitHubLeaseError({ reason: "malformed-reply" });
  }
  if (parsed.code !== "ok") {
    return yield* new LatchGitHubLeaseError({
      reason: "refused",
      ...(typeof parsed.code === "string" ? { code: parsed.code.slice(0, 64) } : {}),
    });
  }
  if (!Predicate.isObject(parsed.payload)) {
    return yield* new LatchGitHubLeaseError({ reason: "malformed-reply" });
  }
  return parsed.payload;
});

/** The proxy must stay on this machine: the lease is a bearer credential for it. */
function loopbackProxyAddress(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const port = LOOPBACK_ADDRESS.exec(value)?.[1];
  if (port === undefined) return null;
  const number = Number(port);
  return number >= 1 && number <= 65535 && String(number) === port ? value : null;
}

/** latchd reports how long the lease has left, not when it ends. */
const expiresAt = (payload: Record<string, unknown>, now: number): number | undefined => {
  if (!Predicate.isObject(payload.lease)) return undefined;
  const ttl = payload.lease.remaining_ttl_secs;
  return typeof ttl === "number" && Number.isFinite(ttl) ? now + ttl * 1000 : undefined;
};

/** Asks latchd whether it is unlocked and serving its proxy, then for a lease on `capability`. */
export const leaseGitHub = Effect.fn("latchGitHub.lease")(function* (config: LatchGitHubConfig) {
  if (!(yield* Effect.promise(() => usable(config.socketPath)))) {
    return yield* new LatchGitHubLeaseError({ reason: "socket-unusable" });
  }
  const status = yield* ask(config.socketPath, { op: "status" });
  if (status.kind !== "status") {
    return yield* new LatchGitHubLeaseError({ reason: "malformed-reply" });
  }
  if (status.locked !== false) return yield* new LatchGitHubLeaseError({ reason: "locked" });
  const proxy = loopbackProxyAddress(status.reverse_proxy_addr);
  if (proxy === null) return yield* new LatchGitHubLeaseError({ reason: "no-reverse-proxy" });

  const lease = yield* ask(config.socketPath, {
    op: "request_approval",
    cap_id: config.capability,
    verb: "http",
    purpose: "T3 Code GitHub API",
  });
  if (
    lease.kind !== "lease_granted" ||
    typeof lease.lease_token !== "string" ||
    !LEASE_TOKEN.test(lease.lease_token)
  ) {
    return yield* new LatchGitHubLeaseError({ reason: "malformed-reply" });
  }
  const now = yield* Clock.currentTimeMillis;
  const expiresAtMs = expiresAt(lease, now);
  if (expiresAtMs !== undefined && expiresAtMs <= now) {
    return yield* new LatchGitHubLeaseError({ reason: "expired" });
  }
  return {
    token: lease.lease_token,
    // latchd serves each capability under its id with dots as dashes.
    reverseProxyBaseUrl: `http://${proxy}/${config.capability.replaceAll(".", "-")}`,
    ...(expiresAtMs === undefined ? {} : { expiresAtMs }),
  } satisfies LatchGitHubLease;
});
