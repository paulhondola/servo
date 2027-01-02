import type { Database } from "bun:sqlite";

import { closedAt, fixableBugs, readyCards, type Bug, type ReadyCard } from "../adapters/board.ts";
import { fetchMain, git, requireCondition } from "../adapters/git.ts";
import { listOrcaWorkers, readOrcaItem, type OrcaRunner } from "../adapters/orca.ts";
import { componentCode, componentState, findApproval, repoKey } from "./approvals.ts";
import { currentClaim } from "./claim.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import {
  deliveries,
  isAbandoned,
  QUIET_MS,
  keptSlots,
  usedSlots,
  type Delivery,
} from "./deliveries.ts";
import { failoverStatus, parseAgentSpec } from "./failover.ts";
import {
  absentSince,
  cardNumber,
  clockFrom,
  FIX_KEY,
  FIX_PREFIX,
  fixBugs,
  forgetTries,
  isFix,
  isLive,
  loadQueue,
  readQueue,
  starts as startsRun,
  type Queue,
  type QueuedAction,
} from "./queue.ts";
import { withReadableResourcesDb, withWritableResourcesDb } from "./resources.ts";
import { load } from "./run.ts";
import {
  isBranchTaken,
  listWorkspaces,
  worktreesByBranch,
  type PhaseWorkspace,
} from "./workspace.ts";

/** Orca wakes the chat that asked. Only an answer older than this woke nobody. */
const ANSWER_MS = 10 * 60_000;
/** A question that was posted but whose card still holds its slot is raised again after this. */
const REPEAT_MS = 30 * 60_000;
/** Owners often answer within minutes, so a fix doesn't take the slot of a card that just asked. */
const FRESH_QUESTION_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;
const MAX_UNANSWERED = 3;
const QUESTION_KINDS = ["ask", "record", "stuck", "error"];
/** Their answers are read from the item, so it must be known. */
const APPROVAL_KINDS = ["ask", "record"];

/** The main job runs on `agents.default`, the backup job on `agents.failover`. */
export type Job = "main" | "backup";
export const JOBS: readonly Job[] = ["main", "backup"];

type ResumeReason = "answered" | "stalled" | "flaky-fixed" | "flaky-unfixed";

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
      action: "fix";
      card: string;
      bugs: Bug[];
      branch: string;
      worktree: string | null;
    })
  | (Reserved & {
      action: "resume";
      card: string | null;
      item: string | null;
      worktree: string;
      /** `flaky-fixed` and `flaky-unfixed` end the wait for the fix of a flaky test. */
      why: ResumeReason;
    })
  | (Reserved & { action: "ask-approval"; component: number })
  /** The owner answered this item's approval question, and no chat has recorded it. */
  | (Reserved & { action: "record-answer"; component: number; item: string })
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
  /** Small bugs that one fix may take, if the repository allows fixes. */
  bugs: Bug[];
  /** Whether those bugs are flaky tests, whose fix comes before new cards. */
  flaky: boolean;
  /** When the default branch last changed, which brings back the bugs of a fix that was given up. */
  changedAt: number;
  /** Flaky tests that a card waits for and that no fix has taken. */
  blocking: Bug[];
  /** Waiting worktrees whose flaky test is fixed, or won't be fixed without the owner. */
  flakyEnds: ReadonlyMap<string, "flaky-fixed" | "flaky-unfixed">;
  /** The cards of unfinished runs. */
  running: ReadyCard[];
  liveWorktrees: ReadonlySet<string>;
  /** Waiting worktrees whose owner answered a while ago, with the time of the answer. */
  answered: ReadonlyMap<string, string>;
  /** Components whose posted question was answered a while ago, with its item. */
  approvals: ReadonlyMap<number, string>;
  /** Cards and components whose item can't be read. */
  unreadable: Skipped[];
  cooling: Readonly<Record<Job, boolean>>;
  /** Jobs whose chats don't come, so the other job takes their tries too. */
  absent: Readonly<Record<Job, boolean>>;
  /** Nothing before this moment counts toward "stalled". `null` while no check has run. */
  clockFrom: Date | null;
}

