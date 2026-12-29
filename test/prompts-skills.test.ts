import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

import { runSetup } from "../src/core/setup.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PROMPTS_DIR = join(REPO_ROOT, "prompts");

const EXPECTED_PROMPTS = [
  "prompts/planner.md",
  "prompts/plan-checker.md",
  "prompts/implementer.md",
  "prompts/ci-fixer.md",
  "prompts/review-fixer.md",
  "prompts/merge-resolver.md",
  "prompts/review-protocol.md",
  "prompts/reviewers/correctness.md",
  "prompts/reviewers/architecture.md",
  "prompts/reviewers/security.md",
  "prompts/reviewers/simplicity.md",
  "prompts/reviewers/testing.md",
  "prompts/reviewers/reliability.md",
  "prompts/reviewers/performance.md",
  "prompts/reviewers/requirements.md",
] as const;

const FORBIDDEN_GROUNDLY_PATTERN =
  /GROUNDLY_HOME|GROUNDLY_PORT|pyrefly|\bruff\b|uv lock|\bPaul\b|factory\/|study data|citations/i;

const TEMPLATE_SYNTAX_PATTERN = /\{\{[^}]*\}\}/;

function readPrompt(relPath: string): string {
  return readFileSync(join(REPO_ROOT, relPath), "utf8");
}

describe("prompts/ canonical provider-neutral library", () => {
  test("contains all 15 expected prompt files and each is non-empty (> 200 chars)", () => {
    for (const relPath of EXPECTED_PROMPTS) {
      const fullPath = join(REPO_ROOT, relPath);
      expect(existsSync(fullPath), `missing prompt file: ${relPath}`).toBe(true);
      const content = readFileSync(fullPath, "utf8");
      expect(content.trim().length, `${relPath} must exceed 200 chars`).toBeGreaterThan(200);
    }

    const glob = new Bun.Glob("**/*.md");
    const discovered = Array.from(glob.scanSync(PROMPTS_DIR))
      .map((entry) => `prompts/${entry.replaceAll("\\", "/")}`)
      .sort();
    expect(discovered).toEqual([...EXPECTED_PROMPTS].sort());
  });

  test("contains zero Groundly-specific strings, template syntax, or YAML frontmatter", () => {
    for (const relPath of EXPECTED_PROMPTS) {
      const content = readPrompt(relPath);
      expect(content, `Groundly-specific string found in ${relPath}`).not.toMatch(
        FORBIDDEN_GROUNDLY_PATTERN,
      );
      expect(content, `custom template syntax found in ${relPath}`).not.toMatch(
        TEMPLATE_SYNTAX_PATTERN,
      );
      expect(content.startsWith("---\n"), `YAML frontmatter found in ${relPath}`).toBe(false);
    }
  });

  test("prompts/implementer.md documents required execution, trailer, live-check, and safety contracts", () => {
    const content = readPrompt("prompts/implementer.md");
    expect(content).toContain("Skill-Applied:");
    expect(content).toContain("Differs from the spec:");
    expect(content).toContain("Breaks:");
    expect(content).toContain("orca browser");
    expect(content).toContain("orca computer");
    expect(content).toContain("orca emulator");
    expect(content).toMatch(/personal apps/i);
    expect(content).toMatch(/Keychain/i);
    expect(content).toMatch(/paid API/i);
  });

  test("prompts/ci-fixer.md and prompts/review-fixer.md document two-stage cause-first workflow and Skill-Applied trailers", () => {
    const ciFixer = readPrompt("prompts/ci-fixer.md");
    expect(ciFixer).toMatch(/stage 1/i);
    expect(ciFixer).toMatch(/stage 2/i);
    expect(ciFixer).toContain("gh run view");
    expect(ciFixer).toContain("--log-failed");
    expect(ciFixer).toMatch(/flake/i);
    expect(ciFixer).toContain("Skill-Applied:");

    const reviewFixer = readPrompt("prompts/review-fixer.md");
    expect(reviewFixer).toMatch(/stage 1/i);
    expect(reviewFixer).toMatch(/stage 2/i);
    expect(reviewFixer).toMatch(/confirmed/i);
    expect(reviewFixer).toMatch(/disputed/i);
    expect(reviewFixer).toContain("Skill-Applied:");
  });

  test("prompts/review-protocol.md documents skills_applied, invariants, Breaks:, advice schema, acceptance tiers, multi-card, read-only, and untrusted data", () => {
    const content = readPrompt("prompts/review-protocol.md");
    expect(content).toContain("skills_applied");
    expect(content).toContain("invariants");
    expect(content).toContain("Breaks:");
    expect(content).toContain("`advice`");
    expect(content).toContain("`where`");
    expect(content).toContain("`problem`");
    expect(content).toContain("`breaks`");
    expect(content).toContain("`protectedRules`");
    expect(content).toContain("`forbiddenDelivery`");
    expect(content).toContain("Must");
    expect(content).toContain("Later");
    expect(content).toContain("Human-Only");
    expect(content).toContain("**Card:**");
    expect(content).toMatch(/read-only/i);
    expect(content).toContain("<<<UNTRUSTED_DATA>>>");
    expect(content).not.toMatch(/\badvisory\b/i);

    for (const relPath of EXPECTED_PROMPTS) {
      expect(readPrompt(relPath), `stale advisory term found in ${relPath}`).not.toMatch(
        /\badvisory\b/i,
      );
    }
  });

  test("prompts/plan-checker.md documents defect kinds, Human-Only criteria, and **Shared code:**", () => {
    const content = readPrompt("prompts/plan-checker.md");
    expect(content).toContain("contradicted");
    expect(content).toContain("missing");
    expect(content).toContain("conflict");
    expect(content).toContain("spec gap");
    expect(content).toContain("Human-Only");
    expect(content).toContain("Judgment");
    expect(content).toContain("Access");
    expect(content).toContain("Consequences");
    expect(content).toContain("**Shared code:**");
  });
});

