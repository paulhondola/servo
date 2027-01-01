# Slots and Flaky Tests: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A start by hand waits for a slot like any other card, an answered card goes on planning without one, and tests that fail by chance are fixed before new cards start.

**Architecture:** A queued start is a row in `waiting_cards` that counts as answered, so `servo next` continues it with the code it has today. `servo start` counts the slots, writes that row and saves the run in one transaction. One predicate, `isPlanning`, decides what a card may do without a slot. Flaky bugs are the same `fix` action, chosen from fewer bugs and placed before `start`.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, `gh`.

**Spec:** `docs/specs/2027-01-01-audit-fixes-design.md` §4 (this plan covers only PR 1)

## Global Constraints

- No runtime dependencies. No mutating Orca command in `src/`. JSON on stdout, one refusal line on stderr with exit `1`.
- Lease, failover, `endWaiting` and `settleStart` open their own write connection: never call one inside `withWritableResourcesDb`.
- Tests run offline with real git repositories and SQLite files, and never touch `~/.local/state/servo`.
- Each task changes its documents in the same commit as its code.
- Comments say what must hold, never what changed.
- Work on a branch from `docs/audit-fixes`, in a worktree. The running factory uses the primary checkout, so don't edit or switch branches there.

## Decisions beyond the spec

- **`servo start` prints `waiting`, not `queued: true`.** A run that `servo next` reserved already has `queued: true`, so a chat that stops on it would stop every scheduled start. `waiting` is the same object as in `servo fleet`.
- **A queued start without an Item has `item: null`.** The column is `NOT NULL` in existing databases, so the row stores `''` and `readQueue` returns `null`. `resume` takes the Item from the run, so `servo item bind` changes no row.
- **`run.queued` stays unset for a queued start.** Otherwise Servo would also resume it when the owner's own chat goes on and falls silent. A chat that takes it over binds its Item before `servo unpark`, and from then on the run is Servo's.
- **`--now` also continues an answered card that waits for a slot,** because both wait for the same thing.
- **A worktree that isn't registered is refused when no slot is free,** because `servo next` can't see its run.

## Review Focus

- The owner says "now" after the start was queued: `servo start --now` continues that run, and never one that waits for an answer.
- Two starts right after each other, before the first has a history entry: only one gets the last slot.
- A planner works longer than two reservations while a slot is free: the card isn't reported as stuck.
- A card that its owner left alone (`--rest`) after a planner was dispatched: it gets no workers.
- Every flaky bug is in progress, left out or out of tries: cards start as they do today.

---

### Task 1: A start without a slot is queued

**Files:**

- Modify: `src/core/queue.ts`, `src/core/deliveries.ts`, `src/core/run.ts` (`start`), `src/core/next.ts` (`gatherFacts`, `freshQuestion`), `src/core/prepare.ts`, `src/core/cli-schema.ts`, `bin/servo.ts`
- Documents: `docs/spec.md` §4.3, `AGENTS.md`, `docs/specs/2026-12-30-work-while-away-design.md`, `README.md`, `bot/SOUL.md`, `skills/servo-deliver/SKILL.md`
- Test: create `test/start-slots.test.ts`; modify `test/prompts-skills.test.ts`

**Interfaces:**

- Produces: `WaitingCard.item: string | null`; `start(root, artifactPath?, options?: { accept?: boolean; newSpec?: boolean; skipQueue?: boolean }): Run`; `servo start [<spec-or-plan>] [--now | --accept [--new-spec]]`, whose output has `waiting: WaitingCard` only if the run waits.

- [ ] **Step 1: Write the failing tests** in `test/start-slots.test.ts`, with `freshState`/`resetState` and the 20-second timeout as in `test/next.test.ts`

```ts
const open = (root: string, key: string, number: number): string =>
  createWorktree(root, key, `${key}, #${number}`);

test("a start without a free slot is queued, gets no workers and keeps its place", () => {
  const { root } = setup({ slots: 1 });
  createDelivery(root, "busy");
  const wt = open(root, "card-a", 11);
  expect(start(wt, SPEC).queued).toBeUndefined();
  const queued = waitingCard(wt);
  expect(queued).toMatchObject({ item: null, answeredAt: expect.any(String), rests: false });
  expect(queued?.why).toContain("servo unpark");
  expect(() => prepare(wt, { step: "plan" })).toThrow("waits for a free slot");
  start(wt);
  expect(waitingCard(wt)).toEqual(queued);
});

