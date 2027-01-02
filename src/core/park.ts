import { realpathSync } from "node:fs";

import { requireCondition } from "../adapters/git.ts";
import { repoKey } from "./approvals.ts";
import { loadBaseConfig } from "./config.ts";
import { deliveries, isPlanning, keptSlots, usedSlots } from "./deliveries.ts";
import { flakyFix } from "./next.ts";
import { forgetTries, loadQueue, readQueue, waitingCard, type WaitingCard } from "./queue.ts";
import { releaseLease, withWritableResourcesDb } from "./resources.ts";
import { bindItem, loadActive, save } from "./run.ts";

/** Refuse to wait for a fix of `issue` that no one will make, or that waits for this run itself. */
function requireFlakyFix(root: string, issue: number, now: Date): void {
  const config = loadBaseConfig(root);
  const queue = loadQueue(root);
  const all = deliveries(root, queue);
  const worktree = realpathSync(root);
  const own = all.find((run) => run.worktree === worktree);
  const runs = all.filter((run) => run !== own);
  const fixer = runs.find((run) => run.fixes.includes(issue));
  requireCondition(
    !own?.fixes.includes(issue) && !(fixer?.flaky && own?.fixes.includes(fixer.flaky)),
    `The fix of #${issue} is this run's own work or waits for it, so this run can't wait for it. Ask the owner.`,
  );
  const fix = flakyFix(root, config, issue, { runs, queue, now });
  requireCondition(
    !("fixedAt" in fix),
    `Issue #${issue} is closed already. Merge the default branch instead of waiting: servo land while landing, servo update before.`,
  );
  requireCondition(
    !("why" in fix),
    `No fix of #${issue} will come by itself: ${"why" in fix ? fix.why : ""}. Ask the owner.`,
  );
}

/**
 * Set the active run aside until its owner answers. It keeps its worktree and its writer claim. With
 * `rest` the owner chose to leave it alone, so only `unpark` continues it. With `flaky` it waits for
 * the fix of that issue's test instead, and `servo next` starts the fix and continues the card.
 */
export function park(
  root: string,
  options: { item: string; why: string; rest?: boolean; flaky?: number; now?: Date },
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
  const now = options.now ?? new Date();
  if (options.flaky !== undefined) {
    requireFlakyFix(root, options.flaky, now);
  }
  const { flaky: _flaky, ...rest } = loadActive(root);
  save(root, options.flaky === undefined ? rest : { ...rest, flaky: options.flaky });
  const parkedAt = now.toISOString();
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

/**
 * Continue a card after its owner's answer, or mark it as answered while no slot is free. With
 * `planning` it may go on until its plan is bound.
 */
export function unpark(
  root: string,
  options?: { now?: Date },
): { resumed: boolean; planning?: true; why?: string } {
  const run = loadActive(root);
  const now = options?.now ?? new Date();
  const worktree = realpathSync(root);
  const repoRoot = repoKey(root);
  const { maxDeliveries } = loadBaseConfig(root).concurrency;
  return withWritableResourcesDb((db) => {
    const queue = readQueue(db, repoRoot);
    const card = queue.waiting.find((entry) => entry.worktree === worktree);
    requireCondition(card, "This card doesn't wait for its owner.");
    const runs = deliveries(root, queue);
    const used = usedSlots(runs, queue, { now, except: worktree });
    if (used + keptSlots(runs, card.answeredAt ?? now.toISOString()) < maxDeliveries) {
      db.prepare("DELETE FROM waiting_cards WHERE worktree_path = ?").run(worktree);
      // The owner's answer is a new start, also for a card that had used up its tries.
      forgetTries(db, repoRoot, [`resume:${worktree}`, `stuck:resume:${worktree}`]);
      return { resumed: true };
    }
    db.prepare(
      "UPDATE waiting_cards SET answered_at = COALESCE(answered_at, ?), rests = 0 WHERE worktree_path = ?",
    ).run(now.toISOString(), worktree);
    if (isPlanning(run, { ...card, answeredAt: now.toISOString(), rests: false })) {
      return {
        resumed: false,
        planning: true,
        why: `None of the ${maxDeliveries} slots is free. Until one is free, only the plan goes on.`,
      };
    }
    return {
      resumed: false,
      why: `None of the ${maxDeliveries} slots is free. servo next resumes this card before it starts a new one.`,
    };
  });
}
