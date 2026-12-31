import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { git } from "../src/adapters/git.ts";
import { recordComponentAsked } from "../src/core/approvals.ts";
import { checkNext, nextAction, queueHealth } from "../src/core/check.ts";
import { acquireClaim, currentClaim } from "../src/core/claim.ts";
import { deliveries, usedSlots } from "../src/core/deliveries.ts";
import { retryAction, settlePosted, type Action, type Job } from "../src/core/next.ts";
import { park, unpark } from "../src/core/park.ts";
import { loadQueue } from "../src/core/queue.ts";
import {
  createDelivery,
  createWorktree,
  freshState,
  makeTempDir,
  minutesBefore,
  NOW,
  resetState,
} from "./delivery-fixture.ts";
import { answer, card, checks, question, runnerFor, setup } from "./next-fixture.ts";

const BIN = resolve(import.meta.dir, "../bin/servo.ts");
const later = (minutes: number): Date => minutesBefore(-minutes);
const idOf = (action: Action): number => (action as { id: number }).id;

// Each choice starts real git and gh processes.
setDefaultTimeout(20_000);
beforeEach(freshState);
afterEach(resetState);

describe("a job whose chats never reserve", () => {
  function prepare() {
    const made = setup({ cards: [card(11, "card-a"), card(12, "card-b")] });
    const runner = runnerFor(made.orca);
    const check = (minutes: number, job: Job) =>
      checkNext(made.root, { job, now: later(minutes), runner });
    const next = (minutes: number, job: Job) =>
      nextAction(made.root, { job, now: later(minutes), runner });
    return { ...made, check, next };
  }

  test("leaves its work to the other job after 30 minutes", () => {
    const { root, check, next } = prepare();
    for (const minutes of [1, 11, 21]) {
      expect(check(minutes, "main").needed).toBe(true);
      expect(check(minutes + 5, "backup").needed).toBe(false);
    }
    expect(queueHealth(root, later(27)).absentJobs).toEqual([]);
    check(31, "main");
    expect(check(36, "backup").needed).toBe(true);
    expect(queueHealth(root, later(36)).absentJobs).toEqual(["main"]);
    expect(next(36, "backup")).toMatchObject({ action: "start", try: 1 });
    // The other job's reservation doesn't bring the first one back, and its own does.
    expect(queueHealth(root, later(37)).absentJobs).toEqual(["main"]);
    expect(next(38, "main")).toMatchObject({ action: "start", card: "card-b, #12" });
    expect(queueHealth(root, later(39)).absentJobs).toEqual([]);
  });

  test("reports why, if its chats run and only servo next refuses there", () => {
    const { root, orca, check, next } = prepare();
    for (const minutes of [1, 11, 21, 31]) {
      check(minutes, "main");
    }
    orca.scope = "bound";
    const raised = next(32, "main");
    expect(raised).toMatchObject({ action: "error", why: expect.stringContaining("one Orca run") });
    settlePosted(root, idOf(raised));
    expect(() => next(70, "main")).toThrow(/one Orca run/);
  });
});

