import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git } from "../src/adapters/git.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import { park } from "../src/core/park.ts";
import { loadQueue } from "../src/core/queue.ts";
import { withWritableResourcesDb } from "../src/core/resources.ts";
import { start } from "../src/core/run.ts";
import { registerCurrentWorkspace } from "../src/core/workspace.ts";
import {
  BOARD_CONFIG,
  commitFile,
  createDelivery,
  createWorktree,
  freshState,
  insertAction,
  makeTempDir,
  minutesBefore,
  NOW,
  resetState,
  type BoardCard,
} from "./delivery-fixture.ts";
import { card, setup } from "./next-fixture.ts";

// Each choice starts real git and gh processes.
setDefaultTimeout(20_000);
beforeEach(freshState);
afterEach(resetState);

const ON = "[fixes]\nmax_issues = 3\n";

function bug(number: number, change: Partial<BoardCard> = {}): BoardCard {
  return { number, title: `Bug ${number}`, status: "Backlog", labels: ["bug"], ...change };
}

describe("which bugs are taken", () => {
  test("up to max_issues, by priority and number, in one action", () => {
    const { next } = setup({
      cards: [bug(24), bug(23), bug(22), bug(25, { priority: "P0" })],
      config: ON,
    });
    expect(next()).toEqual({
      id: expect.any(Number),
      action: "fix",
      try: 1,
      card: "fixes, #25",
      bugs: [
        { number: 25, title: "Bug 25" },
        { number: 22, title: "Bug 22" },
        { number: 23, title: "Bug 23" },
      ],
      branch: "fix/bugs-25",
      worktree: null,
    });
  });

  test("only open work of the owner that nothing stands in the way of", () => {
    const { next, board, gh } = setup({
      cards: [
        bug(21, { author: "stranger" }),
        bug(22, { labels: ["bug", "later"] }),
        bug(23, { labels: ["bug", "idea"] }),
        bug(24, { labels: ["bug", "needs-planning"] }),
        bug(25, { labels: ["bug", "page"] }),
        bug(26, { status: "In progress" }),
        bug(27, { status: "In review" }),
        bug(28, { blockedBy: [99] }),
        bug(29, { closed: true }),
      ],
      config: ON,
    });
    expect(next()).toEqual({ action: "none" });
    gh.publish({ ...board, cards: [...board.cards, bug(30)] });
    expect(next()).toMatchObject({ action: "fix", card: "fixes, #30" });
  });

  test("a bug that somebody already works on is left out", () => {
    const { root, next } = setup({ slots: 3, cards: [bug(22), bug(23)], config: ON });
    createDelivery(root, "one", { card: "by-hand, #22" });
    expect(next()).toMatchObject({ action: "fix", bugs: [{ number: 23 }] });
  });

  test("GitHub failing is an error, never no bugs", () => {
    const { next, board, gh } = setup({ cards: [bug(22)], config: ON });
    gh.publish({ ...board, fail: "bugs" });
    expect(() => next()).toThrow("502");
  });
});

describe("the setting", () => {
  test("is off unless the default branch turns it on", () => {
    const { root, next, gh } = setup({ cards: [bug(22)] });
    writeFileSync(join(process.env.SERVO_STATE_HOME!, "defaults.toml"), ON);
    expect(loadBaseConfig(root).fixes).toEqual({ maxIssues: 0, maxLines: 300 });
    expect(next()).toEqual({ action: "none" });
    expect(gh.calls()).not.toContain("bugs");
  });
});

describe("when a fix is chosen", () => {
  test("only when no approved card can start", () => {
    const { next } = setup({
      slots: 3,
      cards: [bug(22, { priority: "P0" }), card(11, "card-a")],
      config: ON,
    });
    expect(next()).toMatchObject({ action: "start", card: "card-a, #11" });
    expect(next()).toMatchObject({ action: "fix" });
    expect(next()).toEqual({ action: "none" });
  });

  test("not while another chat may still start a card", () => {
    const { root, next } = setup({ cards: [bug(22), card(11, "card-a")], config: ON });
    insertAction(root, { kind: "start", key: "start:#11", card: 11, at: minutesBefore(40) });
    // The second try belongs to the backup job.
    expect(next("main")).toEqual({ action: "none" });
    expect(next("backup")).toMatchObject({ action: "start", try: 2 });
  });

  test("not without a free slot", () => {
    const { root, next } = setup({ slots: 1, cards: [bug(22), card(11, "card-a")], config: ON });
    createDelivery(root, "one", { card: "card-a, #11" });
    expect(next()).toEqual({ action: "none" });
  });

  test("not while an earlier fix is unfinished, even one that waits for the owner", () => {
    const { root, next } = setup({ slots: 3, cards: [bug(22), bug(23)], config: ON });
    const fix = createDelivery(root, "one", {
      card: "fixes, #22",
      item: "1",
      change: { fixes: [22] },
    });
    park(fix, { item: "1", why: "held" });
    expect(next()).toEqual({ action: "none" });
  });
});

