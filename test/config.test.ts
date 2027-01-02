import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import {
  branch,
  fetchMain,
  ghWithInput,
  git,
  head,
  isAncestor,
  isClean,
  ownMerge,
  requireCondition,
} from "../src/adapters/git.ts";
import {
  CORE_REVIEWERS,
  FULL_REVIEWERS,
  loadBaseConfig,
  loadConfig,
  loadConfigAt,
  stateHome,
} from "../src/core/config.ts";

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
      ".servo/skills",
      ".servo/reviewers",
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
failover = "opencode"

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
    expect(cfg.agents.failover).toBe("opencode");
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

  test("rejects an excluding pattern in ci.untested_paths, which would match nearly every file", () => {
    const root = makeTempDir("servo-untested-");
    writeRepoConfig(root, '[ci]\nuntested_paths = ["docs/**", "!docs/api/**"]\n');
    expect(() => loadConfig(root)).toThrow(/ci\.untested_paths.*"!docs\/api\/\*\*"/);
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

    const symlinkDirRepo = makeTempDir("servo-symdir-");
    const realServoDir = makeTempDir("servo-realdir-");
    writeFileSync(join(realServoDir, "config.toml"), "schema_version = 1\n", "utf8");
    symlinkSync(realServoDir, join(symlinkDirRepo, ".servo"));
    expect(() => loadConfig(symlinkDirRepo)).toThrow(/regular directory/i);

    const symlinkDefaultsState = makeTempDir("servo-sym-defaults-");
    const saved = process.env.SERVO_STATE_HOME;
    try {
      process.env.SERVO_STATE_HOME = symlinkDefaultsState;
      symlinkSync(targetFile, join(symlinkDefaultsState, "defaults.toml"));
      const cleanRepo = makeTempDir("servo-clean-");
      expect(() => loadConfig(cleanRepo)).toThrow(/regular file/i);

      rmSync(join(symlinkDefaultsState, "defaults.toml"));
      writeFileSync(join(symlinkDefaultsState, "defaults.toml"), "[agents\nbroken =", "utf8");
      expect(() => loadConfig(cleanRepo)).toThrow(/defaults\.toml.*TOML/i);

      const symStateParent = makeTempDir("servo-sym-state-parent-");
      const symState = join(symStateParent, "linked-state");
      symlinkSync(symlinkDefaultsState, symState);
      process.env.SERVO_STATE_HOME = symState;
      expect(() => loadConfig(cleanRepo)).toThrow(/regular directory/i);
    } finally {
      process.env.SERVO_STATE_HOME = saved;
    }
  });

  test("loadConfigAt and loadBaseConfig always protect .servo/config.toml, reject git symlinks, and prevent weakening base guards", () => {
    const repo = makeTempDir("servo-basecfg-");
    initGitRepo(repo, "main");
    writeRepoConfig(
      repo,
      `
schema_version = 1
[paths]
protected_rules = ["AGENTS.md"]
forbidden_delivery = [".mcp.json"]
[hooks]
pre_land = ["echo trusted"]
`,
    );
    git(repo, "add", ".servo/config.toml");
    git(repo, "commit", "-m", "base config omitting .servo/config.toml");
    const baseSha = head(repo);

    // Always treats .servo/config.toml as protected even when omitted from repo config.
    const baseCfg = loadConfigAt(repo, baseSha);
    expect(baseCfg.paths.protectedRules).toContain(".servo/config.toml");
    expect(baseCfg.paths.protectedRules).toContain("AGENTS.md");
    expect(baseCfg.hooks.preLand).toEqual(["echo trusted"]);

    // Tamper on a delivery branch to clear protected_rules, forbidden_delivery, and hooks.
    git(repo, "checkout", "-b", "feat/tamper");
    writeRepoConfig(
      repo,
      `
schema_version = 1
[paths]
protected_rules = []
forbidden_delivery = []
[hooks]
pre_land = []
`,
    );
    git(repo, "add", ".servo/config.toml");
    git(repo, "commit", "-m", "tamper config");

    // Without declaring .servo/config.toml, base config is used untouched.
    const undeclared = loadBaseConfig(repo, baseSha, []);
    expect(undeclared.paths.protectedRules).toEqual([
      "AGENTS.md",
      ".servo/config.toml",
      ".servo/skills",
      ".servo/reviewers",
    ]);
    expect(undeclared.paths.forbiddenDelivery).toEqual([".mcp.json"]);
    expect(undeclared.hooks.preLand).toEqual(["echo trusted"]);

    // Even when declared, base protectedRules (including .servo/config.toml) and forbiddenDelivery cannot be weakened.
    const declared = loadBaseConfig(repo, baseSha, [".servo/config.toml"]);
    expect(declared.paths.protectedRules).toContain("AGENTS.md");
    expect(declared.paths.protectedRules).toContain(".servo/config.toml");
    expect(declared.paths.forbiddenDelivery).toContain(".mcp.json");
    expect(declared.hooks.preLand).toEqual([]);

    // Symlinked .servo/config.toml committed at a revision is refused by loadConfigAt.
    git(repo, "checkout", "-b", "feat/sym-file", baseSha);
    rmSync(join(repo, ".servo/config.toml"));
    const outside = join(makeTempDir("servo-outside-cfg-"), "real.toml");
    writeFileSync(outside, "schema_version = 1\n", "utf8");
    symlinkSync(outside, join(repo, ".servo/config.toml"));
    git(repo, "add", ".servo/config.toml");
    git(repo, "commit", "-m", "symlink config.toml");
    expect(() => loadConfigAt(repo, head(repo))).toThrow(/regular file/i);

    // Symlinked .servo dir committed at a revision is refused by loadConfigAt.
    git(repo, "checkout", "-b", "feat/sym-dir", baseSha);
    rmSync(join(repo, ".servo"), { recursive: true, force: true });
    const outsideDir = makeTempDir("servo-outside-dir-");
    writeFileSync(join(outsideDir, "config.toml"), "schema_version = 1\n", "utf8");
    symlinkSync(outsideDir, join(repo, ".servo"));
    git(repo, "add", ".servo");
    git(repo, "commit", "-m", "symlink .servo dir");
    expect(() => loadConfigAt(repo, head(repo))).toThrow(/regular directory/i);
  });

  test("enforces .servo/skills and custom reviewers.prompts_dir as mandatory protected rules", () => {
    const repo = makeTempDir("servo-custom-prompts-");
    writeRepoConfig(
      repo,
      `
schema_version = 1
[paths]
protected_rules = ["AGENTS.md"]
[reviewers]
prompts_dir = ".servo/custom-reviewers"
`,
    );

    const cfg = loadConfig(repo);
    expect(cfg.paths.protectedRules).toContain(".servo/config.toml");
    expect(cfg.paths.protectedRules).toContain(".servo/skills");
    expect(cfg.paths.protectedRules).toContain(".servo/custom-reviewers");
  });

  test("parses optional github.board owner_type, status_field, and statuses with Groundly defaults", () => {
    const defaultRepo = makeTempDir("servo-board-default-");
    const defaultCfg = loadConfig(defaultRepo);
    expect(defaultCfg.github.board.ownerType).toBe("user");
    expect(defaultCfg.github.board.statusField).toBe("Status");
    expect(defaultCfg.github.board.statuses).toEqual({
      backlog: "Backlog",
      ready: "Ready",
      inProgress: "In progress",
      inReview: "In review",
      done: "Done",
    });

    const customRepo = makeTempDir("servo-board-custom-");
    writeRepoConfig(
      customRepo,
      `
schema_version = 1

[github.board]
enabled = true
project_number = 12
owner = "acme"
owner_type = "org"
status_field = "Stage"

[github.board.statuses]
in_progress = "Doing"
done = "Shipped"
`,
    );
    const customCfg = loadConfig(customRepo);
    expect(customCfg.github.board.ownerType).toBe("org");
    expect(customCfg.github.board.statusField).toBe("Stage");
    expect(customCfg.github.board.statuses).toEqual({
      backlog: "Backlog",
      ready: "Ready",
      inProgress: "Doing",
      inReview: "In review",
      done: "Shipped",
    });

    const badOwnerTypeRepo = makeTempDir("servo-board-owner-type-");
    writeRepoConfig(badOwnerTypeRepo, 'schema_version = 1\n[github.board]\nowner_type = "team"\n');
    expect(() => loadConfig(badOwnerTypeRepo)).toThrow(/owner_type/i);

    const emptyFieldRepo = makeTempDir("servo-board-status-field-");
    writeRepoConfig(emptyFieldRepo, 'schema_version = 1\n[github.board]\nstatus_field = ""\n');
    expect(() => loadConfig(emptyFieldRepo)).toThrow(/status_field/i);
  });

  test("parses verification port range and concurrency defaults, custom values, and validation refusals", () => {
    const defaultRepo = makeTempDir("servo-m4-default-");
    const defaultCfg = loadConfig(defaultRepo);
    expect(defaultCfg.verification.portRangeStart).toBe(18000);
    expect(defaultCfg.verification.portRangeEnd).toBe(29999);
    expect(defaultCfg.concurrency.maxDeliveries).toBe(3);

    const customRepo = makeTempDir("servo-m4-custom-");
    writeRepoConfig(
      customRepo,
      `
schema_version = 1

[verification]
port_range_start = 20000
port_range_end = 20500
ports_per_worktree = 20

[concurrency]
max_deliveries = 5
`,
    );
    const customCfg = loadConfig(customRepo);
    expect(customCfg.verification.portRangeStart).toBe(20000);
    expect(customCfg.verification.portRangeEnd).toBe(20500);
    expect(customCfg.verification.portsPerWorktree).toBe(20);
    expect(customCfg.concurrency.maxDeliveries).toBe(5);

    const lowStartRepo = makeTempDir("servo-port-low-");
    writeRepoConfig(lowStartRepo, "schema_version = 1\n[verification]\nport_range_start = 1023\n");
    expect(() => loadConfig(lowStartRepo)).toThrow(/port_range_start/i);

    const highEndRepo = makeTempDir("servo-port-high-");
    writeRepoConfig(highEndRepo, "schema_version = 1\n[verification]\nport_range_end = 65536\n");
    expect(() => loadConfig(highEndRepo)).toThrow(/port_range_end/i);

    const smallRangeRepo = makeTempDir("servo-port-small-");
    writeRepoConfig(
      smallRangeRepo,
      `
schema_version = 1

[verification]
port_range_start = 20000
port_range_end = 20009
ports_per_worktree = 11
`,
    );
    expect(() => loadConfig(smallRangeRepo)).toThrow(/port_range|ports_per_worktree/i);

    const zeroConcurrencyRepo = makeTempDir("servo-concurrency-zero-");
    writeRepoConfig(zeroConcurrencyRepo, "schema_version = 1\n[concurrency]\nmax_deliveries = 0\n");
    expect(() => loadConfig(zeroConcurrencyRepo)).toThrow(/max_deliveries/i);
  });

  test("derives identical default name across main repo and linked worktrees for zero-config repos", () => {
    const repo = makeTempDir("servo-main-repo-");
    initGitRepo(repo, "main");
    writeFileSync(join(repo, "README.md"), "hello\n", "utf8");
    git(repo, "add", "README.md");
    git(repo, "commit", "-m", "initial");

    const wtRoot = makeTempDir("servo-linked-wt-");
    const wt = join(wtRoot, "graysby");
    git(repo, "worktree", "add", "-b", "feat/linked", wt, "main");

    const mainCfg = loadConfig(repo);
    const wtCfg = loadConfig(wt);

    expect(mainCfg.name).toBe(basename(repo));
    expect(wtCfg.name).toBe(mainCfg.name);
    expect(wtCfg.name).not.toBe("graysby");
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

  test("reviewers.groups names the roles that share a worker", () => {
    const repo = makeTempDir("servo-groups-config-");
    const groups = (text: string) => {
      writeRepoConfig(repo, text);
      return loadConfig(repo).reviewers.groups;
    };
    const byDefault = [
      ["requirements", "testing"],
      ["correctness", "reliability"],
      ["simplicity", "architecture"],
      ["security", "performance"],
    ];
    expect(groups("")).toEqual(byDefault);
    expect(groups('[reviewers]\npreset = "full"')).toEqual(byDefault);
    expect(groups("[reviewers]\ngroups = []")).toEqual([]);
    expect(groups('[reviewers]\ngroups = [["nobody", "testing"]]')).toEqual([
      ["nobody", "testing"],
    ]);
    const twice = 'Config field "reviewers.groups" lists "testing" twice.';
    expect(() => groups('[reviewers]\ngroups = [["testing", "security"], ["testing"]]')).toThrow(
      twice,
    );
    expect(() => groups('[reviewers]\ngroups = [["testing", "testing"]]')).toThrow(twice);
    expect(() => groups('[reviewers]\ngroups = "testing"')).toThrow("reviewers.groups");
    expect(() => groups('[reviewers]\ngroups = ["testing"]')).toThrow("reviewers.groups[0]");
    expect(() =>
      groups(`[reviewers]\ngroups = [["${"a".repeat(40)}", "${"b".repeat(40)}"]]`),
    ).toThrow("64");
  });

  test("workers start lean unless the repo turns it off", () => {
    const repo = makeTempDir("servo-lean-config-");
    expect(loadConfig(repo).agents.leanWorkers).toBe(true);
    writeRepoConfig(repo, "[agents]\nlean_workers = false\n");
    expect(loadConfig(repo).agents.leanWorkers).toBe(false);
    writeRepoConfig(repo, '[agents]\nlean_workers = "no"\n');
    expect(() => loadConfig(repo)).toThrow(/agents\.lean_workers/);
  });

  test("ghWithInput pipes UTF-8 stdin to gh subprocess and returns stdout", () => {
    const binDir = makeTempDir("servo-fake-gh-");
    const repo = makeTempDir("servo-gh-repo-");
    const fakeGh = join(binDir, "gh");
    writeFileSync(fakeGh, "#!/bin/sh\nprintf 'args=%s\\nstdin=' \"$*\"\ncat\n", "utf8");
    chmodSync(fakeGh, 0o755);

    const savedPath = process.env.PATH;
    try {
      process.env.PATH = `${binDir}:${savedPath ?? ""}`;
      const output = ghWithInput(repo, "hello world — unicode\n", "issue", "edit", "42");
      expect(output).toBe("args=issue edit 42\nstdin=hello world — unicode");
    } finally {
      if (savedPath === undefined) {
        delete process.env.PATH;
      } else {
        process.env.PATH = savedPath;
      }
    }
  });
});
