# Work Without Paul Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Servo starts, resumes and sets aside approved cards by itself, day and night, and says so when it can't.

**Architecture:** `servo next` first gathers every fact from GitHub, Orca and git. One pure function then picks an action, inside one `BEGIN IMMEDIATE` transaction that also reserves it. Waiting cards, reservations and checks live in `resources.sqlite`, so `next`, `park` and `unpark` can't both take the last slot. Two Orca automations run `servo next --check` as their precheck, and start a chat only when there is something to do.

**Tech Stack:** Bun 1.5, strict TypeScript, `bun:sqlite`, `bun test`, real temporary git repositories, the fake `gh` of the existing tests, an injected fake Orca runner.

**Spec:** [Work While Away](../specs/2026-12-30-work-while-away-design.md), step 5 of §11: §6, §7, and their rows in §9 and §10. A card taking a new spec version, spec PRs merged by a tap (§5.4) and the Head (§8) get no task here.

## Checked live on 31 December 2026

A temporary bot automation with a precheck script, on the real Servo bot (removed afterwards):

| Question                                               | Result                                                                              |
| ------------------------------------------------------ | ----------------------------------------------------------------------------------- |
| Does exit `1` skip the run and exit `0` start it?      | Yes. A skipped run starts no agent.                                                 |
| Does the precheck find its tools?                      | Yes: `servo`, `bun`, `gh` (signed in), `git` and `orca`.                            |
| Where does it run?                                     | In the bot's own folder. The command must `cd` to the repository first.             |
| Does a second run start while the first is busy?       | Yes. A delivery chat that works for hours doesn't block the next check.             |
| Which chat gets a handoff sent with `--item <n>`?      | By Orca's help: the chat that owns the item, or the Home Chat if that chat is gone. |
| What happens when a precheck runs into its time limit? | By Orca's help the run is skipped. Not tried, so Task 4 treats it as a failure.     |

## Global Constraints

- No runtime dependencies. Only Bun and `node:*` built-ins.
- `.ts` import extensions, `printWidth = 100`. Every commit passes `bun run format:check`, `bun run lint`, `bun run check` and `bun run build`.
- JSON on stdout. A refusal is one line on stderr with exit code `1` and names its cause.
- `src/` and `bin/` call Orca only to read, with the queries that are already allowed. No new query is needed.
- Tests use no network, no real Orca and never touch `~/.local/state/servo`. A guardrail is tested by its effect.
- Prompts, skills and `bot/SOUL.md` contain nothing specific to Groundly and no `{{…}}`.
- Comments state intent, never history. Documents change in the same commit as the code they describe.
- `servo` on this Mac runs from `~/Developer/servo`. Build in the worktree, and never run the branch's `servo` against the real state folder.
- No lease or failover function may be called inside the `next` transaction, because each opens its own write connection to the same database.

## Decisions

| Question                                | Decision                                                                                                                                                                                                                                                                |
| --------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Where is "waiting" stored?              | In `resources.sqlite`, not in `run.json`. `park`, `unpark` and `next` must agree on slots in one transaction.                                                                                                                                                           |
| Which agent runs which job?             | **Changes §7.3.** The main job runs on `[agents].default`, the backup job on `[agents].failover`. The design names Antigravity as Servo's agent, but the live bot runs on Claude. While one of the two is in cooldown, the other job takes both first and second tries. |
| Both agents in cooldown?                | **Changes §7.2.** Nothing is chosen. The design still asks for approvals then, but the chat that would ask needs one of the two agents, so both tries would be used up for nothing.                                                                                     |
| When does a try count as failed?        | 30 minutes after its reservation, if what it was for hasn't happened. A resumed card that stalls again at the same step has used its try too.                                                                                                                           |
| What proves that a question was posted? | The chat runs `servo next --posted <id>`. Without it the action gets its second try. `greenflag --ask` alone isn't proof, because it records "asked" before the card is posted.                                                                                         |
| Does a tap on `Merge` wait for a slot?  | No. `servo land --item` ends the waiting at once, because landing needs CI and no workers.                                                                                                                                                                              |
| And after `Not now` on a held PR?       | The card rests: no slot, not one of the three waiting cards, never resumed. Paul merges or closes the PR.                                                                                                                                                               |
| Mac asleep, or no checks for a while?   | The 60 minutes until a card counts as stalled start again after a gap of 30 minutes between checks, and after both agents were in cooldown.                                                                                                                             |
| Checks that only the owner can do       | `servo issue create later --title "Checks for the owner" --item "…"` already adds an item to one issue without duplicates. No new command.                                                                                                                              |

