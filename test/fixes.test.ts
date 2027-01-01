import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git } from "../src/adapters/git.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { usedSlots } from "../src/core/deliveries.ts";
import { chooseNext, releaseFix } from "../src/core/next.ts";
import { park } from "../src/core/park.ts";
import { loadQueue, reservedStart, restCard, settleStart } from "../src/core/queue.ts";
import { withWritableResourcesDb } from "../src/core/resources.ts";
import { load, runCards, start } from "../src/core/run.ts";
import { registerCurrentWorkspace, stateDirectory } from "../src/core/workspace.ts";
import {
  BOARD_CONFIG,
  commitFile,
  createDelivery,
  createWorktree,
  freshState,
  insertAction,
  makeTempDir,
  markAnswered,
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

describe("bugs of a component", () => {
  test("a card that the spec names waits for its approval, whatever its status", () => {
    const named = (number: number, key: string, status: string): BoardCard =>
      card(number, key, { labels: ["bug"], status });
    const { next } = setup({
      cards: [named(11, "card-a", "Backlog"), named(12, "card-b", "Ready")],
      approved: false,
      config: ON,
    });
    expect(next()).toMatchObject({ action: "ask-approval" });
    expect(next()).toEqual({ action: "none" });
  });

  test("any other bug is taken, whatever its status", () => {
    const { next, why } = setup({
      cards: [bug(30, { parent: 7, status: "Ready" }), bug(31, { parent: 7 })],
      approved: false,
      config: ON,
    });
    expect(why(30)).toBeUndefined();
    expect(next()).toMatchObject({ action: "fix", bugs: [{ number: 30 }, { number: 31 }] });
  });

  test("a bug waits when the spec of its component can't be read", () => {
    const { next, board, gh } = setup({
      cards: [bug(30, { parent: 7 }), bug(31)],
      approved: false,
      config: ON,
    });
    gh.publish({ ...board, components: { 7: "No spec yet" } });
    expect(next()).toMatchObject({ action: "fix", bugs: [{ number: 31 }] });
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

  test("not in the first 30 minutes after a card asked its owner something", () => {
    const { root, next, facts } = setup({ slots: 3, cards: [bug(22)], config: ON });
    const asked = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    park(asked, { item: "1", why: "a question", now: minutesBefore(29) });
    const { action, skipped } = chooseNext(root, facts(), { job: "main", reserve: false });
    expect(action).toEqual({ action: "none" });
    expect(skipped).toContainEqual({
      card: "small bugs",
      why: "card-a, #11 asked its owner something, so its slot stays free for 30 minutes.",
    });
    expect(next("main", minutesBefore(-2))).toMatchObject({ action: "fix" });
  });

  test("a card that its owner left alone keeps no slot free", () => {
    const { root, next } = setup({ slots: 3, cards: [bug(22)], config: ON });
    const asked = createDelivery(root, "one", { card: "card-a, #11", item: "1" });
    park(asked, { item: "1", why: "left alone", rest: true, now: minutesBefore(5) });
    expect(next()).toMatchObject({ action: "fix" });
  });

  test("not while an earlier fix is unfinished, until its owner leaves it alone", () => {
    const { root, next, facts } = setup({ slots: 3, cards: [bug(22), bug(23)], config: ON });
    const fix = createDelivery(root, "one", {
      card: "fixes, #22",
      item: "1",
      change: { fixes: [22] },
    });
    park(fix, { item: "1", why: "held" });
    const { action, skipped } = chooseNext(root, facts(), { job: "main", reserve: false });
    expect(action).toEqual({ action: "none" });
    expect(skipped).toContainEqual({
      card: "small bugs",
      why: `The fix in ${fix} is unfinished.`,
    });
    restCard(fix, "1");
    expect(next()).toMatchObject({ action: "fix", bugs: [{ number: 23 }] });
  });
});

describe("flaky tests", () => {
  const flaky = (number: number, change: Partial<BoardCard> = {}): BoardCard =>
    bug(number, { labels: ["bug", "flaky"], ...change });

  test("are fixed alone, before a card starts and after an answered one", () => {
    const { root, next } = setup({
      slots: 3,
      cards: [card(11, "card-a"), bug(22, { priority: "P0" }), flaky(24), flaky(23)],
      config: ON,
    });
    const answered = createDelivery(root, "one", { card: "card-b, #12", item: "1" });
    park(answered, { item: "1", why: "x", now: minutesBefore(60) });
    markAnswered(answered, minutesBefore(50));
    expect(next()).toMatchObject({ action: "resume", worktree: answered });
    expect(next()).toMatchObject({
      action: "fix",
      bugs: [
        { number: 23, title: "Bug 23" },
        { number: 24, title: "Bug 24" },
      ],
    });
    expect(next()).toMatchObject({ action: "start", card: "card-a, #11" });
  });

  test("that can't be fixed now change nothing", () => {
    const { next } = setup({
      cards: [
        card(11, "card-a"),
        bug(22),
        flaky(23, { status: "In progress" }),
        flaky(24, { labels: ["bug", "flaky", "needs-planning"] }),
      ],
      config: ON,
    });
    expect(next()).toMatchObject({ action: "start" });
    expect(next()).toMatchObject({ action: "fix", bugs: [{ number: 22 }] });
  });

  test("let cards start again after two failed tries", () => {
    const { next } = setup({ cards: [card(11, "card-a"), flaky(23)], config: ON });
    expect(next("main", minutesBefore(300))).toMatchObject({ action: "fix", try: 1 });
    expect(next("backup", minutesBefore(205))).toMatchObject({ action: "fix", try: 2 });
    expect(next("main", minutesBefore(100))).toMatchObject({ action: "start" });
  });
});

describe("tries", () => {
  test("two a day of 90 minutes each, then other bugs come next, and nobody is asked", () => {
    const { next, why } = setup({
      cards: [bug(22), bug(23)],
      config: "[fixes]\nmax_issues = 1\n",
    });
    expect(next("main", minutesBefore(300))).toMatchObject({ card: "fixes, #22", try: 1 });
    expect(next("backup", minutesBefore(215))).toEqual({ action: "none" });
    expect(next("main", minutesBefore(205))).toEqual({ action: "none" });
    expect(next("backup", minutesBefore(205))).toMatchObject({ card: "fixes, #22", try: 2 });
    expect(next("main", minutesBefore(100))).toMatchObject({ card: "fixes, #23", try: 1 });
    expect(why(22)).toContain("failed today");
    expect(next("main", minutesBefore(-24 * 60))).toMatchObject({ card: "fixes, #22", try: 1 });
  });

  test("a released fix frees its slot, and its bugs come back another day", () => {
    const { root, next } = setup({ slots: 1, cards: [bug(22)], config: ON });
    const { id } = next() as { id: number };
    releaseFix(root, id);
    expect(usedSlots([], loadQueue(root), { now: NOW })).toBe(0);
    expect(next()).toEqual({ action: "none" });
    expect(next("main", minutesBefore(-24 * 60))).toMatchObject({ action: "fix" });
    expect(() => releaseFix(root, id)).toThrow("isn't a reserved fix");
  });

  test("the worktree of an earlier fix is used again, whichever bug it was for", () => {
    const { root, next } = setup({ cards: [bug(22)], config: ON });
    const left = createWorktree(root, "bugs-99", "fixes, #99");
    expect(next()).toMatchObject({ worktree: left, branch: "feat/bugs-99", card: "fixes, #22" });
  });
});

describe("worktrees of others", () => {
  test("an approved card never gets the worktree of a fix with its number", () => {
    const { root, next } = setup({ cards: [card(11, "card-a")], config: ON });
    createWorktree(root, "bugs-11", "fixes, #11");
    expect(next()).toMatchObject({ action: "start", card: "card-a, #11", worktree: null });
  });

  test("a bug that the owner has a worktree for is left out, and the others are taken", () => {
    const { root, next } = setup({ cards: [bug(22), bug(23)], config: ON });
    createWorktree(root, "login", "login, #22");
    expect(next()).toMatchObject({ worktree: null, bugs: [{ number: 23 }] });
  });
});

describe("starting a fix", () => {
  const PLAN = "docs/plans/fix.md";
  const plan = (header: string, task = "Change `src/a.ts`."): string =>
    `# Fixes\n\n${header}\n\n### Task 1: Fix it\n\n- [ ] ${task}\n\n### Task 2: And that\n\n- [ ] Do it\n`;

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
    expect(runCards(worktree, load(worktree)!)).toEqual([22, 23]);
  });

  test("uses a reservation only once", () => {
    const { worktree } = begin(plan("**Fixes:** #22"));
    start(worktree, PLAN);
    rmSync(join(stateDirectory(worktree), "run.json"));
    expect(() => start(worktree, PLAN)).toThrow("no reserved fix");
  });

  test("refuses a branch that already has other changes", () => {
    const { worktree } = begin(plan("**Fixes:** #22"));
    commitFile(worktree, "src/own.ts", "x\n");
    expect(() => start(worktree, PLAN)).toThrow("also changes src/own.ts");
  });

  test("starts after a rebase when main moved", () => {
    const { root, worktree } = begin(plan("**Fixes:** #22"));
    commitFile(root, "OTHER.md", "x\n");
    git(root, "push", "-q", "origin", "main");
    expect(() => start(worktree, PLAN)).toThrow("doesn't contain the current origin/main");
    git(worktree, "rebase", "-q", "origin/main");
    expect(start(worktree, PLAN).fixes).toEqual([22]);
  });

  test("a run by hand for one of the bugs doesn't use up the reservation", () => {
    const { root } = begin(plan("**Fixes:** #22"));
    settleStart(root, "by-hand, #23");
    expect(reservedStart(root, "by-hand, #23")).toBe(false);
    expect(reservedStart(root, "fixes, #23")).toBe(true);
  });

  test("once the owner approved a changed plan, only that approval counts", () => {
    const { worktree } = begin(plan("**Fixes:** #22"));
    start(worktree, PLAN);
    commitFile(worktree, PLAN, plan("**Fixes:** #22", "Change `src/b.ts`."));
    expect(() => start(worktree, PLAN, { accept: true })).toThrow("No green-flag approval");
    recordApproval({
      root: worktree,
      artifactPath: PLAN,
      mode: "fast",
      autoMerge: true,
      source: "tty",
      isTty: true,
    });
    expect(start(worktree, PLAN, { accept: true }).fixes).toBeUndefined();
  });

  test("a longer path that ends in the name of a changed file is another file", () => {
    const { root, worktree } = begin(plan("**Fixes:** #22", "Change `docs/README.md`."));
    writeFileSync(join(root, "README.md"), "edited\n");
    expect(start(worktree, PLAN).fixes).toEqual([22]);
  });

  test("may leave bugs out, even the first one", () => {
    const { worktree } = begin(plan("**Fixes:** #23"));
    registerCurrentWorkspace(worktree, { mode: "fast", card: "fixes, #23" });
    expect(start(worktree, PLAN).fixes).toEqual([23]);
  });

  test.each([
    ["a bug that wasn't reserved", plan("**Fixes:** #22, #24"), "#24"],
    ["no bugs", plan("**Goal:** fix"), "names no bugs"],
    ["more bugs than tasks", plan("**Fixes:** #22, #23").replace(/### Task 2[^]*/, ""), "2 bugs"],
    [
      "a budget for real runs",
      plan("**Fixes:** #22\n**Approved runs:** 3 Claude runs"),
      "approved runs",
    ],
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
