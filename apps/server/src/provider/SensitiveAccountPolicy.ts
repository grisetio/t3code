import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";

import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";

const SENSITIVE_PROVIDER_INSTANCES_ENV = "T3CODE_SENSITIVE_PROVIDER_INSTANCES";
/** Instances that also write their own threads' helper text (titles, commit messages, ...), without a lock. */
const SELF_TEXT_GENERATION_PROVIDER_INSTANCES_ENV =
  "T3CODE_SELF_TEXT_GENERATION_PROVIDER_INSTANCES";

export class SensitiveAccountPolicyError extends Schema.TaggedError<SensitiveAccountPolicyError>()(
  "SensitiveAccountPolicyError",
  {
    operation: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Could not decide which accounts may run here (${this.operation}).`;
  }
}

/**
 * The sensitive instances a thread has used. Empty means it is not locked.
 * Once locked, only these instances may run its turns or helper calls.
 */
export type SensitiveAccountLock = ReadonlySet<ProviderInstanceId>;

export interface SensitiveAccountPolicyShape {
  readonly lockForThread: (
    threadId: ThreadId,
  ) => Effect.Effect<SensitiveAccountLock, SensitiveAccountPolicyError>;
  /**
   * The lock of every thread whose worktree contains `cwd`, counting a multi-repository thread's
   * whole task folder as its worktree.
   */
  readonly lockForPath: (
    cwd: string,
  ) => Effect.Effect<SensitiveAccountLock, SensitiveAccountPolicyError>;
  /**
   * The instance that writes this thread's helper text: the thread's current instance when it is
   * one of the self text generation instances, else none. It follows the thread when it switches.
   */
  readonly textGenerationForThread: (
    threadId: ThreadId,
  ) => Effect.Effect<SensitiveAccountLock, SensitiveAccountPolicyError>;
  /**
   * The same for a call that names only a directory: the instances of the threads whose worktree
   * (or task folder) contains `cwd`, when every one of them is a self text generation instance,
   * else none.
   */
  readonly textGenerationForPath: (
    cwd: string,
  ) => Effect.Effect<SensitiveAccountLock, SensitiveAccountPolicyError>;
}

export class SensitiveAccountPolicy extends Context.Service<
  SensitiveAccountPolicy,
  SensitiveAccountPolicyShape
>()("t3/provider/SensitiveAccountPolicy") {}

function parseSensitiveInstanceIds(value: string | undefined): ReadonlySet<string> {
  return new Set(
    (value ?? "")
      .split(",")
      .map((entry) => entry.trim())
      .filter((entry) => entry !== ""),
  );
}

const EMPTY_LOCK: SensitiveAccountLock = new Set();

/** @public */
export const make = Effect.fn("SensitiveAccountPolicy.make")(function* (
  sensitiveInstanceIds: ReadonlySet<string>,
  selfTextGenerationInstanceIds: ReadonlySet<string> = new Set(),
) {
  const sql = yield* SqlClient.SqlClient;
  const path = yield* Path.Path;
  const taskFolders = yield* TaskFolderStore.TaskFolderStore;

  // A thread stays locked after an agent or the server moves it to another instance, and
  // passes its lock to the forks and delegated tasks started from it, which carry its context.
  // A turn the user sends from a client on another instance hands the thread off and releases
  // it until it runs on a sensitive instance again.
  const locksForThreads = (
    ids: ReadonlyArray<string>,
    candidateThreadIds: ReadonlyArray<string>,
  ) => {
    if (ids.length === 0 || candidateThreadIds.length === 0) {
      return Effect.succeed(EMPTY_LOCK);
    }
    const candidateIdsJson = JSON.stringify(candidateThreadIds);
    return sql<{ readonly instanceId: string }>`
      WITH RECURSIVE lineage(thread_id) AS (
        SELECT value AS thread_id
        FROM json_each(${candidateIdsJson})
        UNION
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
        FROM lineage
        JOIN orchestration_v2_projection_threads t
          ON t.thread_id = lineage.thread_id
        WHERE json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
      ),
      used AS (
        SELECT thread_id, provider_instance_id AS instance_id, 0 AS ordinal
        FROM orchestration_v2_projection_threads
        WHERE thread_id IN (SELECT thread_id FROM lineage)
          AND ${sql.in("provider_instance_id", ids)}
        UNION
        SELECT thread_id, provider_instance_id AS instance_id, ordinal
        FROM orchestration_v2_projection_runs
        WHERE thread_id IN (SELECT thread_id FROM lineage)
          AND ${sql.in("provider_instance_id", ids)}
      ),
      handoff AS (
        SELECT run.thread_id, MAX(run.ordinal) AS ordinal
        FROM orchestration_v2_projection_runs run
        JOIN orchestration_v2_projection_messages message
          ON message.message_id = json_extract(run.payload_json, '$.userMessageId')
        WHERE run.thread_id IN (SELECT thread_id FROM lineage)
          AND run.provider_instance_id IS NOT NULL
          AND NOT ${sql.in("run.provider_instance_id", ids)}
          AND json_extract(message.payload_json, '$.createdBy') = 'user'
          AND json_extract(message.payload_json, '$.creationSource') IN ('web', 'mobile')
        GROUP BY run.thread_id
      ),
      active_lineage(thread_id) AS (
        SELECT value AS thread_id
        FROM json_each(${candidateIdsJson})
        UNION
        SELECT json_extract(t.payload_json, '$.lineage.parentThreadId')
        FROM active_lineage child
        JOIN orchestration_v2_projection_threads t
          ON t.thread_id = child.thread_id
        WHERE child.thread_id NOT IN (SELECT thread_id FROM handoff)
          AND json_extract(t.payload_json, '$.lineage.parentThreadId') IS NOT NULL
      )
      SELECT DISTINCT used.instance_id AS "instanceId"
      FROM used
      JOIN active_lineage ON active_lineage.thread_id = used.thread_id
      LEFT JOIN handoff ON handoff.thread_id = used.thread_id
      WHERE handoff.ordinal IS NULL OR used.ordinal > handoff.ordinal
    `.pipe(
      Effect.map(
        (rows) =>
          new Set(rows.map((row) => row.instanceId as ProviderInstanceId)) as SensitiveAccountLock,
      ),
    );
  };

  const isInside = (child: string, parent: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`))
    );
  };

  // A multi-repository thread's `worktreePath` is only the project folder inside its task folder;
  // the other repositories' worktrees sit beside it, so a path there stands for the project folder.
  const pathTargets = Effect.fn("SensitiveAccountPolicy.pathTargets")(function* (cwd: string) {
    const target = path.resolve(cwd);
    const taskFolder = yield* taskFolders
      .findContaining(target)
      .pipe(
        Effect.mapError(
          (cause) => new SensitiveAccountPolicyError({ operation: `path ${cwd}`, cause }),
        ),
      );
    return taskFolder === null ? [target] : [target, path.resolve(taskFolder.projectPath)];
  });
  const isInsideAny = (targets: ReadonlyArray<string>, worktreePath: string) =>
    targets.some((target) => isInside(target, path.resolve(worktreePath)));

  const candidateThreadsForTargets = (targets: ReadonlyArray<string>) =>
    sql<{
      readonly threadId: string;
      readonly instanceId: string | null;
      readonly path: string | null;
    }>`
      SELECT thread_id AS "threadId",
        provider_instance_id AS "instanceId",
        json_extract(payload_json, '$.worktreePath') AS "path"
      FROM orchestration_v2_projection_threads
      WHERE json_extract(payload_json, '$.worktreePath') IS NOT NULL
    `.pipe(
      Effect.map((rows) =>
        rows.filter(
          (row) => row.path !== null && row.path !== "" && isInsideAny(targets, row.path),
        ),
      ),
    );

  const lockForThread = Effect.fn("SensitiveAccountPolicy.lockForThread")(function* (
    threadId: ThreadId,
  ) {
    const ids = [...sensitiveInstanceIds];
    if (ids.length === 0) return EMPTY_LOCK;
    return yield* locksForThreads(ids, [threadId]).pipe(
      NodeSqliteClient.readOnly,
      Effect.mapError(
        (cause) => new SensitiveAccountPolicyError({ operation: `thread ${threadId}`, cause }),
      ),
    );
  });

  const lockForPath = Effect.fn("SensitiveAccountPolicy.lockForPath")(function* (cwd: string) {
    const ids = [...sensitiveInstanceIds];
    if (ids.length === 0) return EMPTY_LOCK;
    const targets = yield* pathTargets(cwd);
    return yield* sql
      .withTransaction(
        Effect.gen(function* () {
          const candidates = yield* candidateThreadsForTargets(targets);
          return yield* locksForThreads(
            ids,
            candidates.map((row) => row.threadId),
          );
        }),
      )
      .pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) => new SensitiveAccountPolicyError({ operation: `path ${cwd}`, cause }),
        ),
      );
  });

  const textGenerationForThread = Effect.fn("SensitiveAccountPolicy.textGenerationForThread")(
    function* (threadId: ThreadId) {
      if (selfTextGenerationInstanceIds.size === 0) return EMPTY_LOCK;
      const rows = yield* sql<{ readonly instanceId: string | null }>`
        SELECT provider_instance_id AS "instanceId"
        FROM orchestration_v2_projection_threads WHERE thread_id = ${threadId}
      `.pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) => new SensitiveAccountPolicyError({ operation: `thread ${threadId}`, cause }),
        ),
      );
      const instanceId = rows[0]?.instanceId;
      return instanceId != null && selfTextGenerationInstanceIds.has(instanceId)
        ? (new Set([instanceId as ProviderInstanceId]) as SensitiveAccountLock)
        : EMPTY_LOCK;
    },
  );

  const textGenerationForPath = Effect.fn("SensitiveAccountPolicy.textGenerationForPath")(
    function* (cwd: string) {
      if (selfTextGenerationInstanceIds.size === 0) return EMPTY_LOCK;
      const targets = yield* pathTargets(cwd);
      const owners = yield* candidateThreadsForTargets(targets).pipe(
        NodeSqliteClient.readOnly,
        Effect.mapError(
          (cause) => new SensitiveAccountPolicyError({ operation: `path ${cwd}`, cause }),
        ),
      );
      // A worktree shared with a thread on another instance keeps the configured model.
      if (
        owners.length === 0 ||
        !owners.every(
          (row) => row.instanceId !== null && selfTextGenerationInstanceIds.has(row.instanceId),
        )
      ) {
        return EMPTY_LOCK;
      }
      return new Set(
        owners.map((row) => row.instanceId as ProviderInstanceId),
      ) as SensitiveAccountLock;
    },
  );

  return SensitiveAccountPolicy.of({
    lockForThread,
    lockForPath,
    textGenerationForThread,
    textGenerationForPath,
  });
});