## Review Focus

1. **Orca or GitHub doesn't answer.** An empty worker list would make every running card look stalled, and a failed `gh` would look like "nothing to do". Both must count as a failed check. Tasks 2 and 4.
2. **Two chats for one card.** A slow first chat is still working when its try expires. The second chat must be stopped by the first one's claim, and the playbook says to end then. Tasks 3 and 5.
3. **Paul answers, but the waiting chat never wakes.** `next` reads the item itself after ten minutes and resumes the card. Task 3.
4. **A chat dies between `servo start` and `servo item bind`.** The run must still count as Servo's own, or nobody resumes it. Task 1.
5. **An old `resources.sqlite`.** Existing leases and cooldowns must stay visible before the new tables exist. Task 1.

---

### Task 1: A card that waits frees its slot

**Files:**

- Create: `src/core/queue.ts` (the three tables), `src/core/deliveries.ts` (unfinished runs and slots), `src/core/park.ts`
- Modify: `src/core/resources.ts` (`SCHEMA_SQL` only), `src/core/run.ts` (`Run`, `start`), `src/core/fleet.ts`, `src/core/prepare.ts`, `src/core/land.ts` (`landAnswer`), `bin/servo.ts`, `src/core/cli-schema.ts`, `docs/spec.md` §4.3 and §5, `README.md`
- Test: `test/park.test.ts`, `test/resources.test.ts`, `test/fleet.test.ts`, `test/land.test.ts`, `test/run.test.ts`, `test/prepare.test.ts`

**Interfaces:**

- Produces in `resources.ts`' schema:

```sql
CREATE TABLE IF NOT EXISTS waiting_cards (
  worktree_path TEXT PRIMARY KEY, repo_root TEXT NOT NULL, item TEXT NOT NULL, why TEXT NOT NULL,
  parked_at TEXT NOT NULL, answered_at TEXT, rests INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS next_actions (
  id INTEGER PRIMARY KEY, repo_root TEXT NOT NULL, key TEXT NOT NULL, kind TEXT NOT NULL,
  mark TEXT NOT NULL, card INTEGER, worktree_path TEXT, reserved_at TEXT NOT NULL, settled_at TEXT
);
CREATE TABLE IF NOT EXISTS next_checks (
  id INTEGER PRIMARY KEY, repo_root TEXT NOT NULL, job TEXT NOT NULL, started_at TEXT NOT NULL,
  finished_at TEXT, result TEXT, error TEXT, exhausted INTEGER NOT NULL DEFAULT 0
);
```

- Produces in `deliveries.ts`:

```ts
export interface Delivery {
  worktree: string;
  branch: string;
  card: string | null;
  item: string | null;
  /** Started by Servo, so Servo may resume it. */
  own: boolean;
  /** Changes with every accepted step, and not with notes, dispatches or refusals. */
  mark: string;
  lastEntryAt: string | null;
  waiting: WaitingCard | null;
}
/** Every unfinished run of the repository. */
export function deliveries(root: string, db: Database): Delivery[];
/** Slots in use: running cards that don't wait, and live reservations other than `except`'s own. */
export function usedSlots(
  root: string,
  db: Database,
  options: { now: Date; except?: string },
): number;
```

- Produces in `park.ts`: `park(root, { item, why, now? }): WaitingCard`, `unpark(root, { now? }): { resumed: boolean; why?: string }`.

- [ ] **Step 1: Write the failing tests**

- `test/resources.test.ts`: "leases and cooldowns of a database without the new tables stay visible". Build the file with only the three old tables, using raw SQL.
- `test/park.test.ts`:
  - "a parked card releases its ports, surfaces and landing lock, and keeps its claim".
  - "a parked card uses no slot": with `max_deliveries = 1`, `gatherFleet` reports `availableSlots: 1` and the entry has `waiting.why`.
  - "unpark continues when a slot is free": `resumed: true`, and the row is gone.
  - "unpark marks the card as answered when no slot is free": `resumed: false`, `answered_at` is set, and `parked_at` doesn't change on a second call.
  - "a card's own reservation doesn't block its unpark".
  - "park refuses another item than the run's own", "an empty reason", and "a finished run".
