import { Database } from "bun:sqlite";
import { chmodSync, lstatSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { requireCondition } from "../adapters/git.ts";
import { stateHome } from "./config.ts";

const ISO_WITH_TZ_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
const RELATIVE_DAYS_PATTERN = /^(\d+)d$/;
const MS_PER_DAY = 86_400_000;
const DEFAULT_LIMIT = 10;
const MAX_LIMIT = 100;

const EXPECTED_TABLES = ["failover_events", "reviewer_scores", "runs", "skill_audits"] as const;

const VALID_MODES = new Set(["full", "fast"]);
const VALID_OUTCOMES = new Set<RunOutcome>(["auto_merged", "held_merged", "merged_before_ready"]);
const VALID_VERDICTS = new Set<SkillAuditVerdict>([
  "verified",
  "unverified_claim",
  "missed_required",
  "not_applicable_claimed",
  "transcript_unavailable",
  "missed_recommended",
]);

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS runs (
    run_key TEXT PRIMARY KEY,
    repo TEXT NOT NULL,
    phase TEXT,
    branch TEXT NOT NULL,
    pr_number INTEGER NOT NULL,
    pr_url TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('full', 'fast')),
    outcome TEXT NOT NULL CHECK (outcome IN ('auto_merged', 'held_merged', 'merged_before_ready')),
    started_at TEXT NOT NULL,
    archived_at TEXT NOT NULL,
    cycle_seconds INTEGER,
    task_count INTEGER NOT NULL,
    plan_rounds INTEGER NOT NULL,
    ci_rounds INTEGER NOT NULL,
    review_rounds INTEGER NOT NULL,
    landing_laps INTEGER NOT NULL,
    blockers_total INTEGER NOT NULL,
    blockers_waived INTEGER NOT NULL,
    blockers_deferred INTEGER NOT NULL,
    failover_count INTEGER NOT NULL,
    post_merge_fixes INTEGER NOT NULL DEFAULT 0,
    later_fallout INTEGER NOT NULL DEFAULT 0,
    report_path TEXT NOT NULL,
    report_commit TEXT NOT NULL
  );

  CREATE TABLE IF NOT EXISTS reviewer_scores (
    run_key TEXT NOT NULL REFERENCES runs(run_key) ON DELETE CASCADE,
    role TEXT NOT NULL,
    confirmed INTEGER NOT NULL DEFAULT 0,
    false_alarm INTEGER NOT NULL DEFAULT 0,
    missed INTEGER NOT NULL DEFAULT 0,
    unchecked INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (run_key, role)
  );

  CREATE TABLE IF NOT EXISTS skill_audits (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    run_key TEXT NOT NULL REFERENCES runs(run_key) ON DELETE CASCADE,
    dispatch_id TEXT,
    role TEXT NOT NULL,
    skill_name TEXT NOT NULL,
    required INTEGER NOT NULL CHECK (required IN (0, 1)),
    verdict TEXT NOT NULL CHECK (
      verdict IN (
        'verified',
        'unverified_claim',
        'missed_required',
        'not_applicable_claimed',
        'transcript_unavailable',
        'missed_recommended'
      )
    )
  );

  CREATE TABLE IF NOT EXISTS failover_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    occurred_at TEXT NOT NULL,
    repo TEXT,
    phase TEXT,
    from_provider TEXT NOT NULL,
    to_provider TEXT,
    until TEXT NOT NULL,
    reason TEXT NOT NULL
  );

  CREATE INDEX IF NOT EXISTS idx_runs_repo_archived ON runs (repo, archived_at);
  CREATE INDEX IF NOT EXISTS idx_skill_audits_run ON skill_audits (run_key);
  CREATE INDEX IF NOT EXISTS idx_failover_events_occurred ON failover_events (occurred_at);
