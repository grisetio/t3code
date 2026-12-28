// oxlint-disable effecttsgo/node-builtin-import -- Reflink copies and symlink mtimes, which FileSystem lacks.
import * as NodeCrypto from "node:crypto";
import * as NodeFSP from "node:fs/promises";
import * as NodeModule from "node:module";

import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";

export class CheckoutCloneError extends Schema.TaggedError<CheckoutCloneError>()(
  "CheckoutCloneError",
  {
    source: Schema.String,
    destination: Schema.String,
    errno: Schema.optional(Schema.Number),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Could not clone ${this.source} to ${this.destination}${this.errno === undefined ? "" : ` (errno ${this.errno})`}.`;
  }
}

/**
 * Copies a file or a whole folder copy-on-write, sharing data blocks until either copy changes.
 * The destination must not exist. Undefined where the platform has no such call.
 */
export const CheckoutCloner = Context.Reference<
  ((source: string, destination: string) => Effect.Effect<void, CheckoutCloneError>) | undefined
>("t3/vcs/CheckoutCloner", { defaultValue: () => undefined });

// Never falls back to copying bytes, which would double the disk use the cache exists to avoid.
const REFLINK = NodeFSP.constants.COPYFILE_EXCL | NodeFSP.constants.COPYFILE_FICLONE_FORCE;
const REFLINK_CONCURRENCY = 16;

const reflinkError = (source: string, destination: string) => (cause: unknown) => {
  const errno = (cause as NodeJS.ErrnoException).errno;
  return new CheckoutCloneError({
    source,
    destination,
    // Node negates errno values.
    ...(errno === undefined ? {} : { errno: Math.abs(errno) }),
    cause,
  });
};

const remove = (target: string) =>
  Effect.promise(() => NodeFSP.rm(target, { recursive: true, force: true })).pipe(
    Effect.ignoreCause({ log: true }),
  );

/**
 * Whether files in `directory`, created if missing, can be cloned copy-on-write. Linux has to try:
 * Btrfs and XFS depend on how the volume was formatted and mounted. Any failure counts as no.
 */
export const probeReflinkSupport = Effect.fn("CheckoutCloner.probeReflinkSupport")(function* (
  directory: string,
) {
  const platform = yield* HostProcess.Platform;
  if (platform !== "linux") return platform === "darwin";
  const source = `${directory}/.reflink-probe-${NodeCrypto.randomUUID()}`;
  const destination = `${source}-clone`;
  return yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.mkdir(directory, { recursive: true });
      await NodeFSP.writeFile(source, "t3", { flag: "wx" });
      await NodeFSP.copyFile(source, destination, REFLINK);
    },
    catch: reflinkError(source, destination),
  }).pipe(
    Effect.as(true),
    Effect.catch((cause) =>
      Effect.logDebug("this volume cannot clone files", { directory, cause }).pipe(
        Effect.as(false),
      ),
    ),
    Effect.ensuring(Effect.andThen(remove(source), remove(destination))),
    // Node cannot cancel a copy, which could otherwise land after the cleanup.
    Effect.uninterruptible,
  );
});

interface CloneJob {
  readonly from: string;
  readonly to: string;
  readonly run: () => Promise<void>;
}

/**
 * Linux `FICLONE`, which clones one file per call, so this walks the folder itself. Every copy
 * gets a whole-second mtime: Node passes times as doubles, which cannot carry nanoseconds.
 */
const cloneWithReflinks = Effect.fn("CheckoutCloner.reflink")(function* (
  source: string,
  destination: string,
) {
  // `destination` is always the first thing created, so one that already existed is never removed.
  let created = false;
  // Last in, first out: finishes one folder before the next, which keeps the queue short.
  const jobs: Array<CloneJob> = [];

  const enqueue = (from: string, to: string, onCloned: () => void) => {
    const run = async () => {
      const stat = await NodeFSP.lstat(from);
      const mode = stat.mode & 0o7777;
      const seconds = Math.floor(stat.mtimeMs / 1000);
      if (stat.isDirectory()) {
        // Writable until its children are in, and masked by the umask; `chmod` sets the exact mode.
        await NodeFSP.mkdir(to, { mode: mode | 0o700 });
        created = true;
        const names = await NodeFSP.readdir(from);
        const finish = async () => {
          await NodeFSP.chmod(to, mode);
          await NodeFSP.lutimes(to, seconds, seconds);
          onCloned();
        };
        let remaining = names.length;
        if (remaining === 0) return finish();
        for (const name of names) {
          enqueue(`${from}/${name}`, `${to}/${name}`, () => {
            if (--remaining === 0) jobs.push({ from, to, run: finish });
          });
        }
        return;
      }
      if (stat.isSymbolicLink()) {
        // Bytes, as a link target need not be valid UTF-8.
        await NodeFSP.symlink(await NodeFSP.readlink(from, { encoding: "buffer" }), to);
      } else if (stat.isFile()) {
        await NodeFSP.copyFile(from, to, REFLINK);
      } else {
        // Opening a FIFO would block a Node worker thread for good.
        throw new Error("Only files, folders and symlinks can be cloned.");
      }
      created = true;
      // `utimes` would follow a symlink and change its target instead.
      await NodeFSP.lutimes(to, seconds, seconds);
      onCloned();
    };
    jobs.push({ from, to, run });
  };

  // Plain promises: a fiber per file doubles the time a large checkout takes. Node cannot cancel a
  // file operation, so this settles only once every started job has, even when one fails or the
  // clone is interrupted. Otherwise a late copy could recreate a file behind the rollback.
  const runJobs = (signal: AbortSignal) =>
    new Promise<CheckoutCloneError | undefined>((resolve) => {
      let failure: CheckoutCloneError | undefined;
      let running = 0;
      const pump = () => {
        while (running < REFLINK_CONCURRENCY && failure === undefined && !signal.aborted) {
          const job = jobs.pop();
          if (job === undefined) break;
          running++;
          void job
            .run()
            .catch((cause) => {
              failure ??= reflinkError(job.from, job.to)(cause);
            })
            .then(() => {
              running--;
              pump();
            });
        }
        if (running === 0) resolve(failure);
      };
      pump();
    });

  enqueue(source, destination, () => {});
  yield* Effect.callback<void, CheckoutCloneError>((resume, signal) => {
    const settled = runJobs(signal);
    void settled.then((failure) =>
      resume(failure === undefined ? Effect.void : Effect.fail(failure)),
    );
    return Effect.promise(() => settled);
  }).pipe(Effect.onError(() => (created ? remove(destination) : Effect.void)));
});

// A single-executable server resolves packages on disk only through `require`.
const requireForFfi = NodeModule.createRequire(import.meta.url);

/** macOS `clonefile(2)`, which clones a folder hierarchy in the kernel, or Linux reflinks. */
export const layer = Layer.effect(
  CheckoutCloner,
  Effect.gen(function* () {
    const platform = yield* HostProcess.Platform;
    if (platform === "linux") return cloneWithReflinks;
    if (platform !== "darwin") return undefined;
    const loadClonefile = yield* Effect.cached(
      Effect.try({
        try: () => {
          const { DataType, load, open } = requireForFfi("ffi-rs") as typeof import("ffi-rs");
          open({ library: "t3-libsystem", path: "/usr/lib/libSystem.B.dylib" });
          return (source: string, destination: string) =>
            load({
              library: "t3-libsystem",
              funcName: "clonefile",
              retType: DataType.I32,
              paramsType: [DataType.String, DataType.String, DataType.I32],
              // CLONE_NOFOLLOW: clone a symlink itself rather than its target.
              paramsValue: [source, destination, 0x0001],
              errno: true,
              // A large folder takes hundreds of milliseconds; keep it off the event loop.
              runInNewThread: true,
            });
        },
        catch: (cause) =>
          new CheckoutCloneError({ source: "ffi-rs", destination: "clonefile", cause }),
      }),
    );
    return Effect.fn("CheckoutCloner.clonefile")(function* (source: string, destination: string) {
      const clonefile = yield* loadClonefile.pipe(
        Effect.mapError(
          (error) => new CheckoutCloneError({ source, destination, cause: error.cause }),
        ),
      );
      const result = yield* Effect.tryPromise({
        try: () => clonefile(source, destination),
        catch: (cause) => new CheckoutCloneError({ source, destination, cause }),
      });
      // ffi-rs types the errno form as a union with the plain return value.
      if (typeof result === "number" || result.value !== 0) {
        return yield* new CheckoutCloneError({
          source,
          destination,
          ...(typeof result === "number" ? {} : { errno: result.errnoCode }),
        });
      }
    });
  }),
);
