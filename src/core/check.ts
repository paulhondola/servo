import type { Database } from "bun:sqlite";

import type { OrcaRunner } from "../adapters/orca.ts";
import { repoKey } from "./approvals.ts";
import { loadBaseConfig } from "./config.ts";
import {
  chooseNext,
  coolingJobs,
  failedTries,
  gatherFacts,
  JOBS,
  type Action,
  type Facts,
  type Job,
  type Skipped,
} from "./next.ts";
import { absentSince, isLive, loadQueue, readQueue, type WaitingCard } from "./queue.ts";
import { withReadableResourcesDb, withWritableResourcesDb } from "./resources.ts";

const MINUTE_MS = 60_000;
const DAY_MS = 24 * 60 * MINUTE_MS;
const KEEP_MS = 7 * DAY_MS;
/** A check that has no result by then was stopped. */
const STOPPED_MS = 2 * MINUTE_MS;
const REPORTED_GAP_MS = 60 * MINUTE_MS;
const MAX_FAILURES = 3;
const ERROR_KEY = "error";

interface CheckRow {
  job: string;
  startedAt: string;
  result: string | null;
  error: string | null;
}

export interface CheckResult {
  /** Whether a chat should start. */
  needed: boolean;
  result: "action" | "nothing" | "failed";
}

export interface QueueHealth {
  /** Jobs whose checks asked for chats that reserved nothing for 30 minutes. */
  absentJobs: Job[];
  lastChecks: Record<Job, { at: string; result: string; error: string | null } | null>;
  /** Stretches of more than an hour without a check of either job. */
  gaps: { from: string; to: string }[];
  failedTries: { key: string; at: string }[];
}

export interface Preview {
  next: Record<Job, Action>;
  skipped: Skipped[];
  waiting: WaitingCard[];
  health: QueueHealth;
}

interface Options {
  job: Job;
  now?: Date;
  runner?: OrcaRunner;
}

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : String(error)).replace(/\s+/g, " ").trim();
}

/** Ids and times, which contain digits, don't make it another error. */
function errorMark(why: string): string {
  return why.replace(/[\w:.-]*\d[\w:.-]*/g, "#");
}

/** Read the repository's checks up to `now`, newest first. */
function readChecks(db: Database, repoRoot: string, now: Date): CheckRow[] {
  const table = db.prepare("SELECT 1 FROM sqlite_master WHERE name = 'next_checks'").get();
  if (table === null) {
    return [];
  }
  return db
    .prepare(
      `SELECT job, started_at AS startedAt, result, error FROM next_checks
       WHERE repo_root = ? AND started_at <= ? ORDER BY started_at DESC, id DESC`,
    )
    .all(repoRoot, now.toISOString()) as CheckRow[];
}

/** A job's failures since its last success, newest first. A check that is still running isn't one. */
function failures(checks: readonly CheckRow[], job: Job, now: Date): CheckRow[] {
  const finished = checks.filter(
    (check) =>
      check.job === job &&
      (check.result !== null || now.getTime() - Date.parse(check.startedAt) > STOPPED_MS),
  );
  const success = finished.findIndex(({ result }) => result !== null && result !== "failed");
  return success === -1 ? finished : finished.slice(0, success);
}

/** Whether this error already has a posted question or a chat that is about to post it. */
function isRaised(db: Database, repoRoot: string, why: string, since: string, now: Date): boolean {
  return readQueue(db, repoRoot).actions.some(
    (action) =>
      action.key === ERROR_KEY &&
      action.mark === errorMark(why) &&
      (isLive(action, now) || (action.settledAt !== null && action.reservedAt >= since)),
  );
}

/**
 * Find out whether a chat should start. The row is written first, so a check that is stopped leaves
 * a trace, and a check that can't leave one asks for a chat.
 */
