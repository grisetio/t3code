export interface PostCompactionSkillRef {
  readonly path?: string;
  readonly name?: string;
}

export interface PostCompactionSkillReminder {
  readonly skills: ReadonlyArray<PostCompactionSkillRef>;
}

const MAX_POST_COMPACTION_SKILLS = 15;
const MAX_SKILL_REF_LENGTH = 512;

// A first word with a second slash is a path (such as /Users/me/notes.md), not a command.
const SLASH_COMMAND_PROMPT = /^\s*\/[^\s/]+(?:\s|$)/u;

export function isSlashCommandPrompt(text: string): boolean {
  return SLASH_COMMAND_PROMPT.test(text);
}

// Strip ASCII control chars, angle brackets, and backticks so model- or user-supplied paths
// cannot break prompt framing tags or inline code spans.
const UNSAFE_REF_CHARS = /[\u0000-\u001f\u007f<>`]/g;

function sanitizeSkillRefValue(value: string): string | undefined {
  const cleaned = value.replace(UNSAFE_REF_CHARS, "").trim();
  if (cleaned.length === 0) return undefined;
  return cleaned.length > MAX_SKILL_REF_LENGTH ? cleaned.slice(0, MAX_SKILL_REF_LENGTH) : cleaned;
}

export function skillNameFromDocumentPath(path: string): string | undefined {
  const normalized = path.replace(/\\/g, "/");
  const segments = normalized.split("/").filter((segment) => segment.length > 0);
  if (segments.length < 2) return undefined;
  const filename = segments[segments.length - 1];
  if (filename !== "SKILL.md") return undefined;
  const parent = segments[segments.length - 2];
  return parent && parent !== "." && parent !== ".." ? parent : undefined;
}

export function isSkillDocumentPath(value: string): boolean {
  const trimmed = value.trim();
  if (trimmed.length === 0 || /[\u0000-\u001f\u007f*?[\]]/.test(trimmed)) return false;
  const normalized = trimmed.replace(/\\/g, "/");
  return normalized === "SKILL.md" || normalized.endsWith("/SKILL.md");
}

/**
 * Deduplicates and caps skill references. Expects references ordered from most recent to oldest.
 * Distinct paths are preserved even if they share a folder name; a bare name is upgraded in place
 * if a matching SKILL.md path appears later, or skipped if a matching path was already kept.
 */
export function normalizePostCompactionSkillRefs(
  refs: ReadonlyArray<PostCompactionSkillRef>,
  limit = MAX_POST_COMPACTION_SKILLS,
): ReadonlyArray<PostCompactionSkillRef> {
  const seenPaths = new Set<string>();
  const keptPathNames = new Set<string>();
  const bareIndexByName = new Map<string, number>();
  const result: Array<PostCompactionSkillRef> = [];

  for (const ref of refs) {
    const path = ref.path === undefined ? undefined : sanitizeSkillRefValue(ref.path);
    const name = ref.name === undefined ? undefined : sanitizeSkillRefValue(ref.name);
    if (path === undefined && name === undefined) continue;
    const derivedName =
      name?.toLowerCase() ??
      (path === undefined ? undefined : skillNameFromDocumentPath(path)?.toLowerCase());

    if (path !== undefined) {
      if (seenPaths.has(path)) continue;
      const entry: PostCompactionSkillRef = {
        path,
        ...(name === undefined ? {} : { name }),
      };
      const existingBareIndex =
        derivedName === undefined ? undefined : bareIndexByName.get(derivedName);
      if (existingBareIndex !== undefined) {
        result[existingBareIndex] = entry;
        bareIndexByName.delete(derivedName!);
        seenPaths.add(path);
        keptPathNames.add(derivedName!);
        continue;
      }
      if (result.length >= limit) continue;
      seenPaths.add(path);
      if (derivedName !== undefined) keptPathNames.add(derivedName);
      result.push(entry);
      continue;
    }

    if (name !== undefined) {
      if (result.length >= limit) continue;
      const lowered = name.toLowerCase();
      if (keptPathNames.has(lowered) || bareIndexByName.has(lowered)) continue;
      bareIndexByName.set(lowered, result.length);
      result.push({ name });
    }
  }

  return result;
}

export function formatPostCompactionSkillReminder(
  reminder: PostCompactionSkillReminder | undefined,
): string | undefined {
  if (reminder === undefined || reminder.skills.length === 0) return undefined;
  const normalized = normalizePostCompactionSkillRefs(reminder.skills);
  if (normalized.length === 0) return undefined;

  const lines = normalized.map((ref) => {
    if (ref.path !== undefined) {
      return `- \`${ref.path}\``;
    }
    return `- skill \`${ref.name}\``;
  });

  return [
    "<t3_post_compaction_skills>",
    "Your conversation context was compacted. Earlier in this thread, these skills were loaded:",
    ...lines,
    "",
    "Before acting, re-read any skill above that still applies to the current task so you follow its exact rules and workflows.",
    "</t3_post_compaction_skills>",
  ].join("\n");
}