describe("a stuck card", () => {
  function stuck() {
    const made = setup({ slots: 1, cards: [] });
    const wt = createDelivery(made.root, "one", { item: "1", lastEntry: minutesBefore(90) });
    checks(made.root, 0, -600);
    made.next("main", NOW);
    made.next("backup", later(31));
    return { ...made, wt };
  }

  test("that its owner leaves alone rests without a slot, and starts from zero when it continues", () => {
    const { root, orca, wt, next } = stuck();
    settlePosted(root, idOf(next("main", later(62))), { now: later(63) });
    park(wt, { item: "1", why: "Try again?", now: later(63) });
    orca.items["1"] = [question("q", later(63)), answer("q", later(64))];
    park(wt, { item: "1", why: "Left alone.", now: later(65), rest: true });
    for (const minutes of [80, 200, 500]) {
      expect(next("main", later(minutes))).toEqual({ action: "none" });
    }
    const queue = loadQueue(root);
    expect(usedSlots(deliveries(root, queue), queue, { now: later(500) })).toBe(0);

    expect(unpark(wt, { now: later(501) })).toEqual({ resumed: true });
    expect(next("main", later(502))).toMatchObject({ action: "resume", why: "stalled", try: 1 });
  });

  test("whose question is never posted, or whose chat never parks it, is raised again", () => {
    const { root, wt, next } = stuck();
    expect(next("main", later(62))).toMatchObject({ action: "stuck", try: 1 });
    expect(next("backup", later(93))).toMatchObject({ action: "stuck", try: 2 });
    const third = next("main", later(124));
    expect(third).toMatchObject({ action: "stuck" });
    settlePosted(root, idOf(third), { now: later(125) });
    expect(next("main", later(140))).toEqual({ action: "none" });
    expect(next("main", later(156))).toMatchObject({ action: "stuck" });
    park(wt, { item: "1", why: "Try again?", now: later(157) });
    expect(next("main", later(400))).toEqual({ action: "none" });
  });
});

describe("approval questions", () => {
  test("one that is never posted is raised again until it is", () => {
    const { next } = setup({ approved: false, cards: [card(11, "card-a")] });
    expect(next("main", NOW)).toMatchObject({ action: "ask-approval", try: 1 });
    expect(next("backup", later(31))).toMatchObject({ action: "ask-approval", try: 2 });
    expect(next("main", later(62))).toMatchObject({ action: "ask-approval" });
    expect(next("backup", later(93))).toMatchObject({ action: "ask-approval" });
  });

  test("an answer that woke no chat is recorded by the next one", () => {
    const { root, scope, approve, orca, next } = setup({
      approved: false,
      cards: [card(11, "card-a")],
    });
    const ask = next("main", NOW);
    recordComponentAsked(root, scope());
    expect(() => settlePosted(root, idOf(ask))).toThrow(/--item/);
    settlePosted(root, idOf(ask), { item: "4" });
    orca.items["4"] = [question("q", later(1)), answer("q", later(20))];
    expect(next("main", later(29))).toEqual({ action: "none" });
    expect(next("main", later(31))).toMatchObject({
      action: "record-answer",
      component: 7,
      item: "4",
    });
    approve();
    expect(next("main", later(70))).toMatchObject({ action: "start" });
  });
});

test("a reply that isn't an option is asked again once, on the new item", () => {
  const { root, scope, orca, next } = setup({ approved: false, cards: [card(11, "card-a")] });
  settlePosted(root, idOf(next("main", NOW)), { item: "4" });
  recordComponentAsked(root, scope());
  orca.items["4"] = [question("q", later(1)), answer("q", later(5))];
  const record = next("main", later(20));
  expect(record).toMatchObject({ action: "record-answer", item: "4" });
  expect(() => settlePosted(root, idOf(record))).toThrow(/--item/);
  settlePosted(root, idOf(record), { item: "5", now: later(21) });
  orca.items["5"] = [question("r", later(21))];
  for (const minutes of [52, 90, 300]) {
    expect(next("main", later(minutes))).toEqual({ action: "none" });
    expect(next("backup", later(minutes))).toEqual({ action: "none" });
  }
  orca.items["5"].push(answer("r", later(310)));
  expect(next("main", later(321))).toMatchObject({ action: "record-answer", item: "5" });
});

test("a job whose chats resumed cards isn't absent", () => {
  const { root, orca } = setup({ cards: [] });
  const runner = runnerFor(orca);
  const wt = createDelivery(root, "one", { item: "1" });
  for (const minutes of [0, 20, 40]) {
    park(wt, { item: "1", why: "x", now: later(minutes) });
    orca.items["1"] = [question("q", later(minutes)), answer("q", later(minutes))];
    const at = later(minutes + 11);
    expect(checkNext(root, { job: "main", now: at, runner }).needed).toBe(true);
    expect(nextAction(root, { job: "main", now: at, runner })).toMatchObject({ why: "answered" });
    expect(unpark(wt, { now: at }).resumed).toBe(true);
  }
  expect(queueHealth(root, later(55)).absentJobs).toEqual([]);
});

