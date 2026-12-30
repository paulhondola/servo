import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";
import {
  collectRunHistoryPaths,
  load,
  readMergedRunHistory,
  recordDispatch,
  registerPhasePlan,
  remember,
  save,
  start,
  type Run,
} from "../src/core/run.ts";
import { stateDirectory } from "../src/core/workspace.ts";

let tempRoots: string[] = [];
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

function createRepoWithOrigin(): { root: string; origin: string } {
  const origin = makeTempDir("servo-retro-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-retro-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
}

function specMarkdown(): string {
  return [
    "# Feature Spec",
    "",
    "## Must",
    "",
    "- Ship dispatch recording and stable history pinning.",
    "",
    "## Later",
    "",
    "- Nothing yet.",
    "",
  ].join("\n");
}

function planMarkdown(): string {
  return [
    "# Execution Plan",
    "",
    "### Task 1: First step",
    "",
    "- [ ] Implement first step",
    "",
  ].join("\n");
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-retro-state-");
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

describe("dispatch recording and stable historyFile pinning", () => {
  test("full-mode start() pins historyFile and keeps all events in one JSONL file across plan bind with a different basename", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/stable-history");
    commitFile(root, "docs/specs/spec-alpha.md", specMarkdown(), "add spec");

    recordApproval({
      root,
      artifactPath: "docs/specs/spec-alpha.md",
      mode: "full",
      autoMerge: false,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    const started = start(root, "docs/specs/spec-alpha.md");
    expect(started.historyFile).toBe("spec-alpha.jsonl");

    remember(root, ["start", "docs/specs/spec-alpha.md"]);

    const planCommit = commitFile(
      root,
      "docs/plans/plan-beta.md",
      planMarkdown(),
      "add differently named plan",
    );
    const bound = registerPhasePlan(root, "docs/plans/plan-beta.md", planCommit);
    expect(bound?.historyFile).toBe("spec-alpha.jsonl");

    remember(root, ["plan", "bind", "docs/plans/plan-beta.md"]);
    remember(root, ["review"], { outcome: "ok" });

    const stateDir = stateDirectory(root);
    const specLog = join(stateDir, "spec-alpha.jsonl");
    const planLog = join(stateDir, "plan-beta.jsonl");
    expect(existsSync(specLog)).toBe(true);
    expect(existsSync(planLog)).toBe(false);

    const lines = readFileSync(specLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string[] });
    expect(lines.map((entry) => entry.command)).toEqual([
      ["start", "docs/specs/spec-alpha.md"],
      ["plan", "bind", "docs/plans/plan-beta.md"],
      ["review"],
    ]);
  });

  test("collectRunHistoryPaths() and readMergedRunHistory() merge legacy split JSONL logs chronologically and skip symlinks", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/legacy-logs");
    commitFile(root, "docs/specs/old-spec.md", specMarkdown(), "add spec");

    recordApproval({
      root,
      artifactPath: "docs/specs/old-spec.md",
      mode: "full",
      autoMerge: false,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    const started = start(root, "docs/specs/old-spec.md");
    const planCommit = commitFile(root, "docs/plans/old-plan.md", planMarkdown(), "add plan");
    const bound = registerPhasePlan(root, "docs/plans/old-plan.md", planCommit)!;

    // Simulate a pre-M5 run.json without historyFile.
    const { historyFile: _removed, ...legacyFields } = bound;
    const legacyRun: Run = { ...legacyFields };
    save(root, legacyRun);

    const stateDir = stateDirectory(root);
    const specLog = join(stateDir, "old-spec.jsonl");
    const planLog = join(stateDir, "old-plan.jsonl");
    const outsideLog = join(makeTempDir("servo-outside-log-"), "evil.jsonl");
    writeFileSync(
      outsideLog,
      `${JSON.stringify({ at: "2026-01-01T00:00:00.000Z", head: "bad", command: ["evil"] })}\n`,
      "utf8",
    );

    // Replace planLog with a symlink first to verify symlink skipping.
    symlinkSync(outsideLog, planLog);
    const pathsWithSymlink = collectRunHistoryPaths(root, legacyRun);
    expect(pathsWithSymlink).toEqual([]);

    rmSync(planLog);

    writeFileSync(
      specLog,
      [
        JSON.stringify({
          at: "2026-12-30T10:00:00.000Z",
          head: started.head,
          command: ["start"],
        }),
        "{not valid json",
        JSON.stringify({
          at: "2026-12-30T10:02:00.000Z",
          head: started.head,
          command: ["plan", "bind"],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    writeFileSync(
      planLog,
      [
        JSON.stringify({
          at: "2026-12-30T10:01:00.000Z",
          head: planCommit,
          command: ["interleaved"],
        }),
        JSON.stringify({
          at: "2026-12-30T10:03:00.000Z",
          head: planCommit,
          command: ["review"],
        }),
        JSON.stringify({
          at: "2026-12-30T10:03:00.000Z",
          head: planCommit,
          command: ["ci"],
        }),
      ].join("\n") + "\n",
      "utf8",
    );

    const collected = collectRunHistoryPaths(root, legacyRun);
    expect(collected).toEqual([specLog, planLog]);

    const merged = readMergedRunHistory(collected);
    expect(merged.warnings).toHaveLength(1);
    expect(merged.warnings[0]).toMatch(/malformed/i);
    expect(merged.entries.map((entry) => entry.command)).toEqual([
      ["start"],
      ["interleaved"],
      ["plan", "bind"],
      ["review"],
      ["ci"],
    ]);
    const rawLines = merged.rawJsonl.trim().split("\n");
    expect(rawLines).toHaveLength(5);

    // Pre-M5 fallback in remember() keeps appending to plan-stem when historyFile is absent.
    remember(root, ["done"]);
    const planLines = readFileSync(planLog, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string[] });
    expect(planLines.at(-1)?.command).toEqual(["done"]);
  });

  test("recordDispatch() persists, upserts idempotently, logs via remember(), and enforces active-run, token, and specFile symlink/containment guards", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/dispatch-record");
    commitFile(root, "docs/plans/fast.md", planMarkdown(), "add fast plan");

    // Refuses when no active run exists.
    expect(() =>
      recordDispatch(root, { dispatchId: "disp-0", step: "task", role: "implementer" }),
    ).toThrow(/no delivery run/i);

    recordApproval({
      root,
      artifactPath: "docs/plans/fast.md",
      mode: "fast",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });
    start(root, "docs/plans/fast.md");

    const specsDir = join(stateDirectory(root), "specs");
    mkdirSync(specsDir, { recursive: true, mode: 0o700 });
    const validSpec = join(specsDir, "task-1-abc.md");
    writeFileSync(validSpec, "# Worker spec\n", "utf8");

    const outsideDir = makeTempDir("servo-outside-spec-");
    const outsideSpec = join(outsideDir, "escape.md");
    writeFileSync(outsideSpec, "# Escape\n", "utf8");
    const leafSymlink = join(specsDir, "leaf-link.md");
    symlinkSync(outsideSpec, leafSymlink);
    const dirSymlink = join(specsDir, "dir-link");
    symlinkSync(outsideDir, dirSymlink);
    const nestedThroughSymlink = join(dirSymlink, "escape.md");

    // Symlink pointing inside specsDir must also be refused.
    const innerDir = join(specsDir, "real-inner");
    mkdirSync(innerDir, { recursive: true });
    const innerFile = join(innerDir, "real.md");
    writeFileSync(innerFile, "# Real\n", "utf8");
    const innerDirLink = join(specsDir, "inner-link");
    symlinkSync(innerDir, innerDirLink);
    const innerThroughSymlink = join(innerDirLink, "real.md");

    // Invalid token validation.
    expect(() => recordDispatch(root, { dispatchId: "", step: "task", role: "impl" })).toThrow(
      /dispatchId/i,
    );
    expect(() => recordDispatch(root, { dispatchId: "   ", step: "task", role: "impl" })).toThrow(
      /dispatchId/i,
    );
    expect(() =>
      recordDispatch(root, { dispatchId: "bad id", step: "task", role: "impl" }),
    ).toThrow(/dispatchId/i);
    expect(() =>
      recordDispatch(root, { dispatchId: "d".repeat(129), step: "task", role: "impl" }),
    ).toThrow(/dispatchId/i);
    expect(() => recordDispatch(root, { dispatchId: "disp-1", step: "  ", role: "impl" })).toThrow(
      /step/i,
    );
    expect(() => recordDispatch(root, { dispatchId: "disp-1", step: "task", role: " " })).toThrow(
      /role/i,
    );

    // specFile containment and symlink defenses.
    expect(() =>
      recordDispatch(root, {
        dispatchId: "disp-1",
        step: "task",
        role: "implementer",
        specFile: outsideSpec,
      }),
    ).toThrow(/spec/i);
    expect(() =>
      recordDispatch(root, {
        dispatchId: "disp-1",
        step: "task",
        role: "implementer",
        specFile: leafSymlink,
      }),
    ).toThrow(/symlink/i);
    expect(() =>
      recordDispatch(root, {
        dispatchId: "disp-1",
        step: "task",
        role: "implementer",
        specFile: nestedThroughSymlink,
      }),
    ).toThrow(/symlink|inside/i);
    expect(() =>
      recordDispatch(root, {
        dispatchId: "disp-1",
        step: "task",
        role: "implementer",
        specFile: innerThroughSymlink,
      }),
    ).toThrow(/symlink/i);

    // Valid record.
    const t1 = new Date("2026-12-30T10:00:00.000Z");
    const recorded = recordDispatch(root, {
      dispatchId: "disp-1",
      step: "task",
      role: "implementer",
      agent: "claude",
      model: "claude-sonnet-4-6",
      specFile: validSpec,
      now: t1,
    });
    expect(recorded).toEqual({
      dispatchId: "disp-1",
      step: "task",
      role: "implementer",
      agent: "claude",
      model: "claude-sonnet-4-6",
      specFile: realpathSync(validSpec),
      recordedAt: "2026-12-30T10:00:00.000Z",
    });

    // Idempotent upsert with same dispatchId.
    const t2 = new Date("2026-12-30T10:01:00.000Z");
    const updated = recordDispatch(root, {
      dispatchId: "disp-1",
      step: "task",
      role: "implementer",
      agent: "antigravity",
      model: "gemini-3",
      specFile: validSpec,
      now: t2,
    });
    expect(load(root)?.dispatches).toEqual([updated]);

    // Second distinct dispatchId appends.
    const second = recordDispatch(root, {
      dispatchId: "disp-2",
      step: "review",
      role: "correctness",
      now: new Date("2026-12-30T10:02:00.000Z"),
    });
    expect(load(root)?.dispatches).toEqual([updated, second]);

    // remember() logged ["dispatch", "record", dispatchId] with outcome.
    const logPath = join(stateDirectory(root), "fast.jsonl");
    const events = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string[]; outcome?: unknown });
    expect(events.map((event) => event.command)).toEqual([
      ["dispatch", "record", "disp-1"],
      ["dispatch", "record", "disp-1"],
      ["dispatch", "record", "disp-2"],
    ]);
    expect(events[0]?.outcome).toEqual(recorded);
    expect(events[1]?.outcome).toEqual(updated);
    expect(events[2]?.outcome).toEqual(second);

    // Refuses once run is done.
    save(root, { ...load(root)!, done: true });
    expect(() =>
      recordDispatch(root, { dispatchId: "disp-3", step: "task", role: "implementer" }),
    ).toThrow(/no delivery run/i);
  });
});