test("servo next continues it after a card that was answered earlier", () => {
  const { root, next } = setup({ slots: 1 });
  const busy = createDelivery(root, "busy");
  const earlier = createDelivery(root, "earlier", { card: "card-b, #12", item: "1" });
  park(earlier, { item: "1", why: "x", now: minutesBefore(30) });
  unpark(earlier, { now: minutesBefore(20) });
  const wt = open(root, "card-a", 11);
  start(wt, SPEC);
  save(busy, { ...load(busy)!, done: true });
  expect(next()).toMatchObject({ action: "resume", why: "answered", worktree: earlier });
  expect(unpark(earlier, { now: NOW }).resumed).toBe(true);
  save(earlier, { ...load(earlier)!, done: true });
  expect(next()).toMatchObject({ action: "resume", why: "answered", item: null, worktree: wt });
});

test("of two starts for one slot the second is queued, before the first has any history", () => {
  const { root } = setup({ slots: 1 });
  const [a, b] = [open(root, "card-a", 11), open(root, "card-b", 12)];
  start(a, SPEC);
  start(b, SPEC);
  expect(waitingCard(a)).toBeNull();
  expect(waitingCard(b)).not.toBeNull();
});

test("a start that servo next reserved isn't queued", () => {
  const { root, next } = setup({ slots: 1 });
  expect(next("main", new Date())).toMatchObject({ action: "start", card: "card-a, #11" });
  createDelivery(root, "busy");
  const wt = open(root, "card-a", 11);
  expect(start(wt, SPEC).queued).toBe(true);
  expect(waitingCard(wt)).toBeNull();
});

test("--now skips the queue, also for a run that is already in it", () => {
  const { root } = setup({ slots: 1 });
  createDelivery(root, "busy");
  const [a, b] = [open(root, "card-a", 11), open(root, "card-b", 12)];
  start(a, SPEC, { skipQueue: true });
  expect(waitingCard(a)).toBeNull();
  start(b, SPEC);
  start(b, undefined, { skipQueue: true });
  expect(waitingCard(b)).toBeNull();
});

test.each([false, true])("--now never stands in for an answer (rest: %p)", (rest) => {
  const { root } = setup();
  const wt = createDelivery(root, "one");
  park(wt, { item: "7", why: "Which name?", rest });
  expect(() => start(wt, undefined, { skipQueue: true })).toThrow("waits for its owner");
  expect(waitingCard(wt)).not.toBeNull();
});

