import type { Database } from "bun:sqlite";
import { realpathSync } from "node:fs";

import { parseCardKey } from "../adapters/board.ts";
import { repoKey } from "./approvals.ts";
import { releaseLease, withReadableResourcesDb, withWritableResourcesDb } from "./resources.ts";

const RESERVATION_MS = 30 * 60_000;
/** The key of a run that fixes small bugs, in a card such as `fixes, #<first bug>`. */
export const FIX_KEY = "fixes";
/** The key of a reserved fix lists its bugs after this. */
export const FIX_PREFIX = "fix:";
/** A fix is reserved before its bugs are read and planned, which takes longer than to start a card. */
const FIX_RESERVATION_MS = 90 * 60_000;
const ABSENT_CHECKS = 3;
const CHECK_GAP_MS = 30 * 60_000;

/** A card that waits for its owner or for a slot, and uses none. */
export interface WaitingCard {
  worktree: string;
  /** The Bot item with its question, or `null` for a start that only waits for a slot. */
  item: string | null;
  why: string;
  parkedAt: string;
  /** The owner answered, but no slot was free yet. */
  answeredAt: string | null;
  /** The owner chose to leave the PR open, so nothing resumes the card. */
  rests: boolean;
}

/** Return the issue number in a card such as `<key>, #<number>`. */
export function cardNumber(card: string | null): number | null {
  const match = /#(\d+)\b/.exec(card ?? "");
  return match ? Number(match[1]) : null;
}

export interface QueuedAction {
  id: number;
  key: string;
  kind: string;
  mark: string;
  card: number | null;
  worktree: string | null;
  reservedAt: string;
  settledAt: string | null;
  /** The job that reserved it. */
  job: string;
  /** The Bot item that holds its question. */
  item: string | null;
}

/** The bugs of a fix, or none for any other action. */
export function fixBugs(action: QueuedAction): number[] {
  return action.kind === "fix" ? action.key.slice(FIX_PREFIX.length).split(",").map(Number) : [];
}

/** Whether `card` names a run that fixes small bugs. */
export function isFix(card: string | null | undefined): boolean {
  return typeof card === "string" && parseCardKey(card) === FIX_KEY;
}

/** Whether the action starts the run of `card`. A fix and a card with the same number are different runs. */
export function starts(action: QueuedAction, card: string | null | undefined): boolean {
  const number = cardNumber(card ?? null);
  if (number === null) {
    return false;
  }
  return isFix(card)
    ? fixBugs(action).includes(number)
    : action.kind === "start" && action.card === number;
}

export interface Queue {
  waiting: WaitingCard[];
  actions: QueuedAction[];
}

function hasTable(db: Database, name: string): boolean {
  return (
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== null
  );
}

/** Read the repository's waiting cards and reservations, oldest first. */
export function readQueue(db: Database, repoRoot: string): Queue {
  // A database from before these tables has nothing in the queue.
  if (!hasTable(db, "waiting_cards") || !hasTable(db, "next_actions")) {
    return { waiting: [], actions: [] };
  }
  const waiting = db
    .prepare("SELECT * FROM waiting_cards WHERE repo_root = ? ORDER BY parked_at")
    .all(repoRoot) as Record<string, string | number | null>[];
  const actions = db
    .prepare("SELECT * FROM next_actions WHERE repo_root = ? ORDER BY id")
    .all(repoRoot) as Record<string, string | number | null>[];
  return {
    waiting: waiting.map((row) => ({
      worktree: String(row.worktree_path),
      item: String(row.item) || null,
      why: String(row.why),
      parkedAt: String(row.parked_at),
      answeredAt: row.answered_at === null ? null : String(row.answered_at),
      rests: row.rests === 1,
    })),
    actions: actions.map((row) => ({
      id: Number(row.id),
      key: String(row.key),
      kind: String(row.kind),
      mark: String(row.mark),
      card: row.card === null ? null : Number(row.card),
      worktree: row.worktree_path === null ? null : String(row.worktree_path),
      reservedAt: String(row.reserved_at),
      settledAt: row.settled_at === null ? null : String(row.settled_at),
      job: String(row.job),
      item: row.item === null ? null : String(row.item),
    })),
  };
}

/**
 * The moment from which silence counts: the start of the newest series of checks without a gap and
 * without a cooldown of both agents. `null` while no check has run.
 */
export function clockFrom(root: string, now: Date): Date | null {
  const repoRoot = repoKey(root);
  return withReadableResourcesDb((db) => {
    if (!hasTable(db, "next_checks")) {
      return null;
    }
    const rows = db
      .prepare(
        "SELECT started_at, exhausted FROM next_checks WHERE repo_root = ? AND started_at <= ? ORDER BY started_at DESC",
      )
      .all(repoRoot, now.toISOString()) as { started_at: string; exhausted: number }[];
    let from = now.getTime();
    for (const row of rows) {
      const at = Date.parse(row.started_at);
      if (row.exhausted === 1 || from - at > CHECK_GAP_MS) {
        break;
      }
      from = at;
    }
    return rows.length === 0 ? null : new Date(from);
  }, null);
}

