import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import type { PullRequest } from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { loadConfig, type ServoConfig } from "../src/core/config.ts";
import { requiredRoles, review, reviewScopeBase } from "../src/core/review.ts";
import { fix, load, save, start, task, type Review } from "../src/core/run.ts";
import {
  checkAllSkills,
  matchesUiGlobs,
  parseSkillTrailers,
  readInstalledPluginPaths,
  readTrustedRepoFile,
  resolveGlobalSkill,
  resolveSkillsForRole,
  trustedSkillRoots,
  validateSkillEvidence,
  type ResolvedSkill,
  type SkillEvidenceEntry,
} from "../src/core/skills.ts";

let tempRoots: string[] = [];
let savedSkillRoots: string | undefined;
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeSkill(path: string, content: string): string {
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, content, "utf8");
  return path;
}

function initGitRepo(root: string, initialBranch = "main"): void {
  git(root, "init", "-b", initialBranch);
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
}

function makeConfig(
  root: string,
  overrides?: {
    uiGlobs?: string[];
    required?: Record<string, string[]>;
    recommended?: Record<string, string[]>;
  },
): ServoConfig {
  const base = loadConfig(root);
  return {
    ...base,
    skills: {
      uiGlobs: overrides?.uiGlobs ?? [...base.skills.uiGlobs],
      required: overrides?.required ?? {},
      recommended: overrides?.recommended ?? {},
    },
  };
}

beforeEach(() => {
  savedSkillRoots = process.env.SERVO_SKILL_ROOTS;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
});