describe("tries", () => {
  test("two a day, and then nobody is asked", () => {
    const { next } = setup({ cards: [bug(22), bug(23)], config: ON });
    expect(next("main", minutesBefore(100))).toMatchObject({ action: "fix", try: 1 });
    expect(next("main", minutesBefore(60))).toEqual({ action: "none" });
    expect(next("backup", minutesBefore(60))).toMatchObject({ action: "fix", try: 2 });
    expect(next("main", minutesBefore(20))).toEqual({ action: "none" });
    expect(next("backup", minutesBefore(20))).toEqual({ action: "none" });
    const tomorrow = minutesBefore(-24 * 60);
    expect(next("main", tomorrow)).toMatchObject({ action: "fix", try: 1 });
  });

  test("a second try uses the worktree that the first one made", () => {
    const { root, next } = setup({ cards: [bug(22)], config: ON });
    expect(next("main", minutesBefore(40))).toMatchObject({ action: "fix", worktree: null });
    const left = createWorktree(root, "bugs-22", "fixes, #22");
    expect(next("backup", NOW)).toMatchObject({ action: "fix", try: 2, worktree: left });
  });
});

describe("starting a fix", () => {
  const PLAN = "docs/plans/fix.md";
  const plan = (header: string, task = "Change `src/a.ts`."): string =>
    `# Fixes\n\n${header}\n\n### Task 1: Fix it\n\n- [ ] ${task}\n`;

  /** The chat of a chosen fix has its worktree and has committed `text` as its plan. */
  function begin(text: string, config = ON): { root: string; worktree: string } {
    const { root, next } = setup({ slots: 3, cards: [bug(22), bug(23)], config });
    next("main", new Date());
    const worktree = join(makeTempDir("servo-fix-"), "bugs-22");
    git(root, "worktree", "add", "-q", "-b", "fix/bugs-22", worktree, "main");
    registerCurrentWorkspace(worktree, { mode: "fast", card: "fixes, #22" });
    commitFile(worktree, PLAN, text);
    return { root, worktree };
  }

  test("needs no approval for bugs that Servo reserved", () => {
    const { root, worktree } = begin(plan("**Fixes:** #22, #23"));
    expect(start(worktree, PLAN)).toMatchObject({
      mode: "fast",
      autoMerge: true,
      queued: true,
      fixes: [22, 23],
      allowedRuleFiles: [],
    });
    expect(loadQueue(root).actions.every((action) => action.settledAt !== null)).toBe(true);
  });

  test("may leave bugs out, even the first one", () => {
    const { worktree } = begin(plan("**Fixes:** #23"));
    registerCurrentWorkspace(worktree, { mode: "fast", card: "fixes, #23" });
    expect(start(worktree, PLAN).fixes).toEqual([23]);
  });

  test.each([
    ["a bug that wasn't reserved", plan("**Fixes:** #22, #24"), "#24"],
    ["no bugs", plan("**Goal:** fix"), "names no bugs"],
    ["a rule file", plan("**Fixes:** #22\n**Rule files changed:** `AGENTS.md`"), "rule file"],
  ])("refuses a plan with %s", (_name, text, refusal) => {
    const { worktree } = begin(text);
    expect(() => start(worktree, PLAN)).toThrow(refusal);
  });

  test("refuses once the default branch has turned fixes off, whatever the branch says", () => {
    const { root, worktree } = begin(plan("**Fixes:** #22"));
    commitFile(root, ".servo/config.toml", BOARD_CONFIG);
    git(root, "push", "-q", "origin", "main");
    expect(() => start(worktree, PLAN)).toThrow("[fixes]");
  });

  test("refuses without a reservation", () => {
    const { worktree } = begin(plan("**Fixes:** #22"));
    withWritableResourcesDb((db) => db.exec("DELETE FROM next_actions"));
    expect(() => start(worktree, PLAN)).toThrow("no reserved fix");
  });

  test.each(["committed", "uncommitted"])(
    "refuses while another worktree has %s changes in a file of the plan",
    (how) => {
      const { root, worktree } = begin(plan("**Fixes:** #22"));
      const other = join(makeTempDir("servo-other-"), "other");
      git(root, "worktree", "add", "-q", "-b", "feat/other", other, "main");
      if (how === "committed") {
        commitFile(other, "src/a.ts", "x\n");
      } else {
        mkdirSync(join(other, "src"));
        writeFileSync(join(other, "src/a.ts"), "x\n");
      }
      expect(() => start(worktree, PLAN)).toThrow(/src\/a\.ts.*feat\/other/);
    },
  );
});
