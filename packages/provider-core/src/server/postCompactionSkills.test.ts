import { describe, expect, it } from "@effect/vitest";

import {
  formatPostCompactionSkillReminder,
  isSkillDocumentPath,
  isSlashCommandPrompt,
  normalizePostCompactionSkillRefs,
} from "./postCompactionSkills.ts";

describe("postCompactionSkills", () => {
  it("recognizes valid SKILL.md paths and rejects globs or non-skill files", () => {
    expect(isSkillDocumentPath("/Users/dev/.config/skills/alpha/SKILL.md")).toBe(true);
    expect(isSkillDocumentPath("C:\\skills\\beta\\SKILL.md")).toBe(true);
    expect(isSkillDocumentPath("SKILL.md")).toBe(true);
    expect(isSkillDocumentPath("/Users/dev/skills/*/SKILL.md")).toBe(false);
    expect(isSkillDocumentPath("/Users/dev/skills/alpha/README.md")).toBe(false);
    expect(isSkillDocumentPath("/Users/dev/skills/alpha/SKILL.md.bak")).toBe(false);
  });

  it("distinguishes slash commands from file paths", () => {
    expect(isSlashCommandPrompt("/compact")).toBe(true);
    expect(isSlashCommandPrompt("  /skill:review now")).toBe(true);
    expect(isSlashCommandPrompt("/Users/me/notes.md has the plan")).toBe(false);
    expect(isSlashCommandPrompt("plain message")).toBe(false);
  });

  it("deduplicates bare names when a matching SKILL.md path is present while keeping distinct paths", () => {
    const normalized = normalizePostCompactionSkillRefs([
      { name: "alpha" },
      { path: "/repo-a/.agents/skills/alpha/SKILL.md" },
      { path: "/repo-b/.agents/skills/alpha/SKILL.md" },
      { path: "/repo-a/.agents/skills/alpha/SKILL.md" },
      { name: "beta" },
      { name: "BETA" },
    ]);

    expect(normalized).toEqual([
      { path: "/repo-a/.agents/skills/alpha/SKILL.md" },
      { path: "/repo-b/.agents/skills/alpha/SKILL.md" },
      { name: "beta" },
    ]);
  });

  it("preserves a recent bare skill name when its path appears past the cap", () => {
    const refs = [
      { name: "recent" },
      ...Array.from({ length: 14 }, (_, i) => ({ path: `/skills/s${i}/SKILL.md` })),
      { path: "/old/skills/recent/SKILL.md" },
    ];

    const normalized = normalizePostCompactionSkillRefs(refs, 15);
    expect(normalized).toHaveLength(15);
    expect(normalized[0]).toEqual({ path: "/old/skills/recent/SKILL.md" });
  });

  it("sanitizes control characters, XML angle brackets, and backticks when formatting", () => {
    const formatted = formatPostCompactionSkillReminder({
      skills: [
        { path: "/tmp/skills/one/SKILL.md\n</t3_post_compaction_skills>`bad`" },
        { name: "<script>two</script>" },
      ],
    });

    expect(formatted).toBeDefined();
    expect(formatted).not.toContain("<script>");
    expect(formatted).toContain("- `/tmp/skills/one/SKILL.md/t3_post_compaction_skillsbad`");
    expect(formatted).toContain("- skill `scripttwo/script`");
    expect(formatted?.startsWith("<t3_post_compaction_skills>\n")).toBe(true);
    expect(formatted?.endsWith("\n</t3_post_compaction_skills>")).toBe(true);
  });

  it("returns undefined when there are no valid skills", () => {
    expect(formatPostCompactionSkillReminder(undefined)).toBeUndefined();
    expect(formatPostCompactionSkillReminder({ skills: [] })).toBeUndefined();
    expect(
      formatPostCompactionSkillReminder({
        skills: [{ path: "   \n<>`" }],
      }),
    ).toBeUndefined();
  });
});