- `test/fleet.test.ts`: "a run started by hand holds a slot for 60 minutes after its last entry": at 59 minutes it does, at 61 it doesn't. A run with an item always does.
- `test/run.test.ts`: "a run started from a reservation is Servo's own before its item is bound". The saved run has `queued: true`.
- `test/prepare.test.ts`: "a waiting card gets no workers": `prepare` throws `/waits for the owner.*servo unpark/`.
- `test/land.test.ts`: "Merge ends the waiting without a free slot", with one merge call, and "Not now lets the card rest": `rests` is `1` and there is no merge call.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/park.test.ts test/resources.test.ts test/fleet.test.ts test/run.test.ts test/prepare.test.ts test/land.test.ts`
Expected: FAIL on the missing modules and fields. The database test passes already and guards the change.

- [ ] **Step 3: Implement**

- `EXPECTED_TABLES` and its query stay as they are. Readers of the new tables check for their own table.
- `mark` is the SHA-256 of the run without `notes`, `dispatches`, `itemId` and `queued`.
- `own` is `Boolean(run.itemId || run.queued)`. `start` sets `queued` on a new run when `next_actions` has a `start` row for its card.
- A live reservation is younger than 30 minutes. A `start` counts only while its card has no run, a `resume` only while its card waits.
- `gatherFleet` takes its slots from `usedSlots`.
- `servo park --item <id> --why <line>` binds the item if the run has none. Both commands need the claim and write a history entry.

- [ ] **Step 4: Run the tests, update the documents and commit**

Run: the command of Step 2, then `bun test test/cli-schema.test.ts`
Expected: all pass.

```bash
git add src bin test docs/spec.md README.md
git commit -m "feat(park): free the slot of a card that waits for its owner"
```

---

### Task 2: Read the board without hiding failures

**Files:**

- Modify: `src/adapters/board.ts`
- Test: `test/board.test.ts`, `test/component.test.ts`

**Interfaces:**

- Produces:

```ts
export interface ReadyCard {
  number: number;
  key: string | null;
  title: string;
  priority: string | null;
  labels: string[];
  component: number | null;
  /** What an approval of the component covers now, or `null` if it can't be approved. */
  scope: ComponentScope | null;
  /** Why the card can't start, or `null`. */
  skip: string | null;
}
/** Every card in Ready, and those in `also`, by priority and number. */
export function readyCards(
  root: string,
  config: ServoConfig,
  also?: readonly number[],
): ReadyCard[];
```

- [ ] **Step 1: Write the failing tests**

- "cards come by priority, then by number": `P0` #30, `P1` #11, `P1` #12, then #5 without a priority.
- "a refusal skips its own card only". One table, each row with its reason in `skip` while the other cards stay usable: blocked by an open issue, an exclusive label held by a card in progress, no linked spec (`needs planning`), a spec without the card's key.
- "a GitHub failure is thrown and never becomes a skip": `gh` fails on the project, on one issue, and on one component. Each makes `readyCards` throw.
- "a board with more pages than Servo reads is an error". Today `loadProjectSnapshot` stops quietly after five pages.
- "a card in In progress is read only when asked for", through `also`.
- "the project is read once": with four Ready cards the fake `gh` records one project query per page.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/board.test.ts test/component.test.ts`
Expected: FAIL on the missing export. The existing tests pass.

- [ ] **Step 3: Implement**

Split `boardCheck` and `componentScope` into the part that asks GitHub and the part that judges the result. `readyCards` calls the first part without a `catch`, and turns only errors of the second part into `skip`. Both existing functions keep their results and their messages. The project query gets no new field: `Priority` is already among the single-select values it returns. A card with the component label is never a candidate.

- [ ] **Step 4: Run the tests and commit**

Run: `bun test test/board.test.ts test/component.test.ts test/issue.test.ts test/land.test.ts`
Expected: all pass.

```bash
git add src/adapters/board.ts test
git commit -m "feat(board): read every ready card and tell a refusal from a failure"
```

---

### Task 3: Choose and reserve one action

**Files:**

- Create: `src/core/next.ts`
- Modify: `src/adapters/orca.ts` (`OrcaItemEvent.at`), `src/core/queue.ts`, `bin/servo.ts`, `src/core/cli-schema.ts`, `docs/spec.md` §4.3 and §5, `README.md`
- Test: `test/next.test.ts`, `test/orca-adapter.test.ts`

**Interfaces:**

- Consumes: `deliveries`, `usedSlots` (Task 1), `readyCards` (Task 2), `findApproval`, `componentState`, `listOrcaWorkers`, `readOrcaItem`.
- Produces:

