import { Database } from "bun:sqlite";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

import { requireCondition } from "../adapters/git.ts";
import { phaseWorkspace, stateDirectory } from "./workspace.ts";

export type Activity = "phase" | "deliver" | "retro" | "cleanup";

export interface Claim {
  owner: string;
  token: string;
  activity: Activity;
  session: string;
}

export type WriteGuard = <T>(operation: () => T) => T;

export const unguarded: WriteGuard = (operation) => operation();

const VALID_ACTIVITIES: readonly Activity[] = ["phase", "deliver", "retro", "cleanup"];

function transaction<T>(
  root: string,
  operation: (db: Database, current: Claim | undefined) => T,
): T {
  const dir = stateDirectory(root);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const db = new Database(join(dir, "writer.sqlite"));
  try {
    db.exec(
      "PRAGMA busy_timeout = 15000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS writer (slot INTEGER PRIMARY KEY CHECK (slot = 1), owner TEXT NOT NULL, token TEXT NOT NULL, activity TEXT NOT NULL, session TEXT NOT NULL)",
    );
    const row = db
      .prepare("SELECT owner, token, activity, session FROM writer WHERE slot = 1")
      .get() as Claim | null;
    const current: Claim | undefined = row
      ? { owner: row.owner, token: row.token, activity: row.activity, session: row.session }
      : undefined;
    const result = operation(db, current);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors when no transaction is active.
    }
    throw error;
  } finally {
    db.close();
  }
}

function busyMessage(root: string, claim: Claim): string {
  return `Workspace writer "${claim.owner}" is running "${claim.activity}" in session "${claim.session}" at "${root}".`;
}

/** Acquire, re-enter with token, or conditionally recover the single-writer claim for `root`. */
export function acquireClaim(
  root: string,
  activity: Activity,
  session: string,
  replace?: string,
  token?: string,
): Claim {
  requireCondition(
    VALID_ACTIVITIES.includes(activity) && session.trim().length > 0,
    "A valid activity and non-empty session are required to acquire a claim.",
  );

  return transaction(root, (db, current) => {
    if (replace !== undefined) {
      requireCondition(
        current?.owner === replace,
        "The workspace writer changed before recovery could complete.",
      );
    } else if (token) {
      requireCondition(
        current?.token === token,
        "This session no longer owns the workspace claim.",
      );
      requireCondition(
        current.activity === activity,
        `This claim is for "${current.activity}", not "${activity}".`,
      );
      return current;
    } else if (current) {
      throw new Error(busyMessage(root, current));
    }

    const claim: Claim = {
      owner: crypto.randomUUID(),
      token: crypto.randomUUID(),
      activity,
      session,
    };
    db.prepare(
      "INSERT OR REPLACE INTO writer (slot, owner, token, activity, session) VALUES (1, ?, ?, ?, ?)",
    ).run(claim.owner, claim.token, claim.activity, claim.session);
    return claim;
  });
}

/** Return the active single-writer claim for `root`, or `undefined` if unclaimed. */
export function currentClaim(root: string): Claim | undefined {
  const dbPath = join(stateDirectory(root), "writer.sqlite");
  if (!existsSync(dbPath)) {
    return undefined;
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'writer'")
      .get();
    if (!table) {
      return undefined;
    }
    const row = db
      .prepare("SELECT owner, token, activity, session FROM writer WHERE slot = 1")
      .get() as Claim | null;
    return row
      ? { owner: row.owner, token: row.token, activity: row.activity, session: row.session }
      : undefined;
  } finally {
    db.close();
  }
}

/** Release the active single-writer claim in `root` when `token` matches. */
export function releaseClaim(root: string, token: string): void {
  transaction(root, (db, current) => {
    requireCondition(
      token.length > 0 && current?.token === token,
      "This session no longer owns the workspace claim.",
    );
    db.exec("DELETE FROM writer WHERE slot = 1");
  });
}

/** Execute `operation` under the exclusive writer lock when `token` matches (or outside phase workspaces when unclaimed). */
export function withClaim<T>(root: string, token: string, operation: () => T): T {
  return transaction(root, (_db, current) => {
    if (current?.token === token && token) {
      return operation();
    }
    if (!current && !token && !phaseWorkspace(root)) {
      return operation();
    }
    throw new Error(
      current
        ? busyMessage(root, current)
        : "Acquire a writing claim in this phase workspace first.",
    );
  });
}