`;

export type RunOutcome = "auto_merged" | "held_merged" | "merged_before_ready";

export type SkillAuditVerdict =
  | "verified"
  | "unverified_claim"
  | "missed_required"
  | "not_applicable_claimed"
  | "transcript_unavailable"
  | "missed_recommended";

export interface ReviewerScoreInput {
  role: string;
  confirmed: number;
  falseAlarm: number;
  missed: number;
  unchecked?: number;
}

export interface SkillAuditRecordInput {
  dispatchId?: string | null;
  role: string;
  skillName: string;
  required: boolean;
  verdict: SkillAuditVerdict;
}

export interface RunTelemetryInput {
  runKey: string;
  repo: string;
  phase: string | null;
  branch: string;
  prNumber: number;
  prUrl: string;
  mode: "full" | "fast";
  outcome: RunOutcome;
  startedAt: string;
  archivedAt: string;
  cycleSeconds: number | null;
  taskCount: number;
  planRounds: number;
  ciRounds: number;
  reviewRounds: number;
  landingLaps: number;
  blockersTotal: number;
  blockersWaived: number;
  blockersDeferred: number;
  failoverCount: number;
  postMergeFixes?: number;
  laterFallout?: number;
  /** The retrospective's report. `null` for a run without one. */
  report: { path: string; commit: string } | null;
  reviewerScores?: readonly ReviewerScoreInput[];
  skillAudits?: readonly SkillAuditRecordInput[];
}

export interface FailoverEventInput {
  occurredAt: string;
  repo?: string | null;
  phase?: string | null;
  fromProvider: string;
  toProvider?: string | null;
  until: string;
  reason: string;
}

export interface StatsQueryOptions {
  repo?: string;
  since?: string;
  limit?: number;
  now?: Date;
}

export interface StatsResult {
  filters: {
    repo: string | null;
    since: string | null;
    limit: number;
  };
  runs: {
    total: number;
    /** Runs with a retrospective. Only these have reviewer and skill figures. */
    withRetro: number;
    full: number;
    fast: number;
    outcomes: Record<RunOutcome, number>;
    autoMergeRate: number | null;
    medianCycleSeconds: number | null;
    p90CycleSeconds: number | null;
    avgTasks: number | null;
    avgRounds: {
      plan: number | null;
      ci: number | null;
      review: number | null;
    };
    avgLandingLaps: number | null;
    avgBlockers: number | null;
    postMergeFixesTotal: number;
    laterFalloutTotal: number;
  };
  reviewers: Array<{
    role: string;
    runs: number;
    confirmed: number;
    falseAlarm: number;
    missed: number;
    unchecked: number;
    precision: number | null;
  }>;
  skills: Array<{
    skillName: string;
    total: number;
    verified: number;
    unverifiedClaim: number;
    missedRequired: number;
    notApplicableClaimed: number;
    transcriptUnavailable: number;
    verifiedRate: number | null;
    avgBlockersWhenVerified: number | null;
    avgBlockersWhenUnverified: number | null;
  }>;
  failovers: {
    total: number;
    byProvider: Record<string, number>;
    recent: Array<{
      occurredAt: string;
      repo: string | null;
      phase: string | null;
      fromProvider: string;
      toProvider: string | null;
      until: string;
      reason: string;
    }>;
  };
  recentRuns: Array<{
    runKey: string;
    repo: string;
    phase: string | null;
    prNumber: number;
    mode: "full" | "fast";
    outcome: RunOutcome;
    cycleSeconds: number | null;
    blockersTotal: number;
    failoverCount: number;
    archivedAt: string;
  }>;
}

interface RawRunRow {
  run_key: string;
  repo: string;
  phase: string | null;
  pr_number: number;
  mode: "full" | "fast";
  outcome: RunOutcome;
  cycle_seconds: number | null;
  task_count: number;
  plan_rounds: number;
  ci_rounds: number;
  review_rounds: number;
  landing_laps: number;
  blockers_total: number;
  failover_count: number;
  post_merge_fixes: number;
  later_fallout: number;
  archived_at: string;
  report_path: string;
}

interface RawReviewerRow {
  role: string;
  runs: number;
  confirmed: number;
  false_alarm: number;
  missed: number;
  unchecked: number;
}

interface RawSkillAuditJoinRow {
  run_key: string;
  skill_name: string;
  verdict: SkillAuditVerdict;
  blockers_total: number;
}

interface RawFailoverRow {
  occurred_at: string;
  repo: string | null;
  phase: string | null;
  from_provider: string;
  to_provider: string | null;
  until: string;
  reason: string;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && err.code === code);
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function average(values: readonly number[]): number | null {
  if (values.length === 0) {
    return null;
  }
  let sum = 0;
  for (const value of values) {
    sum += value;
  }
  return round4(sum / values.length);
}

function median(sorted: readonly number[]): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) {
    return sorted[mid]!;
  }
  return (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function percentile90(sorted: readonly number[]): number | null {
  if (sorted.length === 0) {
    return null;
  }
  const index = Math.max(0, Math.ceil(0.9 * sorted.length) - 1);
  return sorted[index]!;
}

function requireNonEmptyString(value: unknown, label: string): string {
  requireCondition(
    typeof value === "string" && value.trim().length > 0,
    `${label} must be a non-empty string.`,
  );
  return value.trim();
}

function normalizeOptionalString(value: string | null | undefined): string | null {
  if (value === undefined || value === null) {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function requireNonNegativeInt(value: unknown, label: string): number {
  requireCondition(
    typeof value === "number" && Number.isInteger(value) && value >= 0,
    `${label} must be a non-negative integer.`,
  );
  return value;
}

function requirePositiveInt(value: unknown, label: string): number {
  requireCondition(
    typeof value === "number" && Number.isInteger(value) && value >= 1,
    `${label} must be a positive integer.`,
  );
  return value;
}

function parseIsoUtc(raw: string, label: string): string {
  requireCondition(typeof raw === "string", `${label} must be a string.`);
  const trimmed = raw.trim();
  requireCondition(
    ISO_WITH_TZ_PATTERN.test(trimmed),
    `Invalid ${label} "${raw}"; expected ISO-8601 with explicit timezone.`,
  );
  const ms = Date.parse(trimmed);
  requireCondition(Number.isFinite(ms), `Invalid ${label} "${raw}"; could not parse timestamp.`);
  return new Date(ms).toISOString();
}

function parseSince(raw: string | undefined, now: Date): string | null {
  if (raw === undefined) {
    return null;
  }
  requireCondition(typeof raw === "string", "Invalid --since filter; expected ISO-8601 or <N>d.");
  const trimmed = raw.trim();
  const daysMatch = RELATIVE_DAYS_PATTERN.exec(trimmed);
  if (daysMatch) {
    const days = Number.parseInt(daysMatch[1]!, 10);
    requireCondition(
      Number.isSafeInteger(days) && days >= 1,
      `Invalid --since filter "${raw}"; relative day count must be a positive integer (e.g. "7d").`,
    );
    const cutoffMs = now.getTime() - days * MS_PER_DAY;
    requireCondition(
      Number.isFinite(cutoffMs) && Math.abs(cutoffMs) <= 8_640_000_000_000_000,
      `Invalid --since filter "${raw}"; out of range.`,
    );
    return new Date(cutoffMs).toISOString();
  }
  if (ISO_WITH_TZ_PATTERN.test(trimmed)) {
    const ms = Date.parse(trimmed);
    requireCondition(Number.isFinite(ms), `Invalid --since filter "${raw}"; could not parse date.`);
    return new Date(ms).toISOString();
  }
  throw new Error(
    `Invalid --since filter "${raw}"; expected ISO-8601 with timezone or positive <N>d (e.g. "30d").`,
  );
}

function parseLimit(raw: number | undefined): number {
  if (raw === undefined) {
    return DEFAULT_LIMIT;
  }
  requireCondition(
    typeof raw === "number" && Number.isInteger(raw) && raw >= 1 && raw <= MAX_LIMIT,
    `Invalid --limit "${String(raw)}"; expected an integer between 1 and ${MAX_LIMIT}.`,
  );
  return raw;
}

function assertSafeTelemetryPath(dbPath: string): boolean {
  try {
    const stats = lstatSync(dbPath);
    requireCondition(
      !stats.isSymbolicLink(),
      `Refusing symlinked telemetry database at "${dbPath}".`,
    );
    requireCondition(
      stats.isFile(),
      `Refusing non-regular file at telemetry database path "${dbPath}".`,
    );
    return true;
  } catch (err) {
    if (isErrnoCode(err, "ENOENT")) {
      return false;
    }
    throw err;
  }
}

function withWritableTelemetryDb<T>(operation: (db: Database) => T): T {
  const home = stateHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const dbPath = join(home, "telemetry.sqlite");
  const existed = assertSafeTelemetryPath(dbPath);

  const db = new Database(dbPath);
  try {
    if (!existed) {
      chmodSync(dbPath, 0o600);
    }
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON; BEGIN IMMEDIATE;");
    db.exec(SCHEMA_SQL);
    const result = operation(db);
    db.exec("COMMIT");
    return result;
  } catch (err) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors when no transaction is active.
    }
    throw err;
  } finally {
    db.close();
  }
}

function withReadableTelemetryDb<T>(operation: (db: Database) => T, fallback: T): T {
  const dbPath = telemetryDbPath();
  if (!assertSafeTelemetryPath(dbPath)) {
    return fallback;
  }

  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;");
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM sqlite_master
         WHERE type = 'table' AND name IN ('runs', 'reviewer_scores', 'skill_audits', 'failover_events')`,
      )
      .get() as { count: number } | null;
    if (!row || row.count < EXPECTED_TABLES.length) {
      return fallback;
    }
    return operation(db);
  } finally {
    db.close();
  }
}

