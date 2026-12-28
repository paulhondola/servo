import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  branch,
  fetchMain,
  git,
  head,
  isAncestor,
  isClean,
  ownMerge,
  requireCondition,
} from "../src/adapters/git.ts";
import { CORE_REVIEWERS, FULL_REVIEWERS, loadConfig, stateHome } from "../src/core/config.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeRepoConfig(root: string, toml: string): void {
  const dir = join(root, ".servo");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "config.toml"), toml, "utf8");
}

function initGitRepo(root: string, initialBranch = "main"): void {
  git(root, "init", "-b", initialBranch);
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
});

afterEach(() => {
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

describe("loadConfig", () => {
  test("returns zero-config defaults when .servo/config.toml is absent", () => {
    const repo = makeTempDir("servo-repo-");
    const cfg = loadConfig(repo);

    expect(cfg.schemaVersion).toBe(1);
    expect(cfg.name).toBe(basename(repo));
    expect(cfg.defaultBranch).toBe("main");
    expect(cfg.branchKinds).toEqual([
      "feat",
      "fix",
      "bug",
      "docs",
      "design",
      "web",
      "ci",
      "test",
      "chore",
    ]);
    expect(cfg.invariants).toEqual(["main path", "data integrity", "privacy", "security"]);
    expect(cfg.paths.specsDir).toBe("docs/specs");
    expect(cfg.paths.plansDir).toBe("docs/plans");
    expect(cfg.paths.retrosDir).toBe("docs/retros");
    expect(cfg.paths.protectedRules).toEqual([
      "AGENTS.md",
      "CLAUDE.md",
      ".github",
      ".servo/config.toml",
    ]);
    expect(cfg.paths.forbiddenDelivery).toEqual([".servo/hooks", ".mcp.json"]);
    expect(cfg.reviewers.preset).toBe("core");
    expect(cfg.reviewers.activeCore).toEqual(CORE_REVIEWERS);
    expect(CORE_REVIEWERS).toEqual(["correctness", "requirements", "security", "testing"]);
    expect(cfg.reviewers.followUpWholePr).toEqual(["requirements", "security"]);
    expect(cfg.reviewers.holdRoles).toEqual(["correctness", "requirements", "testing"]);
    expect(cfg.reviewers.maxParallel).toBe(4);
    expect(cfg.agents.default).toBe("claude");
    expect(cfg.agents.failover).toBe("antigravity");
    expect(cfg.github.board.enabled).toBe(false);
    expect(cfg.skills.required).toEqual({});
    expect(cfg.skills.uiGlobs).toEqual(["**/*.svelte", "**/*.tsx", "**/*.jsx", "**/*.css"]);
    expect(cfg.skills.recommended.phase_grill).toEqual(["mattpocock:grilling"]);
    expect(cfg.skills.recommended.planner).toEqual(["superpowers:writing-plans"]);
    expect(cfg.skills.recommended.implementer).toEqual([
      "superpowers:test-driven-development",
      "ponytail",
      "superpowers:verification-before-completion",
    ]);
    expect(cfg.skills.recommended.implementer_ui).toEqual(["impeccable", "modern-web-guidance"]);
    expect(cfg.skills.recommended.fixer).toEqual([
      "superpowers:systematic-debugging",
      "superpowers:verification-before-completion",
    ]);
    expect(cfg.skills.recommended.reviewer_simplicity).toEqual(["ponytail-review"]);
    expect(cfg.skills.recommended.reviewer_testing).toEqual([
      "mattpocock:tdd",
      "superpowers:test-driven-development",
    ]);
    expect(cfg.skills.recommended.reviewer_architecture).toEqual([
      "mattpocock:codebase-design",
      "mattpocock:domain-modeling",
    ]);
    expect(cfg.skills.recommended.reviewer_correctness).toEqual([
      "ponytail-review",
      "superpowers:systematic-debugging",
    ]);
    expect(cfg.skills.recommended.reviewer_requirements).toEqual(["mattpocock:code-review"]);
    expect(cfg.skills.recommended.reviewer_usability_ui).toEqual([
      "impeccable",
      "break-ui",
      "review-animations",
    ]);
    expect(Object.isFrozen(cfg)).toBe(true);
    expect(Object.isFrozen(cfg.reviewers)).toBe(true);
    expect(Object.isFrozen(cfg.skills.recommended)).toBe(true);
  });

  test("merges user defaults.toml under repo .servo/config.toml", () => {
    const home = stateHome();
    writeFileSync(
      join(home, "defaults.toml"),
      `
[agents]
failover = "antigravity"

[skills.required]
implementer = ["superpowers:test-driven-development", "ponytail", "superpowers:verification-before-completion"]
planner = ["superpowers:writing-plans"]
`,
      "utf8",
    );

    const repo = makeTempDir("servo-repo-");
    writeRepoConfig(
      repo,
      `
schema_version = 1

[reviewers]
preset = "full"
extra = ["grounding", "usability"]

[skills.required]
planner = ["custom:plan"]

[github.board]
enabled = true
project_number = 6
owner = "acme"
component_label = "component"
exclusive_labels = ["page"]
`,
    );

    const cfg = loadConfig(repo);
    expect(cfg.reviewers.preset).toBe("full");
    expect(cfg.reviewers.activeCore).toEqual(FULL_REVIEWERS);
    expect(FULL_REVIEWERS).toEqual([
      "correctness",
      "architecture",
      "security",
      "simplicity",
      "testing",
      "reliability",
      "performance",
      "requirements",
    ]);
    expect(cfg.reviewers.extra).toEqual(["grounding", "usability"]);
    expect(cfg.agents.failover).toBe("antigravity");
    expect(cfg.skills.required.implementer).toEqual([
      "superpowers:test-driven-development",
      "ponytail",
      "superpowers:verification-before-completion",
    ]);
    expect(cfg.skills.required.planner).toEqual(["custom:plan"]);
    expect(cfg.skills.recommended.fixer).toEqual([
      "superpowers:systematic-debugging",
      "superpowers:verification-before-completion",
    ]);
    expect(cfg.github.board.enabled).toBe(true);
    expect(cfg.github.board.projectNumber).toBe(6);
    expect(cfg.github.board.owner).toBe("acme");
    expect(cfg.github.board.componentLabel).toBe("component");
    expect(cfg.github.board.exclusiveLabels).toEqual(["page"]);
  });

  test("rejects invalid schema_version, unknown reviewer preset, or malformed TOML", () => {
    const brokenRepo = makeTempDir("servo-broken-");
    writeRepoConfig(brokenRepo, "[reviewers\npreset = ");
    expect(() => loadConfig(brokenRepo)).toThrow(/TOML/i);

    const badSchemaRepo = makeTempDir("servo-schema-");
    writeRepoConfig(badSchemaRepo, "schema_version = 2\n");
    expect(() => loadConfig(badSchemaRepo)).toThrow(/schema_version/i);

    const badPresetRepo = makeTempDir("servo-preset-");
    writeRepoConfig(badPresetRepo, 'schema_version = 1\n[reviewers]\npreset = "unknown"\n');
    expect(() => loadConfig(badPresetRepo)).toThrow(/preset/i);
  });

  test("rejects path traversal, absolute paths, and symlinked config files", () => {
    const traversalRepo = makeTempDir("servo-trav-");
    writeRepoConfig(traversalRepo, 'schema_version = 1\n[paths]\nspecs_dir = "../escape"\n');
    expect(() => loadConfig(traversalRepo)).toThrow(/\.\./);

    const absRepo = makeTempDir("servo-abs-");
    writeRepoConfig(absRepo, 'schema_version = 1\n[paths]\nplans_dir = "/etc/plans"\n');
    expect(() => loadConfig(absRepo)).toThrow(/relative path/i);

    const promptsTravRepo = makeTempDir("servo-prompts-");
    writeRepoConfig(
      promptsTravRepo,
      'schema_version = 1\n[reviewers]\nprompts_dir = "../prompts"\n',
    );
    expect(() => loadConfig(promptsTravRepo)).toThrow(/\.\./);

    const symlinkRepo = makeTempDir("servo-sym-");
    const targetFile = join(makeTempDir("servo-target-"), "real.toml");
    writeFileSync(targetFile, "schema_version = 1\n", "utf8");
    mkdirSync(join(symlinkRepo, ".servo"), { recursive: true });
    symlinkSync(targetFile, join(symlinkRepo, ".servo", "config.toml"));
    expect(() => loadConfig(symlinkRepo)).toThrow(/symlink|regular file/i);
  });
});

describe("git adapter", () => {
  test("ownMerge returns a tree hash on clean merge and null on conflict", () => {
    const bare = makeTempDir("servo-origin-");
    git(bare, "init", "--bare", "-b", "main");

    const repo = makeTempDir("servo-work-");
    initGitRepo(repo, "main");
    git(repo, "remote", "add", "origin", bare);

    writeFileSync(join(repo, "a.txt"), "base-a\n", "utf8");
    writeFileSync(join(repo, "shared.txt"), "base-shared\n", "utf8");
    git(repo, "add", ".");
    git(repo, "commit", "-m", "base");
    const baseSha = head(repo);
    git(repo, "push", "-u", "origin", "main");

    expect(branch(repo)).toBe("main");
    expect(isClean(repo)).toBe(true);
    fetchMain(repo, "main");

    // Clean branch changing a different file
    git(repo, "checkout", "-b", "feat/clean");
    writeFileSync(join(repo, "b.txt"), "branch-b\n", "utf8");
    git(repo, "add", "b.txt");
    git(repo, "commit", "-m", "add b");
    const cleanBranchSha = head(repo);
    expect(isAncestor(repo, baseSha, cleanBranchSha)).toBe(true);
    expect(isAncestor(repo, cleanBranchSha, baseSha)).toBe(false);

    // Advance main on a.txt
    git(repo, "checkout", "main");
    writeFileSync(join(repo, "a.txt"), "main-a\n", "utf8");
    git(repo, "add", "a.txt");
    git(repo, "commit", "-m", "update a");
    const mainSha = head(repo);

    const mergedTree = ownMerge(repo, mainSha, cleanBranchSha);
    expect(mergedTree).not.toBeNull();
    expect(mergedTree).toMatch(/^[0-9a-f]{40}$/);

    // Conflicting branch modifying shared.txt differently
    git(repo, "checkout", "-b", "feat/conflict-a", baseSha);
    writeFileSync(join(repo, "shared.txt"), "ours\n", "utf8");
    git(repo, "add", "shared.txt");
    git(repo, "commit", "-m", "conflict ours");
    const oursSha = head(repo);

    git(repo, "checkout", "-b", "feat/conflict-b", baseSha);
    writeFileSync(join(repo, "shared.txt"), "theirs\n", "utf8");
    git(repo, "add", "shared.txt");
    git(repo, "commit", "-m", "conflict theirs");
    const theirsSha = head(repo);

    expect(ownMerge(repo, oursSha, theirsSha)).toBeNull();

    // Uncommitted change makes isClean return false
    writeFileSync(join(repo, "dirty.txt"), "dirty\n", "utf8");
    expect(isClean(repo)).toBe(false);

    expect(() => requireCondition(false, "Nope.")).toThrow("Nope.");
  });
});
