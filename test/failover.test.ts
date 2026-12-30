import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import {
  clearFailover,
  failoverStatus,
  parseAgentSpec,
  resolveFailoverAgent,
  setFailover,
} from "../src/core/failover.ts";
import {
  parseAgentSpec as prepareParseAgentSpec,
  prepare,
  summarizePrepareOutcome,
} from "../src/core/prepare.ts";
import { acquirePorts } from "../src/core/resources.ts";
import { load, save, start, type PullRequestLike } from "../src/core/run.ts";
import { stateDirectory } from "../src/core/workspace.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;
let savedSkillRoots: string | undefined;

const NOW = new Date("2026-12-30T01:00:00.000Z");
const LATER_1H = "2026-12-30T02:00:00.000Z";
const LATER_2H = "2026-12-30T03:00:00.000Z";
const AFTER_1H = new Date("2026-12-30T02:00:01.000Z");
const AFTER_2H = new Date("2026-12-30T03:00:01.000Z");

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeFile(filePath: string, content: string): string {
  mkdirSync(dirname(filePath), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  return filePath;
}

function initRepoWithOrigin(opts?: { configToml?: string }): { root: string; remote: string } {
  const remote = makeTempDir("servo-failover-remote-");
  const root = makeTempDir("servo-failover-repo-");
  git(remote, "init", "--bare", "-b", "main");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", remote);

  writeFile(join(root, "README.md"), "# Test Repo\n");
  if (opts?.configToml) {
    writeFile(join(root, ".servo", "config.toml"), opts.configToml);
  }
  git(root, "add", ".");
  git(root, "commit", "-m", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return { root, remote };
}

function commitFile(root: string, relPath: string, content: string, message: string): string {
  writeFile(join(root, relPath), content);
  git(root, "add", relPath);
  git(root, "commit", "-m", message);
  return head(root);
}

function createBranchWithArtifact(
  root: string,
  branchName: string,
  relPath: string,
  content: string,
  mode: "full" | "fast",
): string {
  git(root, "checkout", "-b", branchName);
  commitFile(root, relPath, content, `add ${relPath}`);
  const blob = git(root, "rev-parse", `HEAD:${relPath}`).trim();
  recordApproval({
    root,
    artifactPath: relPath,
    mode,
    allowedRuleFiles: [],
    reviewPlan: false,
    autoMerge: false,
    source: "chat",
    isTty: false,
  });
  return blob;
}

function makeOpenPr(prHead: string, number = 42): PullRequestLike {
  return {
    number,
    url: `https://github.com/example/repo/pull/${number}`,
    state: "OPEN",
    baseRefName: "main",
    headRefOid: prHead,
  };
}

function sampleSpec(): string {
  return [
    "# Sample Spec",
    "",
    "**Rule files changed:** none",
    "",
    "## Must",
    "",
    "- Implement greeting cleanly.",
    "",
  ].join("\n");
}

function samplePlan(tasksMarkdown: string): string {
  return [
    "# Sample Plan",
    "",
    "**Spec:** `docs/specs/sample.md`",
    "**Rule files changed:** none",
    "",
    tasksMarkdown,
    "",
  ].join("\n");
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  savedSkillRoots = process.env.SERVO_SKILL_ROOTS;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-failover-state-");
  process.env.SERVO_SKILL_ROOTS = makeTempDir("servo-failover-skills-");
});

afterEach(() => {
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  if (savedSkillRoots === undefined) {
    delete process.env.SERVO_SKILL_ROOTS;
  } else {
    process.env.SERVO_SKILL_ROOTS = savedSkillRoots;
  }
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("failover cooldown store", () => {
  test("re-exports parseAgentSpec from prepare.ts identically", () => {
    expect(prepareParseAgentSpec).toBe(parseAgentSpec);
    expect(parseAgentSpec("claude:sonnet:high")).toEqual({
      agent: "claude",
      model: "sonnet",
      effort: "high",
    });
  });

  test("rejects invalid provider names, missing timezone offsets, and timestamps <= now", () => {
    expect(() => setFailover("", { until: LATER_1H, now: NOW })).toThrow(/provider/i);
    expect(() => setFailover("Claude!", { until: LATER_1H, now: NOW })).toThrow(/provider/i);
    expect(() => setFailover("bad provider", { until: LATER_1H, now: NOW })).toThrow(/provider/i);

    expect(() => setFailover("claude", { until: "2026-12-30T05:00:00", now: NOW })).toThrow(
      /timezone|iso/i,
    );
    expect(() => setFailover("claude", { until: "not-a-timestamp", now: NOW })).toThrow(
      /timezone|iso/i,
    );
    expect(() => setFailover("claude", { until: NOW.toISOString(), now: NOW })).toThrow(
      /future|after/i,
    );
    expect(() => setFailover("claude", { until: "2026-12-30T00:59:59.000Z", now: NOW })).toThrow(
      /future|after/i,
    );
  });

  test("normalizes timezone offsets to UTC, auto-prunes expired cooldowns, and computes exhausted/wakeAt", () => {
    const { root } = initRepoWithOrigin({
      configToml: [
        "schema_version = 1",
        "",
        "[agents]",
        'default = "claude:sonnet"',
        'failover = "antigravity"',
        "",
      ].join("\n"),
    });
    const config = loadBaseConfig(root);

    // 2026-12-30T04:00:00+02:00 == 2026-12-30T02:00:00.000Z
    const claudeCooldown = setFailover("claude", {
      until: "2026-12-30T04:00:00+02:00",
      reason: "5h window exhausted",
      now: NOW,
    });
    expect(claudeCooldown.provider).toBe("claude");
    expect(claudeCooldown.until).toBe(LATER_1H);
    expect(claudeCooldown.reason).toBe("5h window exhausted");

    const single = failoverStatus({ config, now: NOW });
    expect(single.active).toHaveLength(1);
    expect(single.exhausted).toBe(false);
    expect(single.wakeAt).toBe(LATER_1H);

    // Both primary and backup cooling down -> exhausted with earliest wakeAt
    setFailover("antigravity", {
      until: LATER_2H,
      reason: "quota exceeded",
      now: NOW,
    });
    const both = failoverStatus({ config, now: NOW });
    expect(both.active).toHaveLength(2);
    expect(both.exhausted).toBe(true);
    expect(both.wakeAt).toBe(LATER_1H);

    // Auto-prune claude after 1h; antigravity remains active
    const pruned = failoverStatus({ config, now: AFTER_1H });
    expect(pruned.active.map((entry) => entry.provider)).toEqual(["antigravity"]);
    expect(pruned.exhausted).toBe(false);
    expect(pruned.wakeAt).toBe(LATER_2H);

    // Verify clearFailover for single provider and all
    const clearedOne = clearFailover("antigravity");
    expect(clearedOne).toEqual({ cleared: 1, provider: "antigravity" });
    expect(failoverStatus({ config, now: NOW }).active).toEqual([]);

    setFailover("claude", { until: LATER_1H, now: NOW });
    setFailover("antigravity", { until: LATER_2H, now: NOW });
    expect(clearFailover()).toEqual({ cleared: 2, provider: null });
    expect(failoverStatus({ config, now: NOW }).active).toEqual([]);
  });

  test("setFailover logs a failover entry to <slug>.jsonl without consuming retry rounds", () => {
    const { root } = initRepoWithOrigin();
    createBranchWithArtifact(
      root,
      "feat/failover-audit",
      "docs/plans/sample.md",
      samplePlan("### Task 1: Build\n- [ ] Do work\n"),
      "fast",
    );
    const run = start(root, "docs/plans/sample.md");
    const roundsBefore = structuredClone(run.rounds);

    setFailover("claude", {
      until: LATER_1H,
      reason: "429 rate limit",
      root,
      now: NOW,
    });

    const after = load(root)!;
    expect(after.rounds).toEqual(roundsBefore);

    const logPath = join(stateDirectory(root), "sample.jsonl");
    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(1);
    expect(entries[0]!.command).toEqual(["failover", "set", "claude"]);
    expect(entries[0]!.outcome).toEqual({
      provider: "claude",
      until: LATER_1H,
      reason: "429 rate limit",
    });
  });

  test("resolveFailoverAgent leaves healthy providers untouched and falls back when rate-limited", () => {
    const { root } = initRepoWithOrigin({
      configToml: [
        "schema_version = 1",
        "",
        "[agents]",
        'default = "claude:sonnet"',
        'failover = "antigravity"',
        "",
      ].join("\n"),
    });
    const config = loadBaseConfig(root);

    const healthy = resolveFailoverAgent(
      "implementer",
      { agent: "claude", model: "sonnet", effort: "high" },
      config,
      { now: NOW },
    );
    expect(healthy).toEqual({
      spec: { agent: "claude", model: "sonnet", effort: "high" },
      failover: null,
    });

    setFailover("claude", { until: LATER_1H, reason: "limit hit", now: NOW });
    const rerouted = resolveFailoverAgent(
      "implementer",
      { agent: "claude", model: "sonnet", effort: "high" },
      config,
      { now: NOW },
    );
    expect(rerouted).toEqual({
      spec: { agent: "antigravity", model: null, effort: null },
      failover: {
        from: "claude",
        to: "antigravity",
        until: LATER_1H,
        reason: "limit hit",
      },
    });
  });
});

describe("prepare failover and leased port wiring", () => {
  test("routes implementer to failover provider, bypasses on explicit --agent, fails closed when exhausted, and resumes after expiry", () => {
    const { root } = initRepoWithOrigin({
      configToml: [
        "schema_version = 1",
        "",
        "[agents]",
        'default = "claude:sonnet"',
        'failover = "antigravity"',
        "",
        "[agents.roles]",
        'implementer = "claude:sonnet:high"',
        "",
      ].join("\n"),
    });
    createBranchWithArtifact(
      root,
      "feat/task-failover",
      "docs/plans/sample.md",
      samplePlan("### Task 1: Build\n- [ ] Write code\n"),
      "fast",
    );
    start(root, "docs/plans/sample.md");

    setFailover("claude", { until: LATER_1H, reason: "quota window", now: NOW });

    const manifest = prepare(root, { step: "task", now: NOW });
    const dispatch = manifest.batches.flat()[0]!;
    expect(dispatch.agent).toBe("antigravity");
    expect(dispatch.model).toBeNull();
    expect(dispatch.effort).toBeNull();
    expect(dispatch.failover).toEqual({
      from: "claude",
      to: "antigravity",
      until: LATER_1H,
      reason: "quota window",
    });

    const summary = summarizePrepareOutcome(manifest);
    const summaryDispatch = (summary.dispatches as Array<Record<string, unknown>>)[0]!;
    expect(summaryDispatch.failover).toEqual(dispatch.failover);

    // Explicit --agent overrides failover
    const manual = prepare(root, { step: "task", agent: "claude:opus", now: NOW });
    const manualDispatch = manual.batches.flat()[0]!;
    expect(manualDispatch.agent).toBe("claude");
    expect(manualDispatch.model).toBe("opus");
    expect(manualDispatch.effort).toBeNull();
    expect(manualDispatch.failover).toBeUndefined();

    // Both providers exhausted -> fail closed with earliest wakeAt
    setFailover("antigravity", { until: LATER_2H, reason: "backup empty", now: NOW });
    expect(() => prepare(root, { step: "task", now: NOW })).toThrow(LATER_1H);

    // After claude cooldown expires (now > LATER_1H), automatically resumes claude:sonnet:high
    const resumed = prepare(root, { step: "task", now: AFTER_1H });
    const resumedDispatch = resumed.batches.flat()[0]!;
    expect(resumedDispatch.agent).toBe("claude");
    expect(resumedDispatch.model).toBe("sonnet");
    expect(resumedDispatch.effort).toBe("high");
    expect(resumedDispatch.failover).toBeUndefined();

    // After both expire, everything is clean
    expect(failoverStatus({ now: AFTER_2H }).active).toEqual([]);
  });

  test("dual plan_checkers failover both ways while keeping 2 checkers active", () => {
    const { root } = initRepoWithOrigin({
      configToml: [
        "schema_version = 1",
        "",
        "[agents]",
        'default = "claude:sonnet"',
        'failover = "antigravity"',
        'plan_checkers = ["claude:opus", "antigravity"]',
        "",
      ].join("\n"),
    });
    createBranchWithArtifact(
      root,
      "feat/check-failover",
      "docs/specs/sample.md",
      sampleSpec(),
      "full",
    );
    start(root, "docs/specs/sample.md");
    commitFile(
      root,
      "docs/plans/sample.md",
      samplePlan("### Task 1: Build\n- [ ] Do it\n"),
      "draft plan",
    );

    // Forward fallback: claude cooling down -> both checkers run on antigravity
    setFailover("claude", { until: LATER_1H, reason: "rate limit", now: NOW });
    const forward = prepare(root, { step: "check-plan", now: NOW }).batches.flat();
    expect(forward).toHaveLength(2);
    expect(forward.map((d) => ({ agent: d.agent, model: d.model, effort: d.effort }))).toEqual([
      { agent: "antigravity", model: null, effort: null },
      { agent: "antigravity", model: null, effort: null },
    ]);
    expect(forward[0]!.failover).toEqual({
      from: "claude",
      to: "antigravity",
      until: LATER_1H,
      reason: "rate limit",
    });
    expect(forward[1]!.failover).toBeUndefined();

    // Reverse fallback: antigravity cooling down, claude healthy -> backup slot routes to claude
    clearFailover();
    setFailover("antigravity", { until: LATER_1H, reason: "antigravity busy", now: NOW });
    const reverse = prepare(root, { step: "check-plan", now: NOW }).batches.flat();
    expect(reverse).toHaveLength(2);
    expect(reverse.map((d) => ({ agent: d.agent, model: d.model, effort: d.effort }))).toEqual([
      { agent: "claude", model: "opus", effort: null },
      { agent: "claude", model: "sonnet", effort: null },
    ]);
    expect(reverse[0]!.failover).toBeUndefined();
    expect(reverse[1]!.failover).toEqual({
      from: "antigravity",
      to: "claude",
      until: LATER_1H,
      reason: "antigravity busy",
    });
  });

  test("injects leased port block env vars and spec-file context on writable steps only", () => {
    const { root } = initRepoWithOrigin({
      configToml: [
        "schema_version = 1",
        "",
        "[verification]",
        "ports_per_worktree = 10",
        "port_range_start = 18000",
        "port_range_end = 18099",
        "",
      ].join("\n"),
    });
    const initPlan = samplePlan("### Task 1: Server\n- [ ] Start server\n");
    createBranchWithArtifact(root, "feat/ports-prepare", "docs/plans/sample.md", initPlan, "fast");
    const run = start(root, "docs/plans/sample.md");

    const lease = acquirePorts(root, {
      probe: false,
      now: NOW,
      orcaRunner: () => ({ ok: true, stdout: '{"ok":true,"result":{"ports":[]}}', stderr: "" }),
    });
    expect(lease.basePort).toBe(18000);
    expect(lease.portCount).toBe(10);

    // Writable step: task -> injects SERVO_PORT_* env and leasedPorts line in Section 2
    const taskManifest = prepare(root, { step: "task", now: NOW });
    const taskDispatch = taskManifest.batches.flat()[0]!;
    expect(taskDispatch.env.SERVO_PORT_BASE).toBe("18000");
    expect(taskDispatch.env.SERVO_PORT_COUNT).toBe("10");
    expect(taskDispatch.env.SERVO_PORT_0).toBe("18000");
    expect(taskDispatch.env.SERVO_PORT_9).toBe("18009");
    expect(taskDispatch.env.SERVO_PORTS).toBe(
      "18000,18001,18002,18003,18004,18005,18006,18007,18008,18009",
    );
    const taskSpecText = readFileSync(taskDispatch.specFile, "utf8");
    expect(taskSpecText).toContain("leasedPorts");
    expect(taskSpecText).toContain("18000..18009");
    expect(taskSpecText).toContain("SERVO_PORT_BASE=18000");
    expect(taskSpecText).toContain("SERVO_PORT_COUNT=10");

    // Override env layers on top of leased port env
    const overridden = prepare(root, {
      step: "task",
      now: NOW,
      overrides: { env: () => ({ SERVO_PORT_BASE: "custom", EXTRA: "1" }) },
    }).batches.flat()[0]!;
    expect(overridden.env.SERVO_PORT_BASE).toBe("custom");
    expect(overridden.env.SERVO_PORT_0).toBe("18000");
    expect(overridden.env.EXTRA).toBe("1");

    // Read-only step: review -> does NOT inject SERVO_PORT_* env vars or leasedPorts
    const doneHead = commitFile(
      root,
      "docs/plans/sample.md",
      samplePlan("### Task 1: Server\n- [x] Start server\n"),
      "complete task 1",
    );
    save(root, {
      ...run,
      head: doneHead,
      ci: { head: doneHead, result: "passed", runId: 12, attempt: 1 },
    });
    const reviewManifest = prepare(root, {
      step: "review",
      now: NOW,
      findPr: () => makeOpenPr(doneHead),
    });
    for (const reviewDispatch of reviewManifest.batches.flat()) {
      expect(reviewDispatch.env.SERVO_PORT_BASE).toBeUndefined();
      expect(reviewDispatch.env.SERVO_PORT_COUNT).toBeUndefined();
      expect(reviewDispatch.env.SERVO_PORT_0).toBeUndefined();
      expect(readFileSync(reviewDispatch.specFile, "utf8")).not.toContain("leasedPorts");
    }
  });
});
