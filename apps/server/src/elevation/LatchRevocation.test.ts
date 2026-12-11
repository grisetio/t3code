// @effect-diagnostics nodeBuiltinImport:off -- Plays latchd's admin socket over a real Unix socket.
import * as NodeFSP from "node:fs/promises";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { assert, describe, it } from "@effect/vitest";
import { ThreadId, type OrchestrationV2DomainEvent } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as LatchRevocation from "./LatchRevocation.ts";

/** latchd's admin socket: records each request line and answers with `reply`. */
const fakeLatchd = Effect.fn("test.fakeLatchd")(function* (
  reply: (request: { readonly id: string }) => object | null = (request) => ({
    v: 1,
    id: request.id,
    ok: true,
  }),
) {
  // `/tmp`, not `os.tmpdir()`: a long TMPDIR pushes the path past the socket limit.
  const dir = yield* Effect.acquireRelease(
    Effect.promise(() => NodeFSP.mkdtemp("/tmp/t3-latch-")),
    (directory) => Effect.promise(() => NodeFSP.rm(directory, { recursive: true, force: true })),
  );
  const path = NodePath.join(dir, "admin.sock");
  const received = yield* Queue.unbounded<Record<string, unknown>>();
  const server = NodeNet.createServer((socket) => {
    let buffer = "";
    socket.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      const end = buffer.indexOf("\n");
      if (end === -1) return;
      const request = JSON.parse(buffer.slice(0, end));
      Queue.offerUnsafe(received, request);
      const answer = reply(request);
      if (answer === null) socket.end();
      else socket.write(`${JSON.stringify(answer)}\n`);
    });
  });
  yield* Effect.acquireRelease(
    Effect.callback<void>((resume) => {
      server.listen(path, () => resume(Effect.void));
    }),
    () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  return { dir, path, received };
});

const threadId = ThreadId.make("thread:latch");

describe("latchAdminSocket", () => {
  it("prefers LATCH_ADMIN_SOCKET, then latch's default per platform", () => {
    const home = "/Users/me";
    assert.deepStrictEqual(
      LatchRevocation.latchAdminSocket({
        env: { LATCH_ADMIN_SOCKET: "/run/latch/admin.sock" },
        platform: "darwin",
        home,
      }),
      { path: "/run/latch/admin.sock", configured: true },
    );
    assert.deepStrictEqual(
      LatchRevocation.latchAdminSocket({ env: {}, platform: "darwin", home }),
      {
        path: "/Users/me/Library/Caches/latch/admin.sock",
        configured: false,
      },
    );
    assert.deepStrictEqual(
      LatchRevocation.latchAdminSocket({
        env: { XDG_RUNTIME_DIR: "/run/user/1000" },
        platform: "linux",
        home,
      }),
      { path: "/run/user/1000/latch/admin.sock", configured: false },
    );
    assert.isNull(LatchRevocation.latchAdminSocket({ env: {}, platform: "linux", home }));
    assert.isNull(LatchRevocation.latchAdminSocket({ env: {}, platform: "win32", home }));
  });
});

describe("revokesLeases", () => {
  it("narrows only when the thread stops", () => {
    for (const type of ["thread.settled", "thread.archived", "thread.deleted"] as const) {
      assert.isTrue(LatchRevocation.revokesLeases({ type }), type);
    }
    for (const type of ["thread.unsettled", "thread.unarchived", "run.updated"] as const) {
      assert.isFalse(LatchRevocation.revokesLeases({ type }), type);
    }
  });
});

describe("revokeThread", () => {
  it.effect("sends one unsigned revoke_thread line and reads latchd's answer", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const socket = { path: latchd.path, configured: true };
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(socket, threadId, undefined),
        "revoked",
      );
      const request = yield* Queue.take(latchd.received);
      assert.deepStrictEqual(Object.keys(request), ["v", "id", "op", "thread_id"]);
      assert.deepStrictEqual(
        { ...request, id: "" },
        { v: 1, id: "", op: "revoke_thread", thread_id: threadId },
      );
    }).pipe(Effect.scoped),
  );

  it.effect("reports a refusal or a closed socket without failing", () =>
    Effect.gen(function* () {
      const refusing = yield* fakeLatchd((request) => ({ v: 1, id: request.id, ok: false }));
      assert.strictEqual(
        yield* LatchRevocation.revokeThread({ path: refusing.path, configured: true }, threadId, 0),
        "refused",
      );
      const closing = yield* fakeLatchd(() => null);
      assert.strictEqual(
        yield* LatchRevocation.revokeThread({ path: closing.path, configured: true }, threadId, 0),
        "unreachable",
      );
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(
          { path: NodePath.join(closing.dir, "missing.sock"), configured: true },
          threadId,
          0,
        ),
        "unreachable",
      );
    }).pipe(Effect.scoped),
  );

  it.effect("uses a default path only when it is this user's own socket", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const socket = { path: latchd.path, configured: false };
      const uid = NodeOS.userInfo().uid;
      assert.strictEqual(
        yield* LatchRevocation.revokeThread(socket, threadId, uid + 1),
        "unreachable",
      );
      assert.strictEqual(yield* Queue.size(latchd.received), 0);
      assert.strictEqual(yield* LatchRevocation.revokeThread(socket, threadId, uid), "revoked");
    }).pipe(Effect.scoped),
  );
});

describe("LatchRevocation", () => {
  it.effect("revokes a thread's leases when it settles, is archived or is deleted", () =>
    Effect.gen(function* () {
      const latchd = yield* fakeLatchd();
      const events = (
        [
          "run.updated",
          "thread.settled",
          "thread.unsettled",
          "thread.archived",
          "thread.deleted",
        ] as const
      ).map(
        (type, index) =>
          ({
            type,
            threadId: ThreadId.make(`thread:${index}`),
          }) as unknown as OrchestrationV2DomainEvent,
      );
      const orchestrator = {
        streamDomainEvents: Stream.fromIterable(events),
      } as unknown as Orchestrator.OrchestratorV2["Service"];
      const service = yield* LatchRevocation.make.pipe(
        Effect.provideService(Orchestrator.OrchestratorV2, orchestrator),
        Effect.provideService(HostProcess.Environment, { LATCH_ADMIN_SOCKET: latchd.path }),
      );
      yield* service.start();
      const revoked = new Set<unknown>();
      for (let index = 0; index < 3; index++) {
        revoked.add((yield* Queue.take(latchd.received)).thread_id);
      }
      assert.deepStrictEqual(revoked, new Set(["thread:1", "thread:3", "thread:4"]));
    }).pipe(Effect.scoped),
  );
});
