import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  SKILL_BODY_MAX_LENGTH,
  SKILL_RESTORE_MAX_LENGTH,
  budgetRestoredSkills,
  codexSkillRestoreItems,
  formatRestoredSkill,
  matchLoadedCatalogSkills,
  readCodexSkillHistory,
  type CodexSkillReference,
} from "./CodexSkillRestore.ts";

const threadRead = (cwd: string, items: ReadonlyArray<unknown>) => ({
  thread: { id: "thread", cwd, turns: [{ id: "turn", status: "completed", items }] },
});

const userText = (text: string) => ({
  type: "userMessage",
  id: "user",
  content: [{ type: "text", text, text_elements: [] }],
});

const commandRead = (path: string, cwd?: string, status?: string) => ({
  type: "commandExecution",
  id: "command",
  command: `cat ${path}`,
  ...(cwd === undefined ? {} : { cwd }),
  ...(status === undefined ? {} : { status }),
  commandActions: [{ type: "read", command: `cat ${path}`, name: "SKILL.md", path }],
});

/** A temp tree with a store skill linked into the user's skills directory, like Home Manager. */
const makeSkillTree = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fileSystem.realPath(yield* fileSystem.makeTempDirectoryScoped());
  const writeSkill = (directory: string, body: string) =>
    fileSystem
      .makeDirectory(directory, { recursive: true })
      .pipe(Effect.andThen(fileSystem.writeFileString(path.join(directory, "SKILL.md"), body)));
  const store = path.join(root, "store", "release");
  yield* writeSkill(store, "release body");
  yield* fileSystem.makeDirectory(path.join(root, "home", "skills"), { recursive: true });
  yield* fileSystem.symlink(store, path.join(root, "home", "skills", "release"));
  yield* fileSystem.makeDirectory(path.join(root, "agents"), { recursive: true });
  yield* fileSystem.symlink(store, path.join(root, "agents", "release"));
  yield* writeSkill(path.join(root, "home", "skills", "review"), "review body");
  yield* writeSkill(path.join(root, "home", "skills", "hidden"), "hidden body");
  yield* writeSkill(path.join(root, "repo", "docs", "release"), "repo body");
  const skill = (name: string) => path.join(root, "home", "skills", name, "SKILL.md");
  return {
    root,
    repo: path.join(root, "repo"),
    storeSkill: path.join(store, "SKILL.md"),
    linkedSkill: path.join(root, "agents", "release", "SKILL.md"),
    repoSkill: path.join(root, "repo", "docs", "release", "SKILL.md"),
    catalog: [
      { name: "release", path: skill("release"), enabled: true },
      { name: "review", path: skill("review"), enabled: true },
      { name: "hidden", path: skill("hidden"), enabled: true },
      { name: "off", path: skill("off"), enabled: false },
    ],
  };
});

const loadedNames = (input: {
  readonly references: ReadonlyArray<CodexSkillReference>;
  readonly catalog: ReadonlyArray<{ name: string; path: string; enabled: boolean }>;
  readonly disabledSkills?: ReadonlyArray<string>;
}) =>
  matchLoadedCatalogSkills({
    history: { cwd: "/", references: input.references },
    catalog: input.catalog,
    disabledSkills: input.disabledSkills ?? [],
  }).pipe(Effect.map((skills) => skills.map((skill) => skill.name)));

/** The real file system, recording every path it resolves. */
const recordRealPaths = Effect.gen(function* () {
  const fileSystem = yield* FileSystem.FileSystem;
  const resolved: Array<string> = [];
  return {
    resolved,
    fileSystem: FileSystem.FileSystem.of({
      ...fileSystem,
      realPath: (path) =>
        Effect.suspend(() => {
          resolved.push(path);
          return fileSystem.realPath(path);
        }),
    }),
  };
});

