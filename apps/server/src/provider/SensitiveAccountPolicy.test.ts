import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TaskFolderStore from "../workspace/TaskFolderStore.ts";
import * as SensitiveAccountPolicy from "./SensitiveAccountPolicy.ts";

const insertProject = (projectId: string, workspaceRoot: string) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    yield* sql`
      INSERT INTO projection_projects (project_id, title, workspace_root, scripts_json, created_at, updated_at)
      VALUES (${projectId}, ${projectId}, ${workspaceRoot}, '[]', '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z')
    `;
  });

const insertThread = (input: {
  readonly threadId: string;
  readonly projectId: string;
  readonly instanceId: string | null;
  readonly worktreePath?: string;
  readonly parentThreadId?: string;
  readonly deletedAt?: string;
  readonly archivedAt?: string;
  readonly runInstanceIds?: ReadonlyArray<
    | string
    | { readonly instanceId: string; readonly createdBy: string; readonly creationSource: string }
  >;
}) =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const payload = JSON.stringify({
      ...(input.worktreePath === undefined ? {} : { worktreePath: input.worktreePath }),
      ...(input.parentThreadId === undefined
        ? {}
        : { lineage: { parentThreadId: input.parentThreadId } }),
    });
    yield* sql`
      INSERT INTO orchestration_v2_projection_threads (
        thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
        created_at, updated_at, archived_at, deleted_at, payload_json, provider_instance_id
      ) VALUES (
        ${input.threadId}, ${input.projectId}, 'thread', 'claudeAgent', 'full-access', 'default',
        '1970-01-01T00:00:00Z', '1970-01-01T00:00:00Z', ${input.archivedAt ?? null},
        ${input.deletedAt ?? null}, ${payload}, ${input.instanceId}
      )
    `;
    for (const [index, run] of (input.runInstanceIds ?? []).entries()) {
      const ordinal = index + 1;
      const runId = `${input.threadId}-run-${ordinal}`;
      const instanceId = typeof run === "string" ? run : run.instanceId;
      const messageId = `${runId}-message`;
      yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
        ) VALUES (
          ${runId}, ${input.threadId}, ${ordinal}, 'claudeAgent', 'completed', '1970-01-01T00:00:00Z',
          ${JSON.stringify({ userMessageId: messageId })}, ${instanceId}
        )
      `;
      const sender = typeof run === "string" ? { createdBy: "agent", creationSource: "mcp" } : run;
      yield* sql`
        INSERT INTO orchestration_v2_projection_messages (
          message_id, thread_id, run_id, role, streaming, created_at, updated_at, payload_json
        ) VALUES (
          ${messageId}, ${input.threadId}, ${runId}, 'user', 0, '1970-01-01T00:00:00Z',
          '1970-01-01T00:00:00Z',
          ${JSON.stringify({ createdBy: sender.createdBy, creationSource: sender.creationSource })}
        )
      `;
    }
  });

const fromApp = (instanceId: string) =>
  ({ instanceId, createdBy: "user", creationSource: "mobile" }) as const;

const layerTest = Layer.provideMerge(
  TaskFolderStore.layer,
  Layer.mergeAll(SqlitePersistence.layerMemory, NodeServices.layer),
);

it.layer(layerTest)("SensitiveAccountPolicy", (it) => {
  it.effect("locks a thread, its children and its worktree, not its project", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const project = path.join(root, "project");
      const worktree = path.join(root, "worktrees", "work");
      yield* fs.makeDirectory(path.join(worktree, "src"), { recursive: true });

      yield* insertProject("project", project);
      // Switched to the personal account after running on the work account.
      yield* insertThread({
        threadId: "work-thread",
        projectId: "project",
        instanceId: "claudeAgent",
        worktreePath: worktree,
        runInstanceIds: ["claudeWork"],
      });
      yield* insertThread({
        threadId: "work-child",
        projectId: "project",
        instanceId: "claudeAgent",
        parentThreadId: "work-thread",
      });
      // A side chat forked from the delegated task: the lock passes down every level.
      yield* insertThread({
        threadId: "work-side-chat",
        projectId: "project",
        instanceId: "claudeAgent",
        parentThreadId: "work-child",
      });
      yield* insertThread({
        threadId: "personal-thread",
        projectId: "project",
        instanceId: "claudeAgent",
      });

      const unlocked = yield* SensitiveAccountPolicy.make(new Set());
      assert.deepStrictEqual(
        [...(yield* unlocked.lockForThread(ThreadId.make("work-thread")))],
        [],
      );
      assert.deepStrictEqual([...(yield* unlocked.lockForPath(worktree))], []);

      const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWork"]));
      for (const threadId of ["work-thread", "work-child", "work-side-chat"]) {
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make(threadId)))],
          ["claudeWork"],
          threadId,
        );
      }
      assert.deepStrictEqual(
        [...(yield* policy.lockForThread(ThreadId.make("personal-thread")))],
        [],
      );
      for (const cwd of [worktree, path.join(worktree, "src")]) {
        assert.deepStrictEqual([...(yield* policy.lockForPath(cwd))], ["claudeWork"], cwd);
      }
      assert.deepStrictEqual([...(yield* policy.lockForPath(project))], []);
      assert.strictEqual(SensitiveAccountPolicy.lockRefusal(new Set(), "claudeAgent"), null);
      assert.notStrictEqual(
        SensitiveAccountPolicy.lockRefusal(
          yield* policy.lockForThread(ThreadId.make("work-child")),
          "claudeAgent",
        ),
        null,
      );
    }),
  );

  it.effect("releases a thread the user moves off the sensitive instance from the app", () =>
    Effect.gen(function* () {
      yield* insertProject("handoff-project", "/handoff-project");
      yield* insertThread({
        threadId: "handed-off",
        projectId: "handoff-project",
        instanceId: "claudeAgent",
        runInstanceIds: ["claudeWork", fromApp("claudeAgent"), "claudeAgent"],
      });
      yield* insertThread({
        threadId: "handed-off-child",
        projectId: "handoff-project",
        instanceId: "claudeAgent",
        parentThreadId: "handed-off",
      });
      yield* insertThread({
        threadId: "back-on-work",
        projectId: "handoff-project",
        instanceId: "claudeWork",
        runInstanceIds: ["claudeWork", fromApp("claudeAgent"), fromApp("claudeWork")],
      });
      // An agent's turn, or the user's own turn on the sensitive instance, is no handoff.
      yield* insertThread({
        threadId: "moved-by-agent",
        projectId: "handoff-project",
        instanceId: "claudeAgent",
        runInstanceIds: [fromApp("claudeWork"), "claudeAgent"],
      });
      yield* insertThread({
        threadId: "work-parent",
        projectId: "handoff-project",
        instanceId: "claudeWork",
        runInstanceIds: ["claudeWork"],
      });
      yield* insertThread({
        threadId: "child-handed-off",
        projectId: "handoff-project",
        instanceId: "claudeAgent",
        parentThreadId: "work-parent",
        runInstanceIds: [fromApp("claudeAgent")],
      });

      const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWork"]));
      const lockOf = (threadId: string) =>
        policy.lockForThread(ThreadId.make(threadId)).pipe(Effect.map((lock) => [...lock]));
      assert.deepStrictEqual(yield* lockOf("handed-off"), []);
      assert.deepStrictEqual(yield* lockOf("handed-off-child"), []);
      assert.deepStrictEqual(yield* lockOf("back-on-work"), ["claudeWork"]);
      assert.deepStrictEqual(yield* lockOf("moved-by-agent"), ["claudeWork"]);
      assert.deepStrictEqual(yield* lockOf("work-parent"), ["claudeWork"]);
      assert.deepStrictEqual(yield* lockOf("child-handed-off"), []);
    }),
  );

  it.effect("counts a multi-repository thread's whole task folder as its worktree", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const root = yield* fs.makeTempDirectoryScoped();
      const taskRoot = path.join(root, "worktrees", "task");
      const projectPath = path.join(taskRoot, "app");
      const sibling = path.join(taskRoot, "lib");
      const otherTask = path.join(root, "worktrees", "other", "lib");
      for (const directory of [projectPath, path.join(sibling, "src"), otherTask]) {
        yield* fs.makeDirectory(directory, { recursive: true });
      }
      yield* (yield* TaskFolderStore.TaskFolderStore).put({
        root: taskRoot,
        projectId: ProjectId.make("multi-project"),
        projectRoot: path.join(root, "projects", "app"),
        anchor: path.join(root, "projects"),
        projectPath,
        projectIsWorktree: true,
        repositories: [
          {
            repositoryPath: path.join(root, "projects", "lib"),
            worktreePath: sibling,
            name: "lib",
          },
        ],
      });

      yield* insertProject("multi-project", path.join(root, "projects", "app"));
      yield* insertThread({
        threadId: "multi-work",
        projectId: "multi-project",
        instanceId: "claudeWork",
        worktreePath: projectPath,
      });

      const locked = yield* SensitiveAccountPolicy.make(new Set(["claudeWork"]));
      for (const cwd of [projectPath, sibling, path.join(sibling, "src")]) {
        assert.deepStrictEqual([...(yield* locked.lockForPath(cwd))], ["claudeWork"], cwd);
      }
      assert.deepStrictEqual([...(yield* locked.lockForPath(otherTask))], []);

      const self = yield* SensitiveAccountPolicy.make(new Set(), new Set(["claudeWork"]));
      assert.deepStrictEqual([...(yield* self.textGenerationForPath(sibling))], ["claudeWork"]);
      assert.deepStrictEqual([...(yield* self.textGenerationForPath(otherTask))], []);
    }),
  );

  it.effect(
    "writes helper text on a self text generation instance only while the thread runs there",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const localTree = path.join(root, "worktrees", "local");
        const sharedTree = path.join(root, "worktrees", "shared");
        yield* fs.makeDirectory(path.join(localTree, "src"), { recursive: true });
        yield* fs.makeDirectory(sharedTree, { recursive: true });

        yield* insertProject("self-project", path.join(root, "self-project"));
        yield* insertThread({
          threadId: "local-thread",
          projectId: "self-project",
          instanceId: "claudeLocal",
          worktreePath: localTree,
        });
        // Ran on the local model, then switched to the cloud: no lock, its text follows it.
        yield* insertThread({
          threadId: "switched-thread",
          projectId: "self-project",
          instanceId: "claudeAgent",
          runInstanceIds: ["claudeLocal"],
        });
        yield* insertThread({
          threadId: "shared-local",
          projectId: "self-project",
          instanceId: "claudeLocal",
          worktreePath: sharedTree,
        });
        yield* insertThread({
          threadId: "shared-cloud",
          projectId: "self-project",
          instanceId: "claudeAgent",
          worktreePath: sharedTree,
        });

        const off = yield* SensitiveAccountPolicy.make(new Set());
        assert.deepStrictEqual(
          [...(yield* off.textGenerationForThread(ThreadId.make("local-thread")))],
          [],
        );

        const policy = yield* SensitiveAccountPolicy.make(new Set(), new Set(["claudeLocal"]));
        assert.deepStrictEqual(
          [...(yield* policy.textGenerationForThread(ThreadId.make("local-thread")))],
          ["claudeLocal"],
        );
        assert.deepStrictEqual(
          [...(yield* policy.textGenerationForThread(ThreadId.make("switched-thread")))],
          [],
        );
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make("local-thread")))],
          [],
        );
        assert.deepStrictEqual(
          [...(yield* policy.textGenerationForPath(path.join(localTree, "src")))],
          ["claudeLocal"],
        );
        assert.deepStrictEqual([...(yield* policy.textGenerationForPath(sharedTree))], []);
        assert.deepStrictEqual([...(yield* policy.textGenerationForPath(root))], []);
      }),
  );

  it.effect(
    "propagates multi-hop ancestry, deleted ancestors, and multiple sensitive instances independently",
    () =>
      Effect.gen(function* () {
        yield* insertProject("ancestry-project", "/ancestry-project");
        yield* insertThread({
          threadId: "deleted-grandparent",
          projectId: "ancestry-project",
          instanceId: "claudeAgent",
          deletedAt: "2026-01-01T00:00:00Z",
          archivedAt: "2026-01-01T00:00:00Z",
          runInstanceIds: ["claudeWorkA"],
        });
        yield* insertThread({
          threadId: "multi-parent",
          projectId: "ancestry-project",
          instanceId: "claudeAgent",
          parentThreadId: "deleted-grandparent",
          runInstanceIds: ["claudeWorkB"],
        });
        yield* insertThread({
          threadId: "multi-child",
          projectId: "ancestry-project",
          instanceId: "claudeAgent",
          parentThreadId: "multi-parent",
        });
        yield* insertThread({
          threadId: "plain-parent",
          projectId: "ancestry-project",
          instanceId: "claudeAgent",
          parentThreadId: "deleted-grandparent",
        });
        yield* insertThread({
          threadId: "grandchild-of-deleted",
          projectId: "ancestry-project",
          instanceId: "claudeAgent",
          parentThreadId: "plain-parent",
        });

        const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWorkA", "claudeWorkB"]));
        const sortedLock = (threadId: string) =>
          policy
            .lockForThread(ThreadId.make(threadId))
            .pipe(Effect.map((lock) => [...lock].toSorted()));

        assert.deepStrictEqual(yield* sortedLock("deleted-grandparent"), ["claudeWorkA"]);
        assert.deepStrictEqual(yield* sortedLock("multi-parent"), ["claudeWorkA", "claudeWorkB"]);
        assert.deepStrictEqual(yield* sortedLock("multi-child"), ["claudeWorkA", "claudeWorkB"]);
        assert.deepStrictEqual(yield* sortedLock("grandchild-of-deleted"), ["claudeWorkA"]);
      }),
  );

  it.effect("terminates cleanly on cyclic parentThreadId references", () =>
    Effect.gen(function* () {
      yield* insertProject("cycle-project", "/cycle-project");
      yield* insertThread({
        threadId: "cycle-a",
        projectId: "cycle-project",
        instanceId: "claudeAgent",
        parentThreadId: "cycle-b",
      });
      yield* insertThread({
        threadId: "cycle-b",
        projectId: "cycle-project",
        instanceId: "claudeAgent",
        parentThreadId: "cycle-a",
        runInstanceIds: ["claudeWork"],
      });
      yield* insertThread({
        threadId: "self-cycle",
        projectId: "cycle-project",
        instanceId: "claudeAgent",
        parentThreadId: "self-cycle",
      });

      const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWork"]));
      assert.deepStrictEqual(
        [...(yield* policy.lockForThread(ThreadId.make("cycle-a")))],
        ["claudeWork"],
      );
      assert.deepStrictEqual(
        [...(yield* policy.lockForThread(ThreadId.make("cycle-b")))],
        ["claudeWork"],
      );
      assert.deepStrictEqual([...(yield* policy.lockForThread(ThreadId.make("self-cycle")))], []);
    }),
  );

  it.effect(
    "inherits lock from a missing parent thread row whose run used a sensitive instance",
    () =>
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        yield* insertProject("missing-parent-project", "/missing-parent-project");
        yield* sql`
        INSERT INTO orchestration_v2_projection_runs (
          run_id, thread_id, ordinal, provider, status, requested_at, payload_json, provider_instance_id
        ) VALUES (
          'missing-parent-run-1', 'missing-parent', 1, 'claudeAgent', 'completed',
          '1970-01-01T00:00:00Z', '{}', 'claudeWork'
        )
      `;
        yield* insertThread({
          threadId: "orphan-child",
          projectId: "missing-parent-project",
          instanceId: "claudeAgent",
          parentThreadId: "missing-parent",
        });
        yield* insertThread({
          threadId: "orphan-child-handed-off",
          projectId: "missing-parent-project",
          instanceId: "claudeAgent",
          parentThreadId: "missing-parent",
          runInstanceIds: [fromApp("claudeAgent")],
        });

        const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWork"]));
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make("orphan-child")))],
          ["claudeWork"],
        );
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make("orphan-child-handed-off")))],
          [],
        );
      }),
  );

  it.effect(
    "suppresses parent lock after a child handoff while re-locking on a subsequent sensitive run",
    () =>
      Effect.gen(function* () {
        yield* insertProject("relock-project", "/relock-project");
        yield* insertThread({
          threadId: "relock-parent",
          projectId: "relock-project",
          instanceId: "claudeWorkA",
          runInstanceIds: ["claudeWorkA"],
        });
        yield* insertThread({
          threadId: "relock-child",
          projectId: "relock-project",
          instanceId: "claudeWorkB",
          parentThreadId: "relock-parent",
          runInstanceIds: [
            { instanceId: "claudeAgent", createdBy: "user", creationSource: "web" },
            "claudeWorkB",
          ],
        });
        yield* insertThread({
          threadId: "relock-grandchild",
          projectId: "relock-project",
          instanceId: "claudeAgent",
          parentThreadId: "relock-child",
        });

        const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWorkA", "claudeWorkB"]));
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make("relock-parent")))],
          ["claudeWorkA"],
        );
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make("relock-child")))],
          ["claudeWorkB"],
        );
        assert.deepStrictEqual(
          [...(yield* policy.lockForThread(ThreadId.make("relock-grandchild")))],
          ["claudeWorkB"],
        );
      }),
  );

  it.effect(
    "resolves lockForPath across multiple threads in a worktree or task folder and inside ..cache directories",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sql = yield* SqlClient.SqlClient;
        const root = yield* fs.makeTempDirectoryScoped();
        const worktree = path.join(root, "worktrees", "shared-work");
        const dotDotCache = path.join(worktree, "..cache", "nested");
        const siblingOutside = path.join(root, "worktrees", "shared-work-other");
        const taskRoot = path.join(root, "worktrees", "multi-task");
        const taskProject = path.join(taskRoot, "app");
        const taskSibling = path.join(taskRoot, "lib");
        for (const dir of [dotDotCache, siblingOutside, taskProject, taskSibling]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }
        yield* (yield* TaskFolderStore.TaskFolderStore).put({
          root: taskRoot,
          projectId: ProjectId.make("path-multi-project"),
          projectRoot: path.join(root, "projects", "app"),
          anchor: path.join(root, "projects"),
          projectPath: taskProject,
          projectIsWorktree: true,
          repositories: [
            {
              repositoryPath: path.join(root, "projects", "lib"),
              worktreePath: taskSibling,
              name: "lib",
            },
          ],
        });

        yield* insertProject("path-multi-project", path.join(root, "projects", "app"));
        yield* insertThread({
          threadId: "wt-ancestor-a",
          projectId: "path-multi-project",
          instanceId: "claudeWorkA",
          runInstanceIds: ["claudeWorkA"],
        });
        yield* insertThread({
          threadId: "wt-thread-a",
          projectId: "path-multi-project",
          instanceId: "claudeAgent",
          worktreePath: worktree,
          parentThreadId: "wt-ancestor-a",
        });
        yield* insertThread({
          threadId: "wt-thread-b",
          projectId: "path-multi-project",
          instanceId: "claudeAgent",
          worktreePath: worktree,
          runInstanceIds: ["claudeWorkB"],
        });
        yield* insertThread({
          threadId: "wt-thread-released",
          projectId: "path-multi-project",
          instanceId: "claudeAgent",
          worktreePath: worktree,
          runInstanceIds: ["claudeWorkA", fromApp("claudeAgent")],
        });
        yield* insertThread({
          threadId: "task-thread-a",
          projectId: "path-multi-project",
          instanceId: "claudeWorkA",
          worktreePath: taskProject,
        });
        yield* insertThread({
          threadId: "task-thread-b",
          projectId: "path-multi-project",
          instanceId: "claudeWorkB",
          worktreePath: taskProject,
        });

        const policy = yield* SensitiveAccountPolicy.make(new Set(["claudeWorkA", "claudeWorkB"]));
        const sortedPathLock = (cwd: string) =>
          policy.lockForPath(cwd).pipe(Effect.map((lock) => [...lock].toSorted()));

        assert.deepStrictEqual(yield* sortedPathLock(worktree), ["claudeWorkA", "claudeWorkB"]);
        assert.deepStrictEqual(yield* sortedPathLock(path.join(worktree, "..cache")), [
          "claudeWorkA",
          "claudeWorkB",
        ]);
        assert.deepStrictEqual(yield* sortedPathLock(dotDotCache), ["claudeWorkA", "claudeWorkB"]);
        assert.deepStrictEqual(yield* sortedPathLock(path.dirname(worktree)), []);
        assert.deepStrictEqual(yield* sortedPathLock(siblingOutside), []);
        assert.deepStrictEqual(yield* sortedPathLock(taskSibling), ["claudeWorkA", "claudeWorkB"]);

        // Calling lockForPath inside an outer write transaction sees uncommitted rows.
        const innerLock = yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* insertThread({
              threadId: "tx-thread",
              projectId: "path-multi-project",
              instanceId: "claudeWorkA",
              worktreePath: siblingOutside,
            });
            return yield* sortedPathLock(siblingOutside);
          }),
        );
        assert.deepStrictEqual(innerLock, ["claudeWorkA"]);
      }),
  );

  it.effect(
    "returns empty from textGenerationForPath when a worktree is shared with a null-instance or non-self thread",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped();
        const sharedWithNull = path.join(root, "worktrees", "shared-null");
        const sharedWithNonSelf = path.join(root, "worktrees", "shared-non-self");
        const allSelf = path.join(root, "worktrees", "all-self");
        const allSelfDotDotCache = path.join(allSelf, "..cache");
        for (const dir of [sharedWithNull, sharedWithNonSelf, allSelfDotDotCache]) {
          yield* fs.makeDirectory(dir, { recursive: true });
        }

        yield* insertProject("tg-path-project", path.join(root, "tg-path-project"));
        yield* insertThread({
          threadId: "tg-self-1",
          projectId: "tg-path-project",
          instanceId: "claudeLocalA",
          worktreePath: sharedWithNull,
        });
        yield* insertThread({
          threadId: "tg-null-1",
          projectId: "tg-path-project",
          instanceId: null,
          worktreePath: sharedWithNull,
        });
        yield* insertThread({
          threadId: "tg-self-2",
          projectId: "tg-path-project",
          instanceId: "claudeLocalA",
          worktreePath: sharedWithNonSelf,
        });
        yield* insertThread({
          threadId: "tg-non-self-2",
          projectId: "tg-path-project",
          instanceId: "claudeAgent",
          worktreePath: sharedWithNonSelf,
        });
        yield* insertThread({
          threadId: "tg-self-a",
          projectId: "tg-path-project",
          instanceId: "claudeLocalA",
          worktreePath: allSelf,
        });
        yield* insertThread({
          threadId: "tg-self-b",
          projectId: "tg-path-project",
          instanceId: "claudeLocalB",
          worktreePath: allSelf,
        });

        const policy = yield* SensitiveAccountPolicy.make(
          new Set(),
          new Set(["claudeLocalA", "claudeLocalB"]),
        );
        assert.deepStrictEqual([...(yield* policy.textGenerationForPath(sharedWithNull))], []);
        assert.deepStrictEqual([...(yield* policy.textGenerationForPath(sharedWithNonSelf))], []);
        assert.deepStrictEqual(
          [...(yield* policy.textGenerationForPath(allSelfDotDotCache))].toSorted(),
          ["claudeLocalA", "claudeLocalB"],
        );
      }),
  );
});