export const layer = Layer.effect(
  SensitiveAccountPolicy,
  Effect.flatMap(HostProcess.Environment, (env) =>
    make(
      parseSensitiveInstanceIds(env[SENSITIVE_PROVIDER_INSTANCES_ENV]),
      parseSensitiveInstanceIds(env[SELF_TEXT_GENERATION_PROVIDER_INSTANCES_ENV]),
    ),
  ),
).pipe(Layer.provide(TaskFolderStore.layer));

/** Standalone MCP toolkits may run without a database. Never ignore a configured lock. */
export const agentThreadLock = Effect.gen(function* () {
  const policy = yield* Effect.serviceOption(SensitiveAccountPolicy);
  if (Option.isSome(policy)) return policy.value.lockForThread;
  const env = yield* HostProcess.Environment;
  if (parseSensitiveInstanceIds(env[SENSITIVE_PROVIDER_INSTANCES_ENV]).size === 0) {
    return () => Effect.succeed(EMPTY_LOCK);
  }
  return () =>
    Effect.fail(
      new SensitiveAccountPolicyError({
        operation: "agent thread",
        cause: "Sensitive account policy unavailable.",
      }),
    );
});

/**
 * Moves a selection onto the lock's account: the same model when the driver matches,
 * otherwise `defaultModel` for that account. Null when no locked account is available.
 */
export function lockedSelection(
  lock: SensitiveAccountLock,
  selection: ModelSelection,
  providers: ReadonlyArray<ServerProvider>,
  defaultModel: (provider: ServerProvider) => string | undefined,
): ModelSelection | null {
  if (lock.size === 0 || lock.has(selection.instanceId)) return selection;
  const current = providers.find((provider) => provider.instanceId === selection.instanceId);
  const locked = providers.find((provider) => lock.has(provider.instanceId));
  if (locked === undefined) return null;
  if (current?.driver === locked.driver) return { ...selection, instanceId: locked.instanceId };
  const model = defaultModel(locked);
  return model === undefined ? null : { instanceId: locked.instanceId, model };
}

/** Refuses an instance a locked thread does not allow. */
export function lockRefusal(lock: SensitiveAccountLock, instanceId: string): string | null {
  if (lock.size === 0 || lock.has(instanceId as ProviderInstanceId)) return null;
  return `This thread, or the thread it was started from, has run on the sensitive account ${[...lock].join(", ")}, so only the user, by sending a turn from the app, can move it to ${instanceId}.`;
}
