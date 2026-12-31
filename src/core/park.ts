import { realpathSync } from "node:fs";

import { requireCondition } from "../adapters/git.ts";
import { repoKey } from "./approvals.ts";
import { loadBaseConfig } from "./config.ts";
import { deliveries, usedSlots } from "./deliveries.ts";
import { readQueue, waitingCard, type WaitingCard } from "./queue.ts";
import { releaseLease, withWritableResourcesDb } from "./resources.ts";
import { bindItem, loadActive } from "./run.ts";

/**
 * Set the active run aside until its owner answers. It keeps its worktree and its writer claim. With
 * `rest` the owner chose to leave it alone, so only `unpark` continues it.
 */
export function park(
  root: string,
  options: { item: string; why: string; rest?: boolean; now?: Date },
): WaitingCard {
  const run = loadActive(root);
  const item = options.item.trim();
  const why = options.why.replace(/\s+/g, " ").trim();
  requireCondition(why.length > 0, "Say in one line what the card waits for: --why <text>.");
  requireCondition(
    run.itemId === undefined || run.itemId === item,
    `This run belongs to item ${run.itemId}, not ${item}.`,
  );
  if (run.itemId === undefined) {
    bindItem(root, item);
  }
  const parkedAt = (options.now ?? new Date()).toISOString();
  withWritableResourcesDb((db) => {
    db.prepare("INSERT OR REPLACE INTO waiting_cards VALUES (?, ?, ?, ?, ?, ?, ?)").run(
      realpathSync(root),
      repoKey(root),
      item,
      why,
      parkedAt,
      options.rest ? parkedAt : null,
      options.rest ? 1 : 0,
    );
  });
  releaseLease(root, "all");
  return waitingCard(root)!;
}

/** Continue a card after its owner's answer, or mark it as answered while no slot is free. */
export function unpark(root: string, options?: { now?: Date }): { resumed: boolean; why?: string } {
  loadActive(root);
  const now = options?.now ?? new Date();
  const worktree = realpathSync(root);
  const repoRoot = repoKey(root);
  const { maxDeliveries } = loadBaseConfig(root).concurrency;
  return withWritableResourcesDb((db) => {
    const queue = readQueue(db, repoRoot);
    requireCondition(
      queue.waiting.some((card) => card.worktree === worktree),
      "This card doesn't wait for its owner.",
    );
    if (usedSlots(deliveries(root, queue), queue, { now, except: worktree }) < maxDeliveries) {
      db.prepare("DELETE FROM waiting_cards WHERE worktree_path = ?").run(worktree);
      // The owner's answer is a new start, also for a card that had used up its tries.
      db.prepare(
        "DELETE FROM next_actions WHERE worktree_path = ? AND kind IN ('resume', 'stuck')",
      ).run(worktree);
      return { resumed: true };
    }
    db.prepare(
      "UPDATE waiting_cards SET answered_at = COALESCE(answered_at, ?), rests = 0 WHERE worktree_path = ?",
    ).run(now.toISOString(), worktree);
    return {
      resumed: false,
      why: `All ${maxDeliveries} slots are in use. servo next resumes this card before it starts a new one.`,
    };
  });
}