/**
 * Since when a job's checks have asked for chats that reserved nothing, or `null`. Such a chat never
 * ran, for example because its agent's quota is used up, or `servo next` refuses there. A reported
 * error isn't work, so it doesn't end this.
 */
export function absentSince(db: Database, repoRoot: string, job: string, now: Date): string | null {
  if (!hasTable(db, "next_checks") || !hasTable(db, "next_actions")) {
    return null;
  }
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count, MIN(started_at) AS since FROM next_checks
       WHERE repo_root = $repo AND job = $job AND result = 'action' AND started_at <= $now
         AND started_at > COALESCE((SELECT MAX(reserved_at) FROM next_actions
           WHERE repo_root = $repo AND job = $job AND kind <> 'error'), '')`,
    )
    .get({ $repo: repoRoot, $job: job, $now: now.toISOString() }) as {
    count: number;
    since: string | null;
  };
  return row.since !== null &&
    row.count >= ABSENT_CHECKS &&
    now.getTime() - Date.parse(row.since) >= RESERVATION_MS
    ? row.since
    : null;
}

/** Read the queue without creating the database. */
export function loadQueue(root: string): Queue {
  const repoRoot = repoKey(root);
  return withReadableResourcesDb<Queue>((db) => readQueue(db, repoRoot), {
    waiting: [],
    actions: [],
  });
}

/** Return the waiting state of the worktree at `root`, or `null`. */
export function waitingCard(root: string): WaitingCard | null {
  const worktree = realpathSync(root);
  return loadQueue(root).waiting.find((card) => card.worktree === worktree) ?? null;
}

/** A reservation holds its place for 30 minutes, and a fix for 90. After that its try has failed. */
export function isLive(action: QueuedAction, now: Date): boolean {
  const limit = action.kind === "fix" ? FIX_RESERVATION_MS : RESERVATION_MS;
  return action.settledAt === null && now.getTime() - Date.parse(action.reservedAt) < limit;
}

/** A run belongs to Servo when its card was reserved within the last hour, which covers both tries. */
export function reservedStart(root: string, card: string | undefined): boolean {
  return loadQueue(root).actions.some(
    (action) =>
      starts(action, card) &&
      (action.kind === "fix"
        ? isLive(action, new Date())
        : Date.now() - Date.parse(action.reservedAt) < 2 * RESERVATION_MS),
  );
}

/** The bugs of the fix that is reserved for `card` now. A reservation counts once. */
export function reservedFix(root: string, card: string): number[] {
  const now = new Date();
  return loadQueue(root).actions.flatMap((action) =>
    starts(action, card) && isLive(action, now) ? fixBugs(action) : [],
  );
}

/** The card runs now, so its reservations are used up and its tries start from zero. */
export function settleStart(root: string, card: string | undefined): void {
  if (reservedStart(root, card)) {
    withWritableResourcesDb((db) => {
      const settle = db.prepare("UPDATE next_actions SET settled_at = ? WHERE id = ?");
      for (const action of readQueue(db, repoKey(root)).actions) {
        if (starts(action, card)) {
          settle.run(new Date().toISOString(), action.id);
        }
      }
    });
  }
}

/**
 * Give the work behind `keys` two new tries. The rows stay, because they also prove that a job's
 * chats came and that a leftover worktree is Servo's.
 */
export function forgetTries(db: Database, repoRoot: string, keys: readonly string[]): void {
  const forget = db.prepare(
    `UPDATE next_actions SET key = 'done:' || key, settled_at = COALESCE(settled_at, ?)
     WHERE repo_root = ? AND key = ?`,
  );
  for (const key of keys) {
    forget.run(new Date().toISOString(), repoRoot, key);
  }
}

/** Stop waiting without asking for a slot, because landing needs no workers. */
export function endWaiting(root: string): void {
  if (waitingCard(root)) {
    withWritableResourcesDb((db) => {
      db.prepare("DELETE FROM waiting_cards WHERE worktree_path = ?").run(realpathSync(root));
    });
  }
}

/** Leave a held PR to its owner, who chose not to merge it now. */
export function restCard(root: string, item: string): void {
  const now = new Date().toISOString();
  withWritableResourcesDb((db) => {
    db.prepare(
      `INSERT INTO waiting_cards VALUES (?, ?, ?, 'The owner left the PR open.', ?, ?, 1)
       ON CONFLICT(worktree_path) DO UPDATE SET
         why = excluded.why, answered_at = excluded.answered_at, rests = 1`,
    ).run(realpathSync(root), repoKey(root), item, now, now);
  });
  releaseLease(root, "all");
}
