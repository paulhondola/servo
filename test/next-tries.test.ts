import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";

import { recordComponentAsked, recordComponentDecision } from "../src/core/approvals.ts";
import { previewNext } from "../src/core/check.ts";
import { retryAction, settlePosted } from "../src/core/next.ts";
import { park, unpark } from "../src/core/park.ts";
import { loadQueue, settleStart } from "../src/core/queue.ts";
import { load, save } from "../src/core/run.ts";
import {
  createDelivery,
  createWorktree,
  freshState,
  minutesBefore,
  NOW,
  resetState,
  writeHistory,
} from "./delivery-fixture.ts";
import { answer, card, checks, cooldown, question, setup } from "./next-fixture.ts";

// Each choice starts real git and gh processes.
setDefaultTimeout(20_000);
beforeEach(freshState);
afterEach(resetState);

describe("exclusive labels", () => {
  const cards = [
    card(11, "card-a", { labels: ["page"], status: "Backlog" }),
    card(12, "card-b", { labels: ["page"] }),
  ];

  test("a waiting card still holds its label, and a closed one doesn't", () => {
    const { root, board, gh, orca, next, why } = setup({ cards });
    const wt = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    park(wt, { item: "1", why: "x" });
    orca.items["1"] = [];
    expect(next()).toEqual({ action: "none" });
    expect(why(12)).toMatch(/#11 .*"page"/);
    gh.publish({ ...board, cards: [{ ...cards[0]!, closed: true }, cards[1]!] });
    expect(next()).toMatchObject({ action: "start", card: "card-b, #12" });
  });

  test("a reserved card holds its label", () => {
    const { next } = setup({ cards: cards.map((entry) => ({ ...entry, status: "Ready" })) });
    expect(next()).toMatchObject({ action: "start", card: "card-a, #11" });
    expect(next()).toEqual({ action: "none" });
  });
});

describe("tries", () => {
  const later = (minutes: number): Date => minutesBefore(-minutes);
  const only = [card(11, "card-a")];

  test("first and second try, then one question, and the next card can start", () => {
    const { next } = setup({ slots: 1, cards: [card(11, "card-a"), card(12, "card-b")] });
    expect(next("main", NOW)).toMatchObject({ action: "start", try: 1, card: "card-a, #11" });
    expect(next("backup", later(29))).toEqual({ action: "none" });
    expect(next("main", later(31), false)).toMatchObject({ card: "card-b, #12" });
    expect(next("backup", later(31))).toMatchObject({ try: 2, card: "card-a, #11" });
    const stuck = next("main", later(62));
    expect(stuck).toMatchObject({ action: "stuck", card: "card-a, #11", worktree: null });
    expect(next("main", later(63))).toMatchObject({ action: "start", card: "card-b, #12" });
  });

  test("a question about a stuck card is raised once and retry starts from zero", () => {
    const { root, next } = setup({ cards: only });
    next("main", NOW);
    next("backup", later(31));
    const stuck = next("main", later(62));
    if (stuck.action !== "stuck") {
      throw new Error("The card isn't stuck.");
    }
    settlePosted(root, stuck.id!);
    expect(next("main", later(200))).toEqual({ action: "none" });
    expect(next("backup", later(200))).toEqual({ action: "none" });
    retryAction(root, stuck.id!);
    expect(next("main", later(201))).toMatchObject({ action: "start", try: 1 });
    expect(() => retryAction(root, 999)).toThrow(/999/);
  });

  test("a card that started once and is Ready again starts from zero", () => {
    const { root, next } = setup({ cards: only });
    // `settleStart` reads the real clock.
    next("main", new Date());
    settleStart(root, "card-a, #11");
    const tenHoursLater = new Date(Date.now() + 10 * 60 * 60_000);
    expect(next("main", tenHoursLater)).toMatchObject({ action: "start", try: 1 });
  });

  test("a resumed card that stalls at the same mark has used a try, and one that moved on has not", () => {
    const { root, next } = setup({ cards: [] });
    const wt = createDelivery(root, "one", { lastEntry: minutesBefore(90) });
    expect(next()).toMatchObject({ action: "resume", try: 1 });
    writeHistory(wt, "one", later(10));
    checks(root, 0, -120);
    expect(next("main", later(75))).toEqual({ action: "none" });
    expect(next("backup", later(75), false)).toMatchObject({ action: "resume", try: 2 });
    save(wt, { ...load(wt)!, planReviewed: true });
    expect(next("main", later(75))).toMatchObject({ action: "resume", try: 1 });
  });

  test("a resumed card that finds no slot keeps its place", () => {
    const { root, orca, next } = setup({ slots: 1, cards: [] });
    const wt = createDelivery(root, "one", { item: "1" });
    park(wt, { item: "1", why: "x" });
    orca.items["1"] = [question("q", minutesBefore(60)), answer("q", minutesBefore(11))];
    const other = createDelivery(root, "two");
    expect(unpark(wt, { now: NOW }).resumed).toBe(false);
    save(other, { ...load(other)!, done: true });
    expect(next()).toMatchObject({ action: "resume", why: "answered", try: 1 });
  });

  test("while one agent is in cooldown the other job takes every try", () => {
    const { next } = setup({ cards: only });
    cooldown("claude");
    expect(next("main")).toEqual({ action: "none" });
    expect(next("backup")).toMatchObject({ action: "start", try: 1 });
    expect(next("backup", later(31))).toMatchObject({ action: "start", try: 2 });
  });

  test("the main job takes second tries while the backup agent is in cooldown", () => {
    const { next } = setup({ cards: only });
    cooldown("antigravity");
    expect(next("main")).toMatchObject({ action: "start", try: 1 });
    expect(next("backup", later(31))).toEqual({ action: "none" });
    expect(next("main", later(31))).toMatchObject({ action: "start", try: 2 });
  });

  test("nothing happens while both agents are in cooldown", () => {
    const { root, next } = setup({ approved: false });
    createDelivery(root, "one", { lastEntry: minutesBefore(600) });
    cooldown("claude");
    cooldown("antigravity");
    expect(next("main")).toEqual({ action: "none" });
    expect(next("backup")).toEqual({ action: "none" });
  });
});

describe("approvals", () => {
  test("an older approval covers its cards, and a new card causes a question", () => {
    const { board, gh, next } = setup({ cards: [card(11, "card-a")] });
    gh.publish({
      ...board,
      cards: [card(11, "card-a"), card(12, "card-b", { status: "Backlog" })],
    });
    expect(next("main", NOW, false)).toMatchObject({ action: "start", card: "card-a, #11" });
    gh.publish({ ...board, cards: [card(11, "card-a"), card(12, "card-b")] });
    expect(next()).toMatchObject({ action: "ask-approval", component: 7 });
    expect(next()).toMatchObject({ action: "start", card: "card-a, #11" });
  });

  test("Not now and a posted question aren't asked again, and an unposted one gets a second try", () => {
    const later = minutesBefore(-31);
    const { root, orca, scope, next, why } = setup({ approved: false });
    const first = next();
    expect(first).toMatchObject({ action: "ask-approval", try: 1 });
    // The question was written, but the chat died before it posted it.
    recordComponentAsked(root, scope());
    expect(next("backup", later, false)).toMatchObject({ action: "ask-approval", try: 2 });
    settlePosted(root, (first as { id: number }).id, { item: "1" });
    orca.items["1"] = [question("q", NOW)];
    expect(next("backup", later)).toEqual({ action: "none" });
    expect(why(11)).toMatch(/approval of component #7/);
  });

  test("a version that was asked or declined elsewhere isn't asked again", () => {
    const { root, scope, next } = setup({ approved: false });
    recordComponentAsked(root, scope());
    expect(next()).toEqual({ action: "none" });
    recordComponentDecision(root, scope(), {
      source: "phone",
      approved: false,
      answer: { label: "Not now", item: "1", questionEvent: "q", answerEvent: "a" },
    });
    expect(next()).toEqual({ action: "none" });
  });
});

describe("worktrees", () => {
  test("a card with a worktree and no run names it, also when the board says In progress", () => {
    const { root, board, gh, next } = setup({ cards: [card(11, "card-a")] });
    expect(next()).toMatchObject({ worktree: null });
    const wt = createWorktree(root, "card-a", "card-a, #11");
    gh.publish({ ...board, cards: [card(11, "card-a", { status: "In progress" })] });
    expect(next("backup", minutesBefore(-31))).toMatchObject({ try: 2, worktree: wt });
  });

  test("a card In progress that Servo never started is left alone", () => {
    const { root, next } = setup({ cards: [card(11, "card-a", { status: "In progress" })] });
    createWorktree(root, "card-a", "card-a, #11");
    expect(next()).toEqual({ action: "none" });
  });
});

test("a preview shows both jobs, failed tries and waiting cards, and reserves nothing", () => {
  const { root, facts, next } = setup({ cards: [card(11, "card-a"), card(12, "card-b")] });
  next("main", minutesBefore(40));
  const before = loadQueue(root);
  const preview = previewNext(root, facts());
  expect(preview.next.main).toMatchObject({ action: "start", card: "card-b, #12", id: null });
  expect(preview.next.backup).toMatchObject({ action: "start", card: "card-a, #11", try: 2 });
  expect(preview.health.failedTries).toEqual([
    { key: "start:#11", at: minutesBefore(40).toISOString() },
  ]);
  expect(preview.waiting).toEqual([]);
  expect(loadQueue(root)).toEqual(before);
});
