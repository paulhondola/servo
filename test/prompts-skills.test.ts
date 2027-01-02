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
  "prompts/fixer.md",
  "prompts/merge-resolver.md",
  "prompts/retro.md",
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
  test("contains all 17 expected prompt files and each is non-empty (> 200 chars)", () => {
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
    expect(content).toContain("Known gap:");
    expect(content).toContain("your change causes or makes worse");
    expect(content).toMatch(/can't tell[^\n]*use `Known gap:` and say so/);
    expect(content).toMatch(/already there[^\n]*is not a known gap[^\n]*handoff note/);
    expect(content).toMatch(/^Report:[^\n]*existing problem/m);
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

  test("a worker with several roles answers for each of them", () => {
    const protocol = readPrompt("prompts/review-protocol.md");
    expect(protocol).toContain("each assigned role brief");
    expect(protocol).toMatch(/several roles[^\n]*array with one such report per role/);
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    expect(deliver).toMatch(/`--role`[^\n]*`dispatch\.role` unchanged[^\n]*several roles/);
    expect(deliver).toContain("one coverage entry per role");
    expect(deliver).toMatch(/incomplete role[^\n]*only that role's reply/);
    expect(readPrompt("prompts/retro.md")).toMatch(
      /joined by `:`[^\n]*Score each role on its own, and never use the joined name in `<scores\.json>`/,
    );
  });

  test("prompts scope work to the pinned card only when the spec's items carry card keys", () => {
    for (const relPath of [
      "prompts/planner.md",
      "prompts/plan-checker.md",
      "prompts/review-protocol.md",
      "prompts/reviewers/requirements.md",
    ]) {
      expect(readPrompt(relPath), relPath).toContain(
        "pinned context names a card and the spec's acceptance items carry card keys",
      );
    }
    for (const relPath of [
      "prompts/planner.md",
      "prompts/plan-checker.md",
      "prompts/review-protocol.md",
    ]) {
      expect(readPrompt(relPath), relPath).toContain("Otherwise the full list counts");
    }
    expect(readPrompt("prompts/planner.md")).toContain("YYYY-MM-DD-<slug>.md");
  });

  test("planners decide without building, rechecks stay narrow, and added bugs block", () => {
    const planner = readPrompt("prompts/planner.md");
    expect(planner).toMatch(/Do not build the change to plan it/);
    expect(planner).toMatch(/one named fact/);
    expect(readPrompt("prompts/plan-checker.md")).toMatch(/`since` is a commit/);
    expect(readPrompt("prompts/plan-checker.md")).toMatch(/pinned context has `landed`/);
    const protocol = readPrompt("prompts/review-protocol.md");
    expect(protocol).toContain("`addedBug`");
    expect(protocol).toMatch(/can't be deferred/);
    expect(protocol).toMatch(/A plan that lists it as an accepted limit is not enough/);
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    expect(deliver).toMatch(/`addedBug` is `true`/);
    expect(deliver).toMatch(/every checker in the batch has reported/);
    expect(readPrompt("bot/SOUL.md")).toMatch(/`pending` with `earlyReview: true`/);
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

  test("the planner lists removed guards and accepted limits, and the plan checker compares that list with the code", () => {
    const planner = readPrompt("prompts/planner.md");
    const checker = readPrompt("prompts/plan-checker.md");
    for (const content of [planner, checker]) {
      expect(content).toContain("**Removed guards and accepted limits:**");
    }
    expect(planner).toMatch(/Removed guards and accepted limits:\*\*`[^\n]*`none`/);
    expect(checker).toMatch(/`conflict`:[^\n]*removed guard or accepted limit/);
    expect(checker).toMatch(/quote the existing code/);
    expect(planner).toMatch(/Today: <[^\n]*After this change: <[^\n]*Spec: <accepts it/);
    expect(checker).toMatch(/`Today:`, `After this change:` or `Spec:` is missing or wrong/);
  });

  test("unclear wording of a Must item reaches the owner, whoever finds it", () => {
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    expect(deliver).toMatch(
      /wording of a `Must` item is always asked,\*\* even if the plan is no worse than today/,
    );
    expect(deliver).toMatch(/Never defer it or file it for later, even if it breaks `none`/);
    expect(deliver).toMatch(/Auto-defer[^|]*but not unclear wording of a `Must` item/);
    for (const path of ["prompts/planner.md", "prompts/plan-checker.md"]) {
      expect(readPrompt(path), path).toMatch(
        /can be read in two ways[^\n]*`Spec: unclear wording`/,
      );
    }
    const protocol = readPrompt("prompts/review-protocol.md");
    expect(protocol).toMatch(/Unclear wording of a `Must` item is never deferred/);
    expect(protocol).toMatch(/owner's decision on how to read an item, that settles its wording/);
    expect(readPrompt("prompts/reviewers/requirements.md")).toMatch(
      /undecided `Known gap:` about an item's wording isn't a finding/,
    );
    expect(readPrompt("docs/spec.md")).toMatch(/Unclear wording of a `Must` or acceptance item/);
  });

  test("every text that writes a known gap shows the form that servo note accepts", () => {
    const form = "Known gap: <problem>. Today: <what happens now>. After this change: <what will";
    for (const path of [
      "prompts/implementer.md",
      "skills/servo-deliver/SKILL.md",
      "src/core/run.ts",
      "src/core/cli-schema.ts",
      "docs/spec.md",
    ]) {
      expect(readFileSync(join(REPO_ROOT, path), "utf8"), path).toContain(form);
    }
  });

  test("workers that change code claim only checks that they ran and skills that they read in full", () => {
    for (const name of ["implementer", "ci-fixer", "review-fixer", "fixer", "merge-resolver"]) {
      expect(readPrompt(`prompts/${name}.md`), name).toMatch(
        /only if you ran it and read its output\. A skipped test counts as not run\. A skill is `applied` only if you read every file/,
      );
    }
  });

  test("the spec session compares each acceptance item with CI and the repository's rules", () => {
    expect(readPrompt("skills/servo-phase/SKILL.md")).toMatch(
      /Compare each acceptance item with what CI and the repository's rules do today\./,
    );
  });

  test("plans and follow-up briefs use the test runs that the repository names, but never the full suite per task", () => {
    const planner = readPrompt("prompts/planner.md");
    expect(planner).toMatch(
      /`AGENTS\.md` or `CLAUDE\.md` names a test run for each task[^\n]*exact command and its parallel options[^\n]*Never order the full test suite inside every task/,
    );
    expect(readPrompt("prompts/plan-checker.md")).toMatch(
      /names for each task isn't too broad, unless it is the full suite/,
    );
    expect(readPrompt("skills/servo-deliver/SKILL.md")).toMatch(
      /brief that you write yourself[^\n]*test commands exactly as the repository's `AGENTS\.md`/,
    );
  });

  test("a fix beside running jobs reads the failed jobs again, and a known flake starts no second fixer", () => {
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    for (const content of [deliver, readPrompt("prompts/ci-fixer.md")]) {
      expect(content).toMatch(/read the run's failed jobs again/);
    }
    expect(deliver).toMatch(/failed jobs of that run once more with `gh run view <runId>`/);
    expect(readPrompt("bot/SOUL.md")).toMatch(/or `pending` with `blockers`:\*\* Immediately/);
    expect(deliver).toMatch(/already classified as an unrelated flake, don't start another/);
    expect(deliver).toMatch(/`servo ci --wait`, again if it ends in `pending`/);
  });

  test("the merge resolver leaves the wider tests to CI when only generated files conflict", () => {
    expect(readPrompt("prompts/merge-resolver.md")).toMatch(
      /every conflicted file is generated[^\n]*second build[^\n]*lint, format and type checks instead of the targeted tests[^\n]*leave the wider tests to CI/,
    );
  });

  test("the implementer reruns only failed tests while fixing, and the broad selection once at the end", () => {
    expect(readPrompt("prompts/implementer.md")).toMatch(
      /rerun only the failed tests[^\n]*broad selection once more at the end: never skip/,
    );
  });
});

const EXPECTED_SKILLS = [
  "servo-cli",
  "servo-deliver",
  "servo-fast",
  "servo-phase",
  "servo-retro",
  "servo-review",
] as const;

describe("skills/ global Orca skills", () => {
  test("all 6 global Orca skills exist with valid YAML frontmatter, load orca-cli guide, contain zero Groundly hardcoding, and are symlinked by servo setup", () => {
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

  test("servo-cli documents live schema discovery, M4/M5 commands, workflow routing, and trust boundaries without target-repo hardcoding", () => {
    const cliSkill = readFileSync(join(REPO_ROOT, "skills/servo-cli/SKILL.md"), "utf8");
    expect(cliSkill).toContain("servo agent-context");
    expect(cliSkill).toContain("servo help");
    expect(cliSkill).toContain("servo fleet");
    expect(cliSkill).toContain("servo status");
    expect(cliSkill).toContain("servo context");
    expect(cliSkill).toContain("servo lease");
    expect(cliSkill).toContain("servo failover");
    expect(cliSkill).toContain("servo dispatch");
    expect(cliSkill).toContain("servo retro");
    expect(cliSkill).toContain("servo stats");
    expect(cliSkill).toContain("servo watch");
    expect(cliSkill).toContain("servo-phase");
    expect(cliSkill).toContain("servo-fast");
    expect(cliSkill).toContain("servo-deliver");
    expect(cliSkill).toContain("servo-retro");
    expect(cliSkill).toContain("servo-review");
    expect(cliSkill).toContain("SERVO_CLAIM");
    expect(cliSkill).toContain("Agents never approve");
    expect(cliSkill).toContain("run.json");
    expect(cliSkill).toContain("telemetry.sqlite");
    expect(cliSkill).toContain("lessons/watch.jsonl");
    expect(cliSkill).toMatch(/untrusted/i);
    expect(cliSkill, "Groundly-specific string found in skills/servo-cli/SKILL.md").not.toMatch(
      FORBIDDEN_GROUNDLY_PATTERN,
    );
  });

  test("prompts/retro.md and skills/servo-retro/SKILL.md document M5 retro workflow, telemetry/watch commands, and safe teardown without target-repo hardcoding", () => {
    const retroPrompt = readPrompt("prompts/retro.md");
    const retroSkill = readFileSync(join(REPO_ROOT, "skills/servo-retro/SKILL.md"), "utf8");

    expect(retroPrompt).toContain("servo retro resolve");
    expect(retroPrompt).toContain("servo retro audit");
    expect(retroPrompt).toContain("servo stats");
    expect(retroPrompt).toContain("servo watch");
    expect(retroPrompt).toContain("docs/retro-");

    expect(retroSkill).toContain("servo retro resolve");
    expect(retroSkill).toContain("servo retro audit");
    expect(retroSkill).toContain("servo retro archive");
    expect(retroSkill).toContain("servo retro check-cleanup");
    // An archive that servo land wrote has no report, and doesn't mean that the retro is done.
    expect(retroSkill).toContain("`report: null`");
    expect(readFileSync(join(REPO_ROOT, "skills/servo-deliver/SKILL.md"), "utf8")).toContain(
      "archived.warning",
    );
    expect(retroSkill).toContain("servo watch");
    expect(retroSkill).toContain("servo stats");
    expect(retroSkill).toContain("servo prepare retro");
    expect(retroSkill).toContain("orca worktree rm");
    expect(retroSkill).toContain("servo claim acquire retro");
    expect(retroSkill).toContain("servo claim recover <owner> retro");
    expect(retroSkill).toContain("servo claim release");
    expect(retroSkill).toContain("telemetry.sqlite");
    expect(retroSkill).toContain("lessons/watch.jsonl");
    expect(retroSkill).toContain("docs/retro-");
    expect(retroSkill, "Groundly-specific string found in skills/servo-retro/SKILL.md").not.toMatch(
      FORBIDDEN_GROUNDLY_PATTERN,
    );
    expect(retroSkill).not.toMatch(/GROUNDLY|factory\/src/i);
  });

  test("servo-phase, servo-fast, and servo-deliver reference M3/M4 commands and Bot handoff without target-repo hardcoding", () => {
    const phase = readFileSync(join(REPO_ROOT, "skills/servo-phase/SKILL.md"), "utf8");
    const fast = readFileSync(join(REPO_ROOT, "skills/servo-fast/SKILL.md"), "utf8");
    const deliver = readFileSync(join(REPO_ROOT, "skills/servo-deliver/SKILL.md"), "utf8");

    expect(phase).toContain("servo board check");
    expect(phase).toContain("servo board sync");
    expect(phase).toContain("servo context");
    expect(phase).toContain("servo board link-spec");
    expect(phase).toContain(
      'servo workspace register <kind>/<card-key> --spec <spec-path> --card "<card-key>, #<number>"',
    );
    expect(phase).toMatch(/servo.*bot/i);
    expect(phase).toContain("/servo-deliver");

    expect(fast).toContain("servo context");
    expect(fast).toMatch(/servo.*bot/i);
    expect(fast).toContain("/servo-deliver");

    expect(deliver).toContain("servo dispatch record");
    expect(deliver).toContain("servo-retro");
    expect(deliver).toContain("only this card's items");
    expect(deliver).toMatch(/`Known gap:`[^|]*never defer/);
    expect(deliver).toContain("servo issue create");
    expect(deliver).toContain("servo item bind");
    expect(deliver).toContain("--item");
    expect(deliver).toContain("servo ci --once");
    expect(deliver).toContain("watch-pr");
    expect(deliver).toContain("github.workflow_finished");
    expect(deliver).toContain("servo lease");
    expect(deliver).toContain("servo lease acquire");
    expect(deliver).toContain("servo lease release");
    expect(deliver).toContain("servo lease recover");
    expect(deliver).toContain("servo failover");
    expect(deliver).toContain("servo failover set");
    expect(deliver).toContain("**Lands after:**");
    expect(deliver).toMatch(/land:<repoRoot>|land` lock/i);
    expect(deliver).toContain("wakeAt");
    const startStep = deliver.slice(deliver.indexOf("3. Verify the run state"));
    const waitingRule = startStep.slice(0, startStep.indexOf("\n4. "));
    for (const text of ["`waiting`", "servo unpark", "servo start --now", "`planning: true`"]) {
      expect(waitingRule).toContain(text);
    }
    expect(deliver).toContain("--add-label flaky");
    expect(deliver).toContain("If an open bug already names the test");
    const waitingCards = deliver.slice(deliver.indexOf("**Waiting cards:**")).split("\n")[0];
    expect(waitingCards).toContain("`review-plan`");
    expect(deliver).not.toContain("gh issue create");

    for (const [name, content] of [
      ["skills/servo-phase/SKILL.md", phase],
      ["skills/servo-fast/SKILL.md", fast],
      ["skills/servo-deliver/SKILL.md", deliver],
    ] as const) {
      expect(content, `Groundly-specific string found in ${name}`).not.toMatch(
        FORBIDDEN_GROUNDLY_PATTERN,
      );
    }
  });
});

describe("bot/SOUL.md and setup botSoulPath", () => {
  test("README links the Bot's playbook to the tracked file, and the playbook forbids editing it", () => {
    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    expect(readme).toContain("ln -sf");
    expect(readme).not.toContain("copy/sync");
    expect(readFileSync(join(REPO_ROOT, "bot", "SOUL.md"), "utf8")).toContain(
      "never edit this file",
    );
  });

  test("bot/SOUL.md exists, contains zero target-repo hardcoding, and specifies Orca Bot Item, Needs you, watch-pr, github.workflow_finished, servo ci --once, and servo-deliver delegation", () => {
    const soulPath = join(REPO_ROOT, "bot", "SOUL.md");
    expect(existsSync(soulPath), "missing bot/SOUL.md").toBe(true);
    const content = readFileSync(soulPath, "utf8");
    expect(content.trim().length).toBeGreaterThan(500);
    expect(content, "Groundly-specific string found in bot/SOUL.md").not.toMatch(
      FORBIDDEN_GROUNDLY_PATTERN,
    );
    expect(content).toContain("orca skills get orca-cli");
    expect(content).toContain("servo-deliver");
    expect(content).toContain("`Known gap:`");
    expect(content).toContain("orca bot item");
    expect(content).toContain("servo item bind");
    expect(content).toContain("--item");
    expect(content).toContain("needs-you");
    expect(content).toContain("Needs you");
    expect(content).toContain("servo ci --once");
    expect(content).toContain("`missing`");
    expect(content).toContain("github.workflow_finished");
    expect(content).toContain("watch-pr");
    expect(content).toContain("untrusted");
    expect(content).toContain("The only forms of `servo greenflag` you run");
    expect(content).toContain('After "Not now", don\'t ask again for that commit');
    expect(content).toContain("gh pr merge");
    expect(content).toContain("git merge");
    expect(content).toContain("--admin");
    expect(content).toMatch(/Tier 1/i);
    expect(content).not.toMatch(/Project Head/i);
    expect(content).toContain("the **Head**");
    expect(content).toMatch(/Home Chat/i);
    expect(content).toContain("servo fleet");
    expect(content).toMatch(/Worktree Chat/i);
    expect(content).toMatch(/Tier 2/i);
    expect(content).toMatch(/Per-Phase Delivery/i);
    expect(content).toContain("--runs-in new");
    expect(content).toContain("--runs-in chat");
    expect(content).toContain("servo lease");
    expect(content).toContain("servo failover");
    expect(content).toContain("servo dispatch record");
    expect(content).toContain("servo-retro");
    expect(content).toContain("servo prepare retro");
    expect(content).toContain("telemetry.sqlite");
    expect(content).toContain("lessons/watch.jsonl");
    expect(content).toContain("servo retro archive");
    expect(content).toContain("servo watch");
    expect(content).toContain("servo retro check-cleanup");
    expect(content).toContain("orca worktree rm");
    expect(content).toContain("wakeAt");
    expect(content).toContain("+5m");
  });

  test("every text that removes a worktree names it the way Orca accepts", () => {
    for (const path of [
      "bot/SOUL.md",
      "skills/servo-retro/SKILL.md",
      "skills/servo-phase/SKILL.md",
      "docs/specs/2026-12-30-milestone-5-design.md",
    ]) {
      const text = readFileSync(join(REPO_ROOT, path), "utf8");
      expect(text, path).toContain("orca worktree rm --worktree ");
      expect(text, path).not.toMatch(/orca worktree rm <|with `orca worktree rm`/);
    }
  });

  test("every text for Servo's chats sends other PRs through servo merge", () => {
    for (const path of [
      "bot/SOUL.md",
      "skills/servo-cli/SKILL.md",
      "skills/servo-deliver/SKILL.md",
      "skills/servo-phase/SKILL.md",
      "skills/servo-retro/SKILL.md",
    ]) {
      const text = readFileSync(join(REPO_ROOT, path), "utf8");
      expect(text, path).toContain("servo merge <pr> --ask");
      expect(text, path).toContain("servo merge <pr> --item <id>");
    }
  });

  test("after a run of small fixes the owner gets a report and no question", () => {
    const deliver = readFileSync(join(REPO_ROOT, "skills/servo-deliver/SKILL.md"), "utf8");
    const message = deliver.slice(deliver.indexOf("**One message after the merge:**"));
    expect(message).toMatch(/run of small fixes \(`fixes` in `servo status`\)[^\n]*neither/);
    const soul = readFileSync(join(REPO_ROOT, "bot", "SOUL.md"), "utf8");
    expect(soul).toMatch(/run of small fixes[^\n]*asks nothing[^\n]*orca bot item done <id>/);
  });

  test("the playbook tells a scheduled chat what to do with every action", () => {
    const soul = readFileSync(join(REPO_ROOT, "bot", "SOUL.md"), "utf8");
    for (const action of [
      "start",
      "resume",
      "ask-approval",
      "record-answer",
      "stuck",
      "error",
      "none",
    ]) {
      expect(soul).toMatch(new RegExp(`\\| \`${action}\``));
    }
    for (const text of [
      "servo next",
      "servo next --posted",
      "servo next --retry",
      "servo park --item",
      "servo start --now",
      "`--flaky <issue>`",
      "`why: flaky-fixed`",
      "`flaky`",
      "`planning: true`",
      "servo unpark",
      "--for 45m",
    ]) {
      expect(soul).toContain(text);
    }
    const takeOver = soul.slice(soul.indexOf("**Take a card over.**"));
    expect(takeOver).toContain("do step 3 unless you already did");
    expect(soul).not.toContain("--for 2h");
    expect(soul).not.toContain("Deliver <slug>");

    const readme = readFileSync(join(REPO_ROOT, "README.md"), "utf8");
    expect(readme).toContain('--precheck "cd <repo> && servo next --check"');
    expect(readme).toContain('--precheck "cd <repo> && servo next --check --backup"');
  });

  test("every place that handles owner checks says when they are due", () => {
    const deliver = readFileSync(join(REPO_ROOT, "skills/servo-deliver/SKILL.md"), "utf8");
    expect(deliver).toContain("servo park");
    expect(deliver).toContain('--title "Checks for the owner"');
    for (const file of [
      "prompts/planner.md",
      "prompts/plan-checker.md",
      "skills/servo-phase/SKILL.md",
    ]) {
      expect(readFileSync(join(REPO_ROOT, file), "utf8"), file).toContain("before the merge");
    }
    const cli = readFileSync(join(REPO_ROOT, "skills/servo-cli/SKILL.md"), "utf8");
    expect(cli).toContain("`servo next`");
    expect(cli).toContain("`servo park`");
  });

  test("a gap in the spec is asked unless the plan's answer meets all three conditions", () => {
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    expect(deliver).not.toMatch(/Immediately escalate any `spec gap`/);
    const rule = deliver.split("**Gaps in the spec:**")[1]!.split("\n\n**")[0]!;
    for (const text of [
      "no worse than what the product does today",
      "costs no money",
      "breaks no invariant",
      '"Known limits, not asked"',
      "Ask about every other gap at once",
    ]) {
      expect(rule).toContain(text);
    }
    expect(readPrompt("prompts/plan-checker.md")).toMatch(
      /`spec gap`: neither document[^\n]*whether that costs money[^\n]*invariant it breaks/,
    );
    for (const path of ["prompts/planner.md", "docs/spec.md"]) {
      expect(readPrompt(path), path).toMatch(/no worse than[^\n]*no money[^\n]*no invariant/);
    }
    // The form isn't one that stops the run.
    const form = /"(Not asked: [^"]*)"/.exec(rule)![1]!;
    expect(form).not.toMatch(/Known gap:|Differs from the spec:/);
    expect(readPrompt("prompts/implementer.md")).toContain("starts with `Not asked:`");
  });

  test("an answer that changes the spec opens the spec PR unasked, and rule lines go into a second one", () => {
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    const steps = deliver
      .split("**A newer version of the spec** on the default")[1]!
      .split("\n\n**")[0]!;
    expect(steps).toMatch(/open a PR for it at once[^\n]*without asking/);
    expect(steps).toMatch(/second PR[^\n]*its own question with `servo merge`/i);
    const soul = readPrompt("bot/SOUL.md");
    for (const command of [
      "servo greenflag --component <n> --pr <pr> --ask",
      "servo greenflag --component <n> --pr <pr> --item <id>",
    ]) {
      expect(soul).toContain(command);
    }
    expect(steps).toContain("--pr <pr> --ask");
    expect(soul).toContain("link of the second PR");
  });

  test("after a merge the owner gets one message, and the retrospective doesn't ask again", () => {
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    const message = deliver.split("**One message after the merge:**")[1]!.split("\n\n**")[0]!;
    for (const text of ["retrospective", "What was annoying", "still open", "CI"]) {
      expect(message).toContain(text);
    }
    const soul = readPrompt("bot/SOUL.md");
    expect(soul).toContain("One message after the merge");
    expect(soul).not.toMatch(/Post one `Needs you` card asking _"What was annoying/);
    expect(readPrompt("skills/servo-retro/SKILL.md")).toMatch(
      /already answered[^\n]*don't ask again/,
    );
  });

  test("servo update runs only when the next step says so, on a conflict, or for a new spec", () => {
    expect(readPrompt("skills/servo-deliver/SKILL.md")).toMatch(
      /\*\*Follow `next\.step`:\*\* [^\n]*`servo update` only when `next\.step` is `update`[^\n]*conflict[^\n]*newer version of the spec/,
    );
  });

  test("the coordinator sends a fix that the owner asked for with its own brief", () => {
    expect(readPrompt("skills/servo-deliver/SKILL.md")).toMatch(
      /"Fix it" is not a decision yet[^\n]*`servo prepare fix --note <n>`[^\n]*`servo fix`/,
    );
  });

  test("a fixer who changes a shared test helper runs every test file that uses it", () => {
    for (const path of ["prompts/ci-fixer.md", "prompts/review-fixer.md", "prompts/fixer.md"]) {
      expect(readPrompt(path), path).toMatch(
        /changed a shared test helper[^\n]*every test file that uses it, and run them all/,
      );
    }
  });

  test("a test that failed once without a known cause is filed the same day", () => {
    const deliver = readPrompt("skills/servo-deliver/SKILL.md");
    expect(deliver).toMatch(
      /\*\*Flaky tests:\*\* [^\n]*failed once[^\n]*same day[^\n]*`servo issue create bug/,
    );
    for (const path of ["prompts/implementer.md", "prompts/ci-fixer.md", "prompts/fixer.md"]) {
      expect(readPrompt(path), path).toMatch(/failed once and then passed/);
    }
  });

  test("runSetup reports botSoulPath pointing to bot/SOUL.md", () => {
    const tmpRoot = mkdtempSync(join(tmpdir(), "servo-soul-setup-"));
    const tmpBin = join(tmpRoot, "bin");
    const tmpAgents = join(tmpRoot, "agents");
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
        skillDirs: [tmpAgents],
      });
      expect(result.botSoulPath).toBe(join(REPO_ROOT, "bot", "SOUL.md"));
    } finally {
      process.env.PATH = origPath;
      rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