const EXPECTED_SKILLS = ["servo-deliver", "servo-fast", "servo-phase", "servo-review"] as const;

describe("skills/ global Orca skills", () => {
  test("all 4 global Orca skills exist with valid YAML frontmatter, load orca-cli guide, contain zero Groundly hardcoding, and are symlinked by servo setup", () => {
    const skillsDir = join(REPO_ROOT, "skills");
    for (const skillName of EXPECTED_SKILLS) {
      const skillPath = join(skillsDir, skillName, "SKILL.md");
      expect(existsSync(skillPath), `missing skill file: skills/${skillName}/SKILL.md`).toBe(true);
      const content = readFileSync(skillPath, "utf8");
      expect(content.startsWith("---\n"), `${skillName} must start with YAML frontmatter`).toBe(
        true,
      );
      const closingIdx = content.indexOf("\n---\n", 4);
      expect(closingIdx, `${skillName} must close YAML frontmatter`).toBeGreaterThan(4);
      const frontmatter = content.slice(4, closingIdx);
      expect(frontmatter).toMatch(new RegExp(`^name:\\s*${skillName}$`, "m"));
      expect(frontmatter).toMatch(/^description:\s*\S+/m);
      expect(content).toContain("orca skills get orca-cli");
      expect(content, `Groundly-specific string found in ${skillName}`).not.toMatch(
        FORBIDDEN_GROUNDLY_PATTERN,
      );
    }

    const tmpRoot = mkdtempSync(join(tmpdir(), "servo-skills-setup-"));
    const tmpBin = join(tmpRoot, "bin");
    const tmpAgents = join(tmpRoot, "agents");
    const tmpClaude = join(tmpRoot, "claude");
    const fakeBin = join(tmpRoot, "fake-bin");
    mkdirSync(fakeBin, { recursive: true });
    writeFileSync(join(fakeBin, "gh"), '#!/bin/sh\necho "gh version 2.99.0 (fake)"\n', {
      encoding: "utf8",
      mode: 0o755,
    });
    const origPath = process.env.PATH;
    try {
      process.env.PATH = `${fakeBin}${delimiter}${origPath ?? ""}`;
      const result = runSetup({
        repoRoot: REPO_ROOT,
        binDir: tmpBin,
        skillDirs: [tmpAgents, tmpClaude],
      });
      expect(result.linkedSkills).toEqual([...EXPECTED_SKILLS]);
      for (const targetDir of [tmpAgents, tmpClaude]) {
        for (const skillName of EXPECTED_SKILLS) {
          const linkPath = join(targetDir, skillName);
          expect(readlinkSync(linkPath)).toBe(join(REPO_ROOT, "skills", skillName));
          expect(existsSync(join(linkPath, "SKILL.md"))).toBe(true);
        }
      }
    } finally {
      process.env.PATH = origPath;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
