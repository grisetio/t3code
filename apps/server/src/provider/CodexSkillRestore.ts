import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import { SKILL_MENTION_PATTERN } from "@t3tools/shared/composerInlineTokens";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

export const SKILL_BODY_MAX_LENGTH = 32_768;
export const SKILL_RESTORE_MAX_LENGTH = 128_000;
const REAL_PATH_CONCURRENCY = 8;
const TRUNCATION_NOTE = "\n\n[Truncated to fit post-compaction skill budget.]";

/** A skill from Codex `skills/list`. */
export interface CodexCatalogSkill {
  readonly name: string;
  readonly path: string;
  readonly enabled: boolean;
}

/** Where a turn loaded a skill: a `$name` mention, or a skill input or file read by path. */
export type CodexSkillReference =
  | { readonly type: "name"; readonly name: string }
  | { readonly type: "path"; readonly path: string; readonly cwd: string };

export interface CodexSkillHistory {
  readonly cwd: string;
  /** Oldest first. */
  readonly references: ReadonlyArray<CodexSkillReference>;
}

// Only the fields the scan reads: the generated ThreadItem union rejects item types newer than it.
const SkillHistoryResponse = Schema.Struct({
  thread: Schema.Struct({
    cwd: Schema.String,
    turns: Schema.optionalKey(Schema.Array(Schema.Struct({ items: Schema.Array(Schema.Unknown) }))),
  }),
});
const HistoryItem = Schema.Union([
  Schema.Struct({ type: Schema.Literal("userMessage"), content: Schema.Array(Schema.Unknown) }),
  Schema.Struct({
    type: Schema.Literal("commandExecution"),
    cwd: Schema.optionalKey(Schema.String),
    status: Schema.optionalKey(Schema.String),
    commandActions: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  }),
]);
const UserInput = Schema.Union([
  Schema.Struct({ type: Schema.Literal("skill"), path: Schema.String }),
  Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
]);
const ReadAction = Schema.Struct({ type: Schema.Literal("read"), path: Schema.String });

const decodeHistory = Schema.decodeUnknownOption(SkillHistoryResponse);
const decodeItem = Schema.decodeUnknownOption(HistoryItem);
const decodeUserInput = Schema.decodeUnknownOption(UserInput);
const decodeReadAction = Schema.decodeUnknownOption(ReadAction);

/** Skill loads in a `thread/read` response with turns, or undefined when there are none. */
export function readCodexSkillHistory(response: unknown): CodexSkillHistory | undefined {
  const decoded = decodeHistory(response);
  if (Option.isNone(decoded)) return undefined;
  const { cwd, turns = [] } = decoded.value.thread;
  const references: Array<CodexSkillReference> = [];
  for (const turn of turns) {
    for (const raw of turn.items) {
      const item = decodeItem(raw);
      if (Option.isNone(item)) continue;
      if (item.value.type === "userMessage") {
        for (const part of item.value.content) {
          const input = decodeUserInput(part);
          if (Option.isNone(input)) continue;
          if (input.value.type === "skill") {
            references.push({ type: "path", path: input.value.path, cwd });
          } else {
            for (const match of input.value.text.matchAll(SKILL_MENTION_PATTERN)) {
              if (match[2] !== undefined) references.push({ type: "name", name: match[2] });
            }
          }
        }
        continue;
      }
      if (item.value.status === "failed" || item.value.status === "declined") continue;
      for (const action of item.value.commandActions ?? []) {
        const read = decodeReadAction(action);
        if (Option.isSome(read)) {
          references.push({ type: "path", path: read.value.path, cwd: item.value.cwd ?? cwd });
        }
      }
    }
  }
  return references.length === 0 ? undefined : { cwd, references };
}

export function formatRestoredSkill(
  skill: { readonly name: string; readonly path: string },
  body: string,
) {
  return `<skill>\n<name>${skill.name}</name>\n<path>${skill.path}</path>\n${body}\n</skill>`;
}

function truncateSkillBody(body: string) {
  if (body.length <= SKILL_BODY_MAX_LENGTH) return body;
  const highSurrogate = body.charCodeAt(SKILL_BODY_MAX_LENGTH - 1);
  // Never split a surrogate pair: a lone high surrogate is invalid in the JSON sent to Codex.
  const end =
    highSurrogate >= 0xd800 && highSurrogate <= 0xdbff
      ? SKILL_BODY_MAX_LENGTH - 1
      : SKILL_BODY_MAX_LENGTH;
  return `${body.slice(0, end)}${TRUNCATION_NOTE}`;
}

/**
 * Formats skills (oldest load first) within the total budget, keeping the most recently
 * loaded ones that fit, in load order.
 */