describe("readCodexSkillHistory", () => {
  it("collects skill inputs, mentions, and file reads in load order", () => {
    const history = readCodexSkillHistory({
      thread: {
        cwd: "/repo",
        turns: [
          {
            items: [
              {
                type: "userMessage",
                content: [
                  { type: "skill", name: "release", path: "/skills/release/SKILL.md" },
                  { type: "text", text: "use $review and €lint today, not $5 or a$b" },
                  { type: "image", url: "https://example.com/a.png" },
                ],
              },
              { type: "someFutureItem", payload: true },
            ],
          },
          { items: [commandRead("skills/deploy/SKILL.md", "/repo/sub"), commandRead("notes.md")] },
        ],
      },
    });
    assert.deepEqual(history, {
      cwd: "/repo",
      references: [
        { type: "path", path: "/skills/release/SKILL.md", cwd: "/repo" },
        { type: "name", name: "review" },
        { type: "name", name: "lint" },
        { type: "path", path: "skills/deploy/SKILL.md", cwd: "/repo/sub" },
        { type: "path", path: "notes.md", cwd: "/repo" },
      ],
    });
  });

  it("skips reads from failed or declined commands", () => {
    assert.deepEqual(
      readCodexSkillHistory(
        threadRead("/repo", [
          commandRead("/skills/failed/SKILL.md", undefined, "failed"),
          commandRead("/skills/declined/SKILL.md", undefined, "declined"),
          commandRead("/skills/done/SKILL.md", undefined, "completed"),
        ]),
      ),
      { cwd: "/repo", references: [{ type: "path", path: "/skills/done/SKILL.md", cwd: "/repo" }] },
    );
  });

  it("returns nothing for a thread without skill loads or with an unexpected shape", () => {
    assert.isUndefined(readCodexSkillHistory(threadRead("/repo", [userText("hello")])));
    assert.isUndefined(readCodexSkillHistory({ thread: { cwd: "/repo", turns: [] } }));
    assert.isUndefined(readCodexSkillHistory({ thread: { cwd: "/repo" } }));
    assert.isUndefined(readCodexSkillHistory({ thread: { turns: [] } }));
  });
});

