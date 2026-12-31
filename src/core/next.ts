import type { Database } from "bun:sqlite";

import { readyCards, type ReadyCard } from "../adapters/board.ts";
import { fetchMain, requireCondition } from "../adapters/git.ts";
import { listOrcaWorkers, readOrcaItem, type OrcaRunner } from "../adapters/orca.ts";
import { componentCode, componentState, findApproval, repoKey } from "./approvals.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import { deliveries, QUIET_MS, usedSlots, type Delivery } from "./deliveries.ts";
import { failoverStatus, parseAgentSpec } from "./failover.ts";
import {
  cardNumber,
  clockFrom,
  isLive,
  loadQueue,
  readQueue,
  type Queue,
  type QueuedAction,
  type WaitingCard,
} from "./queue.ts";
import { withWritableResourcesDb } from "./resources.ts";
import { load } from "./run.ts";
import { listWorkspaces, type PhaseWorkspace } from "./workspace.ts";

/** Orca wakes the chat that asked. Only an answer older than this woke nobody. */
const ANSWER_MS = 10 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_UNANSWERED = 3;
const QUESTION_KINDS = ["ask", "stuck", "error"];

/** The main job runs on `agents.default`, the backup job on `agents.failover`. */
export type Job = "main" | "backup";

interface Reserved {
  /** `null` in a preview, which reserves nothing. */
  id: number | null;
  try: 1 | 2;
}

export type Action =
  | (Reserved & {
      action: "start";
      card: string;
      title: string;
      component: number;
      spec: string;
      branch: string;
      /** A worktree that an earlier try left behind, to use again. */
      worktree: string | null;
    })
  | (Reserved & {
      action: "resume";
      card: string | null;
      item: string | null;
      worktree: string;
      why: "answered" | "stalled";
    })
  | (Reserved & { action: "ask-approval"; component: number })
  | (Reserved & {
      action: "stuck";
      card: string | null;
      item: string | null;
      worktree: string | null;
      why: string;
    })
  | (Reserved & { action: "error"; why: string })
  | { action: "none" };

export interface Skipped {
  card: string;
  why: string;
}

/** Everything that `chooseNext` can't read inside its transaction. */
export interface Facts {
  now: Date;
  config: ServoConfig;
  /** The cards that may start. */
  cards: ReadyCard[];
  /** The cards of unfinished runs. */
  running: ReadyCard[];
  liveWorktrees: ReadonlySet<string>;
  /** Waiting worktrees whose owner answered a while ago, with the time of the answer. */
  answered: ReadonlyMap<string, string>;
  /** Waiting cards whose item can't be read. */
  unreadable: Skipped[];
  cooling: Readonly<Record<Job, boolean>>;
  /** Nothing before this moment counts toward "stalled". `null` while no check has run. */
  clockFrom: Date | null;
}

export interface Choice {
  action: Action;
  skipped: Skipped[];
}

export interface Preview {
  next: Record<Job, Action>;
  skipped: Skipped[];
  waiting: WaitingCard[];
  failedTries: { key: string; at: string }[];
}

/** One thing that could be done. Its tries belong to `(key, mark)`. */
interface Candidate {
  kind: "start" | "resume" | "ask" | "stuck";
  key: string;
  mark: string;
  card: number | null;
  worktree: string | null;
  action: (reserved: Reserved) => Action;
}

/** Registered worktrees that have a card and no run, by card number. */
function unstartedWorktrees(
  workspaces: readonly PhaseWorkspace[],
): Map<number, { worktree: string; branch: string }> {
  const found = new Map<number, { worktree: string; branch: string }>();
  for (const workspace of workspaces) {
    const number = cardNumber(workspace.card ?? null);
    if (number !== null && load(workspace.root) === null) {
      found.set(number, { worktree: workspace.root, branch: workspace.branch });
    }
  }
  return found;
}

/** The time of an owner's answer to the item's newest question, or `null`. */
function answeredAt(item: string, runner?: OrcaRunner): { at: number | null } | { why: string } {
  const result = readOrcaItem(item, { runner });
  if (!result.available) {
    return { why: result.warning };
  }
  const question = result.events.findLast((event) => event.questions.length > 0);
  const answer = result.events.findLast(
    (event) => event.actor === "owner" && question && event.answers === question.id,
  );
  return { at: answer ? (answer.at ?? 0) : null };
}