test("a queued start holds back no small fix", () => {
  const bug = { number: 22, title: "Bug 22", status: "Backlog", labels: ["bug"] };
  const { root, next } = setup({
    cards: [card(11, "card-a"), bug],
    config: "[fixes]\nmax_issues = 3\n",
  });
  const busy = [createDelivery(root, "one"), createDelivery(root, "two")];
  start(open(root, "card-a", 11), SPEC);
  busy.forEach((wt) => save(wt, { ...load(wt)!, done: true }));
  expect(next()).toMatchObject({ action: "resume" });
  expect(next()).toMatchObject({ action: "fix" });
});
```

Two more, with these assertions:

- `"an unregistered worktree is refused and has no run"`: one slot in use, a worktree from plain `git worktree add` with its own approved spec. `start` throws `servo workspace register`, and `load(wt)` is `null`.
- `"two processes never take the same slot"`: as in `next.test.ts`, run `servo start docs/specs/shared.md` in two registered worktrees at once with one free slot, each with its own claim in `SERVO_CLAIM`. Both exit `0`, exactly one output has `waiting`, and `servo start --now --accept` exits `1`.

In `test/prompts-skills.test.ts`: `servo-deliver` and `bot/SOUL.md` contain `servo start --now`, and step 3 of §1 in `servo-deliver` names `waiting` and `servo unpark`.

- [ ] **Step 2: Run them, expect FAIL**

Run: `bun test test/start-slots.test.ts test/prompts-skills.test.ts`. Expected: no run is queued, and `skipQueue` has no effect.

- [ ] **Step 3: Implement**

1. `readQueue` maps an empty `item` to `null`. Describe the field as the Bot item with its question, or `null` for a start that only waits for a slot. `gatherFacts` skips waiting cards without an item, and `freshQuestion` ignores them.
2. `usedSlots` counts a run whose `lastEntryAt` is `null`: it was started a moment ago.
3. In `start`, `begin` keeps its current path for a reserved start and for `skipQueue`. Otherwise one `withWritableResourcesDb` call reads the queue, compares `usedSlots(deliveries(root, queue), queue, { now: new Date() })` with `startConfig.concurrency.maxDeliveries`, inserts the row (`item ''`, `parked_at` and `answered_at` now, `rests 0`) if no slot is free, and saves the run last. `endWaiting` stays before it, outside the transaction. `deliveries.ts` and `run.ts` then import each other, which is fine because neither uses the other while loading.
4. The stored reason: `All <n> slots are in use. servo next continues this run. Without a scheduled job, run servo unpark once a slot is free.`
5. The refusal for a worktree without a registration: `All <n> slots are in use, and servo next can't continue a run in a worktree that isn't registered. Run servo workspace register, then start again.`
6. `skipQueue` with an unfinished run is handled before anything else in `start`: a waiting card that is unanswered or rests is refused with `This card waits for its owner, not for a slot.`, any other ends its waiting.
7. `prepare` refuses an answered, not resting card with `This card waits for a free slot. End your turn: servo next continues it, or run servo unpark once a slot is free.` The text for an unanswered or resting card stays.
8. `bin/servo.ts` accepts `--now`, refuses it together with `--accept`, and adds `waiting` to the output if `waitingCard(root)` isn't `null`. `cli-schema.ts` gets the new usage and a note that `--now` is only for an owner who asks for it.

- [ ] **Step 4: Update the documents**

- `docs/spec.md` §4.3: "Parking" says what a queued start is. In "Choosing the next work", item 1 also covers queued starts, and item 2 says that a run started by hand is resumed only if it was queued. The last paragraph says that a start by hand needs a free slot, unless `--now`.
- `AGENTS.md`, "Unattended work": `servo start` counts the slots and queues the run in one transaction.
- `2026-12-30-work-while-away-design.md`, "Only Servo's own runs": name the exception.
- `README.md`: the `servo start` row, with `--now`.
- `skills/servo-deliver/SKILL.md` §1, step 3, for an output with `waiting`:
  - If `answeredAt` is `null` or `rests` is `true`, the card waits for its owner, and "Waiting cards" (§5) applies.
  - Otherwise it needs a slot. In a Bot chat, bind your Item first. Then run `servo unpark`, and go on if it prints `resumed: true`. On `resumed: false`, tell the human and end your turn.
  - Use `servo start --now` only if the human asks for it in this chat.
- `bot/SOUL.md` §4, "Set a Waiting Card Aside": the same rule. §6, "Take a card over": for a `resume` without an `item`, do step 3 (add and bind your Item) before `servo unpark`, and there is no old Item to read or close.

- [ ] **Step 5: Run everything, expect PASS**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test`

- [ ] **Step 6: Commit** `feat: queue a start by hand while every slot is in use`

---

### Task 2: An answered card plans without a slot

**Files:**

- Modify: `src/core/deliveries.ts`, `src/core/park.ts` (`unpark`), `src/core/prepare.ts`, `src/core/next.ts` (`candidates`), `src/core/fleet.ts`, `src/core/cli-schema.ts`
- Documents: `docs/spec.md` §4.3, `docs/specs/2026-12-30-work-while-away-design.md`, `bot/SOUL.md`, `skills/servo-deliver/SKILL.md`
- Test: `test/park.test.ts`, `test/prepare.test.ts`, `test/next.test.ts`, `test/fleet.test.ts`, `test/prompts-skills.test.ts`, `test/delivery-fixture.ts`

**Interfaces:**

- Consumes: `WaitingCard` and the "free slot" refusal of Task 1.
- Produces: `isPlanning(run: Run, waiting: WaitingCard | null): boolean` and `Delivery.planning: boolean` in `deliveries.ts`; `unpark(...): { resumed: boolean; planning?: true; why?: string }`; `FleetWorkspaceEntry.planning: boolean`. In the fixture: `PLANNED: Partial<Run>` with one recorded dispatch `{ dispatchId: "d1", step: "plan", role: "planner", recordedAt: NOW.toISOString() }`, and `markAnswered(worktree: string, at?: Date): void`, which sets `answered_at`.