describe("matchLoadedCatalogSkills", () => {
  it.effect("matches a symlinked skill through its store path and any other link", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      assert.deepEqual(
        yield* loadedNames({
          references: [{ type: "path", path: tree.storeSkill, cwd: tree.root }],
          catalog: tree.catalog,
        }),
        ["release"],
      );
      assert.deepEqual(
        yield* loadedNames({
          references: [{ type: "path", path: "../agents/release/SKILL.md", cwd: tree.repo }],
          catalog: tree.catalog,
        }),
        ["release"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("ignores a repo SKILL.md that is not in the catalog", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      assert.deepEqual(
        yield* loadedNames({
          references: [
            { type: "path", path: tree.repoSkill, cwd: tree.root },
            { type: "path", path: "docs/release/SKILL.md", cwd: tree.repo },
            { type: "path", path: "/missing/release/SKILL.md", cwd: tree.root },
          ],
          catalog: tree.catalog,
        }),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves mentions by name and skips disabled skills", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      assert.deepEqual(
        yield* loadedNames({
          references: [
            { type: "name", name: "review" },
            { type: "name", name: "hidden" },
            { type: "name", name: "off" },
            { type: "name", name: "unknown" },
            { type: "path", path: tree.catalog[2]!.path, cwd: tree.root },
          ],
          catalog: tree.catalog,
          disabledSkills: ["hidden"],
        }),
        ["review"],
      );
      assert.deepEqual(
        yield* loadedNames({
          references: [
            { type: "name", name: "review" },
            { type: "name", name: "hidden" },
          ],
          catalog: tree.catalog,
          disabledSkills: ["Hidden", "REVIEW"],
        }),
        [],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("expands a home-relative read path", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      assert.deepEqual(
        yield* loadedNames({
          references: [{ type: "path", path: "~/skills/review/SKILL.md", cwd: tree.repo }],
          catalog: tree.catalog,
        }).pipe(Effect.provideService(HostProcess.HomeDirectory, `${tree.root}/home`)),
        ["review"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("orders skills by their latest load", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      assert.deepEqual(
        yield* loadedNames({
          references: [
            { type: "name", name: "release" },
            { type: "name", name: "review" },
            { type: "path", path: tree.linkedSkill, cwd: tree.root },
          ],
          catalog: tree.catalog,
        }),
        ["review", "release"],
      );
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.symlink(tree.storeSkill, `${tree.repo}/foo.md`);
      assert.deepEqual(
        yield* loadedNames({
          references: [
            { type: "name", name: "release" },
            { type: "name", name: "review" },
            { type: "path", path: "foo.md", cwd: tree.repo },
          ],
          catalog: tree.catalog,
        }),
        ["review", "release"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("prefers an earlier skill's realpath over a later skill's own path", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      assert.deepEqual(
        yield* loadedNames({
          references: [{ type: "path", path: tree.storeSkill, cwd: tree.root }],
          catalog: [
            { name: "linked", path: tree.linkedSkill, enabled: true },
            { name: "direct", path: tree.storeSkill, enabled: true },
          ],
        }),
        ["linked"],
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves no paths when the history only mentions skills", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      const { fileSystem, resolved } = yield* recordRealPaths;
      const skills = yield* matchLoadedCatalogSkills({
        history: {
          cwd: tree.repo,
          references: [
            { type: "name", name: "review" },
            { type: "name", name: "hidden" },
            { type: "name", name: "release" },
          ],
        },
        catalog: [...tree.catalog, { name: "review", path: tree.repoSkill, enabled: true }],
        disabledSkills: ["HIDDEN"],
      }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem));
      assert.deepEqual(skills, [tree.catalog[1], tree.catalog[0]]);
      assert.deepEqual(resolved, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("resolves each path once and keeps matching past missing files", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const tree = yield* makeSkillTree;
      const { fileSystem, resolved } = yield* recordRealPaths;
      const missingPath = path.join(tree.root, "missing", "notes.md");
      const missing = { type: "path", path: missingPath, cwd: tree.root } as const;
      const gone = {
        name: "gone",
        path: path.join(tree.root, "missing", "gone", "SKILL.md"),
        enabled: true,
      };
      assert.deepEqual(
        yield* loadedNames({
          references: [
            missing,
            missing,
            { type: "path", path: tree.linkedSkill, cwd: tree.root },
            { type: "path", path: path.join("..", "missing", "notes.md"), cwd: tree.repo },
            { type: "path", path: tree.catalog[1]!.path, cwd: tree.root },
          ],
          catalog: [gone, gone, ...tree.catalog],
        }).pipe(Effect.provideService(FileSystem.FileSystem, fileSystem)),
        ["release", "review"],
      );
      assert.deepEqual(
        resolved.toSorted(),
        [
          missing.path,
          gone.path,
          tree.linkedSkill,
          ...tree.catalog.filter((skill) => skill.enabled).map((skill) => skill.path),
        ].toSorted(),
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

describe("budgetRestoredSkills", () => {
  it("truncates a long skill body", () => {
    const [text] = budgetRestoredSkills([
      { name: "long", path: "/long/SKILL.md", body: "x".repeat(SKILL_BODY_MAX_LENGTH + 10) },
    ]);
    assert.equal(
      text,
      formatRestoredSkill(
        { name: "long", path: "/long/SKILL.md" },
        `${"x".repeat(SKILL_BODY_MAX_LENGTH)}\n\n[Truncated to fit post-compaction skill budget.]`,
      ),
    );
  });

  it("never splits a surrogate pair when truncating", () => {
    const body = `${"x".repeat(SKILL_BODY_MAX_LENGTH - 1)}😀${"y".repeat(10)}`;
    const [text] = budgetRestoredSkills([{ name: "emoji", path: "/emoji/SKILL.md", body }]);
    assert.equal(
      text,
      formatRestoredSkill(
        { name: "emoji", path: "/emoji/SKILL.md" },
        `${"x".repeat(SKILL_BODY_MAX_LENGTH - 1)}\n\n[Truncated to fit post-compaction skill budget.]`,
      ),
    );
    assert.isTrue(text!.isWellFormed());
  });

  it("keeps the most recently loaded skills that fit, in load order", () => {
    const skill = (name: string, length: number) => ({
      name,
      path: `/${name}/SKILL.md`,
      body: name[0]!.repeat(length),
    });
    const texts = budgetRestoredSkills([
      skill("oldest", 1_000),
      skill("old", SKILL_BODY_MAX_LENGTH),
      skill("middle", SKILL_BODY_MAX_LENGTH),
      skill("recent", SKILL_BODY_MAX_LENGTH),
      skill("newest", SKILL_BODY_MAX_LENGTH),
    ]);
    assert.deepEqual(
      texts.map((text) => /<name>(.*)<\/name>/.exec(text)?.[1]),
      ["oldest", "middle", "recent", "newest"],
    );
    assert.isAtMost(texts.join("").length, SKILL_RESTORE_MAX_LENGTH);
  });
});

describe("codexSkillRestoreItems", () => {
  it.effect("reads loaded skills fresh from disk as developer items with default retention", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.writeFileString(tree.storeSkill, "release body v2");
      const items = yield* codexSkillRestoreItems({
        history: readCodexSkillHistory(
          threadRead(tree.repo, [userText("run $release then $off"), commandRead(tree.repoSkill)]),
        )!,
        catalog: tree.catalog,
        disabledSkills: [],
      });
      assert.deepEqual(items, [
        {
          item: {
            type: "message",
            role: "developer",
            content: [
              {
                type: "input_text",
                text: `<skill>\n<name>release</name>\n<path>${tree.catalog[0]!.path}</path>\nrelease body v2\n</skill>`,
              },
            ],
          },
          retention: "default",
        },
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.effect("skips a loaded skill whose file is gone", () =>
    Effect.gen(function* () {
      const tree = yield* makeSkillTree;
      const fileSystem = yield* FileSystem.FileSystem;
      yield* fileSystem.remove(tree.catalog[1]!.path);
      const items = yield* codexSkillRestoreItems({
        history: { cwd: tree.repo, references: [{ type: "name", name: "review" }] },
        catalog: tree.catalog,
        disabledSkills: [],
      });
      assert.deepEqual(items, []);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