/** Ask GitHub, Orca and git for everything a choice needs. Any failure to read is thrown. */
export function gatherFacts(root: string, options?: { now?: Date; runner?: OrcaRunner }): Facts {
  const now = options?.now ?? new Date();
  const runner = options?.runner;
  fetchMain(root, loadBaseConfig(root).defaultBranch);
  const config = loadBaseConfig(root);

  const workers = listOrcaWorkers({ runner });
  requireCondition(workers.available, workers.warning ?? "Orca workers unavailable.");
  // A partial list would make the cards of every other run look stalled.
  requireCondition(
    workers.scope !== "bound",
    "Orca listed the workers of only one Orca run. Run servo next in a terminal that isn't bound to one.",
  );

  const queue = loadQueue(root);
  const workspaces = listWorkspaces(root);
  const runs = deliveries(root, queue, workspaces);
  const answered = new Map<string, string>();
  const unreadable: Skipped[] = [];
  for (const { worktree, card, waiting } of runs) {
    if (!waiting || waiting.answeredAt || waiting.rests) {
      continue;
    }
    const answer = answeredAt(waiting.item, runner);
    if ("why" in answer) {
      unreadable.push({ card: card ?? worktree, why: answer.why });
    } else if (answer.at !== null && now.getTime() - answer.at >= ANSWER_MS) {
      answered.set(worktree, new Date(answer.at).toISOString());
    }
  }

  // A card that Servo began may no longer be in Ready on the board.
  const runCards = new Set(runs.flatMap((run) => cardNumber(run.card) ?? []));
  const unstarted = unstartedWorktrees(workspaces);
  const begun = queue.actions.filter(
    (action) =>
      action.kind === "start" &&
      action.card !== null &&
      action.settledAt === null &&
      (unstarted.has(action.card) || now.getTime() - Date.parse(action.reservedAt) < DAY_MS),
  );
  const cards = readyCards(root, config, [...runCards, ...begun.map((action) => action.card!)]);

  const { active } = failoverStatus({ config, now });
  const cools = (spec: string): boolean =>
    active.some((cooldown) => cooldown.provider === parseAgentSpec(spec).agent);
  return {
    now,
    config,
    cards: cards.filter((card) => !runCards.has(card.number)),
    running: cards.filter((card) => runCards.has(card.number)),
    liveWorktrees: new Set(
      workers.workers.flatMap((worker) => (worker.active ? (worker.workspacePath ?? []) : [])),
    ),
    answered,
    unreadable,
    cooling: { main: cools(config.agents.default), backup: cools(config.agents.failover) },
    clockFrom: clockFrom(root, now),
  };
}

function triesOf(queue: Queue, key: string, mark: string, now: Date) {
  const tries = queue.actions.filter((action) => action.key === key && action.mark === mark);
  const open = tries.filter((action) => action.settledAt === null);
  return {
    live: open.some((action) => isLive(action, now)),
    settled: tries.length > open.length,
    failed: open.length,
  };
}

