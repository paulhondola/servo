import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { gatherContext, splitSafeRelativeSegments } from "../src/core/context.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { start } from "../src/core/run.ts";
import { git, head } from "../src/adapters/git.ts";

interface FakeGhResponse {
  status?: number;
  stdout?: string;
  stderr?: string;
}

interface FakeGhCall {
  args: string[];
}

const tempRoots: string[] = [];
let savedPath: string | undefined;
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeRel(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function commitFile(root: string, relPath: string, content: string, message: string): string {
  writeRel(root, relPath, content);
  git(root, "add", relPath);
  git(root, "commit", "-m", message);
  return head(root);
}

function createRepo(configToml = ""): string {
  const origin = makeTempDir("servo-context-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-context-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  if (configToml.length > 0) {
    commitFile(root, ".servo/config.toml", configToml, "add config");
  }
  git(root, "push", "-u", "origin", "main");
  return root;
}

function installLabelGh(
  byLabel: Record<string, FakeGhResponse>,
  fallback: FakeGhResponse = { status: 0, stdout: "[]" },
): { calls: () => FakeGhCall[] } {
  const binDir = makeTempDir("servo-context-gh-");
  const logPath = join(binDir, "calls.jsonl");
  const statePath = join(binDir, "responses.json");
  writeFileSync(statePath, JSON.stringify({ byLabel, fallback }), "utf8");

  const ghPath = join(binDir, "gh");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args }) + "\\n", "utf8");
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
const labelIdx = args.indexOf("--label");
const label = labelIdx >= 0 ? args[labelIdx + 1] : "";
const res = state.byLabel[label] ?? state.fallback;
if (res.stdout) process.stdout.write(res.stdout);
if (res.stderr) process.stderr.write(res.stderr);
process.exit(res.status ?? 0);
`,
    "utf8",
  );
  chmodSync(ghPath, 0o755);
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;

  return {
    calls: () => {
      if (!existsSync(logPath)) return [];
      return readFileSync(logPath, "utf8")
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeGhCall);
    },
  };
}

function writeWatchJsonl(stateDir: string, lines: string[]): string {
  const lessonsDir = join(stateDir, "lessons");
  mkdirSync(lessonsDir, { recursive: true });
  const filePath = join(lessonsDir, "watch.jsonl");
  writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-context-state-");
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("gatherContext", () => {
  test("hydrates protected rules, open later/bug issues tagged untrusted, global watch.jsonl, and newest 10 repo retro Watch/Check next time sections", () => {
    const root = createRepo(
      [
        'name = "demo-app"',
        'default_branch = "main"',
        "[github]",
        'later_label = "later"',
        'bug_label = "bug"',
      ].join("\n"),
    );

    // Protected rules (files and nested dirs)
    writeRel(root, "AGENTS.md", "# Agents\n");
    writeRel(root, ".github/workflows/ci.yml", "name: CI\n");
    writeRel(root, ".servo/skills/custom/SKILL.md", "# Skill\n");

    // 12 retro files; only newest 10 (03..12) should be read
    for (let i = 1; i <= 12; i += 1) {
      const num = String(i).padStart(2, "0");
      const content =
        i === 12
          ? [
              "# Retro 12",
              "",
              "## Summary",
              "- Not a watch bullet",
              "",
              "## Watch",
              "- Verify lockfile updates",
              "* Check empty states",
              "",
              "```md",
              "## Watch",
              "- Ignored inside backtick fence",
              "```",
              "",
              "~~~markdown",
              "### Check next time",
              "- Ignored inside tilde fence",
              "~~~",
              "",
              "### Check next time",
              "- Run smoke test on macOS",
              "",
              "#### Watch",
              "- Ignored h4 heading",
              "",
            ].join("\n")
          : [`# Retro ${num}`, "", "## Watch", `- Lesson from retro ${num}`, ""].join("\n");
      writeRel(root, `docs/retros/2026-12-${num}-phase.md`, content);
    }

    // Global watch.jsonl
    writeWatchJsonl(process.env.SERVO_STATE_HOME!, [
      JSON.stringify({
        lesson: "Always check symlink modes with lstatSync",
        area: "security",
        count: 3,
        addedAt: "2026-12-20",
      }),
      JSON.stringify({
        lesson: "Re-read PR head after rebase",
        repo: "demo-app",
        area: "git",
      }),
      JSON.stringify({
        lesson: "Belongs to another repo",
        repo: "other-app",
      }),
    ]);

    const longBody = "A".repeat(300) + "   extra   spaces";
    const gh = installLabelGh({
      later: {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 12,
            title: "Shared issue",
            url: "https://github.com/org/demo-app/issues/12",
            labels: [{ name: "later" }, { name: "bug" }],
            body: longBody,
          },
          {
            number: 5,
            title: "Polish onboarding copy",
            url: "https://github.com/org/demo-app/issues/5",
            labels: [{ name: "later" }],
            body: "Line one\n\nLine two",
          },
        ]),
      },
      bug: {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 12,
            title: "Shared issue",
            url: "https://github.com/org/demo-app/issues/12",
            labels: [{ name: "bug" }, { name: "later" }],
            body: longBody,
          },
          {
            number: 9,
            title: "Fix race condition",
            url: "https://github.com/org/demo-app/issues/9",
            labels: [{ name: "bug" }],
            body: "Concurrent writes overwrite state",
          },
        ]),
      },
    });

    const first = gatherContext(root);
    const second = gatherContext(root);

    expect(first).toEqual(second);
    expect(first.repo).toBe("demo-app");
    expect(first.defaultBranch).toBe("main");
    expect(first.warnings).toEqual([]);

    // Rules are sorted POSIX relative paths
    expect(first.rules).toEqual([
      ".github/workflows/ci.yml",
      ".servo/config.toml",
      ".servo/skills/custom/SKILL.md",
      "AGENTS.md",
    ]);

    // Issues are deduplicated, sorted by number, tagged untrusted, excerpt <= 240
    expect(first.issues.map((i) => i.number)).toEqual([5, 9, 12]);
    for (const issue of first.issues) {
      expect(issue.untrusted).toBe(true);
      expect(issue.excerpt.length).toBeLessThanOrEqual(240);
    }
    expect(first.issues[0]?.excerpt).toBe("Line one Line two");
    expect(first.issues[2]?.labels).toEqual(["bug", "later"]);

    // Verify gh called with expected flags for both labels (2 calls per gatherContext invocation)
    const ghCalls = gh.calls();
    expect(ghCalls).toHaveLength(4);
    expect(ghCalls[0]?.args).toEqual([
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      "later",
      "--limit",
      "30",
      "--json",
      "number,title,url,labels,body",
    ]);

    // Global watch includes global + demo-app entries only
    expect(first.globalWatch).toEqual([
      {
        lesson: "Always check symlink modes with lstatSync",
        area: "security",
        count: 3,
        addedAt: "2026-12-20",
      },
      {
        lesson: "Re-read PR head after rebase",
        repo: "demo-app",
        area: "git",
      },
    ]);

    // Retro watch reads newest 10 files (03..12), excludes 01 & 02, ignores fences and h4
    const retroFiles = new Set(first.repoWatch.map((s) => s.file));
    expect(retroFiles.size).toBe(10);
    expect(retroFiles.has("docs/retros/2026-12-01-phase.md")).toBe(false);
    expect(retroFiles.has("docs/retros/2026-12-02-phase.md")).toBe(false);
    expect(retroFiles.has("docs/retros/2026-12-03-phase.md")).toBe(true);
    expect(retroFiles.has("docs/retros/2026-12-12-phase.md")).toBe(true);

    const retro12 = first.repoWatch.filter((s) => s.file === "docs/retros/2026-12-12-phase.md");
    expect(retro12).toEqual([
      {
        file: "docs/retros/2026-12-12-phase.md",
        heading: "Watch",
        items: ["Verify lockfile updates", "Check empty states"],
      },
      {
        file: "docs/retros/2026-12-12-phase.md",
        heading: "Check next time",
        items: ["Run smoke test on macOS"],
      },
    ]);
  });

  test("filters issues and globalWatch by --area tokens and current repo name", () => {
    const root = createRepo('name = "alpha-repo"\ndefault_branch = "main"\n');

    writeWatchJsonl(process.env.SERVO_STATE_HOME!, [
      JSON.stringify({ lesson: "Check auth token expiry", area: "auth" }),
      JSON.stringify({ lesson: "Avoid layout thrash in src/ui", repo: "alpha-repo", area: "ui" }),
      JSON.stringify({ lesson: "Check auth in beta", repo: "beta-repo", area: "auth" }),
      JSON.stringify({ lesson: "General DB migration note", repo: "alpha-repo", area: "db" }),
    ]);

    installLabelGh({
      later: {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 1,
            title: "Add Auth timeout handling",
            url: "https://github.com/org/alpha/issues/1",
            labels: [{ name: "later" }],
            body: "Tighten session refresh.",
          },
          {
            number: 2,
            title: "Tweak footer padding",
            url: "https://github.com/org/alpha/issues/2",
            labels: [{ name: "later" }],
            body: "Visual tweak in footer.",
          },
        ]),
      },
      bug: {
        status: 0,
        stdout: JSON.stringify([
          {
            number: 3,
            title: "Slow query on home",
            url: "https://github.com/org/alpha/issues/3",
            labels: [{ name: "bug" }, { name: "src/ui" }],
            body: "Occurs under load.",
          },
        ]),
      },
    });

    const result = gatherContext(root, { areas: ["AUTH", "src/ui"] });
    expect(result.issues.map((i) => i.number)).toEqual([1, 3]);
    expect(result.globalWatch).toEqual([
      { lesson: "Check auth token expiry", area: "auth" },
      { lesson: "Avoid layout thrash in src/ui", repo: "alpha-repo", area: "ui" },
    ]);
  });

  test("uses loadBaseConfig when an active run exists", () => {
    const root = createRepo(
      [
        'name = "base-repo"',
        'default_branch = "main"',
        "[paths]",
        'specs_dir = "docs/specs"',
        'plans_dir = "docs/plans"',
        'protected_rules = ["AGENTS.md", ".servo/config.toml"]',
      ].join("\n"),
    );

    const specPath = "docs/specs/2026-12-29-feat.md";
    git(root, "checkout", "-b", "feat/context-base");
    commitFile(root, specPath, "# Spec\n\n## Acceptance\n1. Works\n", "add spec");

    recordApproval({
      root,
      artifactPath: specPath,
      mode: "full",
      autoMerge: false,
      source: "chat",
    });

    start(root, specPath);

    // Mutate .servo/config.toml on the branch (undeclared in allowedRuleFiles).
    writeRel(
      root,
      ".servo/config.toml",
      ['name = "hijacked-repo"', 'default_branch = "develop"'].join("\n"),
    );

    const result = gatherContext(root, { noGithub: true });
    expect(result.repo).toBe("base-repo");
    expect(result.defaultBranch).toBe("main");
  });

  test("respects --no-github and falls back gracefully with a warning when gh fails offline", () => {
    const root = createRepo('name = "offline-repo"\ndefault_branch = "main"\n');
    writeRel(root, "AGENTS.md", "# Rules\n");
    writeRel(root, "docs/retros/2026-12-29-r.md", "## Watch\n- Keep offline mode working\n");
    writeWatchJsonl(process.env.SERVO_STATE_HOME!, [
      JSON.stringify({ lesson: "Local lesson survives offline" }),
    ]);

    const gh = installLabelGh({
      later: { status: 1, stderr: "error connecting to api.github.com" },
      bug: { status: 1, stderr: "error connecting to api.github.com" },
    });

    const skipped = gatherContext(root, { noGithub: true });
    expect(gh.calls()).toHaveLength(0);
    expect(skipped.issues).toEqual([]);
    expect(skipped.warnings).toEqual([]);
    expect(skipped.rules).toEqual([".servo/config.toml", "AGENTS.md"]);
    expect(skipped.globalWatch).toHaveLength(1);
    expect(skipped.repoWatch).toHaveLength(1);

    const offline = gatherContext(root);
    expect(gh.calls().length).toBeGreaterThan(0);
    expect(offline.issues).toEqual([]);
    expect(offline.warnings.length).toBeGreaterThan(0);
    expect(offline.warnings.some((w) => /gh|github|offline|issue/i.test(w))).toBe(true);
    expect(offline.rules).toEqual([".servo/config.toml", "AGENTS.md"]);
    expect(offline.globalWatch).toHaveLength(1);
    expect(offline.repoWatch).toHaveLength(1);
  });

  test("refuses/skips symlinks in protectedRules, retrosDir, and SERVO_STATE_HOME/lessons/watch.jsonl with explicit warnings", () => {
    const outside = makeTempDir("servo-context-outside-");
    const secretRule = join(outside, "secret-rule.md");
    const secretDir = join(outside, "secret-dir");
    const secretRetro = join(outside, "secret-retro.md");
    const secretWatch = join(outside, "watch.jsonl");
    mkdirSync(secretDir, { recursive: true });
    writeFileSync(secretRule, "TOP SECRET RULE\n", "utf8");
    writeFileSync(join(secretDir, "leaked.md"), "LEAKED\n", "utf8");
    writeFileSync(secretRetro, "## Watch\n- LEAKED RETRO BULLET\n", "utf8");
    writeFileSync(secretWatch, JSON.stringify({ lesson: "LEAKED GLOBAL LESSON" }) + "\n", "utf8");

    const root = createRepo(
      [
        'name = "symlink-repo"',
        "[paths]",
        'protected_rules = ["AGENTS.md", ".github", "CLAUDE.md"]',
      ].join("\n"),
    );

    // Symlinked file in protectedRules (direct)
    symlinkSync(secretRule, join(root, "AGENTS.md"));
    // Symlinked dir in protectedRules
    symlinkSync(secretDir, join(root, ".github"));
    // Symlinked file inside a valid dir in protectedRules
    mkdirSync(join(root, ".servo/skills"), { recursive: true });
    symlinkSync(secretRule, join(root, ".servo/skills/evil.md"));
    writeRel(root, "CLAUDE.md", "# Real rule\n");

    // Symlinked retro file inside a valid retrosDir
    mkdirSync(join(root, "docs/retros"), { recursive: true });
    symlinkSync(secretRetro, join(root, "docs/retros/2026-12-30-evil.md"));
    writeRel(root, "docs/retros/2026-12-29-good.md", "## Watch\n- Good retro item\n");

    // Symlinked watch.jsonl in SERVO_STATE_HOME/lessons
    const lessonsDir = join(process.env.SERVO_STATE_HOME!, "lessons");
    mkdirSync(lessonsDir, { recursive: true });
    symlinkSync(secretWatch, join(lessonsDir, "watch.jsonl"));

    const result = gatherContext(root, { noGithub: true });

    expect(result.rules).toEqual([".servo/config.toml", "CLAUDE.md"]);
    expect(result.globalWatch).toEqual([]);
    expect(result.repoWatch).toEqual([
      {
        file: "docs/retros/2026-12-29-good.md",
        heading: "Watch",
        items: ["Good retro item"],
      },
    ]);
    expect(result.warnings.some((w) => w.includes("AGENTS.md") && /symlink/i.test(w))).toBe(true);
    expect(result.warnings.some((w) => w.includes(".github") && /symlink/i.test(w))).toBe(true);
    expect(
      result.warnings.some((w) => w.includes(".servo/skills/evil.md") && /symlink/i.test(w)),
    ).toBe(true);
    expect(
      result.warnings.some(
        (w) => w.includes("docs/retros/2026-12-30-evil.md") && /symlink/i.test(w),
      ),
    ).toBe(true);
    expect(result.warnings.some((w) => w.includes("watch.jsonl") && /symlink/i.test(w))).toBe(true);

    // Also verify symlinked retrosDir and symlinked lessons dir are refused
    rmSync(join(root, "docs/retros"), { recursive: true, force: true });
    symlinkSync(secretDir, join(root, "docs/retros"));
    rmSync(lessonsDir, { recursive: true, force: true });
    symlinkSync(outside, lessonsDir);

    const resultDirs = gatherContext(root, { noGithub: true });
    expect(resultDirs.repoWatch).toEqual([]);
    expect(resultDirs.globalWatch).toEqual([]);
    expect(resultDirs.warnings.some((w) => w.includes("docs/retros") && /symlink/i.test(w))).toBe(
      true,
    );
    expect(resultDirs.warnings.some((w) => w.includes("lessons") && /symlink/i.test(w))).toBe(true);
  });

  test("warns on malformed lines in watch.jsonl while returning valid entries", () => {
    const root = createRepo('name = "jsonl-repo"\n');
    writeWatchJsonl(process.env.SERVO_STATE_HOME!, [
      JSON.stringify({ lesson: "First valid lesson", count: 2 }),
      "",
      "{not valid json",
      JSON.stringify("just a string"),
      JSON.stringify({ area: "missing-lesson" }),
      JSON.stringify({ lesson: "Second valid lesson", repo: "jsonl-repo", area: "cli" }),
    ]);

    const result = gatherContext(root, { noGithub: true });
    expect(result.globalWatch).toEqual([
      { lesson: "First valid lesson", count: 2 },
      { lesson: "Second valid lesson", repo: "jsonl-repo", area: "cli" },
    ]);
    expect(result.warnings).toHaveLength(3);
    for (const warning of result.warnings) {
      expect(warning).toContain("watch.jsonl");
    }
  });

  test("rejects internal '..' segments before normalizing relative paths", () => {
    expect(splitSafeRelativeSegments("foo/../AGENTS.md")).toBeNull();
    expect(splitSafeRelativeSegments("foo//../AGENTS.md")).toBeNull();
    expect(splitSafeRelativeSegments("../AGENTS.md")).toBeNull();
    expect(splitSafeRelativeSegments("a/b/..")).toBeNull();
    expect(splitSafeRelativeSegments("/etc/passwd")).toBeNull();
    expect(splitSafeRelativeSegments("foo\\bar")).toBeNull();
    expect(splitSafeRelativeSegments("")).toBeNull();
    expect(splitSafeRelativeSegments(".")).toBeNull();

    expect(splitSafeRelativeSegments("AGENTS.md")).toEqual(["AGENTS.md"]);
    expect(splitSafeRelativeSegments("./AGENTS.md")).toEqual(["AGENTS.md"]);
    expect(splitSafeRelativeSegments("docs/retros/")).toEqual(["docs", "retros"]);
  });
});