function emptyStatsResult(filters: StatsResult["filters"]): StatsResult {
  return {
    filters,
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
  };
}

function buildWhereClause(conditions: Array<{ sql: string; value: string }>): {
  clause: string;
  params: string[];
} {
  if (conditions.length === 0) {
    return { clause: "", params: [] };
  }
  return {
    clause: ` WHERE ${conditions.map((entry) => entry.sql).join(" AND ")}`,
    params: conditions.map((entry) => entry.value),
  };
}

/** Return the path to the global telemetry database (`telemetry.sqlite`). */
export function telemetryDbPath(): string {
  return join(stateHome(), "telemetry.sqlite");
}

/** Append a provider cooldown failover event into `telemetry.sqlite`. */
export function recordFailoverEvent(input: FailoverEventInput): void {
  const occurredAt = parseIsoUtc(input.occurredAt, "failover occurredAt");
  const until = parseIsoUtc(input.until, "failover until");
  const fromProvider = requireNonEmptyString(input.fromProvider, "failover fromProvider");
  const toProvider = normalizeOptionalString(input.toProvider);
  const repo = normalizeOptionalString(input.repo);
  const phase = normalizeOptionalString(input.phase);
  const reason = requireNonEmptyString(input.reason, "failover reason");

  withWritableTelemetryDb((db) => {
    db.prepare(
      `INSERT INTO failover_events (occurred_at, repo, phase, from_provider, to_provider, until, reason)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ).run(occurredAt, repo, phase, fromProvider, toProvider, until, reason);
  });
}

/** Atomically upsert a run telemetry snapshot and replace its child reviewer scores and skill audits. */
export function recordRunTelemetry(input: RunTelemetryInput): { runKey: string } {
  const runKey = requireNonEmptyString(input.runKey, "runKey");
  const repo = requireNonEmptyString(input.repo, "repo");
  const phase = normalizeOptionalString(input.phase);
  const branch = requireNonEmptyString(input.branch, "branch");
  const prNumber = requirePositiveInt(input.prNumber, "prNumber");
  const prUrl = requireNonEmptyString(input.prUrl, "prUrl");
  requireCondition(VALID_MODES.has(input.mode), `Invalid mode "${String(input.mode)}".`);
  requireCondition(
    VALID_OUTCOMES.has(input.outcome),
    `Invalid outcome "${String(input.outcome)}".`,
  );
  const startedAt = parseIsoUtc(input.startedAt, "startedAt");
  const archivedAt = parseIsoUtc(input.archivedAt, "archivedAt");
  const cycleSeconds =
    input.cycleSeconds === null ? null : requireNonNegativeInt(input.cycleSeconds, "cycleSeconds");
  const taskCount = requireNonNegativeInt(input.taskCount, "taskCount");
  const planRounds = requireNonNegativeInt(input.planRounds, "planRounds");
  const ciRounds = requireNonNegativeInt(input.ciRounds, "ciRounds");
  const reviewRounds = requireNonNegativeInt(input.reviewRounds, "reviewRounds");
  const landingLaps = requireNonNegativeInt(input.landingLaps, "landingLaps");
  const blockersTotal = requireNonNegativeInt(input.blockersTotal, "blockersTotal");
  const blockersWaived = requireNonNegativeInt(input.blockersWaived, "blockersWaived");
  const blockersDeferred = requireNonNegativeInt(input.blockersDeferred, "blockersDeferred");
  const failoverCount = requireNonNegativeInt(input.failoverCount, "failoverCount");
  const postMergeFixes =
    input.postMergeFixes === undefined
      ? 0
      : requireNonNegativeInt(input.postMergeFixes, "postMergeFixes");
  const laterFallout =
    input.laterFallout === undefined
      ? 0
      : requireNonNegativeInt(input.laterFallout, "laterFallout");
  // Both columns are NOT NULL, so a run without a report stores empty strings.
  const reportPath = input.report ? requireNonEmptyString(input.report.path, "report.path") : "";
  const reportCommit = input.report
    ? requireNonEmptyString(input.report.commit, "report.commit")
    : "";

  const seenRoles = new Set<string>();
  const reviewerScores = (input.reviewerScores ?? []).map((entry) => {
    const role = requireNonEmptyString(entry.role, "reviewerScores[].role");
    requireCondition(!seenRoles.has(role), `Duplicate reviewer score role "${role}".`);
    seenRoles.add(role);
    return {
      role,
      confirmed: requireNonNegativeInt(entry.confirmed, `reviewerScores[${role}].confirmed`),
      falseAlarm: requireNonNegativeInt(entry.falseAlarm, `reviewerScores[${role}].falseAlarm`),
      missed: requireNonNegativeInt(entry.missed, `reviewerScores[${role}].missed`),
      unchecked:
        entry.unchecked === undefined
          ? 0
          : requireNonNegativeInt(entry.unchecked, `reviewerScores[${role}].unchecked`),
    };
  });

  const skillAudits = (input.skillAudits ?? []).map((entry) => {
    const role = requireNonEmptyString(entry.role, "skillAudits[].role");
    const skillName = requireNonEmptyString(entry.skillName, "skillAudits[].skillName");
    requireCondition(
      typeof entry.required === "boolean",
      `skillAudits[${skillName}].required must be a boolean.`,
    );
    requireCondition(
      VALID_VERDICTS.has(entry.verdict),
      `Invalid skill audit verdict "${String(entry.verdict)}" for "${skillName}".`,
    );
    return {
      dispatchId: normalizeOptionalString(entry.dispatchId),
      role,
      skillName,
      required: entry.required ? 1 : 0,
      verdict: entry.verdict,
    };
  });

  withWritableTelemetryDb((db) => {
    db.prepare(
      `INSERT INTO runs (
         run_key, repo, phase, branch, pr_number, pr_url, mode, outcome,
         started_at, archived_at, cycle_seconds, task_count, plan_rounds, ci_rounds,
         review_rounds, landing_laps, blockers_total, blockers_waived, blockers_deferred,
         failover_count, post_merge_fixes, later_fallout, report_path, report_commit
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_key) DO UPDATE SET
         repo = excluded.repo,
         phase = excluded.phase,
         branch = excluded.branch,
         pr_number = excluded.pr_number,
         pr_url = excluded.pr_url,
         mode = excluded.mode,
         outcome = excluded.outcome,
         started_at = excluded.started_at,
         archived_at = excluded.archived_at,
         cycle_seconds = excluded.cycle_seconds,
         task_count = excluded.task_count,
         plan_rounds = excluded.plan_rounds,
         ci_rounds = excluded.ci_rounds,
         review_rounds = excluded.review_rounds,
         landing_laps = excluded.landing_laps,
         blockers_total = excluded.blockers_total,
         blockers_waived = excluded.blockers_waived,
         blockers_deferred = excluded.blockers_deferred,
         failover_count = excluded.failover_count,
         post_merge_fixes = ${input.postMergeFixes === undefined ? "runs.post_merge_fixes" : "excluded.post_merge_fixes"},
         later_fallout = ${input.laterFallout === undefined ? "runs.later_fallout" : "excluded.later_fallout"},
         report_path = ${input.report === null ? "runs.report_path" : "excluded.report_path"},
         report_commit = ${input.report === null ? "runs.report_commit" : "excluded.report_commit"}`,
    ).run(
      runKey,
      repo,
      phase,
      branch,
      prNumber,
      prUrl,
      input.mode,
      input.outcome,
      startedAt,
      archivedAt,
      cycleSeconds,
      taskCount,
      planRounds,
      ciRounds,
      reviewRounds,
      landingLaps,
      blockersTotal,
      blockersWaived,
      blockersDeferred,
      failoverCount,
      postMergeFixes,
      laterFallout,
      reportPath,
      reportCommit,
    );

    if (input.reviewerScores !== undefined) {
      db.prepare("DELETE FROM reviewer_scores WHERE run_key = ?").run(runKey);
      const insertScore = db.prepare(
        `INSERT INTO reviewer_scores (run_key, role, confirmed, false_alarm, missed, unchecked)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const score of reviewerScores) {
        insertScore.run(
          runKey,
          score.role,
          score.confirmed,
          score.falseAlarm,
          score.missed,
          score.unchecked,
        );
      }
    }

    if (input.skillAudits !== undefined) {
      db.prepare("DELETE FROM skill_audits WHERE run_key = ?").run(runKey);
      const insertAudit = db.prepare(
        `INSERT INTO skill_audits (run_key, dispatch_id, role, skill_name, required, verdict)
         VALUES (?, ?, ?, ?, ?, ?)`,
      );
      for (const audit of skillAudits) {
        insertAudit.run(
          runKey,
          audit.dispatchId,
          audit.role,
          audit.skillName,
          audit.required,
          audit.verdict,
        );
      }
    }
  });

  return { runKey };
}