/** List what could be done, in the order in which it should be done. */
function candidates(
  root: string,
  facts: Facts,
  queue: Queue,
): { list: Candidate[]; skipped: Skipped[] } {
  const { now, config } = facts;
  const workspaces = listWorkspaces(root);
  const runs = deliveries(root, queue, workspaces);
  const { maxDeliveries } = config.concurrency;
  const slotIsFree = usedSlots(runs, queue, { now }) < maxDeliveries;
  const skipped = [...facts.unreadable];

  const resume = (run: Delivery, why: "answered" | "stalled", mark: string): Candidate => ({
    kind: "resume",
    key: `resume:${run.worktree}`,
    mark,
    card: cardNumber(run.card),
    worktree: run.worktree,
    action: (reserved) => ({
      ...reserved,
      action: "resume",
      card: run.card,
      item: run.item,
      worktree: run.worktree,
      why,
    }),
  });
  const answerOf = (run: Delivery): string | null =>
    run.waiting && !run.waiting.rests
      ? (run.waiting.answeredAt ?? facts.answered.get(run.worktree) ?? null)
      : null;
  const answered = runs
    .flatMap((run) => {
      const at = answerOf(run);
      return at === null ? [] : [{ run, at }];
    })
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(({ run, at }) => resume(run, "answered", at));
  const stalled = runs
    .filter((run) => {
      const last = run.lastEntryAt === null ? 0 : Date.parse(run.lastEntryAt);
      const since = Math.max(last, facts.clockFrom?.getTime() ?? 0);
      return (
        run.own &&
        !run.waiting &&
        !facts.liveWorktrees.has(run.worktree) &&
        now.getTime() - since >= QUIET_MS
      );
    })
    .map((run) => resume(run, "stalled", run.mark));

  const unanswered = runs.filter(
    (run) => run.waiting && !run.waiting.rests && answerOf(run) === null,
  ).length;
  const reserved = queue.actions.flatMap((action) =>
    action.kind === "start" && action.card !== null && isLive(action, now) ? action.card : [],
  );
  const runCards = runs.flatMap((run) => cardNumber(run.card) ?? []);
  const known = [...facts.cards, ...facts.running];
  // A closed card's change is on the default branch, so it holds no label.
  const atWork = known.filter(
    (card) => card.open && (runCards.includes(card.number) || reserved.includes(card.number)),
  );
  const unstarted = unstartedWorktrees(workspaces);
  const kind = config.branchKinds.includes("feat") ? "feat" : config.branchKinds[0]!;

  const asks = new Map<number, Candidate>();
  const starts: Candidate[] = [];
  const stuckStarts: Candidate[] = [];
  for (const card of facts.cards) {
    const { number, scope } = card;
    if (runCards.includes(number)) {
      continue;
    }
    const named = scope?.cards.find((entry) => entry.number === number);
    const name = `${named?.key ?? card.key ?? "card"}, #${number}`;
    const skip = (why: string): void => {
      skipped.push({ card: name, why });
    };
    if (!scope || !named) {
      skip(card.skip ?? "needs planning");
      continue;
    }
    const branch = unstarted.get(number)?.branch ?? `${kind}/${named.key}`;
    if (!findApproval(root, branch, scope.specPath, scope.specBlob, "full", name)) {
      skip(`It waits for the owner's approval of component #${scope.component}.`);
      const key = `ask:#${scope.component}`;
      const mark = componentCode(root, scope);
      const state = componentState(root, scope);
      // "Asked" is written before the question is posted, so it counts only without a try of ours.
      const ours = queue.actions.some((action) => action.key === key && action.mark === mark);
      if (state === null || (state === "asked" && ours)) {
        asks.set(scope.component, {
          kind: "ask",
          key,
          mark,
          card: null,
          worktree: null,
          action: (tried) => ({ ...tried, action: "ask-approval", component: scope.component }),
        });
      }
      continue;
    }
    if (card.skip !== null) {
      skip(card.skip);
      continue;
    }
    const start: Candidate = {
      kind: "start",
      key: `start:#${number}`,
      mark: "",
      card: number,
      worktree: unstarted.get(number)?.worktree ?? null,
      action: (tried) => ({
        ...tried,
        action: "start",
        card: name,
        title: card.title.replace(/\s+/g, " ").trim(),
        component: scope.component,
        spec: scope.specPath,
        branch,
        worktree: unstarted.get(number)?.worktree ?? null,
      }),
    };
    const rival = atWork
      .filter((other) => other.number !== number)
      .flatMap((other) =>
        config.github.board.exclusiveLabels.flatMap((label) =>
          [card, other].every(({ labels }) =>
            labels.some((entry) => entry.toLowerCase() === label.toLowerCase()),
          )
            ? { number: other.number, label }
            : [],
        ),
      )[0];
    const tries = triesOf(queue, start.key, start.mark, now);
    if (tries.live) {
      skip("Another chat is starting it.");
    } else if (tries.failed >= 2) {
      skip("Two tries to start it failed.");
      stuckStarts.push(start);
    } else if (rival) {
      skip(`It conflicts with #${rival.number} on exclusive label "${rival.label}".`);
    } else if (unanswered >= MAX_UNANSWERED) {
      skip(`${unanswered} cards wait for the owner's answer, so no new card starts.`);
    } else if (!slotIsFree) {
      skip(`All ${maxDeliveries} slots are in use.`);
    } else {
      starts.push(start);
    }
  }

  const stuck = [...answered, ...stalled, ...stuckStarts]
    .filter((candidate) => {
      const { live, failed } = triesOf(queue, candidate.key, candidate.mark, now);
      return !live && failed >= 2;
    })
    .map((failed): Candidate => {
      const run = runs.find((entry) => entry.worktree === failed.worktree);
      const startable = facts.cards.find((card) => card.number === failed.card);
      const name = startable?.scope?.cards.find((entry) => entry.number === failed.card);
      return {
        ...failed,
        kind: "stuck",
        key: `stuck:${failed.key}`,
        action: (tried) => ({
          ...tried,
          action: "stuck",
          card: run?.card ?? (name ? `${name.key}, #${name.number}` : null),
          item: run?.item ?? null,
          worktree: failed.worktree,
          why: `Two tries to ${failed.kind} this card failed.`,
        }),
      };
    });
  return {
    list: [...(slotIsFree ? answered : []), ...stalled, ...stuck, ...asks.values(), ...starts],
    skipped,
  };
}