- [ ] **Step 1: Write the failing tests**

```ts
// park.test.ts
test("an answered card goes on planning without a slot until its plan is bound", () => {
  const repo = repoWithSlots(1);
  const wt = createDelivery(repo, "one", { change: PLANNED });
  park(wt, { item: "7", why: "x", now: minutesBefore(20) });
  const other = createDelivery(repo, "two");
  expect(unpark(wt, { now: minutesBefore(10) })).toMatchObject({ resumed: false, planning: true });
  expect(freeSlots(repo)).toBe(0);
  save(wt, { ...load(wt)!, plan: "docs/plans/one.md", planBlob: "abc" });
  expect(unpark(wt, { now: NOW })).not.toHaveProperty("planning");
  expect(waitingCard(wt)?.answeredAt).toBe(minutesBefore(10).toISOString());
  save(other, { ...load(other)!, done: true });
  expect(unpark(wt, { now: NOW })).toEqual({ resumed: true });
});

test("a card whose planning hasn't begun doesn't plan without a slot", () => {
  const repo = repoWithSlots(1);
  const wt = createDelivery(repo, "one");
  park(wt, { item: "7", why: "x" });
  createDelivery(repo, "two");
  expect(unpark(wt)).not.toHaveProperty("planning");
});

// next.test.ts
test("a card that plans without a slot is left alone while its worker lives", () => {
  const { root, orca, next, facts } = setup({ cards: [] });
  const wt = createDelivery(root, "one", { card: "card-a, #11", change: PLANNED });
  park(wt, { item: "7", why: "x", now: minutesBefore(200) });
  markAnswered(wt, minutesBefore(190));
  for (const minutes of [180, 140]) {
    const key = `resume:${wt}`;
    insertAction(root, { kind: "resume", key, worktree: wt, at: minutesBefore(minutes) });
  }
  withWritableResourcesDb((db) =>
    db.prepare("UPDATE next_actions SET mark = ?").run(minutesBefore(190).toISOString()),
  );
  orca.live = [wt];
  const choice = chooseNext(root, facts(), { job: "main", reserve: false });
  expect(choice.action).toEqual({ action: "none" });
  expect(choice.skipped).toContainEqual({
    card: "card-a, #11",
    why: "It makes its plan without a slot, and needs one to write code.",
  });
  orca.live = [];
  expect(next()).toMatchObject({ action: "stuck", worktree: wt });
});
```

Also, with these assertions:

- `next.test.ts`, `"a planning card without a live worker is resumed once a slot is free"`: the same card without earlier tries and with `orca.live = []` gives `{ action: "resume", why: "answered" }`.
- `prepare.test.ts`, in the existing test that parks the card: after `markAnswered`, without a recorded planner, `prepare(root, { step: "plan" })` throws `waits for a free slot`. With `PLANNED` it returns the `plan` step, later `check-plan`, and after `servo plan bind` `prepare(root)` throws `waits for a free slot`.
- `prepare.test.ts`, `"a card that its owner left alone gets no planner"`: `PLANNED` and `park(..., { rest: true })`. `prepare` throws `waits for the owner`.
- `fleet.test.ts`: `planning` is `true` for an answered card with `PLANNED`, and `false` for one that is unanswered and for a running one.
- `prompts-skills.test.ts`: `bot/SOUL.md` and `servo-deliver` contain `planning: true`.

- [ ] **Step 2: Run them, expect FAIL**

Run: `bun test test/park.test.ts test/prepare.test.ts test/next.test.ts test/fleet.test.ts test/prompts-skills.test.ts`

- [ ] **Step 3: Implement**

1. `isPlanning` is true if the card is answered, doesn't rest, has a dispatch with `step === "plan"` and has no `planBlob`. It is the only place with this rule.
2. `unpark` adds `planning: true` if it holds, with the reason `All <n> slots are in use. Until one is free, only the plan goes on.` The notes on `unpark` in `cli-schema.ts` say what `planning` means.
3. `prepare` lets a planning card pass the first check. Once the step is resolved, it refuses every step but `plan` and `check-plan` with Task 1's text. Check the resolved step, because `servo prepare` can be called without one.
4. In `candidates`, a planning card with a live worker isn't in `answered`, so it is neither resumed nor stuck. Add the `skipped` entry from the test for every planning card that isn't resumed, also when no slot is free. `servo next --dry-run` prints `skipped` already.
5. `fleet` fills `planning` with `isPlanning`.

