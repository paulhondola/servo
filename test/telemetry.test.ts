import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git } from "../src/adapters/git.ts";
import { failoverStatus, setFailover } from "../src/core/failover.ts";
import {
  queryStats,
  recordFailoverEvent,
  recordRunTelemetry,
  telemetryDbPath,
  type RunTelemetryInput,
} from "../src/core/telemetry.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

const NOW = new Date("2026-12-30T12:00:00.000Z");
const LATER_1H = "2026-12-30T13:00:00.000Z";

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

function initRepo(name: string): string {
  const root = makeTempDir("servo-telemetry-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  writeFile(join(root, "README.md"), "# Test\n");
  writeFile(
    join(root, ".servo", "config.toml"),
    [
      "schema_version = 1",
      `name = "${name}"`,
      "",
      "[agents]",
      'default = "claude:sonnet"',
      'failover = "antigravity"',
      "",
    ].join("\n"),
  );
  git(root, "add", ".");
  git(root, "commit", "-m", "initial commit");
  return root;
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-telemetry-state-");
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

describe("telemetry.sqlite", () => {
  test("queryStats returns zeroed stats without creating telemetry.sqlite when missing", () => {
    const dbPath = telemetryDbPath();
    expect(existsSync(dbPath)).toBe(false);

    const stats = queryStats();
    expect(existsSync(dbPath)).toBe(false);
    expect(stats).toEqual({
      filters: { repo: null, since: null, limit: 10 },
      runs: {
        total: 0,
        withRetro: 0,
        full: 0,
        fast: 0,
        outcomes: {
          auto_merged: 0,
          held_merged: 0,
          merged_before_ready: 0,
        },
        autoMergeRate: null,
        medianCycleSeconds: null,
        p90CycleSeconds: null,
        avgTasks: null,
        avgRounds: { plan: null, ci: null, review: null },
        avgLandingLaps: null,
        avgBlockers: null,
        postMergeFixesTotal: 0,
        laterFalloutTotal: 0,
      },
      reviewers: [],
      skills: [],
      failovers: { total: 0, byProvider: {}, recent: [] },
      recentRuns: [],
    });
  });

  test("a run without a report counts as a run, and never erases a report that was stored", () => {
    const run: RunTelemetryInput = {
      runKey: "alpha#11@start",
      repo: "alpha",
      phase: "auth",
      branch: "feat/auth",
      prNumber: 11,
      prUrl: "https://github.com/org/alpha/pull/11",
      mode: "full",
      outcome: "auto_merged",
      startedAt: "2026-12-29T08:00:00.000Z",
      archivedAt: "2026-12-29T10:00:00.000Z",
      cycleSeconds: 7200,
      taskCount: 1,
      planRounds: 1,
      ciRounds: 1,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 0,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 0,
      report: null,
    };
    recordRunTelemetry(run);
    expect(queryStats().runs).toMatchObject({ total: 1, withRetro: 0 });
    expect(() => recordRunTelemetry({ ...run, report: { path: "a.md", commit: "" } })).toThrow(
      /report\.commit/,
    );
    recordRunTelemetry({ ...run, report: { path: "docs/retros/a.md", commit: "abc" } });
    recordRunTelemetry(run);
    expect(queryStats().runs).toMatchObject({ total: 1, withRetro: 1 });
  });

  test("recordRunTelemetry writes all tables atomically and upserts idempotently on runKey", () => {
    const runKey = "alpha#10@2026-12-29T08:00:00.000Z";

    const first = recordRunTelemetry({
      runKey,
      repo: "alpha",
      phase: "auth",
      branch: "feat/auth",
      prNumber: 10,
      prUrl: "https://github.com/org/alpha/pull/10",
      mode: "full",
      outcome: "auto_merged",
      startedAt: "2026-12-29T08:00:00.000Z",
      archivedAt: "2026-12-29T10:00:00.000Z",
      cycleSeconds: 7200,
      taskCount: 4,
      planRounds: 2,
      ciRounds: 1,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 2,
      blockersWaived: 1,
      blockersDeferred: 0,
      failoverCount: 1,
      postMergeFixes: 1,
      laterFallout: 0,
      report: { path: "docs/retros/2026-12-29-auth.md", commit: "abc1234" },
      reviewerScores: [
        { role: "correctness", confirmed: 2, falseAlarm: 1, missed: 0, unchecked: 0 },
      ],
      skillAudits: [
        {
          dispatchId: "disp-1",
          role: "implementer",
          skillName: "tdd",
          required: true,
          verdict: "verified",
        },
        {
          dispatchId: "disp-2",
          role: "testing",
          skillName: "verify",
          required: true,
          verdict: "unverified_claim",
        },
      ],
    });
    expect(first).toEqual({ runKey });

    // Re-record same runKey with updated metrics and different child rows.
    const second = recordRunTelemetry({
      runKey,
      repo: "alpha",
      phase: "auth",
      branch: "feat/auth",
      prNumber: 10,
      prUrl: "https://github.com/org/alpha/pull/10",
      mode: "full",
      outcome: "held_merged",
      startedAt: "2026-12-29T08:00:00.000Z",
      archivedAt: "2026-12-29T10:05:00.000Z",
      cycleSeconds: 7500,
      taskCount: 4,
      planRounds: 2,
      ciRounds: 2,
      reviewRounds: 1,
      landingLaps: 2,
      blockersTotal: 3,
      blockersWaived: 1,
      blockersDeferred: 1,
      failoverCount: 1,
      postMergeFixes: 2,
      laterFallout: 1,
      report: { path: "docs/retros/2026-12-29-auth.md", commit: "def5678" },
      reviewerScores: [{ role: "security", confirmed: 1, falseAlarm: 0, missed: 1, unchecked: 2 }],
      skillAudits: [
        {
          dispatchId: "disp-1",
          role: "implementer",
          skillName: "tdd",
          required: true,
          verdict: "verified",
        },
      ],
    });
    expect(second).toEqual({ runKey });

    const db = new Database(telemetryDbPath(), { readonly: true });
    try {
      const runsCount = (db.prepare("SELECT COUNT(*) AS n FROM runs").get() as { n: number }).n;
      const scoresCount = (
        db.prepare("SELECT COUNT(*) AS n FROM reviewer_scores").get() as { n: number }
      ).n;
      const auditsCount = (
        db.prepare("SELECT COUNT(*) AS n FROM skill_audits").get() as { n: number }
      ).n;
      expect(runsCount).toBe(1);
      expect(scoresCount).toBe(1);
      expect(auditsCount).toBe(1);
    } finally {
      db.close();
    }

    const stats = queryStats();
    expect(stats.runs.outcomes).toEqual({
      auto_merged: 0,
      held_merged: 1,
      merged_before_ready: 0,
    });
    expect(stats.runs.postMergeFixesTotal).toBe(2);
    expect(stats.runs.laterFalloutTotal).toBe(1);
    expect(stats.reviewers).toEqual([
      {
        role: "security",
        runs: 1,
        confirmed: 1,
        falseAlarm: 0,
        missed: 1,
        unchecked: 2,
        precision: 1,
      },
    ]);
    expect(stats.skills).toEqual([
      {
        skillName: "tdd",
        total: 1,
        verified: 1,
        unverifiedClaim: 0,
        missedRequired: 0,
        notApplicableClaimed: 0,
        transcriptUnavailable: 0,
        verifiedRate: 1,
        avgBlockersWhenVerified: 3,
        avgBlockersWhenUnverified: null,
      },
    ]);
  });

  test("queryStats computes exact rates, percentiles, reviewer precision, and skill correlations", () => {
    // 4 runs with cycleSeconds: [100, 200, 300, 400] -> median 250, p90 400
    recordRunTelemetry({
      runKey: "alpha#1@2026-12-20T00:00:00.000Z",
      repo: "alpha",
      phase: "p1",
      branch: "feat/p1",
      prNumber: 1,
      prUrl: "https://github.com/org/alpha/pull/1",
      mode: "full",
      outcome: "auto_merged",
      startedAt: "2026-12-20T00:00:00.000Z",
      archivedAt: "2026-12-20T01:00:00.000Z",
      cycleSeconds: 100,
      taskCount: 2,
      planRounds: 1,
      ciRounds: 1,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 1,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 0,
      report: { path: "docs/retros/p1.md", commit: "aaa1111" },
      reviewerScores: [
        { role: "correctness", confirmed: 3, falseAlarm: 1, missed: 0 },
        { role: "testing", confirmed: 0, falseAlarm: 0, missed: 2, unchecked: 1 },
      ],
      skillAudits: [
        { role: "impl", skillName: "tdd", required: true, verdict: "verified" },
        { role: "impl", skillName: "tdd", required: true, verdict: "verified" },
        { role: "impl", skillName: "docs", required: false, verdict: "missed_recommended" },
      ],
    });
    recordRunTelemetry({
      runKey: "alpha#2@2026-12-21T00:00:00.000Z",
      repo: "alpha",
      phase: "p2",
      branch: "feat/p2",
      prNumber: 2,
      prUrl: "https://github.com/org/alpha/pull/2",
      mode: "fast",
      outcome: "auto_merged",
      startedAt: "2026-12-21T00:00:00.000Z",
      archivedAt: "2026-12-21T01:00:00.000Z",
      cycleSeconds: 200,
      taskCount: 4,
      planRounds: 0,
      ciRounds: 2,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 3,
      blockersWaived: 1,
      blockersDeferred: 0,
      failoverCount: 1,
      report: { path: "docs/retros/p2.md", commit: "bbb2222" },
      reviewerScores: [{ role: "correctness", confirmed: 1, falseAlarm: 1, missed: 1 }],
      skillAudits: [
        // Both verified and missed_required in same run -> counts under unverified/missed bucket
        { role: "impl", skillName: "tdd", required: true, verdict: "verified" },
        { role: "impl", skillName: "tdd", required: true, verdict: "missed_required" },
        { role: "impl", skillName: "ui", required: true, verdict: "not_applicable_claimed" },
      ],
    });
    recordRunTelemetry({
      runKey: "alpha#3@2026-12-22T00:00:00.000Z",
      repo: "alpha",
      phase: "p3",
      branch: "feat/p3",
      prNumber: 3,
      prUrl: "https://github.com/org/alpha/pull/3",
      mode: "full",
      outcome: "held_merged",
      startedAt: "2026-12-22T00:00:00.000Z",
      archivedAt: "2026-12-22T01:00:00.000Z",
      cycleSeconds: 300,
      taskCount: 6,
      planRounds: 2,
      ciRounds: 1,
      reviewRounds: 2,
      landingLaps: 3,
      blockersTotal: 5,
      blockersWaived: 0,
      blockersDeferred: 1,
      failoverCount: 0,
      report: { path: "docs/retros/p3.md", commit: "ccc3333" },
      skillAudits: [
        { role: "impl", skillName: "tdd", required: true, verdict: "unverified_claim" },
        { role: "impl", skillName: "ui", required: true, verdict: "transcript_unavailable" },
      ],
    });
    recordRunTelemetry({
      runKey: "alpha#4@2026-12-23T00:00:00.000Z",
      repo: "alpha",
      phase: "p4",
      branch: "feat/p4",
      prNumber: 4,
      prUrl: "https://github.com/org/alpha/pull/4",
      mode: "fast",
      outcome: "merged_before_ready",
      startedAt: "2026-12-23T00:00:00.000Z",
      archivedAt: "2026-12-23T01:00:00.000Z",
      cycleSeconds: 400,
      taskCount: 0,
      planRounds: 1,
      ciRounds: 0,
      reviewRounds: 0,
      landingLaps: 0,
      blockersTotal: 3,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 0,
      report: { path: "docs/retros/p4.md", commit: "ddd4444" },
      skillAudits: [{ role: "impl", skillName: "tdd", required: true, verdict: "verified" }],
    });

    const stats = queryStats();
    expect(stats.runs).toEqual({
      total: 4,
      withRetro: 4,
      full: 2,
      fast: 2,
      outcomes: {
        auto_merged: 2,
        held_merged: 1,
        merged_before_ready: 1,
      },
      autoMergeRate: 0.5,
      medianCycleSeconds: 250,
      p90CycleSeconds: 400,
      avgTasks: 3,
      avgRounds: { plan: 1, ci: 1, review: 1 },
      avgLandingLaps: 1.25,
      avgBlockers: 3,
      postMergeFixesTotal: 0,
      laterFalloutTotal: 0,
    });

    expect(stats.reviewers).toEqual([
      {
        role: "correctness",
        runs: 2,
        confirmed: 4,
        falseAlarm: 2,
        missed: 1,
        unchecked: 0,
        precision: 0.6667,
      },
      {
        role: "testing",
        runs: 1,
        confirmed: 0,
        falseAlarm: 0,
        missed: 2,
        unchecked: 1,
        precision: null,
      },
    ]);

    const bySkill = new Map(stats.skills.map((s) => [s.skillName, s]));
    expect(bySkill.get("tdd")).toEqual({
      skillName: "tdd",
      total: 6,
      verified: 4,
      unverifiedClaim: 1,
      missedRequired: 1,
      notApplicableClaimed: 0,
      transcriptUnavailable: 0,
      verifiedRate: 0.6667,
      // Verified-only runs: p1 (blockers=1), p4 (blockers=3) -> mean 2
      avgBlockersWhenVerified: 2,
      // Unverified/missed runs: p2 (blockers=3), p3 (blockers=5) -> mean 4
      avgBlockersWhenUnverified: 4,
    });
    expect(bySkill.get("ui")).toEqual({
      skillName: "ui",
      total: 2,
      verified: 0,
      unverifiedClaim: 0,
      missedRequired: 0,
      notApplicableClaimed: 1,
      transcriptUnavailable: 1,
      verifiedRate: null,
      avgBlockersWhenVerified: null,
      avgBlockersWhenUnverified: null,
    });
    expect(bySkill.get("docs")).toEqual({
      skillName: "docs",
      total: 1,
      verified: 0,
      unverifiedClaim: 0,
      missedRequired: 0,
      notApplicableClaimed: 0,
      transcriptUnavailable: 0,
      verifiedRate: null,
      avgBlockersWhenVerified: null,
      avgBlockersWhenUnverified: null,
    });
  });

  test("queryStats filters by repo, since, and limit and rejects invalid options", () => {
    recordRunTelemetry({
      runKey: "alpha#1@old",
      repo: "alpha",
      phase: "old",
      branch: "feat/old",
      prNumber: 1,
      prUrl: "https://github.com/org/alpha/pull/1",
      mode: "fast",
      outcome: "auto_merged",
      startedAt: "2026-12-01T00:00:00.000Z",
      archivedAt: "2026-12-01T01:00:00.000Z",
      cycleSeconds: 100,
      taskCount: 1,
      planRounds: 0,
      ciRounds: 1,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 0,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 0,
      report: { path: "docs/retros/old.md", commit: "111" },
    });
    recordRunTelemetry({
      runKey: "alpha#2@new",
      repo: "alpha",
      phase: "new-a",
      branch: "feat/new-a",
      prNumber: 2,
      prUrl: "https://github.com/org/alpha/pull/2",
      mode: "fast",
      outcome: "auto_merged",
      startedAt: "2026-12-26T00:00:00.000Z",
      archivedAt: "2026-12-26T01:00:00.000Z",
      cycleSeconds: 200,
      taskCount: 2,
      planRounds: 0,
      ciRounds: 1,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 1,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 0,
      report: { path: "docs/retros/new-a.md", commit: "222" },
    });
    recordRunTelemetry({
      runKey: "alpha#3@newest",
      repo: "alpha",
      phase: "new-b",
      branch: "feat/new-b",
      prNumber: 3,
      prUrl: "https://github.com/org/alpha/pull/3",
      mode: "full",
      outcome: "held_merged",
      startedAt: "2026-12-28T00:00:00.000Z",
      archivedAt: "2026-12-28T01:00:00.000Z",
      cycleSeconds: 300,
      taskCount: 3,
      planRounds: 1,
      ciRounds: 1,
      reviewRounds: 1,
      landingLaps: 1,
      blockersTotal: 2,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 1,
      report: { path: "docs/retros/new-b.md", commit: "333" },
    });
    recordRunTelemetry({
      runKey: "beta#1@new",
      repo: "beta",
      phase: "other",
      branch: "feat/other",
      prNumber: 1,
      prUrl: "https://github.com/org/beta/pull/1",
      mode: "full",
      outcome: "auto_merged",
      startedAt: "2026-12-29T00:00:00.000Z",
      archivedAt: "2026-12-29T01:00:00.000Z",
      cycleSeconds: 500,
      taskCount: 5,
      planRounds: 2,
      ciRounds: 2,
      reviewRounds: 2,
      landingLaps: 2,
      blockersTotal: 9,
      blockersWaived: 0,
      blockersDeferred: 0,
      failoverCount: 0,
      report: { path: "docs/retros/other.md", commit: "444" },
    });

    recordFailoverEvent({
      occurredAt: "2026-12-01T00:00:00.000Z",
      repo: "alpha",
      fromProvider: "claude",
      toProvider: "antigravity",
      until: "2026-12-01T01:00:00.000Z",
      reason: "old limit",
    });
    recordFailoverEvent({
      occurredAt: "2026-12-28T00:00:00.000Z",
      repo: "alpha",
      fromProvider: "claude",
      toProvider: "antigravity",
      until: "2026-12-28T01:00:00.000Z",
      reason: "recent alpha 1",
    });
    recordFailoverEvent({
      occurredAt: "2026-12-29T00:00:00.000Z",
      repo: "alpha",
      fromProvider: "antigravity",
      toProvider: "claude",
      until: "2026-12-29T01:00:00.000Z",
      reason: "recent alpha 2",
    });
    recordFailoverEvent({
      occurredAt: "2026-12-29T02:00:00.000Z",
      repo: "beta",
      fromProvider: "claude",
      toProvider: "antigravity",
      until: "2026-12-29T03:00:00.000Z",
      reason: "recent beta",
    });

    const filtered = queryStats({ repo: "alpha", since: "7d", limit: 1, now: NOW });
    expect(filtered.filters).toEqual({
      repo: "alpha",
      since: "2026-12-23T12:00:00.000Z",
      limit: 1,
    });
    expect(filtered.runs.total).toBe(2);
    expect(filtered.recentRuns).toHaveLength(1);
    expect(filtered.recentRuns[0]!.runKey).toBe("alpha#3@newest");
    expect(filtered.failovers.total).toBe(2);
    expect(filtered.failovers.byProvider).toEqual({ antigravity: 1, claude: 1 });
    expect(filtered.failovers.recent).toHaveLength(1);
    expect(filtered.failovers.recent[0]!.reason).toBe("recent alpha 2");

    // ISO-8601 since with explicit timezone offset is accepted and normalized
    const isoFiltered = queryStats({ repo: "alpha", since: "2026-12-28T02:00:00+02:00" });
    expect(isoFiltered.filters.since).toBe("2026-12-28T00:00:00.000Z");
    expect(isoFiltered.runs.total).toBe(1);
    expect(isoFiltered.failovers.total).toBe(2);

    // Invalid filters fail closed
    expect(() => queryStats({ since: "yesterday" })).toThrow(/since/i);
    expect(() => queryStats({ since: "0d" })).toThrow(/since/i);
    expect(() => queryStats({ since: "-3d" })).toThrow(/since/i);
    expect(() => queryStats({ since: "2026-12-28" })).toThrow(/since/i);
    expect(() => queryStats({ since: "200000000d" })).toThrow(/since|out of range/i);
    expect(() => queryStats({ limit: 0 })).toThrow(/limit/i);
    expect(() => queryStats({ limit: 101 })).toThrow(/limit/i);
    expect(() => queryStats({ limit: 1.5 })).toThrow(/limit/i);
  });

  test("setFailover records a live failover_events row visible in queryStats", () => {
    const root = initRepo("demo-app");

    setFailover("claude", {
      until: LATER_1H,
      reason: "429",
      root,
      now: NOW,
    });

    const stats = queryStats();
    expect(stats.failovers.total).toBe(1);
    expect(stats.failovers.byProvider).toEqual({ claude: 1 });
    expect(stats.failovers.recent).toEqual([
      {
        occurredAt: NOW.toISOString(),
        repo: "demo-app",
        phase: null,
        fromProvider: "claude",
        toProvider: "antigravity",
        until: LATER_1H,
        reason: "429",
      },
    ]);
  });

  test("setFailover isolates telemetry write failures so cooldowns still persist", () => {
    const dbPath = telemetryDbPath();
    mkdirSync(dbPath, { recursive: true });

    const cooldown = setFailover("claude", {
      until: LATER_1H,
      reason: "quota hit",
      now: NOW,
    });
    expect(cooldown.provider).toBe("claude");
    expect(cooldown.until).toBe(LATER_1H);

    const status = failoverStatus({ now: NOW });
    expect(status.active).toHaveLength(1);
    expect(status.active[0]!.provider).toBe("claude");
    expect(status.active[0]!.reason).toBe("quota hit");
  });

  test("rejects symlinked telemetry.sqlite path", () => {
    const target = join(makeTempDir("servo-telemetry-target-"), "real.sqlite");
    writeFile(target, "");
    symlinkSync(target, telemetryDbPath());

    expect(() => queryStats()).toThrow(/symlink/i);
    expect(() =>
      recordFailoverEvent({
        occurredAt: NOW.toISOString(),
        fromProvider: "claude",
        until: LATER_1H,
        reason: "test",
      }),
    ).toThrow(/symlink/i);
  });
});
