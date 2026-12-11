// @effect-diagnostics nodeBuiltinImport:off -- latchd's admin socket is a Unix socket, which Effect's platform APIs don't cover.
/**
 * Narrows latch when a thread stops: settling, archiving or deleting a thread asks latchd to
 * revoke every capability lease approved for it (docs/internals/device-approval.md, "Capability
 * approvals"). Only a signed payload can widen access and anyone may narrow it, so the request is
 * unsigned, best effort, and never holds the thread up.
 */
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import type { OrchestrationV2DomainEvent, ThreadId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FiberSet from "effect/FiberSet";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import { forkParked } from "../serverActivation.ts";

const REVOKE_TIMEOUT = "2 seconds";
const MAX_REPLY_BYTES = 65536;

export interface LatchAdminSocket {
  readonly path: string;
  /** Named by `LATCH_ADMIN_SOCKET`; a default path must also be this user's own socket. */
  readonly configured: boolean;
}

/** `LATCH_ADMIN_SOCKET`, else latch's default beside `betake.sock`; null where latch has none. */
export function latchAdminSocket(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly platform: NodeJS.Platform;
  readonly home: string;
}): LatchAdminSocket | null {
  const configured = input.env.LATCH_ADMIN_SOCKET?.trim();
  if (configured) return { path: configured, configured: true };
  if (input.platform === "darwin") {
    return {
      path: NodePath.join(input.home, "Library", "Caches", "latch", "admin.sock"),
      configured: false,
    };
  }
  const runtimeDir = input.env.XDG_RUNTIME_DIR?.trim();
  return input.platform === "linux" && runtimeDir
    ? { path: NodePath.join(runtimeDir, "latch", "admin.sock"), configured: false }
    : null;
}

/** The thread stopped, so nothing it was approved for should outlive it. */
export const revokesLeases = (event: Pick<OrchestrationV2DomainEvent, "type">): boolean =>
  event.type === "thread.settled" ||
  event.type === "thread.archived" ||
  event.type === "thread.deleted";

const revokeThreadLine = (id: string, threadId: ThreadId): string =>
  `${JSON.stringify({ v: 1, id, op: "revoke_thread", thread_id: threadId })}\n`;

export type RevokeOutcome = "revoked" | "refused" | "unreachable";

/** Writes one line and reads latchd's one-line reply, `{"v":1,"id","ok":true}` on success. */
const exchange = (path: string, line: string) =>
  Effect.callback<string | null>((resume) => {
    let settled = false;
    let reply = "";
    const socket = NodeNet.createConnection(path);
    const finish = (value: string | null) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resume(Effect.succeed(value));
    };
    socket.once("connect", () => socket.write(line));
    socket.on("data", (chunk: Buffer) => {
      reply += chunk.toString("utf8");
      const end = reply.indexOf("\n");
      if (end !== -1) finish(reply.slice(0, end));
      else if (reply.length > MAX_REPLY_BYTES) finish(null);
    });
    socket.once("error", () => finish(null));
    socket.once("close", () => finish(null));
    return Effect.sync(() => {
      settled = true;
      socket.destroy();
    });
  }).pipe(Effect.timeoutOption(REVOKE_TIMEOUT), Effect.map(Option.getOrNull));

const replyOk = (reply: string, id: string): boolean => {
  try {
    const parsed: unknown = JSON.parse(reply);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      "id" in parsed &&
      parsed.id === id &&
      "ok" in parsed &&
      parsed.ok === true
    );
  } catch {
    return false;
  }
};

/** Asks latchd to drop every lease minted for the thread. */
export const revokeThread = Effect.fn("LatchRevocation.revokeThread")(function* (
  socket: LatchAdminSocket,
  threadId: ThreadId,
  uid: number | undefined,
) {
  // Anyone can bind a socket path, so an unconfigured default must be this user's own.
  if (!socket.configured) {
    const stat = yield* Effect.promise(() => NodeFSP.lstat(socket.path).catch(() => null));
    if (stat === null || !stat.isSocket() || stat.uid !== uid) return "unreachable" as const;
  }
  const id = NodeCrypto.randomUUID();
  const reply = yield* exchange(socket.path, revokeThreadLine(id, threadId));
  const outcome: RevokeOutcome =
    reply === null ? "unreachable" : replyOk(reply, id) ? "revoked" : "refused";
  if (outcome === "refused") {
    yield* Effect.logWarning("latch refused to revoke a thread's leases", { threadId });
  }
  return outcome;
});

export const make = Effect.gen(function* () {
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const socket = latchAdminSocket({
    env: yield* HostProcess.Environment,
    platform: yield* HostProcess.Platform,
    home: NodeOS.homedir(),
  });
  const uid = yield* HostProcess.UserId;

  const start = Effect.fn("LatchRevocation.start")(function* () {
    if (socket === null) return;
    const revocations = yield* FiberSet.make<RevokeOutcome>();
    yield* forkParked(
      Stream.runForEach(orchestrator.streamDomainEvents, (event) =>
        revokesLeases(event)
          ? FiberSet.run(revocations, revokeThread(socket, event.threadId, uid))
          : Effect.void,
      ).pipe(
        Effect.catchCause((cause) => Effect.logWarning("latch revocation stream failed", cause)),
      ),
    );
  });
  return { start };
});