export function budgetRestoredSkills(
  skills: ReadonlyArray<{ readonly name: string; readonly path: string; readonly body: string }>,
): ReadonlyArray<string> {
  const texts = skills.map((skill) => formatRestoredSkill(skill, truncateSkillBody(skill.body)));
  const kept = new Set<number>();
  let remaining = SKILL_RESTORE_MAX_LENGTH;
  for (let index = texts.length - 1; index >= 0; index--) {
    const length = texts[index]!.length;
    if (length > remaining) continue;
    kept.add(index);
    remaining -= length;
  }
  return texts.filter((_, index) => kept.has(index));
}

/**
 * The enabled catalog skills the history loaded, ordered by their latest load. Paths match
 * by realpath too, so a symlinked skill matches through any of its links, but a `SKILL.md`
 * outside the catalog never does.
 */
export const matchLoadedCatalogSkills = Effect.fn("CodexSkillRestore.matchLoadedCatalogSkills")(
  function* (input: {
    readonly history: CodexSkillHistory;
    readonly catalog: ReadonlyArray<CodexCatalogSkill>;
    readonly disabledSkills: ReadonlyArray<string>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const home = yield* HostProcess.HomeDirectory;
    const enabled = input.catalog.filter(
      (skill) => skill.enabled && !isSkillDisabled(input.disabledSkills, skill.name),
    );
    if (enabled.length === 0) return [];

    const byName = new Map<string, CodexCatalogSkill>();
    for (const skill of enabled) {
      if (!byName.has(skill.name)) byName.set(skill.name, skill);
    }

    const realPaths = new Map<string, string | undefined>();
    const resolveRealPaths = (paths: ReadonlyArray<string>) =>
      Effect.forEach(
        new Set(paths),
        (resolved) =>
          fileSystem.realPath(resolved).pipe(
            Effect.option,
            Effect.map((real) => realPaths.set(resolved, Option.getOrUndefined(real))),
          ),
        { concurrency: REAL_PATH_CONCURRENCY, discard: true },
      );

    const references = input.history.references.map((reference) =>
      reference.type === "name"
        ? reference
        : {
            type: reference.type,
            path: path.resolve(reference.cwd, expandHomePath(reference.path, home)),
          },
    );
    const readPaths = references.flatMap((reference) =>
      reference.type === "path" ? [reference.path] : [],
    );
    const byPath = new Map<string, CodexCatalogSkill>();
    if (readPaths.length > 0) {
      const catalog = enabled.map((skill) => ({
        skill,
        resolved: path.resolve(expandHomePath(skill.path, home)),
      }));
      yield* resolveRealPaths(catalog.map(({ resolved }) => resolved));
      // Both keys of a skill go in together: an earlier skill's realpath beats a later skill's path.
      for (const { skill, resolved } of catalog) {
        if (!byPath.has(resolved)) byPath.set(resolved, skill);
        const real = realPaths.get(resolved);
        if (real !== undefined && !byPath.has(real)) byPath.set(real, skill);
      }
      yield* resolveRealPaths(readPaths.filter((resolved) => !byPath.has(resolved)));
    }

    const loaded = new Set<CodexCatalogSkill>();
    for (const reference of references) {
      const skill =
        reference.type === "name"
          ? byName.get(reference.name)
          : (byPath.get(reference.path) ??
            byPath.get(realPaths.get(reference.path) ?? reference.path));
      if (skill === undefined) continue;
      loaded.delete(skill);
      loaded.add(skill);
    }
    return [...loaded];
  },
);

/**
 * `thread/inject_items` entries that put each loaded catalog skill back after a compaction,
 * read fresh from disk in Codex's own `<skill>` format.
 */
export const codexSkillRestoreItems = Effect.fn("CodexSkillRestore.codexSkillRestoreItems")(
  function* (input: {
    readonly history: CodexSkillHistory;
    readonly catalog: ReadonlyArray<CodexCatalogSkill>;
    readonly disabledSkills: ReadonlyArray<string>;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const skills = yield* matchLoadedCatalogSkills(input);
    const bodies = yield* Effect.forEach(skills, (skill) =>
      fileSystem.readFileString(skill.path).pipe(
        Effect.map((body) => [{ name: skill.name, path: skill.path, body }]),
        Effect.catch((cause) =>
          Effect.logDebug("Skipped an unreadable Codex skill after compaction.", {
            path: skill.path,
            cause,
          }).pipe(Effect.as([])),
        ),
      ),
    );
    return budgetRestoredSkills(bodies.flat()).map((text) => ({
      item: { type: "message", role: "developer", content: [{ type: "input_text", text }] },
      // "always" survives later compactions without dedupe, so each compaction would add a copy.
      retention: "default",
    }));
  },
);