/** Compute aggregated telemetry stats read-only without creating `telemetry.sqlite` when absent. */
export function queryStats(options?: StatsQueryOptions): StatsResult {
  const now = options?.now ?? new Date();
  requireCondition(!Number.isNaN(now.getTime()), "Provided timestamp is invalid.");

  const repo = options?.repo === undefined ? null : requireNonEmptyString(options.repo, "--repo");
  const since = parseSince(options?.since, now);
  const limit = parseLimit(options?.limit);
  const filters: StatsResult["filters"] = { repo, since, limit };

  return withReadableTelemetryDb((db) => {
    const runConditions: Array<{ sql: string; value: string }> = [];
    const joinConditions: Array<{ sql: string; value: string }> = [];
    const failoverConditions: Array<{ sql: string; value: string }> = [];
    if (repo !== null) {
      runConditions.push({ sql: "repo = ?", value: repo });
      joinConditions.push({ sql: "r.repo = ?", value: repo });
      failoverConditions.push({ sql: "repo = ?", value: repo });
    }
    if (since !== null) {
      runConditions.push({ sql: "archived_at >= ?", value: since });
      joinConditions.push({ sql: "r.archived_at >= ?", value: since });
      failoverConditions.push({ sql: "occurred_at >= ?", value: since });
    }

    const runWhere = buildWhereClause(runConditions);
    const runRows = db
      .prepare(
        `SELECT run_key, repo, phase, pr_number, mode, outcome, cycle_seconds,
                task_count, plan_rounds, ci_rounds, review_rounds, landing_laps,
                blockers_total, failover_count, post_merge_fixes, later_fallout, archived_at,
                report_path
         FROM runs${runWhere.clause}
         ORDER BY archived_at DESC, run_key DESC`,
      )
      .all(...runWhere.params) as RawRunRow[];

    let withRetro = 0;
    let full = 0;
    let fast = 0;
    const outcomes: Record<RunOutcome, number> = {
      auto_merged: 0,
      held_merged: 0,
      merged_before_ready: 0,
    };
    const cycles: number[] = [];
    const tasks: number[] = [];
    const planRounds: number[] = [];
    const ciRounds: number[] = [];
    const reviewRounds: number[] = [];
    const landingLaps: number[] = [];
    const blockers: number[] = [];
    let postMergeFixesTotal = 0;
    let laterFalloutTotal = 0;

    for (const row of runRows) {
      if (row.report_path !== "") {
        withRetro += 1;
      }
      if (row.mode === "full") {
        full += 1;
      } else {
        fast += 1;
      }
      outcomes[row.outcome] += 1;
      if (row.cycle_seconds !== null) {
        cycles.push(row.cycle_seconds);
      }
      tasks.push(row.task_count);
      planRounds.push(row.plan_rounds);
      ciRounds.push(row.ci_rounds);
      reviewRounds.push(row.review_rounds);
      landingLaps.push(row.landing_laps);
      blockers.push(row.blockers_total);
      postMergeFixesTotal += row.post_merge_fixes;
      laterFalloutTotal += row.later_fallout;
    }
    cycles.sort((a, b) => a - b);

    const totalRuns = runRows.length;
    const joinWhere = buildWhereClause(joinConditions);

    const reviewerRows = db
      .prepare(
        `SELECT rs.role,
                COUNT(*) AS runs,
                SUM(rs.confirmed) AS confirmed,
                SUM(rs.false_alarm) AS false_alarm,
                SUM(rs.missed) AS missed,
                SUM(rs.unchecked) AS unchecked
         FROM reviewer_scores rs
         JOIN runs r ON r.run_key = rs.run_key${joinWhere.clause}
         GROUP BY rs.role
         ORDER BY rs.role ASC`,
      )
      .all(...joinWhere.params) as RawReviewerRow[];

    const reviewers = reviewerRows.map((row) => {
      const denom = row.confirmed + row.false_alarm;
      return {
        role: row.role,
        runs: row.runs,
        confirmed: row.confirmed,
        falseAlarm: row.false_alarm,
        missed: row.missed,
        unchecked: row.unchecked,
        precision: denom === 0 ? null : round4(row.confirmed / denom),
      };
    });

    const skillRows = db
      .prepare(
        `SELECT sa.run_key, sa.skill_name, sa.verdict, r.blockers_total
         FROM skill_audits sa
         JOIN runs r ON r.run_key = sa.run_key${joinWhere.clause}
         ORDER BY sa.skill_name ASC, sa.run_key ASC`,
      )
      .all(...joinWhere.params) as RawSkillAuditJoinRow[];

    interface SkillAgg {
      total: number;
      verified: number;
      unverifiedClaim: number;
      missedRequired: number;
      notApplicableClaimed: number;
      transcriptUnavailable: number;
      byRun: Map<
        string,
        { blockersTotal: number; hasVerified: boolean; hasUnverifiedOrMissed: boolean }
      >;
    }

    const skillMap = new Map<string, SkillAgg>();
    for (const row of skillRows) {
      let agg = skillMap.get(row.skill_name);
      if (!agg) {
        agg = {
          total: 0,
          verified: 0,
          unverifiedClaim: 0,
          missedRequired: 0,
          notApplicableClaimed: 0,
          transcriptUnavailable: 0,
          byRun: new Map(),
        };
        skillMap.set(row.skill_name, agg);
      }

      agg.total += 1;
      let runEntry = agg.byRun.get(row.run_key);
      if (!runEntry) {
        runEntry = {
          blockersTotal: row.blockers_total,
          hasVerified: false,
          hasUnverifiedOrMissed: false,
        };
        agg.byRun.set(row.run_key, runEntry);
      }

      switch (row.verdict) {
        case "verified":
          agg.verified += 1;
          runEntry.hasVerified = true;
          break;
        case "unverified_claim":
          agg.unverifiedClaim += 1;
          runEntry.hasUnverifiedOrMissed = true;
          break;
        case "missed_required":
          agg.missedRequired += 1;
          runEntry.hasUnverifiedOrMissed = true;
          break;
        case "not_applicable_claimed":
          agg.notApplicableClaimed += 1;
          break;
        case "transcript_unavailable":
          agg.transcriptUnavailable += 1;
          break;
        case "missed_recommended":
          break;
      }
    }

    const skills = [...skillMap.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([skillName, agg]) => {
        const verifiedDenom = agg.verified + agg.unverifiedClaim + agg.missedRequired;
        const verifiedBlockers: number[] = [];
        const unverifiedBlockers: number[] = [];
        for (const runEntry of agg.byRun.values()) {
          if (runEntry.hasUnverifiedOrMissed) {
            unverifiedBlockers.push(runEntry.blockersTotal);
          } else if (runEntry.hasVerified) {
            verifiedBlockers.push(runEntry.blockersTotal);
          }
        }
        return {
          skillName,
          total: agg.total,
          verified: agg.verified,
          unverifiedClaim: agg.unverifiedClaim,
          missedRequired: agg.missedRequired,
          notApplicableClaimed: agg.notApplicableClaimed,
          transcriptUnavailable: agg.transcriptUnavailable,
          verifiedRate: verifiedDenom === 0 ? null : round4(agg.verified / verifiedDenom),
          avgBlockersWhenVerified: average(verifiedBlockers),
          avgBlockersWhenUnverified: average(unverifiedBlockers),
        };
      });

    const failoverWhere = buildWhereClause(failoverConditions);
    const failoverRows = db
      .prepare(
        `SELECT occurred_at, repo, phase, from_provider, to_provider, until, reason
         FROM failover_events${failoverWhere.clause}
         ORDER BY occurred_at DESC, id DESC`,
      )
      .all(...failoverWhere.params) as RawFailoverRow[];

    const byProviderRaw = new Map<string, number>();
    for (const row of failoverRows) {
      byProviderRaw.set(row.from_provider, (byProviderRaw.get(row.from_provider) ?? 0) + 1);
    }
    const byProvider: Record<string, number> = {};
    for (const [provider, count] of [...byProviderRaw.entries()].sort(([a], [b]) =>
      a.localeCompare(b),
    )) {
      byProvider[provider] = count;
    }

    return {
      filters,
      runs: {
        total: totalRuns,
        withRetro,
        full,
        fast,
        outcomes,
        autoMergeRate: totalRuns === 0 ? null : round4(outcomes.auto_merged / totalRuns),
        medianCycleSeconds: median(cycles),
        p90CycleSeconds: percentile90(cycles),
        avgTasks: average(tasks),
        avgRounds: {
          plan: average(planRounds),
          ci: average(ciRounds),
          review: average(reviewRounds),
        },
        avgLandingLaps: average(landingLaps),
        avgBlockers: average(blockers),
        postMergeFixesTotal,
        laterFalloutTotal,
      },
      reviewers,
      skills,
      failovers: {
        total: failoverRows.length,
        byProvider,
        recent: failoverRows.slice(0, limit).map((row) => ({
          occurredAt: row.occurred_at,
          repo: row.repo,
          phase: row.phase,
          fromProvider: row.from_provider,
          toProvider: row.to_provider,
          until: row.until,
          reason: row.reason,
        })),
      },
      recentRuns: runRows.slice(0, limit).map((row) => ({
        runKey: row.run_key,
        repo: row.repo,
        phase: row.phase,
        prNumber: row.pr_number,
        mode: row.mode,
        outcome: row.outcome,
        cycleSeconds: row.cycle_seconds,
        blockersTotal: row.blockers_total,
        failoverCount: row.failover_count,
        archivedAt: row.archived_at,
      })),
    };
  }, emptyStatsResult(filters));
}
