import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { repoKey } from "../src/core/approvals.ts";
import { retryAction, type Action } from "../src/core/next.ts";
import { park } from "../src/core/park.ts";
import { loadQueue, restCard } from "../src/core/queue.ts";
import { withWritableResourcesDb } from "../src/core/resources.ts";
import { load, save } from "../src/core/run.ts";
import {
  createDelivery,
  freshState,
  makeTempDir,
  minutesBefore,
  NOW,
  resetState,
  writeHistory,
} from "./delivery-fixture.ts";
import { answer, card, checks, FOUR, question, setup, SPEC } from "./next-fixture.ts";

const BIN = resolve(import.meta.dir, "../bin/servo.ts");

// Each choice starts real git and gh processes.
setDefaultTimeout(20_000);
beforeEach(freshState);
afterEach(resetState);

describe("the order", () => {
  test("each kind of work comes before the next one", () => {
    const { root, orca, next } = setup({
      slots: 4,
      cards: [...FOUR.slice(0, 3), card(14, "card-d", { parent: 8, priority: "P0" })],
    });
    const answered = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    park(answered, { item: "1", why: "x" });
    orca.items["1"] = [question("q", minutesBefore(41)), answer("q", minutesBefore(30))];
    const lastEntry = minutesBefore(90);
    const stalled = createDelivery(root, "two", { card: "card-b, #12", lastEntry });
    withWritableResourcesDb((db) => {
      const insert = db.prepare(
        "INSERT INTO next_actions VALUES (NULL, ?, 'start:#13', 'start', '', 13, NULL, ?, NULL)",
      );
      insert.run(repoKey(root), minutesBefore(80).toISOString());
      insert.run(repoKey(root), minutesBefore(45).toISOString());
    });

    expect(next()).toMatchObject({ action: "resume", why: "answered", worktree: answered });
    expect(next()).toMatchObject({ action: "resume", why: "stalled", worktree: stalled });
    const stuck = next();
    expect(stuck).toMatchObject({ action: "stuck", card: "card-c, #13" });
    retryAction(root, (stuck as { id: number }).id);
    expect(next()).toMatchObject({ action: "ask-approval", component: 8 });
    expect(next()).toMatchObject({ action: "start", card: "card-c, #13" });
    expect(next()).toEqual({ action: "none" });
  });

  test("a start names everything the chat needs", () => {
    const { next } = setup({ cards: [card(12, "card-b"), card(13, "card-c", { priority: "P0" })] });
    expect(next()).toEqual({
      id: expect.any(Number),
      action: "start",
      try: 1,
      card: "card-c, #13",
      title: "card-c: do it",
      component: 7,
      spec: SPEC,
      branch: "feat/card-c",
      worktree: null,
    });
  });

  test("the oldest answer goes first", () => {
    const { root, orca, next } = setup({ slots: 3 });
    const first = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    const second = createDelivery(root, "two", { card: "card-b, #12", item: "2" });
    park(first, { item: "1", why: "x" });
    park(second, { item: "2", why: "x" });
    orca.items["1"] = [question("q", minutesBefore(90)), answer("q", minutesBefore(20))];
    orca.items["2"] = [question("q", minutesBefore(80)), answer("q", minutesBefore(50))];
    expect(next()).toMatchObject({ worktree: second });
    expect(next()).toMatchObject({ worktree: first });
  });
});

describe("slots", () => {
  test("no card starts without a free slot", () => {
    const { root, next, why } = setup({ slots: 1 });
    createDelivery(root, "one", { card: "card-a, #11" });
    expect(next()).toEqual({ action: "none" });
    expect(why(12)).toMatch(/slots? .*in use/);
  });

  test("an answered card waits for a slot too", () => {
    const { root, orca, next } = setup({ slots: 1 });
    const waiting = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    park(waiting, { item: "1", why: "x" });
    orca.items["1"] = [question("q", minutesBefore(90)), answer("q", minutesBefore(20))];
    const other = createDelivery(root, "two", { card: "card-b, #12" });
    expect(next()).toEqual({ action: "none" });
    save(other, { ...load(other)!, done: true });
    expect(next()).toMatchObject({ action: "resume", worktree: waiting });
  });

  test("three cards waiting unanswered stop new cards but not running ones", () => {
    const { root, orca, next, why } = setup({ slots: 9 });
    for (const [index, key] of ["a", "b", "c"].entries()) {
      const item = String(index + 1);
      const wt = createDelivery(root, key, { card: `card-${key}, #${11 + index}`, item });
      park(wt, { item, why: "x" });
      orca.items[item] = [];
    }
    expect(next()).toEqual({ action: "none" });
    expect(why(14)).toMatch(/3 cards wait/);
    const running = createDelivery(root, "four", { item: "4", lastEntry: minutesBefore(90) });
    expect(next()).toMatchObject({ action: "resume", why: "stalled", worktree: running });
  });

  test("two processes never reserve the same card", async () => {
    for (const [slots, expected] of [
      [2, ["card-a, #11", "card-b, #12"]],
      [1, ["card-a, #11", "none"]],
    ] as const) {
      const { root } = setup({ slots });
      const orca = join(makeTempDir("servo-orca-"), "orca");
      writeFileSync(
        orca,
        `#!/bin/sh\necho '{"ok":true,"result":{"workers":[],"scope":{"source":"all"}}}'\n`,
      );
      chmodSync(orca, 0o755);
      const outputs = await Promise.all(
        [0, 1].map(async () => {
          const child = Bun.spawn(["bun", BIN, "next"], {
            cwd: root,
            env: { ...process.env, ORCA_CLI_COMMAND: orca },
            stdout: "pipe",
            stderr: "pipe",
          });
          const text = await new Response(child.stdout).text();
          expect(await child.exited).toBe(0);
          return JSON.parse(text) as Action;
        }),
      );
      const cards = outputs.map((action) => (action.action === "start" ? action.card : "none"));
      expect(cards.sort()).toEqual([...expected]);
      withWritableResourcesDb((db) => db.exec("DELETE FROM next_actions"));
    }
  });
});