export interface Choice {
  action: Action;
  skipped: Skipped[];
}

/** One thing that could be done. Its tries belong to `(key, mark)`. */
interface Candidate {
  kind: "start" | "fix" | "resume" | "ask" | "record" | "stuck";
  key: string;
  mark: string;
  card: number | null;
  worktree: string | null;
  action: (reserved: Reserved) => Action;
}

/** Tries of a fix start from zero every day, so a fix that fails never asks the owner anything. */
const dayOf = (now: Date): string => now.toISOString().slice(0, 10);

/** When the fetched default branch last changed. */
function lastChange(root: string, config: ServoConfig): number {
  return Date.parse(
    git(root, "log", "-1", "--format=%cI", `origin/${config.defaultBranch}`).trim(),
  );
}

/**
 * Today's fixes that had both their tries, or that a chat started or gave up since the default branch
 * last changed. A chat gives a fix up mostly because an open PR changes the same files, and a merge ends that.
 */
function spentFixes(
  queue: Queue,
  now: Date,
  changedAt: number,
): { bugs: number[]; failed: boolean }[] {
  const today = queue.actions.filter(
    (action) => action.kind === "fix" && action.mark === dayOf(now),
  );
  return today
    .filter((action) => today.find(({ key }) => key === action.key) === action)
    .flatMap((action) => {
      const { live, settledAt, failed } = triesOf(queue, action.key, action.mark, now);
      const settled = settledAt !== null && Date.parse(settledAt) >= changedAt;
      return settled || (failed >= 2 && !live) ? { bugs: fixBugs(action), failed: !settled } : [];
    });
}

/** The fix that must end before another one starts. One that its owner left alone doesn't count. */
function unfinishedFix(runs: readonly Delivery[]): Delivery | undefined {
  return runs.find((run) => isFix(run.card) && !run.waiting?.rests);
}

function freshQuestion(runs: readonly Delivery[], now: Date): Delivery | undefined {
  return runs.find(
    ({ waiting, flaky }) =>
      waiting?.item &&
      flaky === null &&
      !waiting.rests &&
      now.getTime() - Date.parse(waiting.parkedAt) < FRESH_QUESTION_MS,
  );
}

/** Registered worktrees that have a card and no run, by card number. */
function unstartedWorktrees(
  workspaces: readonly PhaseWorkspace[],
): Map<number, { worktree: string; branch: string }> {
  const found = new Map<number, { worktree: string; branch: string }>();
  for (const workspace of workspaces) {
    const number = cardNumber(workspace.card ?? null);
    if (number !== null && !isFix(workspace.card) && load(workspace.root) === null) {
      found.set(number, { worktree: workspace.root, branch: workspace.branch });
    }
  }
  return found;
}

/** The issues that someone works on, or whose fix isn't offered now. */
function busyIssues(
  runs: readonly Delivery[],
  queue: Queue,
  workspaces: readonly PhaseWorkspace[],
  now: Date,
  changedAt: number,
): Set<number> {
  return new Set([
    ...runs.flatMap((run) => [cardNumber(run.card) ?? [], run.fixes].flat()),
    ...unstartedWorktrees(workspaces).keys(),
    ...spentFixes(queue, now, changedAt).flatMap((fix) => fix.bugs),
  ]);
}

/**
 * What happens to the fix of `issue`. It is under way if a chat has reserved it, or if a run works on it
 * that goes on by itself. A run that its owner left alone or that was abandoned doesn't, and one that
 * waits for another flaky test does only if that fix isn't stuck. So no ring of waits is under way.
 */
