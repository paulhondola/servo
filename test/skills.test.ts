import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { loadConfig, type ServoConfig } from "../src/core/config.ts";
import {
  checkAllSkills,
  matchesUiGlobs,
  readInstalledPluginPaths,
  readTrustedRepoFile,
  resolveGlobalSkill,
  resolveSkillsForRole,
  trustedSkillRoots,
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