```ts
export type Job = "main" | "backup";
export type Action =
  | {
      id: number;
      action: "start";
      try: 1 | 2;
      card: string;
      title: string;
      component: number;
      spec: string;
      branch: string;
      worktree: string | null;
    }
  | {
      id: number;
      action: "resume";
      try: 1 | 2;
      card: string | null;
      item: string | null;
      worktree: string;
      why: "answered" | "stalled";
    }
  | { id: number; action: "ask-approval"; try: 1 | 2; component: number }
  | {
      id: number;
      action: "stuck";
      try: 1 | 2;
      card: string | null;
      item: string | null;
      worktree: string | null;
      why: string;
    }
  | { id: number; action: "error"; try: 1 | 2; why: string }
  | { action: "none" };
export interface Facts {
  now: Date;
  cards: ReadyCard[];
  liveWorktrees: ReadonlySet<string>;
  answered: ReadonlySet<string>;
  cooling: Readonly<Record<Job, boolean>>;
  /** Nothing before this moment counts toward "stalled". `null` while no check has run. */
  clockFrom: Date | null;
}
export function gatherFacts(root: string, options?: { now?: Date; runner?: OrcaRunner }): Facts;
/** Pick the first action that applies to `job`. With `reserve`, store it in the same transaction. */
export function chooseNext(
  root: string,
  facts: Facts,
  options: { job: Job; reserve: boolean },
): { action: Action; skipped: { card: string; why: string }[] };
```

The order, first match wins. Nothing applies while both agents are in cooldown:

```text
1 resume   waiting, answered, not resting; a slot is free; the oldest answer first
2 resume   own, not waiting, no live worker, and 60 minutes since max(last entry, clockFrom)
3 stuck    a start or a resume whose two tries failed
4 ask      a Ready card's scope isn't covered, and its version was never asked
5 start    a slot is free, fewer than 3 cards wait unanswered, skip is null, covered,
           no run and no live reservation, no shared exclusive label with a run or a reservation
```

- [ ] **Step 1: Write the failing tests**

One test for each line of the order, and one that shows each line beating the next. Then:

- "two processes never reserve the same card": two `servo next` processes at once, with two cards and two slots, print two different cards. With one slot, one prints `none`.
- "the 60-minute edge": at 59 minutes no action, at 61 `resume` with `stalled`. A live worker or a refused `land` five minutes ago prevents it.
- "the clock starts again after a gap in the checks, and after both agents were in cooldown".
- "a run started by hand is never resumed".
- "a card waiting unanswered is never resumed, and three of them stop new cards but not running ones".
- "an answer that woke nobody": the item has a question and an owner's answer from 11 minutes ago, so the card is resumed. At 9 minutes it isn't. A resting card isn't.
- "a waiting card still holds its exclusive label".
- "first and second try": after 31 minutes without a run, the same card is due for `backup` only. After both tries failed the action is `stuck`, once, and the next card can start.
- "a resumed card that stalls again at the same mark has used a try, and one that moved on starts from zero".
- "while one agent is in cooldown the other job takes every try", for both directions.
- "a card is covered by an older approval of the same spec after a card was added to the component", and the new card causes `ask-approval`.
- "Not now and an answered question aren't asked again; an unposted one gets a second try".
- "a card with a worktree and no run names that worktree, also when the board says In progress".
- "an unavailable worker list is an error": `gatherFacts` throws, and nothing is reserved.
- "an item that can't be read skips its card and doesn't stop the others".

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/next.test.ts test/orca-adapter.test.ts`
Expected: FAIL, because `src/core/next.ts` doesn't exist.

- [ ] **Step 3: Implement**

- `gatherFacts` fetches the default branch, reads the config with `loadBaseConfig`, and does all `gh` and Orca calls. `chooseNext` reads the runs, waiting cards and reservations again inside `BEGIN IMMEDIATE`, then decides.
- `covered` uses `findApproval` with the scope's spec, blob and the card. `componentState` decides only whether to ask.
- A try belongs to `(key, mark)`. Keys are `start:#<n>`, `resume:<worktree>`, `ask:#<component>` and `stuck:<key>`. The mark is empty for `start`, the run's mark for a stalled card, `answered_at` for an answered one, and the full version digest for `ask`.
- Try 1 belongs to `main`, try 2 to `backup`. If that job's agent is in cooldown, it belongs to the other job.
- `branch` is `feat/<key>`, or the first entry of `branch_kinds` when `feat` isn't allowed.
- An item answers its question when an owner's event names the item's newest question. That event must be at least ten minutes old, because Orca normally wakes the chat itself.
- `servo next --posted <id>` sets `settled_at`. `servo next --retry <id>` deletes the tries that led to a `stuck` action.
- `servo next --dry-run` prints `next` for both jobs, `skipped`, `waiting` and every failed try. It reserves and records nothing.