describe("what an earlier try left behind", () => {
  const cards = [card(11, "card-a")];

  test("an unregistered worktree on the card's branch is used again, also after --retry", () => {
    const { root, next, why } = setup({ cards });
    next("main", NOW);
    const wt = join(makeTempDir("servo-left-"), "card-a");
    git(root, "worktree", "add", "-q", "-b", "feat/card-a", wt, "main");
    expect(next("backup", later(31))).toMatchObject({ action: "start", worktree: wt });
    const stuck = idOf(next("main", later(62)));
    expect(why(11, later(63))).toContain(`servo next --retry ${stuck}`);
    retryAction(root, stuck);
    expect(next("main", later(64))).toMatchObject({ action: "start", try: 1, worktree: wt });
  });

  test("a worktree with a dead delivery claim is used again", () => {
    const { root, next } = setup({ cards });
    next("main", NOW);
    const wt = createWorktree(root, "card-a", "card-a, #11");
    acquireClaim(wt, "deliver", "dead chat");
    expect(next("backup", later(31))).toMatchObject({ action: "start", worktree: wt });
  });

  test("someone else's worktree stops the card", () => {
    const { root, next, why } = setup({ cards });
    git(root, "worktree", "add", "-q", "-b", "feat/card-a", join(makeTempDir("w-"), "a"), "main");
    expect(next()).toEqual({ action: "none" });
    expect(why(11)).toMatch(/feat\/card-a is checked out/);
  });

  test("a card that someone plans in its worktree isn't started", () => {
    const { root, next, why } = setup({ cards });
    acquireClaim(createWorktree(root, "card-a", "card-a, #11"), "phase", "Paul");
    expect(next()).toEqual({ action: "none" });
    expect(why(11)).toMatch(/"phase"/);
  });
});

test("waiting cards that were closed by hand don't stop new ones", () => {
  const closed = [12, 13, 14].map((number) => card(number, `card-${number}`, { closed: true }));
  const { root, orca, next } = setup({ slots: 1, cards: [card(11, "card-a"), ...closed] });
  for (const [index, entry] of closed.entries()) {
    const item = String(index + 1);
    const name = `card-${entry.number}, #${entry.number}`;
    const wt = createDelivery(root, `c${entry.number}`, { card: name, item });
    park(wt, { item, why: "Merge?" });
    orca.items[item] = [];
  }
  expect(next()).toMatchObject({ action: "start", card: "card-a, #11" });
});

test("claim recover refuses while a worker lives in the worktree, or while Orca can't say", () => {
  const { root } = setup({ cards: [] });
  const wt = createWorktree(root, "one");
  const { owner } = acquireClaim(wt, "deliver", "old");
  const orca = join(makeTempDir("servo-orca-"), "orca");
  const recover = (workspace: string | null, ...flags: string[]) => {
    const workers = [{ dispatchId: "d1", state: "running", workspace }];
    const result = JSON.stringify({ ok: true, result: { workers } });
    writeFileSync(
      orca,
      workspace === null ? "#!/bin/sh\nexit 1\n" : `#!/bin/sh\necho '${result}'\n`,
    );
    chmodSync(orca, 0o755);
    const done = Bun.spawnSync(
      ["bun", BIN, "claim", "recover", owner, "deliver", "new", ...flags],
      { cwd: wt, env: { ...process.env, ORCA_CLI_COMMAND: orca } },
    );
    return { code: done.exitCode, stderr: done.stderr.toString() };
  };
  expect(recover(wt)).toEqual({ code: 1, stderr: expect.stringContaining("d1") });
  expect(recover(wt, "--force").code).toBe(1);
  expect(recover(null)).toEqual({ code: 1, stderr: expect.stringContaining("--force") });
  expect(currentClaim(wt)?.owner).toBe(owner);
  expect(recover(null, "--force").code).toBe(0);
  expect(currentClaim(wt)?.session).toBe("new");
});