export function checkNext(root: string, options: Options): CheckResult {
  const { job, runner } = options;
  const now = options.now ?? new Date();
  try {
    const repoRoot = repoKey(root);
    const { id, stopped } = withWritableResourcesDb((db) => {
      const before = failures(readChecks(db, repoRoot, now), job, now).slice(0, MAX_FAILURES);
      db.prepare("DELETE FROM next_checks WHERE repo_root = ? AND started_at < ?").run(
        repoRoot,
        new Date(now.getTime() - KEEP_MS).toISOString(),
      );
      const { lastInsertRowid } = db
        .prepare("INSERT INTO next_checks VALUES (NULL, ?, ?, ?, NULL, NULL, NULL, 0)")
        .run(repoRoot, job, now.toISOString());
      return {
        id: Number(lastInsertRowid),
        stopped: before.length === MAX_FAILURES && before.every(({ result }) => result === null),
      };
    });

    let result: CheckResult["result"];
    let error: string | null = null;
    try {
      // Another try would be stopped too, and nobody would hear about it.
      if (stopped) {
        throw new Error(`The last ${MAX_FAILURES} checks were stopped before they finished.`);
      }
      const facts = gatherFacts(root, { now, runner });
      const { action } = chooseNext(root, facts, { job, reserve: false });
      result = action.action === "none" ? "nothing" : "action";
    } catch (caught: unknown) {
      result = "failed";
      error = errorText(caught);
    }

    let exhausted = false;
    try {
      const cooling = coolingJobs(loadBaseConfig(root), now);
      exhausted = cooling.main && cooling.backup;
    } catch {
      // The same problem has already failed this check.
    }
    return withWritableResourcesDb((db) => {
      db.prepare(
        "UPDATE next_checks SET finished_at = ?, result = ?, error = ?, exhausted = ? WHERE id = ?",
      ).run((options.now ?? new Date()).toISOString(), result, error, exhausted ? 1 : 0, id);
      if (error === null) {
        return { needed: result === "action", result };
      }
      const failed = failures(readChecks(db, repoRoot, now), job, now);
      const since = failed.at(-1)?.startedAt ?? now.toISOString();
      return {
        needed: failed.length > MAX_FAILURES && !isRaised(db, repoRoot, error, since, now),
        result,
      };
    });
  } catch {
    return { needed: true, result: "failed" };
  }
}

/** Choose and reserve the job's next action, or report why its checks keep failing. */
export function nextAction(root: string, options: Options): Action {
  const now = options.now ?? new Date();
  const { job, runner } = options;
  try {
    return chooseNext(root, gatherFacts(root, { now, runner }), { job, reserve: true }).action;
  } catch (caught: unknown) {
    const why = errorText(caught);
    let reserved: Action | null;
    try {
      const repoRoot = repoKey(root);
      reserved = withWritableResourcesDb((db) => {
        const failed = failures(readChecks(db, repoRoot, now), job, now);
        // The checks may work while every chat they ask for is refused here.
        const absent = absentSince(db, repoRoot, job, now);
        const since = failed.length >= MAX_FAILURES ? failed.at(-1)!.startedAt : absent;
        if (since === null || isRaised(db, repoRoot, why, since, now)) {
          return null;
        }
        const mark = errorMark(why);
        const again = readQueue(db, repoRoot).actions.some(
          (action) =>
            action.key === ERROR_KEY && action.mark === mark && action.reservedAt >= since,
        );
        const { lastInsertRowid } = db
          .prepare(
            `INSERT INTO next_actions (repo_root, job, key, kind, mark, reserved_at)
             VALUES (?, ?, ?, 'error', ?, ?)`,
          )
          .run(repoRoot, job, ERROR_KEY, mark, now.toISOString());
        return { id: Number(lastInsertRowid), try: again ? 2 : 1, action: "error", why };
      });
    } catch {
      return { id: null, try: 1, action: "error", why };
    }
    if (reserved) {
      return reserved;
    }
    throw caught;
  }
}

/** Show whether Servo has looked for work in the last 24 hours, and what it failed to get done. */
export function queueHealth(root: string, now: Date): QueueHealth {
  const repoRoot = repoKey(root);
  const checks = withReadableResourcesDb((db) => readChecks(db, repoRoot, now), []);
  const last = (job: Job): QueueHealth["lastChecks"][Job] => {
    const check = checks.find((entry) => entry.job === job);
    return check
      ? { at: check.startedAt, result: check.result ?? "unfinished", error: check.error }
      : null;
  };
  const from = now.getTime() - DAY_MS;
  const times = [now.toISOString(), ...checks.map((check) => check.startedAt)];
  return {
    absentJobs: withReadableResourcesDb<Job[]>(
      (db) => JOBS.filter((job) => absentSince(db, repoRoot, job, now) !== null),
      [],
    ),
    lastChecks: { main: last("main"), backup: last("backup") },
    gaps: times
      .slice(1)
      .map((time, index) => ({ from: time, to: times[index]! }))
      .filter(
        (gap) =>
          Date.parse(gap.to) > from && Date.parse(gap.to) - Date.parse(gap.from) > REPORTED_GAP_MS,
      )
      .reverse(),
    failedTries: failedTries(root, loadQueue(root), now).filter(({ at }) => Date.parse(at) > from),
  };
}

/** Show what each job would do now, and why every other card waits. Reserves nothing. */
export function previewNext(root: string, facts: Facts): Preview {
  const main = chooseNext(root, facts, { job: "main", reserve: false });
  const backup = chooseNext(root, facts, { job: "backup", reserve: false });
  return {
    next: { main: main.action, backup: backup.action },
    skipped: main.skipped,
    waiting: loadQueue(root).waiting,
    health: queueHealth(root, facts.now),
  };
}