function fixState(
  issue: number,
  state: { runs: readonly Delivery[]; queue: Queue; now: Date },
  seen: readonly number[] = [],
): "none" | "stuck" | "under-way" {
  const { runs, queue, now } = state;
  if (seen.includes(issue)) {
    return "stuck";
  }
  if (queue.actions.some((action) => isLive(action, now) && fixBugs(action).includes(issue))) {
    return "under-way";
  }
  const working = runs.filter((run) => cardNumber(run.card) === issue || run.fixes.includes(issue));
  const goesOn = working.some(
    (run) =>
      !run.waiting?.rests &&
      !isAbandoned(run, now) &&
      (run.flaky === null || fixState(run.flaky, state, [...seen, issue]) !== "stuck"),
  );
  return goesOn ? "under-way" : working.length > 0 ? "stuck" : "none";
}

/** What a card that is blocked by the flaky test of `issue` can expect. */
export function flakyFix(
  root: string,
  config: ServoConfig,
  issue: number,
  state: { runs: readonly Delivery[]; queue: Queue; now: Date },
): { fixedAt: string } | { underWay: true } | { bug: Bug } | { why: string } {
  const { runs, queue, now } = state;
  const fixedAt = closedAt(root, issue);
  if (fixedAt === undefined) {
    return { why: `#${issue} doesn't exist` };
  }
  if (fixedAt !== null) {
    return { fixedAt };
  }
  const fix = fixState(issue, state);
  if (fix === "under-way") {
    return { underWay: true };
  }
  if (fix === "stuck") {
    return { why: "it is this run's own work, waits for this run in turn, or was left alone" };
  }
  if (config.fixes.maxIssues === 0) {
    return { why: `[fixes] is off on ${config.defaultBranch}` };
  }
  const busy = busyIssues(runs, queue, listWorkspaces(root), now, lastChange(root, config));
  const { bugs, flaky } = fixableBugs(root, config, busy, issue);
  return bugs[0] && flaky
    ? { bug: bugs[0] }
    : { why: `#${issue} isn't a flaky bug that Servo may fix, or its fix was given up today` };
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

/** Whether the agent of each job is in a provider cooldown. */
export function coolingJobs(config: ServoConfig, now: Date): Record<Job, boolean> {
  const { active } = failoverStatus({ config, now });
  const cools = (spec: string): boolean =>
    active.some((cooldown) => cooldown.provider === parseAgentSpec(spec).agent);
  return { main: cools(config.agents.default), backup: cools(config.agents.failover) };
}

/** Ask GitHub, Orca and git for everything a choice needs. Any failure to read is thrown. */
export function gatherFacts(root: string, options?: { now?: Date; runner?: OrcaRunner }): Facts {
  const now = options?.now ?? new Date();
  const runner = options?.runner;
  fetchMain(root, loadBaseConfig(root).defaultBranch);
  const config = loadBaseConfig(root);

  const workers = listOrcaWorkers({ runner });
  requireCondition(workers.available, workers.warning ?? "Orca workers unavailable.");

  const queue = loadQueue(root);
  const workspaces = listWorkspaces(root);
  const runs = deliveries(root, queue, workspaces);
  const isOld = (at: number): boolean => now.getTime() - at >= ANSWER_MS;
  const answered = new Map<string, string>();
  const unreadable: Skipped[] = [];
  for (const { worktree, card, waiting, flaky } of runs) {
    if (!waiting?.item || waiting.answeredAt || waiting.rests || flaky !== null) {
      continue;
    }
    const answer = answeredAt(waiting.item, runner);
    if ("why" in answer) {
      unreadable.push({ card: card ?? worktree, why: answer.why });
    } else if (answer.at !== null && isOld(answer.at)) {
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
  const also = [...runCards, ...begun.map((action) => action.card!)];
  const fixes = runs.flatMap((run) => (isFix(run.card) ? (cardNumber(run.card) ?? []) : []));
  const cards = readyCards(root, config, also, fixes);

  const mayFix =
    config.fixes.maxIssues > 0 &&
    usedSlots(runs, queue, { now }) < config.concurrency.maxDeliveries &&
    !unfinishedFix(runs) &&
    !freshQuestion(runs, now) &&
    !queue.actions.some((action) => action.kind === "fix" && isLive(action, now));
  const blocking = new Map<number, Bug>();
  const flakyEnds = new Map<string, "flaky-fixed" | "flaky-unfixed">();
  for (const { worktree, waiting, flaky } of runs) {
    if (!waiting || waiting.rests || flaky === null) {
      continue;
    }
    const fix = flakyFix(root, config, flaky, { runs, queue, now });
    if ("bug" in fix) {
      blocking.set(flaky, fix.bug);
    } else if (!("underWay" in fix)) {
      // No chat was woken, so the card goes on at once, and without a fix it asks its owner.
      answered.set(worktree, "fixedAt" in fix ? fix.fixedAt : waiting.parkedAt);
      flakyEnds.set(worktree, "fixedAt" in fix ? "flaky-fixed" : "flaky-unfixed");
    }
  }
  const changedAt = lastChange(root, config);
  const busy = busyIssues(runs, queue, workspaces, now, changedAt);
  for (const issue of blocking.keys()) {
    busy.add(issue);
  }
  const { bugs, flaky } = mayFix ? fixableBugs(root, config, busy) : { bugs: [], flaky: false };

  const approvals = new Map<number, string>();
  for (const scope of new Set(cards.flatMap((card) => card.scope ?? []))) {
    const posted = queue.actions.findLast(
      (action) =>
        [`ask:#${scope.component}`, `record:#${scope.component}`].includes(action.key) &&
        action.mark === componentCode(root, scope) &&
        action.item !== null,
    );
    if (!posted?.item || componentState(root, scope) !== "asked") {
      continue;
    }
    const answer = answeredAt(posted.item, runner);
    if ("why" in answer) {
      unreadable.push({ card: `component #${scope.component}`, why: answer.why });
    } else if (answer.at !== null && isOld(answer.at)) {
      approvals.set(scope.component, posted.item);
    }
  }
  const repoRoot = repoKey(root);
  const isAbsent = (job: Job): boolean =>
    withReadableResourcesDb((db) => absentSince(db, repoRoot, job, now) !== null, false);

  return {
    now,
    config,
    cards: cards.filter((card) => !runCards.has(card.number)),
    bugs,
    flaky,
    changedAt,
    blocking: [...blocking.values()],
    flakyEnds,
    running: cards.filter((card) => runCards.has(card.number)),
    liveWorktrees: new Set(
      workers.workers.flatMap((worker) => (worker.active ? (worker.workspacePath ?? []) : [])),
    ),
    answered,
    approvals,
    unreadable,
    cooling: coolingJobs(config, now),
    absent: { main: isAbsent("main"), backup: isAbsent("backup") },
    clockFrom: clockFrom(root, now),
  };
}

function triesOf(queue: Queue, key: string, mark: string, now: Date) {
  const tries = queue.actions.filter((action) => action.key === key && action.mark === mark);
  const open = tries.filter((action) => action.settledAt === null);
  return {
    live: open.some((action) => isLive(action, now)),
    settledAt: tries.findLast((action) => action.settledAt !== null)?.settledAt ?? null,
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
  const freeSlots = maxDeliveries - usedSlots(runs, queue, { now });
  // A worker in the worktree makes the plan. Its chat asks for a slot when the plan is bound, and until
  // then the slot is kept for it.
  const isBusy = (run: Delivery): boolean => run.planning && facts.liveWorktrees.has(run.worktree);
  const planning = runs.filter(isBusy);
  const slotIsFree = freeSlots > keptSlots(planning);
  const skipped = [...facts.unreadable];

  const resume = (run: Delivery, why: ResumeReason, mark: string): Candidate => ({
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
  for (const run of runs.filter((entry) => entry.planning && (freeSlots <= 0 || isBusy(entry)))) {
    skipped.push({
      card: run.card ?? run.worktree,
      why: "It makes its plan without a slot, and needs one to write code.",
    });
  }
  const answered = runs
    .filter((run) => !isBusy(run))
    .flatMap((run) => {
      const at = answerOf(run);
      return at === null ? [] : [{ run, at }];
    })
    .sort((a, b) => a.at.localeCompare(b.at))
    .map(({ run, at }) => resume(run, facts.flakyEnds.get(run.worktree) ?? "answered", at));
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

  const known = [...facts.cards, ...facts.running];
  const isClosed = (run: Delivery): boolean =>
    known.some((card) => card.number === cardNumber(run.card) && !card.open);
  const unanswered = runs.filter(
    (run) =>
      run.waiting &&
      !run.waiting.rests &&
      run.flaky === null &&
      answerOf(run) === null &&
      !isClosed(run),
  ).length;
  const reserved = queue.actions.flatMap((action) =>
    action.kind === "start" && action.card !== null && isLive(action, now) ? action.card : [],
  );
  const runCards = runs.flatMap((run) => cardNumber(run.card) ?? []);
  // A closed card's change is on the default branch, so it holds no label.
  const atWork = known.filter(
    (card) => card.open && (runCards.includes(card.number) || reserved.includes(card.number)),
  );
  const unstarted = unstartedWorktrees(workspaces);
  const kind = config.branchKinds.includes("feat") ? "feat" : config.branchKinds[0]!;

  const byBranch = worktreesByBranch(root);
  const records = new Map<number, Candidate>();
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
      if (!facts.bugs.some((bug) => bug.number === number)) {
        skip(card.skip ?? "needs planning");
      }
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
      const item = facts.approvals.get(scope.component);
      if (state === "asked" && item !== undefined) {
        records.set(scope.component, {
          kind: "record",
          key: `record:#${scope.component}`,
          mark,
          card: null,
          worktree: null,
          action: (tried) => ({
            ...tried,
            action: "record-answer",
            component: scope.component,
            item,
          }),
        });
      } else if (state === null || (state === "asked" && ours)) {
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
    const key = `start:#${number}`;
    const registered = unstarted.get(number)?.worktree;
    const leftover = registered === undefined ? byBranch.get(branch) : undefined;
    // Only a worktree that an earlier try made is Servo's to use.
    if (
      leftover !== undefined &&
      !queue.actions.some((action) => action.kind === "start" && action.card === number)
    ) {
      skip(`Its branch ${branch} is checked out in a worktree that isn't registered for it.`);
      continue;
    }
    const worktree = registered ?? leftover ?? null;
    const activity = worktree === null ? undefined : currentClaim(worktree)?.activity;
    if (activity !== undefined && activity !== "deliver") {
      skip(`Its worktree is in use for "${activity}".`);
      continue;
    }
    const start: Candidate = {
      kind: "start",
      key,
      mark: "",
      card: number,
      worktree,
      action: (tried) => ({
        ...tried,
        action: "start",
        card: name,
        title: card.title.replace(/\s+/g, " ").trim(),
        component: scope.component,
        spec: scope.specPath,
        branch,
        worktree,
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
      const stuck = queue.actions.findLast((action) => action.key === `stuck:${key}`);
      const retry = stuck ? ` To try again: servo next --retry ${stuck.id}.` : "";
      skip(`Two tries to start it failed.${retry}`);
      stuckStarts.push(start);
    } else if (rival) {
      skip(`It conflicts with #${rival.number} on exclusive label "${rival.label}".`);
    } else if (unanswered >= MAX_UNANSWERED) {
      skip(`${unanswered} cards wait for the owner's answer, so no new card starts.`);
    } else if (!slotIsFree) {
      skip(
        freeSlots > 0
          ? "The free slot is kept for a card that makes its plan."
          : `All ${maxDeliveries} slots are in use.`,
      );
    } else {
      starts.push(start);
    }
  }

  const fixOf = (bugs: readonly [Bug, ...Bug[]]): Candidate => {
    // The worktree of any earlier fix that never started will do, unless another chat plans in it.
    const left = workspaces.find(
      (workspace) =>
        isFix(workspace.card) &&
        load(workspace.root) === null &&
        !queue.actions.some(
          (action) =>
            action.kind === "fix" &&
            isLive(action, now) &&
            (action.worktree === workspace.root || startsRun(action, workspace.card)),
        ),
    );
    const prefix = config.branchKinds.includes("fix") ? "fix" : kind;
    const freeBranch = (): string => {
      const isFree = (name: string): boolean => !isBranchTaken(root, name, config.branchKinds);
      const names = bugs.map((bug) => `${prefix}/bugs-${bug.number}`);
      let name = names.find(isFree);
      for (let suffix = 2; name === undefined; suffix += 1) {
        const numbered = `${names[0]}-${suffix}`;
        name = isFree(numbered) ? numbered : undefined;
      }
      return name;
    };
    return {
      kind: "fix",
      key: `${FIX_PREFIX}${bugs.map((bug) => bug.number).join(",")}`,
      mark: dayOf(now),
      card: bugs[0].number,
      worktree: left?.root ?? null,
      action: (tried) => ({
        ...tried,
        action: "fix",
        card: `${FIX_KEY}, #${bugs[0].number}`,
        bugs: [...bugs],
        branch: left?.branch ?? freeBranch(),
        worktree: left?.root ?? null,
      }),
    };
  };
  const mayStart = slotIsFree && unanswered < MAX_UNANSWERED;
  // A card stands still until this test is fixed, so another fix or a fresh question doesn't delay it.
  const unblocking = facts.blocking
    .filter(({ number }) => mayStart && fixState(number, { runs, queue, now }) === "none")
    .map((bug) => fixOf([bug]));
  for (const run of runs) {
    if (run.flaky !== null && !run.waiting?.rests) {
      const why = facts.flakyEnds.has(run.worktree)
        ? `Its wait for the flaky test #${run.flaky} is over, and it goes on once a slot is free.`
        : `It waits for the fix of the flaky test #${run.flaky}.`;
      skipped.push({ card: run.card ?? run.worktree, why });
    }
  }
  // Any other fix comes one at a time, and only when no card could take the slot or a flaky test costs every card time.
  const fixes: Candidate[] = [];
  const [first, ...others] = facts.bugs;
  const unfinished = unfinishedFix(runs);
  if (unfinished && config.fixes.maxIssues > 0) {
    skipped.push({ card: "small bugs", why: `The fix in ${unfinished.worktree} is unfinished.` });
  }
  const asked = freshQuestion(runs, now);
  if (asked && !unfinished && config.fixes.maxIssues > 0) {
    const name = asked.card ?? asked.worktree;
    const why = `${name} asked its owner something, so its slot stays free for 30 minutes.`;
    skipped.push({ card: "small bugs", why });
  }
  for (const { bugs, failed } of spentFixes(queue, now, facts.changedAt)) {
    const left = bugs.filter((number) => !runs.some((run) => run.fixes.includes(number)));
    if (left.length > 0 && config.fixes.maxIssues > 0) {
      skipped.push({
        card: left.map((number) => `#${number}`).join(", "),
        why: failed
          ? "Two tries to start their fix failed today."
          : `Their fix was given up. It is offered again once ${config.defaultBranch} changes, or tomorrow.`,
      });
    }
  }
  const reservedFixes = queue.actions.some(
    (action) => action.kind === "fix" && isLive(action, now),
  );
  if (
    first &&
    !unfinished &&
    !asked &&
    !reservedFixes &&
    mayStart &&
    (facts.flaky || starts.length === 0)
  ) {
    fixes.push(fixOf([first, ...others]));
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
    list: [
      ...unblocking,
      ...answered.filter(({ mark }) => freeSlots > keptSlots(planning, mark)),
      ...stalled,
      ...stuck,
      ...records.values(),
      ...asks.values(),
      ...(facts.flaky ? [...fixes, ...starts] : [...starts, ...fixes]),
    ],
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
      const { kind, key, mark, worktree } = candidate;
      const { live, settledAt, failed } = triesOf(queue, key, mark, now);
      // Work that failed twice becomes a stuck card. A question is raised until it is posted.
      if (live || (failed >= 2 && (kind === "start" || kind === "fix" || kind === "resume"))) {
        continue;
      }
      if (settledAt !== null && (kind === "ask" || kind === "stuck")) {
        // A stuck run holds its slot until it is parked, so its posted question isn't enough.
        const holdsSlot = kind === "stuck" && worktree !== null && key.startsWith("stuck:resume:");
        if (!holdsSlot || now.getTime() - Date.parse(settledAt) < REPEAT_MS) {
          continue;
        }
      }
      const owner: Job = failed % 2 === 0 ? "main" : "backup";
      if (owner === job || cooling[owner] || facts.absent[owner]) {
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
    choose(readQueue(db, repoRoot), (chosen) => insertAction(db, repoRoot, job, chosen, now)),
  );
}

function insertAction(
  db: Database,
  repoRoot: string,
  job: Job,
  chosen: Candidate,
  now: Date,
): number {
  const { key, kind, mark, card, worktree } = chosen;
  const { lastInsertRowid } = db
    .prepare(
      `INSERT INTO next_actions (repo_root, job, key, kind, mark, card, worktree_path, reserved_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(repoRoot, job, key, kind, mark, card, worktree, now.toISOString());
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

function findAction(db: Database, repoRoot: string, id: number): QueuedAction {
  const action = readQueue(db, repoRoot).actions.find((entry) => entry.id === id);
  requireCondition(action, `This repository has no action ${id}.`);
  return action;
}

/** Record that the question of an action was posted, and on which item, so it isn't asked again. */
export function settlePosted(
  root: string,
  id: number,
  options?: { item?: string; now?: Date },
): { posted: number } {
  const item = options?.item ?? null;
  const repoRoot = repoKey(root);
  return withWritableResourcesDb((db) => {
    const { kind } = findAction(db, repoRoot, id);
    requireCondition(
      QUESTION_KINDS.includes(kind),
      `Action ${id} is a ${kind}, which has no question to post.`,
    );
    // Servo reads the answer from the item if it wakes no chat.
    requireCondition(
      !APPROVAL_KINDS.includes(kind) || (item !== null && /^\d+$/.test(item)),
      `Name the item that holds the question: servo next --posted ${id} --item <n>.`,
    );
    db.prepare("UPDATE next_actions SET settled_at = ?, item = ? WHERE id = ?").run(
      (options?.now ?? new Date()).toISOString(),
      item,
      id,
    );
    return { posted: id };
  });
}

/** Give up a reserved fix, so that its slot is free at once and other bugs come next. */
export function releaseFix(root: string, id: number): { released: number } {
  const repoRoot = repoKey(root);
  return withWritableResourcesDb((db) => {
    const { kind, settledAt } = findAction(db, repoRoot, id);
    requireCondition(
      kind === "fix" && settledAt === null,
      `Action ${id} isn't a reserved fix that waits for its start.`,
    );
    db.prepare("UPDATE next_actions SET settled_at = ? WHERE id = ?").run(
      new Date().toISOString(),
      id,
    );
    return { released: id };
  });
}

/** Forget the failed tries behind a `stuck` action, so the card gets two new ones. */
export function retryAction(root: string, id: number): { retry: string } {
  const repoRoot = repoKey(root);
  return withWritableResourcesDb((db) => {
    const { kind, key } = findAction(db, repoRoot, id);
    const failed = key.replace(/^stuck:/, "");
    requireCondition(
      kind === "stuck" && failed !== key,
      `Action ${id} isn't a stuck card that waits for a retry.`,
    );
    forgetTries(db, repoRoot, [key, failed]);
    return { retry: failed };
  });
}