- [ ] **Step 4: Run the tests, update the documents and commit**

Run: `bun test test/next.test.ts test/orca-adapter.test.ts test/park.test.ts test/cli-schema.test.ts`
Expected: all pass.

```bash
git add src bin test docs/spec.md README.md
git commit -m "feat(next): choose and reserve the next action for approved work"
```

---

### Task 4: A check that can't fail quietly

**Files:**

- Modify: `src/core/next.ts`, `src/core/queue.ts`, `src/core/fleet.ts`, `bin/servo.ts`, `src/core/cli-schema.ts`, `docs/spec.md` §5, `README.md`
- Test: `test/next.test.ts`, `test/fleet.test.ts`, `test/cli-e2e.test.ts`

**Interfaces:**

- Produces: `checkNext(root, { job, now?, runner? }): { needed: boolean; result: "action" | "nothing" | "failed" }`, and `queueHealth(root, now): { lastCheckAt: string | null; lastResult: string | null; gaps: { from: string; to: string }[]; failedTries: { key: string; at: string }[] }`, which covers the last 24 hours.
- CLI: `servo next [--dry-run | --check | --posted <id> | --retry <id>] [--backup]`. **Changes §7.1:** `--backup` replaces `--second-try`, because that job also takes first tries while the main agent is in cooldown.

- [ ] **Step 1: Write the failing tests**

- "nothing to do exits 1, an action exits 0", through the CLI. A check reserves nothing.
- "a failing `gh` is recorded and never looks like nothing": checks 1 to 3 exit `1` with `result: "failed"`, and check 4 exits `0`. `servo next` then prints `error` with the reason.
- "a check that never finished counts as failed": three rows without `finished_at` that are older than two minutes, then one failure, exit `0`.
- "the same error is raised once": after `--posted`, the next failures exit `1`. They exit `0` again after a different error, or after a success and four new failures. Numbers in the text don't make it a different error.
- "an unwritable state folder exits 0".
- "the other job's checks don't hide or add to a job's failures".
- "fleet shows the last check, gaps over an hour, and failed tries".

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/next.test.ts test/fleet.test.ts test/cli-e2e.test.ts`
Expected: FAIL on the unknown options and fields.

- [ ] **Step 3: Implement**

- `checkNext` writes its row before it reads anything else, and finishes it at the end. `exhausted` is `1` when both agents are in cooldown.
- `clockFrom` comes from these rows: the start of the newest series without a gap of 30 minutes and without an exhausted check.
- Every check deletes the repository's rows that are older than seven days.
- `servo next` without a flag returns the `error` action only when the job's last three checks failed and its own attempt fails too. Otherwise a failure is a normal refusal.

- [ ] **Step 4: Run the tests, update the documents and commit**

Run: the command of Step 2
Expected: all pass.

```bash
git add src bin test docs/spec.md README.md
git commit -m "feat(next): report failed checks instead of looking idle"
```

---

### Task 5: The playbook

**Files:**

- Modify: `bot/SOUL.md`, `skills/servo-deliver/SKILL.md`, `skills/servo-phase/SKILL.md`, `skills/servo-cli/SKILL.md`, `prompts/planner.md`, `prompts/plan-checker.md`, `README.md`, `AGENTS.md`, `docs/spec.md` §4.1 (stage 3), §4.3 and §5, `docs/specs/2026-12-30-work-while-away-design.md` §7.1–§7.3
- Test: `test/prompts-skills.test.ts`

- [ ] **Step 1: Write the failing tests**

`bot/SOUL.md` contains `servo next`, `servo next --posted`, `servo park --item`, `servo unpark` and `--for 45m`, and no longer `--for 2h` or `Deliver <slug>`. `skills/servo-deliver` contains `servo park` and `Checks for the owner`. Every new command appears in `skills/servo-cli`.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/prompts-skills.test.ts`
Expected: FAIL on the missing texts.

- [ ] **Step 3: Write the texts**

`bot/SOUL.md` gets a section "Scheduled Runs". The chat runs `servo next` (the backup job adds `--backup`) and does only this:

| Action          | The chat                                                                                                                                                                                                                                                                                                           |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `start`         | Creates the worktree from the default branch, or reuses the one named. Registers it with `--spec` and `--card`, sets the card to in progress, adds its own item, runs `servo start`, binds the item, and is this card's delivery chat until `done`. If the claim is held, another chat has the card: end the turn. |
| `resume`, try 1 | Sends `--type handoff --to bot:<me> --item <item>` with the worktree and `why`, and ends. If `orca bot item show` says that the item's chat is the Home Chat or is gone, it takes over as in try 2.                                                                                                                |
| `resume`, try 2 | Takes over: recovers the claim, closes the old item with a comment, adds its own item and binds it, so later answers wake this chat. Then runs `servo unpark` if the card was answered, and continues.                                                                                                             |
| `ask-approval`  | Posts the component's question as in §4, then runs `servo next --posted <id>`. After the answer, it records it and ends.                                                                                                                                                                                           |
| `stuck`         | Posts one card with `why` and the options `Try again` and `Leave it`, then `--posted <id>`. A card with a run is taken over and parked first. `Try again` runs `servo next --retry <id>`.                                                                                                                          |
| `error`         | Posts one card with `why`, then `--posted <id>`, and ends.                                                                                                                                                                                                                                                         |
| `none`          | Ends without a message.                                                                                                                                                                                                                                                                                            |

If `servo next` refuses, the chat posts one card with the reason, unless its item list already has an open one for it.

The other texts:

- **Parking:** a chat parks its card after posting a question (`ask`, `held`, `review-plan`, a disputed blocker, a used-up limit, a check due before the merge) when nothing else can be done on it. A question asked while CI runs doesn't park it. When the answer wakes the chat, `servo unpark` comes first, except for a held PR's question, where `servo land --item` does it. On `resumed: false` the chat ends its turn.
- **Waits:** every PR wait uses `--for 45m`, so that a healthy wait never looks stalled.
- **Home Chat:** answers questions about the state. It no longer plans or launches deliveries.
- **Checks for the owner:** an owner check marked _Consequences_, or whose text says it comes before the merge, is asked for at `publish` and answered before `servo ready`. Every other one is filed with `servo issue create later --title "Checks for the owner" --item "<card>: <check>"` at `publish`, and doesn't hold the PR. The planner and the plan checkers name the due time of each check.
- **Setup** (`README.md`), with the repository's path and the agents of `[agents]`:

```text
orca automations create --bot <me> --name "Servo: next" --trigger "*/10 * * * *" --runs-in new --agent <default> --missed-run-grace-minutes 10 --precheck "cd <repo> && servo next --check" --precheck-timeout 120 --prompt "Scheduled run for <repo>: run servo next there and follow 'Scheduled Runs' in your playbook." --disabled
orca automations create --bot <me> --name "Servo: next (backup)" --trigger "5-59/10 * * * *" --runs-in new --agent <failover> --missed-run-grace-minutes 10 --precheck "cd <repo> && servo next --check --backup" --precheck-timeout 120 --prompt "Scheduled run for <repo>: run servo next --backup there and follow 'Scheduled Runs' in your playbook." --disabled
```

- **The design:** §7.1 to §7.3 get the three changes from "Decisions".

- [ ] **Step 4: Run every check and commit**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test --parallel=4`
Expected: all pass.

```bash
git add bot skills prompts test README.md AGENTS.md docs
git commit -m "feat(bot): run approved work on a schedule"
```

---

## After the tasks

The session that finishes the branch does these.

- [ ] Before the PR: run the branch's `servo next --dry-run` in `~/Developer/groundly` with `SERVO_STATE_HOME` set to a temporary folder that holds copies of the state databases. It names the three components with a shared spec for approval, skips #113 with `needs planning`, and takes under 30 seconds.
- [ ] Open the PR. **Paul** merges it. Then update `~/Developer/servo` to `main`.
- [ ] In Groundly, open a PR that sets `[concurrency] max_deliveries = 2`. **Paul** merges it.
- [ ] In Groundly, create the issue "Checks for the owner" with the `later` label, and link it from #127.
- [ ] Create both jobs disabled. Run the handoff once: a new chat of the bot sends one to an item that another chat owns, and that chat wakes.
- [ ] **Paul** turns both jobs on in Orca. The first cards that arrive ask for the approval of a component.
- [ ] The first night is step 5's "done when": the next card starts within 15 minutes of a free slot, a waiting card frees its slot, and `servo fleet` shows no gap over an hour while the Mac was awake. Antigravity is over its limit until 3 January 2027, so until then both jobs' work runs on Claude, and a used-up Claude limit stops everything.