- [ ] **Step 4: Update the documents**

- `docs/spec.md` §4.3, "Parking" and item 1 of the order; `2026-12-30-work-while-away-design.md`, the line on `servo unpark`: an answered card without a slot goes on planning, and needs a slot after `servo plan bind`.
- `bot/SOUL.md` §4 and §6 ("Take a card over", step 2), and `skills/servo-deliver/SKILL.md` §1 (step 3) and §5 ("Waiting cards"): on `resumed: false` with `planning: true`, go on with `plan` and `check-plan`. After `servo plan bind`, save and ask about new known gaps as usual, then run `servo unpark` again and end your turn on `resumed: false`. Don't park the card for those gaps, because that loses its place.

- [ ] **Step 5: Run everything, expect PASS** (command of Task 1, Step 5)

- [ ] **Step 6: Commit** `feat: let an answered card plan while every slot is in use`

---

### Task 3: Flaky tests are fixed first

**Files:**

- Modify: `src/adapters/board.ts` (`fixableBugs`), `src/core/next.ts` (`Facts`, `gatherFacts`, `candidates`)
- Documents: `docs/spec.md` §4.3, `docs/specs/2026-12-31-small-fixes-design.md`, `README.md`, `bot/SOUL.md`, `skills/servo-deliver/SKILL.md`
- Test: `test/fixes.test.ts`, `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: `markAnswered` from `test/delivery-fixture.ts` (Task 2).
- Produces: `fixableBugs(root, config, busy): { bugs: Bug[]; flaky: boolean }`; `Facts.flaky: boolean`. `Bug` and the printed `fix` action stay as they are.

- [ ] **Step 1: Write the failing tests** in `test/fixes.test.ts`

```ts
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
```

In `test/prompts-skills.test.ts`: `servo-deliver` contains `--add-label flaky`, and `bot/SOUL.md` contains `` `flaky` ``.

- [ ] **Step 2: Run them, expect FAIL**

Run: `bun test test/fixes.test.ts test/prompts-skills.test.ts`. Expected: the card starts first.

- [ ] **Step 3: Implement**

1. `FLAKY_LABEL = "flaky"` next to `NEEDS_PLANNING_LABEL`. `fixableBugs` sorts flaky bugs first, then as today. While it collects, it stops at the first bug without the label once it has a flaky one. So the label counts only for bugs that pass every other check.
2. In `candidates`, a flaky fix doesn't need `starts.length === 0`, and stands between `asks` and `starts`. Every other condition stays.

- [ ] **Step 4: Update the documents**

- `docs/spec.md` §4.3: the order and "Small bug fixes". `2026-12-31-small-fixes-design.md`: the two sentences that say a fix never comes before an approved card.
- `README.md`, next to `needs-planning`: `gh label create flaky --description "A test that fails by chance"`.
- `skills/servo-deliver/SKILL.md`, `fix-ci` and "After the merge" step 2: if a test failed and passed on the rerun of the same commit, it is flaky. File it with `servo issue create bug`, with the test's name in the title and the run's URL in the text, then run `gh issue edit <n> --add-label flaky`. If the label doesn't exist, create it first. If an open issue names the test, only add the label. An outage or a network error isn't a flaky test.
- `bot/SOUL.md` §6: the `fix` row also covers flaky tests while cards are Ready. In "Fix small bugs", step 1 also reads `labels`. For a `flaky` bug, run the test repeatedly or find the cause in the CI log: one failure in many runs is enough to reproduce it. The plan names the command and the number of runs in a row that must pass. Don't raise a timeout or skip the test without the cause. Only a bug whose cause isn't found gets `needs-planning`.

- [ ] **Step 5: Run everything, expect PASS** (command of Task 1, Step 5)

- [ ] **Step 6: Commit** `feat: fix flaky tests before new cards start`

---

### Going live

- [ ] Open one PR with the three commits, the design and this plan. Paul merges it.
- [ ] Before the merge, create the label `flaky` in Groundly and add it to #219, #232 and #243.
- [ ] After the merge, update the primary checkout with a fast-forward pull. Then run `servo next --dry-run` in Groundly: the next fix lists those three, or `skipped` or the board says why not.
- [ ] Watch the next card that gets an answer while every slot is in use. It should go on planning within minutes.