/**
 * Pick the first action that applies to `job`. With `reserve`, store it in the same transaction, so
 * two chats never get the same one.
 */
export function chooseNext(
  root: string,
  facts: Facts,
  options: { job: Job; reserve: boolean },
): Choice {
  const { now, cooling } = facts;
  const { job, reserve } = options;
  const repoRoot = repoKey(root);
  const choose = (queue: Queue, store: ((chosen: Candidate) => number) | null): Choice => {
    const { list, skipped } = candidates(root, facts, queue);
    for (const candidate of cooling[job] ? [] : list) {
      const { live, settled, failed } = triesOf(queue, candidate.key, candidate.mark, now);
      // A posted question is finished. A settled start is an earlier run of the card.
      if (live || failed >= 2 || (settled && candidate.kind !== "start")) {
        continue;
      }
      const owner: Job = failed === 0 ? "main" : "backup";
      if (owner === job || cooling[owner]) {
        const id = store?.(candidate) ?? null;
        return { action: candidate.action({ id, try: failed === 0 ? 1 : 2 }), skipped };
      }
    }
    return { action: { action: "none" }, skipped };
  };
  if (!reserve) {
    return choose(loadQueue(root), null);
  }
  return withWritableResourcesDb((db) =>
    choose(readQueue(db, repoRoot), (chosen) => insertAction(db, repoRoot, chosen, now)),
  );
}

function insertAction(db: Database, repoRoot: string, chosen: Candidate, now: Date): number {
  const { lastInsertRowid } = db
    .prepare("INSERT INTO next_actions VALUES (NULL, ?, ?, ?, ?, ?, ?, ?, NULL)")
    .run(
      repoRoot,
      chosen.key,
      chosen.kind,
      chosen.mark,
      chosen.card,
      chosen.worktree,
      now.toISOString(),
    );
  return Number(lastInsertRowid);
}

/** Tries that ran out without the effect they were for, oldest first. */
export function failedTries(root: string, queue: Queue, now: Date): { key: string; at: string }[] {
  const runs = deliveries(root, queue);
  return queue.actions
    .filter((action) => {
      if (action.settledAt !== null || isLive(action, now)) {
        return false;
      }
      if (action.kind !== "resume") {
        return true;
      }
      const run = runs.find((entry) => entry.worktree === action.worktree);
      const stillWaits = run?.waiting != null && run.waiting.parkedAt < action.reservedAt;
      return run !== undefined && (run.mark === action.mark || stillWaits);
    })
    .map((action) => ({ key: action.key, at: action.reservedAt }));
}

/** Show what each job would do now, and why every other card waits. Reserves nothing. */
export function previewNext(root: string, facts: Facts): Preview {
  const main = chooseNext(root, facts, { job: "main", reserve: false });
  const backup = chooseNext(root, facts, { job: "backup", reserve: false });
  const queue = loadQueue(root);
  return {
    next: { main: main.action, backup: backup.action },
    skipped: main.skipped,
    waiting: queue.waiting,
    failedTries: failedTries(root, queue, facts.now),
  };
}

function findAction(db: Database, repoRoot: string, id: number): QueuedAction {
  const action = readQueue(db, repoRoot).actions.find((entry) => entry.id === id);
  requireCondition(action, `This repository has no action ${id}.`);
  return action;
}

/** Record that the question of an action was posted, so it isn't asked again. */
export function settlePosted(root: string, id: number): { posted: number } {
  const repoRoot = repoKey(root);
  return withWritableResourcesDb((db) => {
    const { kind } = findAction(db, repoRoot, id);
    requireCondition(
      QUESTION_KINDS.includes(kind),
      `Action ${id} is a ${kind}, which has no question to post.`,
    );
    db.prepare("UPDATE next_actions SET settled_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      id,
    );
    return { posted: id };
  });
}

/** Forget the failed tries behind a `stuck` action, so the card gets two new ones. */
export function retryAction(root: string, id: number): { retry: string } {
  const repoRoot = repoKey(root);
  return withWritableResourcesDb((db) => {
    const { kind, key, mark } = findAction(db, repoRoot, id);
    requireCondition(kind === "stuck", `Action ${id} is a ${kind}, not a stuck card.`);
    const failed = key.slice("stuck:".length);
    db.prepare("DELETE FROM next_actions WHERE repo_root = ? AND mark = ? AND key IN (?, ?)").run(
      repoRoot,
      mark,
      key,
      failed,
    );
    return { retry: failed };
  });
}
