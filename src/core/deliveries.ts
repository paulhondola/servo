import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";

import { isLive, starts, type Queue, type WaitingCard } from "./queue.ts";
import { collectRunHistoryPaths, load, readMergedRunHistory, type Run } from "./run.ts";
import { listWorkspaces, type PhaseWorkspace } from "./workspace.ts";

export const QUIET_MS = 60 * 60_000;

export interface Delivery {
  worktree: string;
  branch: string;
  card: string | null;
  item: string | null;
  /** The bugs of a fix. */
  fixes: readonly number[];
  /** Started by Servo, so Servo may resume it. */
  own: boolean;
  /** Changes with every accepted step, and not with notes, dispatches or refusals. */
  mark: string;
  lastEntryAt: string | null;
  waiting: WaitingCard | null;
  /** The flaky test whose fix it waits for, and not for its owner. */
  flaky: number | null;
  /** Whether it makes its plan while it waits for a slot. */
  planning: boolean;
}

function progressMark(run: Run): string {
  const {
    notes: _notes,
    dispatches: _dispatches,
    itemId: _item,
    queued: _queued,
    flaky: _flaky,
    ...rest
  } = run;
  return createHash("sha256").update(JSON.stringify(rest)).digest("hex");
}

/**
 * Whether the card may go on without a slot: its owner answered, a planner was dispatched, and no plan
 * is bound. Everything after that writes code and needs a slot.
 */
export function isPlanning(run: Run, waiting: WaitingCard | null): boolean {
  return Boolean(
    waiting?.answeredAt &&
    !waiting.rests &&
    !run.planBlob &&
    run.dispatches?.some((dispatch) => dispatch.step === "plan"),
  );
}

/** List every unfinished run of the repository. */
export function deliveries(
  root: string,
  queue: Queue,
  workspaces: readonly PhaseWorkspace[] = listWorkspaces(root),
): Delivery[] {
  return workspaces.flatMap((workspace) => {
    const run = load(workspace.root);
    if (!run || run.done) {
      return [];
    }
    const worktree = realpathSync(workspace.root);
    const waiting = queue.waiting.find((card) => card.worktree === worktree) ?? null;
    const history = readMergedRunHistory(collectRunHistoryPaths(workspace.root, run));
    return [
      {
        worktree,
        branch: run.branch,
        card: run.card ?? workspace.card ?? null,
        item: run.itemId ?? null,
        fixes: run.fixes ?? [],
        own: Boolean(run.itemId || run.queued),
        mark: progressMark(run),
        lastEntryAt: history.entries.at(-1)?.at ?? null,
        waiting,
        flaky: waiting && !waiting.answeredAt ? (run.flaky ?? null) : null,
        planning: isPlanning(run, waiting),
      },
    ];
  });
}

/**
 * Whether a run was started by hand and nothing has happened in it for an hour. Nobody resumes it. The
 * first history entry follows right after the start, so a run without one has just begun.
 */
export function isAbandoned(run: Delivery, now: Date): boolean {
  return (
    !run.own &&
    !run.waiting &&
    run.lastEntryAt !== null &&
    now.getTime() - Date.parse(run.lastEntryAt) >= QUIET_MS
  );
}

/**
 * Count the slots in use: running cards that neither wait nor are abandoned, and reservations whose
 * card isn't running yet. `except` names a worktree whose own reservation doesn't count.
 */
export function usedSlots(
  runs: readonly Delivery[],
  queue: Queue,
  options: { now: Date; except?: string },
): number {
  const { now, except } = options;
  const running = runs.filter((run) => !run.waiting && !isAbandoned(run, now));
  const reserved = queue.actions.filter((action) => {
    if (!isLive(action, now) || (except !== undefined && action.worktree === except)) {
      return false;
    }
    return action.kind === "start" || action.kind === "fix"
      ? !runs.some((run) => starts(action, run.card))
      : action.kind === "resume" &&
          runs.some((run) => run.waiting && run.worktree === action.worktree);
  });
  return running.length + reserved.length;
}

/**
 * Count the slots that are kept for cards that make their plan, because their owner answered first.
 * With `before`, only cards that were answered earlier count.
 */
export function keptSlots(runs: readonly Delivery[], before?: string): number {
  return runs.filter(
    ({ planning, waiting }) =>
      planning && (before === undefined || (waiting?.answeredAt ?? "") < before),
  ).length;
}
