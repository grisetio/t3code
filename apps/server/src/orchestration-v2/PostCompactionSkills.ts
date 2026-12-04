import type { ProviderThreadId, RunId, ThreadId } from "@t3tools/contracts";
import {
  isSkillDocumentPath,
  normalizePostCompactionSkillRefs,
  skillNameFromDocumentPath,
  type PostCompactionSkillRef,
  type PostCompactionSkillReminder,
} from "@t3tools/provider-core/server/postCompactionSkills";
import { isSkillDisabled } from "@t3tools/shared/agentTools";
import * as Effect from "effect/Effect";

import type {
  ProjectionPostCompactionSkillSources,
  ProjectionStoreV2Shape,
} from "./ProjectionStore.ts";

type ToolItem = ProjectionPostCompactionSkillSources["toolItems"][number];
type UserMessage = ProjectionPostCompactionSkillSources["userMessages"][number];

const READ_TOOL_NAMES = new Set(["read", "read_file", "view_file", "client_view_file"]);
// A tool that changes, lists or searches a file does not load it into context.
const NON_READ_TOOL_NAME =
  /write|edit|delete|remove|create|replace|patch|move|rename|insert|grep|glob|search|find|list|^ls$/i;
const PATH_INPUT_KEYS = new Set([
  "file_path",
  "filepath",
  "path",
  "absolute_path",
  "absolutepath",
  "target_file",
  "targetfile",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

export function skillRefsFromDynamicTool(
  toolName: string | null,
  input: unknown,
): ReadonlyArray<PostCompactionSkillRef> {
  const record = asRecord(input);
  if (record === undefined || toolName === null) return [];
  if (toolName === "Skill") {
    const skill = record.skill;
    return typeof skill === "string" && skill.trim().length > 0 ? [{ name: skill.trim() }] : [];
  }
  if (!READ_TOOL_NAMES.has(toolName.toLowerCase()) && NON_READ_TOOL_NAME.test(toolName)) return [];
  for (const [key, value] of Object.entries(record)) {
    if (!PATH_INPUT_KEYS.has(key.toLowerCase())) continue;
    if (typeof value === "string" && isSkillDocumentPath(value)) return [{ path: value.trim() }];
  }
  return [];
}

const READ_COMMANDS = new Set(["cat", "head", "tail", "sed", "nl", "bat", "less", "more", "awk"]);
const SHELLS = new Set(["sh", "bash", "zsh", "dash"]);
const COMMAND_PREFIXES = new Set(["sudo", "env", "command", "exec", "time"]);
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

type ShellToken =
  | { readonly kind: "word"; readonly value: string }
  | { readonly kind: "separator" }
  | { readonly kind: "redirect"; readonly value: string };

/** Splits a command into words, list separators, and redirections, removing quotes. */
function tokenizeShell(command: string): Array<ShellToken> {
  const tokens: Array<ShellToken> = [];
  let word = "";
  let inWord = false;
  const flush = () => {
    if (inWord) tokens.push({ kind: "word", value: word });
    word = "";
    inWord = false;
  };
  for (let index = 0; index < command.length; index++) {
    const char = command[index]!;
    const next = command[index + 1];
    if (char === "'") {
      const end = command.indexOf("'", index + 1);
      const stop = end === -1 ? command.length : end;
      word += command.slice(index + 1, stop);
      inWord = true;
      index = stop;
    } else if (char === '"') {
      inWord = true;
      index++;
      while (index < command.length && command[index] !== '"') {
        if (command[index] === "\\" && index + 1 < command.length) index++;
        word += command[index];
        index++;
      }
    } else if (char === "\\" && next !== undefined) {
      word += next;
      inWord = true;
      index++;
    } else if (char === " " || char === "\t") {
      flush();
    } else if (char === "\n" || char === ";" || char === "|" || char === "&") {
      flush();
      tokens.push({ kind: "separator" });
      if ((char === "|" || char === "&") && next === char) index++;
    } else if (char === ">" || char === "<") {
      // A leading fd number such as `2>` belongs to the redirection, not the word.
      if (/^\d+$/.test(word)) {
        word = "";
        inWord = false;
      }
      flush();
      let operator = char;
      while (
        command[index + 1] === ">" ||
        command[index + 1] === "<" ||
        command[index + 1] === "&"
      ) {
        operator += command[index + 1];
        index++;
      }
      tokens.push({ kind: "redirect", value: operator });
    } else {
      word += char;
      inWord = true;
    }
  }
  flush();
  return tokens;
}

function basename(word: string): string {
  return word.slice(word.lastIndexOf("/") + 1);
}

/**
 * Skill documents a shell command reads. Only plain read commands count; listings, searches,
 * writes, in-place edits and redirection targets do not. Heredoc bodies are not parsed.
 */
export function skillRefsFromShellCommand(
  command: string,
  depth = 0,
): ReadonlyArray<PostCompactionSkillRef> {
  if (depth > 2) return [];
  const refs: Array<PostCompactionSkillRef> = [];
  const segments: Array<Array<ShellToken>> = [[]];
  for (const token of tokenizeShell(command)) {
    if (token.kind === "separator") segments.push([]);
    else segments.at(-1)!.push(token);
  }
  for (const segment of segments) {
    const words: Array<string> = [];
    let heredoc = false;
    for (let index = 0; index < segment.length; index++) {
      const token = segment[index]!;
      if (token.kind === "redirect") {
        if (token.value.startsWith("<<")) heredoc = true;
        // Output targets and heredoc delimiters are not read. `< file` is.
        if (token.value !== "<") index++;
        continue;
      }
      if (token.kind === "word") words.push(token.value);
    }
    let start = 0;
    while (
      start < words.length &&
      (ASSIGNMENT.test(words[start]!) || COMMAND_PREFIXES.has(basename(words[start]!)))
    ) {
      start++;
    }
    const program = words[start] === undefined ? undefined : basename(words[start]!);
    const args = words.slice(start + 1);
    if (program !== undefined && SHELLS.has(program)) {
      const flagIndex = args.findIndex((arg) => /^-[A-Za-z]*c[A-Za-z]*$/.test(arg));
      const script = flagIndex === -1 ? undefined : args[flagIndex + 1];
      if (script !== undefined) refs.push(...skillRefsFromShellCommand(script, depth + 1));
    } else if (program !== undefined && READ_COMMANDS.has(program)) {
      const editsInPlace =
        program === "sed" && args.some((arg) => /^-[A-Za-z]*i/.test(arg) || arg === "--in-place");
      if (!editsInPlace) {
        for (const arg of args) {
          if (!arg.startsWith("-") && isSkillDocumentPath(arg)) refs.push({ path: arg.trim() });
        }
      }
    }
    // A heredoc body follows on later lines; stop rather than parse its text as commands.
    if (heredoc) break;
  }
  return refs;
}

const PI_SKILL_COMMAND = /^\s*\/skill:(\S+)/u;

export function skillRefsFromUserMessage(
  message: Pick<UserMessage, "text" | "contextRecords">,
): ReadonlyArray<PostCompactionSkillRef> {
  const refs: Array<PostCompactionSkillRef> = [];
  if (Array.isArray(message.contextRecords)) {
    for (const record of message.contextRecords) {
      const entry = asRecord(record);
      if (entry?.kind === "skill" && typeof entry.name === "string" && entry.name.trim() !== "") {
        refs.push({ name: entry.name.trim() });
      }
    }
  }
  const command = PI_SKILL_COMMAND.exec(message.text)?.[1];
  if (command !== undefined) refs.push({ name: command });
  return refs;
}

function skillRefsFromToolItem(item: ToolItem): ReadonlyArray<PostCompactionSkillRef> {
  if (item.type === "dynamic_tool") return skillRefsFromDynamicTool(item.toolName, item.input);
  return typeof item.input === "string" ? skillRefsFromShellCommand(item.input) : [];
}

/**
 * The skills loaded from the context boundary up to the compaction, newest first, without those
 * the agent already loaded again after it or the thread now has turned off.
 */
export function postCompactionSkillReminder(
  sources: ProjectionPostCompactionSkillSources,
  disabledSkills: ReadonlyArray<string> = [],
): PostCompactionSkillReminder | undefined {
  const rows = [
    ...sources.toolItems.map((item) => ({
      ordinal: item.ordinal,
      refs: skillRefsFromToolItem(item),
    })),
    ...sources.userMessages.map((message) => ({
      ordinal: message.ordinal,
      refs: skillRefsFromUserMessage(message),
    })),
  ].toSorted((left, right) => right.ordinal - left.ordinal);

  const reloadedPaths = new Set<string>();
  const reloadedNames = new Set<string>();
  const reloadedPathNames = new Set<string>();
  const loaded: Array<PostCompactionSkillRef> = [];
  for (const row of rows) {
    if (row.ordinal === sources.compaction.ordinal) continue;
    if (row.ordinal < sources.compaction.ordinal) {
      loaded.push(...row.refs);
      continue;
    }
    for (const ref of row.refs) {
      if (ref.path !== undefined) {
        reloadedPaths.add(ref.path);
        const name = skillNameFromDocumentPath(ref.path)?.toLowerCase();
        if (name !== undefined) reloadedPathNames.add(name);
      } else if (ref.name !== undefined) {
        reloadedNames.add(ref.name.toLowerCase());
      }
    }
  }

  // Two skills can share a folder name, so a re-read path only covers its own path; a skill
  // loaded again by name covers any path with that name.
  const pending = loaded.filter((ref) => {
    if (ref.path !== undefined) {
      const name = skillNameFromDocumentPath(ref.path);
      if (name !== undefined && isSkillDisabled(disabledSkills, name)) return false;
      return (
        !reloadedPaths.has(ref.path) &&
        (name === undefined || !reloadedNames.has(name.toLowerCase()))
      );
    }
    if (ref.name !== undefined && isSkillDisabled(disabledSkills, ref.name)) return false;
    const name = ref.name?.toLowerCase();
    return name === undefined || (!reloadedNames.has(name) && !reloadedPathNames.has(name));
  });
  const skills = normalizePostCompactionSkillRefs(pending);
  return skills.length === 0 ? undefined : { skills };
}

/** The reminder a turn of this provider thread owes for its latest compaction, if any. */
export const loadPostCompactionSkills = Effect.fn("PostCompactionSkills.load")(function* (
  store: Pick<ProjectionStoreV2Shape, "getPostCompactionSkillSources">,
  input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly currentRunId: RunId;
    readonly disabledSkills: ReadonlyArray<string>;
  },
) {
  const { disabledSkills, ...query } = input;
  const sources = yield* store.getPostCompactionSkillSources(query);
  return sources === undefined ? undefined : postCompactionSkillReminder(sources, disabledSkills);
});