afterEach(() => {
  if (savedSkillRoots === undefined) {
    delete process.env.SERVO_SKILL_ROOTS;
  } else {
    process.env.SERVO_SKILL_ROOTS = savedSkillRoots;
  }
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("skills resolver", () => {
  test("resolves bare and namespaced global skills including nested plugin categories and ignores excluded directories", () => {
    const r1 = makeTempDir("servo-skills-r1-");
    const r2 = makeTempDir("servo-skills-r2-");
    const repo = makeTempDir("servo-repo-");
    process.env.SERVO_SKILL_ROOTS = `${r1}:${r2}`;

    expect(trustedSkillRoots()).toEqual([r1, r2]);

    const impeccablePath = writeSkill(join(r1, "impeccable", "SKILL.md"), "# impeccable\n");
    const grillingPath = writeSkill(
      join(
        r2,
        "claude-plugins-official",
        "mattpocock-skills",
        "1.3.1",
        "skills",
        "productivity",
        "grilling",
        "SKILL.md",
      ),
      "# grilling\n",
    );
    writeSkill(
      join(
        r2,
        "claude-plugins-official",
        "superpowers",
        "7.0.0",
        "skills",
        "test-driven-development",
        "SKILL.md",
      ),
      "# tdd 7.0.0\n",
    );
    const tddLatestPath = writeSkill(
      join(
        r2,
        "claude-plugins-official",
        "superpowers",
        "7.0.2",
        "skills",
        "test-driven-development",
        "SKILL.md",
      ),
      "# tdd 7.0.2\n",
    );

    // Decoys in excluded directories must never be selected.
    writeSkill(join(r1, ".trash", "decoy-skill", "SKILL.md"), "# trash\n");
    writeSkill(join(r1, ".openclaw", "decoy-skill", "SKILL.md"), "# openclaw\n");
    writeSkill(join(r1, "benchmarks", "decoy-skill", "SKILL.md"), "# benchmarks\n");
    // Stray bare skill outside a `skills/` subtree must not match nested plugin scanning.
    writeSkill(join(r2, "some-plugin", "fixtures", "stray-fixture", "SKILL.md"), "# stray\n");
    writeSkill(
      join(
        r2,
        ".trash",
        "claude-plugins-official",
        "superpowers",
        "9.9.9",
        "skills",
        "test-driven-development",
        "SKILL.md",
      ),
      "# trash tdd\n",
    );
    writeSkill(
      join(
        r2,
        ".openclaw",
        "claude-plugins-official",
        "superpowers",
        "9.9.9",
        "skills",
        "test-driven-development",
        "SKILL.md",
      ),
      "# openclaw tdd\n",
    );
    writeSkill(
      join(
        r2,
        "benchmarks",
        "claude-plugins-official",
        "superpowers",
        "9.9.9",
        "skills",
        "test-driven-development",
        "SKILL.md",
      ),
      "# benchmarks tdd\n",
    );

    const cfg = makeConfig(repo, {
      required: {
        phase_grill: ["mattpocock:grilling"],
        implementer: ["superpowers:test-driven-development"],
        implementer_ui: ["impeccable"],
      },
      recommended: {
        planner: ["decoy-skill", "stray-fixture"],
      },
    });

    const phaseRes = resolveSkillsForRole(repo, cfg, "phase");
    expect(phaseRes.required).toHaveLength(1);
    expect(phaseRes.required[0]?.path).toContain(grillingPath.replace(/^\/private/, ""));
    expect(phaseRes.required[0]?.source).toBe("global");
    expect(phaseRes.required[0]?.uiTriggered).toBe(false);

    const implRes = resolveSkillsForRole(repo, cfg, "implementer", { isUi: true });
    const tdd = implRes.required.find((s) => s.name === "superpowers:test-driven-development");
    const imp = implRes.required.find((s) => s.name === "impeccable");
    expect(tdd?.path.replace(/^\/private/, "")).toBe(tddLatestPath.replace(/^\/private/, ""));
    expect(imp?.path.replace(/^\/private/, "")).toBe(impeccablePath.replace(/^\/private/, ""));
    expect(imp?.uiTriggered).toBe(true);

    const plannerRes = resolveSkillsForRole(repo, cfg, "planner");
    expect(plannerRes.recommended).toEqual([]);
    expect(plannerRes.missingRecommended.map((m) => m.name)).toEqual([
      "decoy-skill",
      "stray-fixture",
    ]);
  });

  test("honors installed_plugins.json active version over higher stale cache versions", () => {
    const cacheRoot = makeTempDir("servo-plugin-cache-");
    const registryDir = makeTempDir("servo-plugin-reg-");
    const v700Dir = join(cacheRoot, "claude-plugins-official", "superpowers", "7.0.0");
    const v702Dir = join(cacheRoot, "claude-plugins-official", "superpowers", "7.0.2");

    const tdd700 = writeSkill(
      join(v700Dir, "skills", "test-driven-development", "SKILL.md"),
      "# tdd 7.0.0\n",
    );
    writeSkill(join(v702Dir, "skills", "test-driven-development", "SKILL.md"), "# tdd 7.0.2\n");

    const registryFile = join(registryDir, "installed_plugins.json");
    const unrelatedOutsideDir = makeTempDir("servo-unrelated-plugin-");
    writeSkill(join(unrelatedOutsideDir, "skills", "other-skill", "SKILL.md"), "# outside\n");
    writeFileSync(
      registryFile,
      JSON.stringify({
        version: 2,
        plugins: {
          "unrelated@marketplace": [
            {
              scope: "project",
              installPath: unrelatedOutsideDir,
              version: "1.0.0",
            },
          ],
          "superpowers@claude-plugins-official": [
            {
              scope: "user",
              installPath: v700Dir,
              version: "7.0.0",
            },
          ],
        },
      }),
      "utf8",
    );

    const registry = readInstalledPluginPaths(registryFile);
    expect(registry.get("superpowers")).toEqual([v700Dir]);

    const resolved = resolveGlobalSkill("superpowers:test-driven-development", {
      roots: [cacheRoot],
      installedPluginsPath: registryFile,
    });
    expect(resolved).not.toBeNull();
    expect(resolved?.path.replace(/^\/private/, "")).toBe(tdd700.replace(/^\/private/, ""));

    // Bare lookup must skip unrelated out-of-root registry entries instead of throwing.
    const resolvedBare = resolveGlobalSkill("test-driven-development", {
      roots: [cacheRoot],
      installedPluginsPath: registryFile,
    });
    expect(resolvedBare).not.toBeNull();
    expect(resolvedBare?.path.replace(/^\/private/, "")).toBe(tdd700.replace(/^\/private/, ""));
  });

  test("allows trusted-to-trusted symlinks and refuses symlink escapes outside trusted roots", () => {
    const r1 = makeTempDir("servo-skills-r1-");
    const r2 = makeTempDir("servo-skills-r2-");
    const worktree = makeTempDir("servo-untrusted-wt-");
    const repo = makeTempDir("servo-repo-");
    process.env.SERVO_SKILL_ROOTS = `${r1}:${r2}`;

    const realImpeccableDir = join(r1, "impeccable");
    const realImpeccableFile = writeSkill(join(realImpeccableDir, "SKILL.md"), "# real\n");
    symlinkSync(realImpeccableDir, join(r2, "impeccable-link"));

    const evilDir = join(worktree, "evil-skill");
    writeSkill(join(evilDir, "SKILL.md"), "# evil\n");
    symlinkSync(evilDir, join(r1, "evil-skill"));

    const cfgAllowed = makeConfig(repo, {
      required: {
        implementer: ["impeccable-link"],
      },
    });
    const allowedRes = resolveSkillsForRole(repo, cfgAllowed, "implementer");
    expect(allowedRes.required[0]?.path.replace(/^\/private/, "")).toBe(
      realImpeccableFile.replace(/^\/private/, ""),
    );

    const cfgEvil = makeConfig(repo, {
      required: {
        implementer: ["evil-skill"],
      },
    });
    expect(() => resolveSkillsForRole(repo, cfgEvil, "implementer")).toThrow(
      /evil-skill.*outside trusted|symlink.*trusted/i,
    );

    // Symlinked SKILL.md leaf inside a regular trusted skill directory must also be refused.
    const evilLeafDir = join(r1, "evil-leaf");
    mkdirSync(evilLeafDir, { recursive: true });
    symlinkSync(join(evilDir, "SKILL.md"), join(evilLeafDir, "SKILL.md"));
    const cfgEvilLeaf = makeConfig(repo, {
      required: {
        implementer: ["evil-leaf"],
      },
    });
    expect(() => resolveSkillsForRole(repo, cfgEvilLeaf, "implementer")).toThrow(
      /evil-leaf.*outside trusted|symlink.*trusted/i,
    );
  });

  test("resolves repo:<name> skills from run.base even when mutated on feature branch, reads HEAD only when declared in allowedRuleFiles, and refuses symlinked repo skills", () => {
    const repo = makeTempDir("servo-repo-skill-");
    const skillRoot = makeTempDir("servo-empty-roots-");
    const materializeDir = join(makeTempDir("servo-mat-"), "skills");
    process.env.SERVO_SKILL_ROOTS = skillRoot;

    initGitRepo(repo, "main");
    const baseSkillPath = join(repo, ".servo", "skills", "custom-audit", "SKILL.md");
    writeSkill(baseSkillPath, "# base audit v1\n");
    git(repo, "add", ".servo/skills/custom-audit/SKILL.md");
    git(repo, "commit", "-m", "add base repo skill");
    const baseRev = head(repo);

    git(repo, "checkout", "-b", "feat/mutate-skill");
    writeSkill(baseSkillPath, "# mutated branch audit v2\n");
    git(repo, "add", ".servo/skills/custom-audit/SKILL.md");
    git(repo, "commit", "-m", "mutate skill on branch");

    const cfg = makeConfig(repo, {
      required: {
        implementer: ["repo:custom-audit"],
      },
    });

    // Without allowedRuleFiles: must read baseRev and materialize immutable snapshot.
    const pinnedRes = resolveSkillsForRole(repo, cfg, "implementer", {
      repo: { baseRev, materializeDir },
    });
    expect(pinnedRes.required).toHaveLength(1);
    expect(pinnedRes.required[0]?.source).toBe("repo");
    expect(pinnedRes.required[0]?.repoPath).toBe(".servo/skills/custom-audit/SKILL.md");
    expect(pinnedRes.required[0]?.path).toBe(join(materializeDir, "custom-audit.md"));
    expect(readFileSync(pinnedRes.required[0]?.path ?? "", "utf8")).toContain("# base audit v1");
    expect(readFileSync(pinnedRes.required[0]?.path ?? "", "utf8")).not.toContain("v2");

    // With allowedRuleFiles declaration: reads committed HEAD content instead.
    const headRes = resolveSkillsForRole(repo, cfg, "implementer", {
      repo: {
        baseRev,
        allowedRuleFiles: [".servo/skills/custom-audit/SKILL.md"],
        materializeDir,
      },
    });
    expect(readFileSync(headRes.required[0]?.path ?? "", "utf8")).toContain(
      "# mutated branch audit v2",
    );

    // Lazy materializeDir: not created when reading matching origin/main or checkout file.
    const unusedMatDir = join(makeTempDir("servo-unused-mat-"), "lazy-skills");
    git(repo, "checkout", "main");
    const checkoutRes = resolveSkillsForRole(repo, cfg, "implementer", {
      repo: { materializeDir: unusedMatDir, useCheckoutFallback: true },
    });
    expect(checkoutRes.required[0]?.path).toBe(baseSkillPath);
    expect(existsSync(unusedMatDir)).toBe(false);

    // Symlinked repo skill committed in git (mode 120000) is refused.
    git(repo, "checkout", "-b", "feat/symlink-skill", baseRev);
    const outside = makeTempDir("servo-outside-repo-skill-");
    const outsideSkill = writeSkill(join(outside, "SKILL.md"), "# evil repo skill\n");
    mkdirSync(join(repo, ".servo", "skills", "link-skill"), { recursive: true });
    symlinkSync(outsideSkill, join(repo, ".servo", "skills", "link-skill", "SKILL.md"));
    git(repo, "add", ".servo/skills/link-skill/SKILL.md");
    git(repo, "commit", "-m", "add symlinked repo skill");
    const symRev = head(repo);

    expect(() =>
      readTrustedRepoFile(repo, ".servo/skills/link-skill/SKILL.md", {
        baseRev: symRev,
        defaultBranch: "main",
      }),
    ).toThrow(/symlink/i);

    const cfgSym = makeConfig(repo, {
      required: {
        implementer: ["repo:link-skill"],
      },
    });
    expect(() =>
      resolveSkillsForRole(repo, cfgSym, "implementer", {
        repo: { baseRev: symRev, materializeDir },
      }),
    ).toThrow(/symlink/i);

    // Symlinked parent directory committed in git (mode 120000) is refused.
    git(repo, "checkout", "-b", "feat/symlink-parent", baseRev);
    const parentTarget = makeTempDir("servo-parent-target-");
    writeSkill(join(parentTarget, "SKILL.md"), "# symlink parent target\n");
    symlinkSync(parentTarget, join(repo, ".servo", "skills", "parent-link-skill"));
    git(repo, "add", ".servo/skills/parent-link-skill");
    git(repo, "commit", "-m", "add symlinked repo skill parent dir");
    const symParentRev = head(repo);
    expect(() =>
      readTrustedRepoFile(repo, ".servo/skills/parent-link-skill/SKILL.md", {
        baseRev: symParentRev,
        defaultBranch: "main",
      }),
    ).toThrow(/symlink/i);

    // Symlinked parent directory in checkout fallback is refused.
    expect(() =>
      readTrustedRepoFile(repo, ".servo/skills/parent-link-skill/SKILL.md", {
        defaultBranch: "main",
        allowCheckoutFallback: true,
      }),
    ).toThrow(/symlink/i);

    // Origin/<defaultBranch> pinning without baseRev: mutated checkout does not win,
    // materializeDir is created lazily only when checkout differs or has symlinked ancestor.
    const originBare = makeTempDir("servo-origin-skills-");
    git(originBare, "init", "--bare", "-b", "main");
    git(repo, "checkout", "main");
    git(repo, "remote", "add", "origin", originBare);
    git(repo, "push", "-u", "origin", "main");

    const originLazyDir = join(makeTempDir("servo-origin-mat-"), "lazy");
    const matchingOriginRes = resolveSkillsForRole(repo, cfg, "implementer", {
      repo: { materializeDir: originLazyDir },
    });
    expect(matchingOriginRes.required[0]?.path).toBe(baseSkillPath);
    expect(existsSync(originLazyDir)).toBe(false);

    // Mutate local checkout without pushing: origin/main content must win and materialize.
    writeSkill(baseSkillPath, "# local uncommitted mutation\n");
    const originFile = readTrustedRepoFile(repo, ".servo/skills/custom-audit/SKILL.md", {
      defaultBranch: "main",
    });
    expect(originFile?.content).toContain("# base audit v1");
    expect(originFile?.content).not.toContain("local uncommitted mutation");

    const mutatedOriginRes = resolveSkillsForRole(repo, cfg, "implementer", {
      repo: { materializeDir: originLazyDir },
    });
    expect(mutatedOriginRes.required[0]?.path).toBe(join(originLazyDir, "custom-audit.md"));
    expect(readFileSync(mutatedOriginRes.required[0]?.path ?? "", "utf8")).toContain(
      "# base audit v1",
    );

    // Replace local checkout parent dir with a symlink pointing to identical content:
    // matchesLocalCheckoutFile must reject symlinked ancestor and materialize verified origin blob.
    const symlinkCheckoutMatDir = join(makeTempDir("servo-sym-mat-"), "materialized");
    const identicalOutside = makeTempDir("servo-identical-outside-");
    writeSkill(join(identicalOutside, "SKILL.md"), "# base audit v1\n");
    rmSync(join(repo, ".servo", "skills", "custom-audit"), { recursive: true, force: true });
    symlinkSync(identicalOutside, join(repo, ".servo", "skills", "custom-audit"));

    const symCheckoutRes = resolveSkillsForRole(repo, cfg, "implementer", {
      repo: { materializeDir: symlinkCheckoutMatDir },
    });
    expect(symCheckoutRes.required[0]?.path).toBe(join(symlinkCheckoutMatDir, "custom-audit.md"));
    expect(readFileSync(symCheckoutRes.required[0]?.path ?? "", "utf8")).toContain(
      "# base audit v1",
    );

    // Invalid repo: slug and traversal paths are refused.
    expect(() =>
      readTrustedRepoFile(repo, "../escape/SKILL.md", {
        baseRev,
        defaultBranch: "main",
      }),
    ).toThrow(/\.\.|relative/i);

    const cfgBadSlug = makeConfig(repo, {
      required: {
        implementer: ["repo:Bad_Slug"],
      },
    });
    expect(() => resolveSkillsForRole(repo, cfgBadSlug, "implementer")).toThrow(/repo:/i);
  });

  test("matches ui_globs with Bun.Glob, promotes required over recommended without duplicates, and fails fast on missing required skills", () => {
    const r1 = makeTempDir("servo-skills-r1-");
    const repo = makeTempDir("servo-repo-");
    process.env.SERVO_SKILL_ROOTS = r1;

    expect(matchesUiGlobs(["src/App.svelte"], ["**/*.svelte"])).toBe(true);
    expect(matchesUiGlobs(["src/core/run.ts"], ["**/*.svelte"])).toBe(false);
    expect(matchesUiGlobs([], ["**/*.svelte"])).toBe(false);

    writeSkill(join(r1, "tdd", "SKILL.md"), "# tdd\n");
    writeSkill(join(r1, "impeccable", "SKILL.md"), "# impeccable\n");
    writeSkill(join(r1, "break-ui", "SKILL.md"), "# break-ui\n");
    writeSkill(join(r1, "review-ui-extra", "SKILL.md"), "# review-ui-extra\n");

    const cfg = makeConfig(repo, {
      required: {
        implementer: ["tdd"],
        implementer_ui: ["impeccable"],
        reviewer_usability_ui: ["break-ui"],
      },
      recommended: {
        implementer: ["tdd", "impeccable"],
        reviewer_ui: ["review-ui-extra"],
      },
    });

    const implUi = resolveSkillsForRole(repo, cfg, "implementer", { isUi: true });
    expect(implUi.isUi).toBe(true);
    expect(implUi.required.map((s) => s.name)).toEqual(["tdd", "impeccable"]);
    expect(implUi.required.find((s) => s.name === "tdd")?.uiTriggered).toBe(false);
    expect(implUi.required.find((s) => s.name === "impeccable")?.uiTriggered).toBe(true);
    // Required wins over recommended without duplicates.
    expect(implUi.recommended).toEqual([]);

    const revUi = resolveSkillsForRole(repo, cfg, "reviewer:usability", { isUi: true });
    expect(revUi.required.map((s) => s.name)).toEqual(["break-ui"]);
    expect(revUi.required[0]?.uiTriggered).toBe(true);
    expect(revUi.recommended.map((s) => s.name)).toEqual(["review-ui-extra"]);
    expect(revUi.recommended[0]?.uiTriggered).toBe(true);

    // Missing required skill fails fast when strictRequired: true, naming skill and searched roots.
    const cfgMissing = makeConfig(repo, {
      required: {
        implementer: ["missing-critical-skill"],
      },
    });
    expect(() =>
      resolveSkillsForRole(repo, cfgMissing, "implementer", { strictRequired: true }),
    ).toThrow(
      new RegExp(`missing-critical-skill[\\s\\S]*${r1.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
  });

  test("checkAllSkills reports ok:true when all required skills resolve and ok:false with missingRequired details when one is absent", () => {
    const r1 = makeTempDir("servo-skills-r1-");
    const repo = makeTempDir("servo-repo-");
    process.env.SERVO_SKILL_ROOTS = r1;

    writeSkill(join(r1, "tdd", "SKILL.md"), "# tdd\n");
    writeSkill(join(r1, "ponytail", "SKILL.md"), "# ponytail\n");

    const cfgOk = makeConfig(repo, {
      required: {
        implementer: ["tdd"],
      },
      recommended: {
        implementer: ["ponytail", "optional-missing"],
      },
    });

    const okReport = checkAllSkills(repo, cfgOk);
    expect(okReport.ok).toBe(true);
    expect(okReport.required.map((s) => s.name)).toEqual(["tdd"]);
    expect(okReport.recommended.map((s) => s.name)).toEqual(["ponytail"]);
    expect(okReport.missingRequired).toEqual([]);
    expect(okReport.missingRecommended.map((m) => m.name)).toEqual(["optional-missing"]);

    const cfgFail = makeConfig(repo, {
      required: {
        implementer: ["tdd"],
        planner: ["absent-required"],
      },
    });

    const failReport = checkAllSkills(repo, cfgFail);
    expect(failReport.ok).toBe(false);
    expect(failReport.missingRequired).toHaveLength(1);
    expect(failReport.missingRequired[0]?.name).toBe("absent-required");
    expect(failReport.missingRequired[0]?.source).toBe("global");
    expect(failReport.missingRequired[0]?.reason).toContain(r1);
  });
});

function writeRelFile(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function commitRepoFile(root: string, relPath: string, content: string, message: string): string {
  writeRelFile(root, relPath, content);
  git(root, "add", relPath);
  git(root, "commit", "-m", message);
  return head(root);
}

function createRepoWithOrigin(configToml?: string): { root: string; origin: string } {
  const origin = makeTempDir("servo-l2-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-l2-repo-");
  initGitRepo(root, "main");
  git(root, "remote", "add", "origin", origin);
  commitRepoFile(root, "README.md", "# Demo\n", "initial commit");
  if (configToml !== undefined) {
    commitRepoFile(root, ".servo/config.toml", configToml, "add servo config");
  }
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
}

function makeTwoTaskPlan(task1Done = false, task2Done = false): string {
  return [
    "# Demo Plan",
    "",
    "### Task 1: Backend logic",
    "",
    `- [${task1Done ? "x" : " "}] Implement backend handler`,
    "",
    "### Task 2: UI button",
    "",
    `- [${task2Done ? "x" : " "}] Implement Svelte button`,
    "",
  ].join("\n");
}

function startFastDelivery(
  root: string,
  planContent: string,
  planPath = "docs/plans/demo.md",
): string {
  git(root, "checkout", "-b", "feat/demo");
  const startHead = commitRepoFile(root, planPath, planContent, "add delivery plan");
  const planBlob = git(root, "rev-parse", `HEAD:${planPath}`).trim();
  recordApproval({
    root,
    artifactPath: planPath,
    mode: "fast",
    autoMerge: true,
    reviewPlan: false,
    allowedRuleFiles: [],
    source: "tty",
    isTty: true,
    expectedBlob: planBlob,
  });
  start(root, planPath);
  return startHead;
}

function makePr(headSha: string, overrides?: Partial<PullRequest>): PullRequest {
  return {
    number: 42,
    url: "https://github.com/example/demo/pull/42",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    baseRefName: "main",
    headRefOid: headSha,
    mergeable: "MERGEABLE",
    ...overrides,
  };
}

function buildCoverage(
  roles: readonly string[],
  headSha: string,
  overrides?: Partial<Record<string, Partial<Review["coverage"][number]>>>,
): Review["coverage"] {
  return roles.map((role) => ({
    role,
    head: headSha,
    status: "reviewed",
    evidence: `Checked ${role} diff at ${headSha.slice(0, 7)}`,
    ...overrides?.[role],
  }));
}

describe("Layer 2 structured skill evidence gates", () => {
  test("parseSkillTrailers extracts case-insensitive Skill-Applied lines and keeps latest entry per skill across commits", () => {
    const messages = [
      "feat: first step\n\nSkill-Applied: superpowers:test-driven-development | applied | wrote failing unit test first\nskill-applied: impeccable | applied | first button layout pass",
      "chore: refine ui\n\nSKILL-APPLIED:  impeccable  |  applied  |  tuned contrast and focus ring on Button.svelte",
      "chore: invalid status check\n\nSkill-Applied: custom:audit | skipped | attempted audit without valid status",
    ].join("\0");

    const parsed = parseSkillTrailers(messages);
    expect(parsed).toEqual([
      {
        name: "superpowers:test-driven-development",
        status: "applied",
        evidence: "wrote failing unit test first",
      },
      {
        name: "impeccable",
        status: "applied",
        evidence: "tuned contrast and focus ring on Button.svelte",
      },
      {
        name: "custom:audit",
        status: "skipped" as SkillEvidenceEntry["status"],
        evidence: "attempted audit without valid status",
      },
    ]);
  });

  test("parseSkillTrailers keeps an applied claim over a later not_applicable, unless the gate would refuse its evidence", () => {
    const parse = (...claims: string[]) =>
      parseSkillTrailers(claims.map((claim) => `Skill-Applied: tdd | ${claim}`).join("\0"))[0];
    const applied = "applied | wrote the failing test first";
    const skipped = "not_applicable | this commit only wraps a line";
    expect(parse(applied, skipped)?.status).toBe("applied");
    expect(parse(skipped, applied)?.status).toBe("applied");
    // A worker can't amend, so a later commit has to be able to correct a refused claim.
    expect(parse("applied | done", skipped)?.status).toBe("not_applicable");
    expect(parse("applied | too short", skipped)?.status).toBe("not_applicable");
    // A claim of a later commit that is still wrong doesn't go unnoticed.
    expect(parse(applied, "applied | done")?.evidence).toBe("done");
  });

  test("validateSkillEvidence accepts concrete applied evidence and refuses missing skills, placeholder text, and unjustified not_applicable on UI diffs", () => {
    const tdd: ResolvedSkill = {
      name: "superpowers:test-driven-development",
      path: "/skills/superpowers/test-driven-development/SKILL.md",
      source: "global",
      uiTriggered: false,
    };
    const impeccable: ResolvedSkill = {
      name: "impeccable",
      path: "/skills/impeccable/SKILL.md",
      source: "global",
      uiTriggered: true,
    };

    const valid = validateSkillEvidence(
      [tdd, impeccable],
      [
        {
          name: tdd.name,
          status: "applied",
          evidence: "RED bun test failed on missing export, GREEN passed",
        },
        {
          name: impeccable.name,
          status: "not_applicable",
          evidence: "Only renamed CSS token export with zero rendered UI change",
        },
      ],
      "Task 1",
    );
    expect(valid).toHaveLength(2);
    expect(valid[0]?.name).toBe(tdd.name);
    expect(valid[1]?.status).toBe("not_applicable");

    // Missing skill.
    expect(() => validateSkillEvidence([impeccable], [], "Task 1")).toThrow(
      new RegExp(`impeccable[\\s\\S]*${impeccable.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );

    // Placeholders.
    for (const placeholder of ["done", "n/a", "applied", "ok", "not applicable"]) {
      expect(() =>
        validateSkillEvidence(
          [impeccable],
          [{ name: impeccable.name, status: "applied", evidence: placeholder }],
          "Task 1",
        ),
      ).toThrow(
        new RegExp(`impeccable[\\s\\S]*${impeccable.path.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
      );
    }

    // Short evidence (< 12 non-whitespace chars).
    expect(() =>
      validateSkillEvidence(
        [tdd],
        [{ name: tdd.name, status: "applied", evidence: "a b c d e f" }],
        "Task 1",
      ),
    ).toThrow(new RegExp(`superpowers:test-driven-development[\\s\\S]*${tdd.path}`));

    // Unjustified not_applicable on uiTriggered skill (< 20 non-whitespace chars).
    expect(() =>
      validateSkillEvidence(
        [impeccable],
        [{ name: impeccable.name, status: "not_applicable", evidence: "no ui change here" }],
        "Task 1",
      ),
    ).toThrow(new RegExp(`impeccable[\\s\\S]*${impeccable.path}`));

    // Invalid status on a required skill.
    expect(() =>
      validateSkillEvidence(
        [impeccable],
        [
          {
            name: impeccable.name,
            status: "skipped" as SkillEvidenceEntry["status"],
            evidence: "skipped because this commit was a minor tweak",
          },
        ],
        "Task 1",
      ),
    ).toThrow(new RegExp(`impeccable[\\s\\S]*${impeccable.path}`));
  });

  test("servo task enforces required implementer and conditional implementer_ui commit trailers while allowing zero-config repos with no trailers", () => {
    const r1 = makeTempDir("servo-l2-skills-");
    process.env.SERVO_SKILL_ROOTS = r1;
    const tddPath = writeSkill(
      join(r1, "superpowers", "skills", "test-driven-development", "SKILL.md"),
      "# tdd\n",
    );
    const impPath = writeSkill(join(r1, "impeccable", "SKILL.md"), "# impeccable\n");

    // Zero-config repo: no trailers required.
    const zero = createRepoWithOrigin();
    startFastDelivery(zero.root, makeTwoTaskPlan(false, false));
    commitRepoFile(zero.root, "src/api.ts", "export const ok = true;\n", "add backend handler");
    commitRepoFile(zero.root, "docs/plans/demo.md", makeTwoTaskPlan(true, false), "tick task 1");
    expect(task(zero.root, 1).head).toBe(head(zero.root));

    // Configured repo with implementer + conditional implementer_ui skills.
    const cfgToml = [
      "[skills.required]",
      'implementer = ["superpowers:test-driven-development"]',
      'implementer_ui = ["impeccable"]',
      "",
    ].join("\n");
    const repo = createRepoWithOrigin(cfgToml);
    startFastDelivery(repo.root, makeTwoTaskPlan(false, false));

    // Task 1: backend-only commit with only TDD trailer succeeds (no impeccable required).
    commitRepoFile(
      repo.root,
      "src/api.ts",
      "export const handler = () => 'ok';\n",
      "feat: add backend handler\n\nSkill-Applied: superpowers:test-driven-development | applied | verified failing unit test then green handler",
    );
    commitRepoFile(repo.root, "docs/plans/demo.md", makeTwoTaskPlan(true, false), "tick task 1");
    expect(task(repo.root, 1).head).toBe(head(repo.root));

    // Task 2: UI commit missing impeccable trailer fails naming impeccable and SKILL.md path.
    const uiBase = head(repo.root);
    commitRepoFile(
      repo.root,
      "web/Button.svelte",
      "<button>Save</button>\n",
      "feat: add button\n\nSkill-Applied: superpowers:test-driven-development | applied | verified failing render test then green button",
    );
    commitRepoFile(repo.root, "docs/plans/demo.md", makeTwoTaskPlan(true, true), "tick task 2");
    expect(() => task(repo.root, 2)).toThrow(
      new RegExp(
        `impeccable[\\s\\S]*${impPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    // Task 2: placeholder evidence fails.
    git(repo.root, "reset", "--hard", uiBase);
    commitRepoFile(
      repo.root,
      "web/Button.svelte",
      "<button>Save</button>\n",
      "feat: add button\n\nSkill-Applied: superpowers:test-driven-development | applied | verified failing render test then green button\nSkill-Applied: impeccable | applied | done",
    );
    commitRepoFile(repo.root, "docs/plans/demo.md", makeTwoTaskPlan(true, true), "tick task 2");
    expect(() => task(repo.root, 2)).toThrow(
      new RegExp(
        `impeccable[\\s\\S]*${impPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    // Task 2: concrete TDD + impeccable trailers succeed (and TDD path is referenced when missing).
    git(repo.root, "reset", "--hard", uiBase);
    commitRepoFile(
      repo.root,
      "web/Button.svelte",
      "<button>Save</button>\n",
      "feat: add button without tdd",
    );
    commitRepoFile(repo.root, "docs/plans/demo.md", makeTwoTaskPlan(true, true), "tick task 2");
    expect(() => task(repo.root, 2)).toThrow(
      new RegExp(
        `superpowers:test-driven-development[\\s\\S]*${tddPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    git(repo.root, "reset", "--hard", uiBase);
    commitRepoFile(
      repo.root,
      "web/Button.svelte",
      '<button class="primary">Save</button>\n',
      "feat: add button\n\nSkill-Applied: superpowers:test-driven-development | applied | ran red then green button component tests\nSkill-Applied: impeccable | applied | applied focus ring, padding scale, and contrast checks",
    );
    commitRepoFile(repo.root, "docs/plans/demo.md", makeTwoTaskPlan(true, true), "tick task 2");
    expect(task(repo.root, 2).head).toBe(head(repo.root));
  });

  test("servo fix enforces required fixer and conditional implementer_ui commit trailers on fix commits", () => {
    const r1 = makeTempDir("servo-l2-fix-skills-");
    process.env.SERVO_SKILL_ROOTS = r1;
    const debugPath = writeSkill(
      join(r1, "superpowers", "skills", "systematic-debugging", "SKILL.md"),
      "# debugging\n",
    );
    const impPath = writeSkill(join(r1, "impeccable", "SKILL.md"), "# impeccable\n");

    const cfgToml = [
      "[skills.required]",
      'fixer = ["superpowers:systematic-debugging"]',
      'implementer_ui = ["impeccable"]',
      "",
    ].join("\n");
    const repo = createRepoWithOrigin(cfgToml);
    const singleTaskPlan = (done: boolean) =>
      `# Demo\n\n### Task 1: Ship it\n\n- [${done ? "x" : " "}] Done\n`;
    startFastDelivery(repo.root, singleTaskPlan(false));
    commitRepoFile(repo.root, "src/api.ts", "export const v = 1;\n", "initial impl");
    commitRepoFile(repo.root, "docs/plans/demo.md", singleTaskPlan(true), "tick task 1");
    task(repo.root, 1);
    const baseHead = head(repo.root);

    // Fix without fixer trailer fails naming skill and SKILL.md path.
    commitRepoFile(repo.root, "src/api.ts", "export const v = 2;\n", "fix: bump value");
    expect(() => fix(repo.root)).toThrow(
      new RegExp(
        `superpowers:systematic-debugging[\\s\\S]*${debugPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    // UI fix missing impeccable trailer fails.
    git(repo.root, "reset", "--hard", baseHead);
    commitRepoFile(
      repo.root,
      "web/Button.svelte",
      "<button>Fixed</button>\n",
      "fix: update button\n\nSkill-Applied: superpowers:systematic-debugging | applied | traced stale prop root cause and reproduced locally",
    );
    expect(() => fix(repo.root)).toThrow(
      new RegExp(
        `impeccable[\\s\\S]*${impPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    // UI fix with concrete fixer + impeccable trailers succeeds.
    git(repo.root, "reset", "--hard", baseHead);
    commitRepoFile(
      repo.root,
      "web/Button.svelte",
      '<button class="fixed">Fixed</button>\n',
      "fix: update button\n\nSkill-Applied: superpowers:systematic-debugging | applied | traced stale prop root cause and reproduced locally\nSkill-Applied: impeccable | applied | verified spacing, alignment, and focus visibility on Button",
    );
    expect(fix(repo.root).head).toBe(head(repo.root));
  });

  test("servo review enforces and persists skills_applied per reviewer role and diff scope", () => {
    const r1 = makeTempDir("servo-l2-rev-skills-");
    process.env.SERVO_SKILL_ROOTS = r1;
    const tddPath = writeSkill(
      join(r1, "superpowers", "skills", "test-driven-development", "SKILL.md"),
      "# tdd\n",
    );
    const impPath = writeSkill(join(r1, "impeccable", "SKILL.md"), "# impeccable\n");

    const singleTaskPlan = (done: boolean) =>
      `# Demo\n\n### Task 1: Ship\n\n- [${done ? "x" : " "}] Done\n`;

    // Zero-config repo: review succeeds without skills_applied.
    const zero = createRepoWithOrigin();
    startFastDelivery(zero.root, singleTaskPlan(false));
    commitRepoFile(zero.root, "src/api.ts", "export const z = 1;\n", "impl");
    commitRepoFile(zero.root, "docs/plans/demo.md", singleTaskPlan(true), "tick");
    task(zero.root, 1);
    const zeroHead = head(zero.root);
    const zeroBase = git(zero.root, "merge-base", "origin/main", zeroHead).trim();
    const zeroRoles = ["correctness", "requirements", "security", "testing"];
    const zeroRes = review(
      zero.root,
      {
        head: zeroHead,
        mergeBase: zeroBase,
        coverage: buildCoverage(zeroRoles, zeroHead),
        findings: [],
      },
      makePr(zeroHead),
    );
    expect(zeroRes.blockers).toEqual([]);
    expect(load(zero.root)?.review?.coverage[0]?.skills_applied).toBeUndefined();

    // Configured repo with reviewer_testing + reviewer_usability_ui.
    const cfgToml = [
      "[reviewers]",
      'extra = ["usability"]',
      "",
      "[skills.required]",
      'reviewer_testing = ["superpowers:test-driven-development"]',
      'reviewer_usability_ui = ["impeccable"]',
      "",
    ].join("\n");
    const repo = createRepoWithOrigin(cfgToml);
    const cfg = loadConfig(repo.root);
    startFastDelivery(repo.root, singleTaskPlan(false));
    commitRepoFile(repo.root, "web/Button.svelte", "<button>Hi</button>\n", "ui impl");
    commitRepoFile(repo.root, "docs/plans/demo.md", singleTaskPlan(true), "tick");
    task(repo.root, 1);
    const uiHead = head(repo.root);
    const mergeBase = git(repo.root, "merge-base", "origin/main", uiHead).trim();
    const activeRun = load(repo.root)!;

    // Verify exported requiredRoles and reviewScopeBase helpers.
    const needed = requiredRoles(activeRun, cfg, new Set());
    expect(needed).toEqual(["correctness", "requirements", "security", "testing", "usability"]);
    expect(reviewScopeBase(repo.root, activeRun, cfg, "testing")).toEqual({
      scope: "full",
      base: mergeBase,
      since: null,
    });

    // Missing skills_applied fails naming role/skill and SKILL.md path.
    expect(() =>
      review(
        repo.root,
        {
          head: uiHead,
          mergeBase,
          coverage: buildCoverage(needed, uiHead),
          findings: [],
        },
        makePr(uiHead),
      ),
    ).toThrow(
      new RegExp(
        `superpowers:test-driven-development[\\s\\S]*${tddPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    const testingSkillEntry: SkillEvidenceEntry = {
      name: "superpowers:test-driven-development",
      status: "applied",
      evidence: "Checked test assertions match Button click behavior",
    };
    const usabilitySkillEntry: SkillEvidenceEntry = {
      name: "impeccable",
      status: "applied",
      evidence: "Audited contrast, focus state, and button hit target size",
    };

    // "no applicable change" on usability when diff touches web/Button.svelte fails.
    expect(() =>
      review(
        repo.root,
        {
          head: uiHead,
          mergeBase,
          coverage: buildCoverage(needed, uiHead, {
            testing: { skills_applied: [testingSkillEntry] },
            usability: { status: "no applicable change" },
          }),
          findings: [],
        },
        makePr(uiHead),
      ),
    ).toThrow(
      new RegExp(
        `impeccable[\\s\\S]*${impPath.replace(/^\/private/, "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
      ),
    );

    // Valid skills_applied succeeds and is persisted on load(root)!.review!.coverage.
    const uiReviewRes = review(
      repo.root,
      {
        head: uiHead,
        mergeBase,
        coverage: buildCoverage(needed, uiHead, {
          testing: { skills_applied: [testingSkillEntry] },
          usability: { skills_applied: [usabilitySkillEntry] },
        }),
        findings: [],
      },
      makePr(uiHead),
    );
    expect(uiReviewRes.blockers).toEqual([]);
    const persisted = load(repo.root)?.review?.coverage;
    expect(persisted?.find((c) => c.role === "testing")?.skills_applied).toEqual([
      testingSkillEntry,
    ]);
    expect(persisted?.find((c) => c.role === "usability")?.skills_applied).toEqual([
      usabilitySkillEntry,
    ]);

    // Follow-up review scopes: requirements/security stay "full", testing/usability become "since".
    commitRepoFile(repo.root, "docs/notes.md", "docs-only update\n", "docs follow-up");
    fix(repo.root);
    const docsHead = head(repo.root);
    const followRun = load(repo.root)!;
    expect(reviewScopeBase(repo.root, followRun, cfg, "requirements")).toEqual({
      scope: "full",
      base: mergeBase,
      since: null,
    });
    expect(reviewScopeBase(repo.root, followRun, cfg, "testing")).toEqual({
      scope: "since",
      base: uiHead,
      since: uiHead,
    });

    // Hold-delta scope when landing.hold is set.
    const holdRun = {
      ...followRun,
      landing: { reviewed: uiHead, laps: 1, fixed: [] as ("ci" | "review")[], hold: "needs check" },
    };
    save(repo.root, holdRun);
    expect(reviewScopeBase(repo.root, holdRun, cfg, "requirements")).toEqual({
      scope: "hold-delta",
      base: uiHead,
      since: uiHead,
    });
    save(repo.root, followRun);

    // "no applicable change" on testing for docs-only follow-up diff with no open blocker succeeds.
    const docsFollowRoles = requiredRoles(followRun, cfg, new Set());
    expect(docsFollowRoles).toEqual(["requirements", "security"]);
    const docsRes = review(
      repo.root,
      {
        head: docsHead,
        mergeBase,
        coverage: buildCoverage(["requirements", "security", "testing"], docsHead, {
          testing: { status: "no applicable change" },
        }),
        findings: [],
      },
      makePr(docsHead),
    );
    expect(docsRes.blockers).toEqual([]);
  });
});