describe("stalled", () => {
  test("the 60-minute edge", () => {
    const { root, orca, next } = setup({ cards: [] });
    const wt = createDelivery(root, "one", { lastEntry: minutesBefore(59) });
    expect(next()).toEqual({ action: "none" });
    writeHistory(wt, "one", minutesBefore(61));
    orca.live = [wt];
    expect(next()).toEqual({ action: "none" });
    orca.live = [];
    expect(next("main", NOW, false)).toMatchObject({ action: "resume", why: "stalled" });
    writeHistory(wt, "one", minutesBefore(5), { refused: "CI is red." });
    expect(next()).toEqual({ action: "none" });
  });

  test("the clock starts again after a gap in the checks", () => {
    const { root, next } = setup({ cards: [] });
    createDelivery(root, "one", { lastEntry: minutesBefore(600) });
    withWritableResourcesDb((db) => db.exec("DELETE FROM next_checks"));
    checks(root, 700, 200);
    checks(root, 50, 0);
    expect(next()).toEqual({ action: "none" });
    expect(next("main", minutesBefore(-11))).toMatchObject({ action: "resume" });
  });

  test("the clock starts again after both agents were in cooldown", () => {
    const { root, next } = setup({ cards: [] });
    createDelivery(root, "one", { lastEntry: minutesBefore(600) });
    withWritableResourcesDb((db) => db.exec("DELETE FROM next_checks"));
    checks(root, 700, 60, 1);
    checks(root, 50, 0);
    expect(next()).toEqual({ action: "none" });
    expect(next("main", minutesBefore(-11))).toMatchObject({ action: "resume" });
  });

  test("a run started by hand is never resumed", () => {
    const { root, next } = setup({ cards: [] });
    createDelivery(root, "one", { item: null, lastEntry: minutesBefore(600) });
    expect(next()).toEqual({ action: "none" });
  });

  test("a waiting card is never resumed as stalled", () => {
    const { root, orca, next } = setup({ cards: [] });
    const wt = createDelivery(root, "one", { item: "1", lastEntry: minutesBefore(600) });
    park(wt, { item: "1", why: "x", now: minutesBefore(600) });
    orca.items["1"] = [question("q", minutesBefore(600))];
    expect(next()).toEqual({ action: "none" });
  });
});

describe("answers", () => {
  test("an answer that woke nobody resumes the card after ten minutes", () => {
    const { root, orca, next } = setup({ cards: [] });
    const wt = createDelivery(root, "one", { item: "1" });
    park(wt, { item: "1", why: "x" });
    orca.items["1"] = [question("q", minutesBefore(60)), answer("q", minutesBefore(9))];
    expect(next()).toEqual({ action: "none" });
    orca.items["1"] = [question("q", minutesBefore(60)), answer("q", minutesBefore(11))];
    expect(next("main", NOW, false)).toMatchObject({ action: "resume", item: "1" });
    // A newer question is still open.
    orca.items["1"].push(question("r", minutesBefore(5)));
    expect(next()).toEqual({ action: "none" });
  });

  test("a resting card isn't resumed", () => {
    const { root, orca, next } = setup({ cards: [] });
    const wt = createDelivery(root, "one", { item: "1", lastEntry: minutesBefore(600) });
    orca.items["1"] = [question("q", minutesBefore(60)), answer("q", minutesBefore(50))];
    restCard(wt, "1");
    expect(next()).toEqual({ action: "none" });
  });

  test("an item that can't be read skips its card and doesn't stop the others", () => {
    const { root, next, why } = setup();
    const wt = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    park(wt, { item: "1", why: "x" });
    expect(why(11)).toMatch(/item 1 unavailable/);
    expect(next()).toMatchObject({ action: "start", card: "card-b, #12" });
  });

  test("an unavailable or partial worker list is an error", () => {
    const { root, orca, next } = setup();
    createDelivery(root, "one", { lastEntry: minutesBefore(600) });
    orca.down = true;
    expect(() => next()).toThrow(/workers unavailable/);
    orca.down = false;
    orca.scope = "bound";
    expect(() => next()).toThrow(/only one Orca run/);
    expect(loadQueue(root).actions).toEqual([]);
  });
});
