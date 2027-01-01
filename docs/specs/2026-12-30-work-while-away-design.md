# Work While Away — Design

**Status:** Approved by Paul (2026-12-30)
**Parent spec:** [`docs/spec.md`](../spec.md) (§2 Trust Boundaries, §4.1, §4.3, §5.1–§5.3)
**Baseline:** `main` at `574b01a`
**Rule files changed:** AGENTS.md

---

## 1. Intent

Paul approves a component once. Servo then builds its cards one after another, up to three at a time, and keeps going while Paul is away. A question reaches Paul's phone, stops only the card it is about, and never stops the queue.

Groundly is the only target for now. Bot playbooks may name Groundly's board, labels and rules directly. Nothing is generalized for a second repo until there is one, and existing general code stays as it is.

### Why

Six cards built with Groundly's old factory took about 84 hours from drafted plan to merge:

| Where the time went                             | Hours |
| ----------------------------------------------- | ----- |
| Plan drafted, build not started (mostly nights) | ~46   |
| Building                                        | ~18   |
| CI, review, fixes and landing                   | ~15   |
| Finished PR waiting for a merge                 | ~5    |

Waiting is the largest part. Splitting work inside a card would save at most 1.1 to 1.7 times, while three cards side by side finished about 2.5 times faster on 26 December.

### Goals

1. A free slot is filled within about ten minutes, day or night, when approved work exists.
2. One approval covers every card of a component.
3. Paul can approve and answer from a phone, and Servo can tell Paul's answer from an agent's.
4. A card that needs Paul frees its slot.
5. Paul can see what was done and what is stuck without the reporter having done the work.

### Non-goals

These come later, each with its own design, in this order:

1. Small bug fixes by themselves have [their own design](2026-12-31-small-fixes-design.md).
2. Checks after a merge (smoke test and weekly use of the real product).
3. One retro per component instead of one per card.
4. Two `page` cards at once in Groundly.
5. A Thesis bot. Paul has not decided on it.

An always-on second machine is considered only if nights are lost to the Mac being off.

### Anti-goals

- **A quiet failure that looks like "nothing to do".** A night lost this way is the failure this design exists to prevent.
- A Servo process that runs all the time. Orca already schedules.
- An agent deciding what to build next. Paul decides the waves, and code picks from the board.
- Something new that gets built without Paul's yes. Fixing what is broken can happen while Paul is away.
- More questions than today. Anything that adds a tap must remove a longer wait.

---

## 2. Who does what

| Role                                               | Kind                                     | Does                                                                                                                                                  | Never                                                       |
| -------------------------------------------------- | ---------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| **Head**                                           | Bot (new)                                | Reports what is done, merged, next and stuck. Proposes the next wave and collects ideas. Changes the board or opens a planning chat when Paul agrees. | Merges, approves, writes code, starts or directs a delivery |
| **Servo**                                          | Bot (exists)                             | Takes approved cards to merge, one chat per card                                                                                                      | Changes the roadmap                                         |
| **Planner**                                        | Chat in its own worktree, `/servo-phase` | Explores, tests doubts, writes the component spec with Paul                                                                                           | Starts delivery                                             |
| **Implementers, fixers, reviewers, plan checkers** | Workers that Servo starts                | One task each, clean start, own model from `.servo/config.toml`                                                                                       | —                                                           |
| **Quality audit**                                  | Chat Paul opens                          | Reads the repo and files issues                                                                                                                       | Runs by itself                                              |

The Head and Servo do not message each other. The GitHub board connects them: the Head changes a card's priority and status because Paul agreed, and Servo reads them at its next check. A message to a chat could get lost, and Paul couldn't see or change it on a phone.

This replaces the four-bot topology drafted on `paulhondola/brainstorm-groundly-servo-bots`, and the "Project Head = Servo's Home Chat" tier in `docs/spec.md` §4.3.

---

## 3. Approaches

|                                                      | For                                                                              | Against                                                                       |
| ---------------------------------------------------- | -------------------------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| **A. Work-while-away core first** _(picked by Paul)_ | One attended card tests what has never run, then the most valuable part is built | The extras in Non-goals come later                                            |
| B. Everything in one design                          | One approval                                                                     | Nothing helps until most of it is built, and it rests on steps that never ran |
| C. Prove first, design later                         | Safest                                                                           | The most valuable part comes last                                             |

Two other ways to pick the next card were ruled out. A bot deciding from its instructions is less predictable and uses tokens on every check. A permanent Servo process would duplicate Orca's scheduler.

---

## 4. Part 1 — Make Groundly's shared specs work, then deliver one card

Servo has delivered one small card (#177, fast mode). Full mode has never run on Groundly, and it can't today. Checked on 30 December:

| Problem                                                                    | Evidence                                                                                                                                                                                      | Fix                                                                                                                                      |
| -------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| The board check refuses cards whose component links its spec by GitHub URL | #111, #116, #119, #120 refused with "no linked shared spec"; the pattern in `findSpecPathInTexts` accepts only a bare path or a `servo-spec` marker                                           | Also accept `https://github.com/<this repo>/blob/<default branch>/<specs_dir>/….md`. A URL of another repo or branch is not a spec link. |
| Workers are not told which card they build                                 | A shared spec has no `**Card:**` header, and `formatCommonContext` in `src/core/prepare.ts` never prints the card stored by `workspace register --card`. A planner would plan all five cards. | §4.1                                                                                                                                     |
| Cards can't edit the rule files they need                                  | `allowedRuleFiles` comes from the spec's `**Rule files changed:**`, which none of the three specs has. Six of eight recent feature PRs changed `.claude/rules` or `.github`.                  | §4.2                                                                                                                                     |
| Cards edit their own spec and the shared architecture document             | Six of the last eight conflicted merges hit the architecture document. Servo also pins the spec, so an edited one stops the run.                                                              | §4.2                                                                                                                                     |
| The live Servo bot has a placeholder playbook                              | `SOUL.md` in the bot's folder is Orca's default text                                                                                                                                          | Link it to `bot/SOUL.md`, and say so in `README.md`                                                                                      |

### 4.1 Card scope

- The card is `<key>, #<number>`, stored at `servo workspace register --card`. The component spec is always registered with it (`--spec`), because `servo start` otherwise refuses a spec that an earlier card's worktree still holds. A test starts a second card while the first card's worktree exists.
- When a spec has numbered acceptance lines for more than one key, `servo start` refuses unless the workspace has a card whose key appears there.
- `servo prepare` prints `**Card:**` in the pinned context of **every** step. A `**Card:**` header in the spec or plan still works; if it differs from the workspace's card, `servo start` or `servo plan bind` refuses.
- `runCardNumber` uses the workspace's card when neither document names one.
- Prompts that say "if the spec header contains `**Card:**`" say "if the pinned context names a card".

### 4.2 Groundly documents (a docs-only PR in Groundly)

- The Extraction, Agents and Backup and sharing specs each get one `**Rule files changed:**` line. It lists every rule file any of their unbuilt cards may change, so one line covers the component.
- A card no longer edits its component's spec or the architecture document. Both change in the component's spec PR. What a card learned goes into its plan and PR. A changed decision is a spec change and follows §5.4.
- Results that a card must record move out of its spec. The Extraction spec's item 14 asks `mineru-engine` (#111, the only `P0` card) to fill in a table in that spec, along with four other rows "to be filled in". The table moves to its own document, and the item points there.
- The tables of remaining and merged work in section 7 of the architecture document go away, because the board already holds that status.
- `AGENTS.md`, `.claude/rules/conventions.md`, `docs/agents/domain.md` and Groundly's `phase` and `decision` skills say the same thing.
- A new label `database` marks cards that raise a database version, and `exclusive_labels` becomes `["page", "database"]`. This enforces the existing rule that two such cards never run together. `engine-choice` (#112) gets the label, and the builder checks the other unbuilt cards. The `pre_land` schema hook stays as the backstop.

### 4.3 The attended card

`bundle-fixes` (#119) runs in full mode while Paul is around, with the approval that exists today (`servo greenflag` in the card's worktree). `index-switch` (#108) finishes on the old factory and is not touched.

Part 2 starts when #119 is merged and every Servo defect it exposed is fixed or filed. If the run needed no fix round, that path is still unproven, and the first unattended night watches for it.

---

## 5. Part 2 — One approval per component

### 5.1 What an approval covers

An approval is for an exact spec version and an exact list of cards. It stores: repo, component number, spec path, spec blob on the default branch, card numbers and keys, allowed rule files, where it came from (`tty` or `phone`), the evidence (for `phone`: item number, question event and answer event), and the time.

- It grants auto-merge for the cards on the list, and for nothing else.
- A card added later needs a new approval.
- It lives in a **new table** in `approvals.sqlite`. The existing `approvals` table has a `CHECK` on `source` that existing databases would keep.
- `findApproval` stays the only lookup. It tries the exact branch row first, then a component row whose spec path and blob match and whose list has the workspace's card. Older versions stay stored, because a running card finishes on the version it started with (§5.4).

### 5.2 Approving

| Command                                                               | Who runs it                | Result                                                                                                           |
| --------------------------------------------------------------------- | -------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| `servo greenflag --component <n>`                                     | Paul, in a terminal        | Shows the summary, asks for `y`, records `tty`                                                                   |
| `servo greenflag --component <n> --ask`                               | Servo bot                  | Prints the comment, the question and the options for a "Needs you" card, and records that this version was asked |
| `servo greenflag --component <n> --pr <pr> --ask`, then `--item <id>` | Servo bot                  | For an open spec PR: one answer merges it and approves its version (§5.4). Asking is not recorded                |
| `servo greenflag --component <n> --item <id>`                         | Servo bot, after an answer | Verifies the answer (§5.3) and records `phone`                                                                   |

The summary names the component, the cards, the spec with a link, and the rule files. The question ends in an 8-character code made from everything in §5.1 that the approval pins. The options are `Approve` and `Not now`. `Not now` is recorded, and Servo does not ask again for that version.

`--yes` is removed from `servo greenflag`. It lets a script grant auto-merge without anyone reading the summary.

### 5.3 Telling Paul's answer from an agent's

`src/adapters/orca.ts` gains one read-only query, `orca bot item show <id> --json`. An answer counts only when all of these hold:

1. The event's `actor.kind` is `owner`.
2. Its `answers` field names a question event on the same item.
3. That question contains the code that Servo computes now. A changed spec, card list or rule file changes the code.
4. Its text is exactly one of the offered labels. Free text is a question for Servo to read, never an approval.

If Orca can't be reached or a field is missing, the answer doesn't count and nothing is recorded.

Tested on 30 December with Orca 1.4.328: a tap on Paul's phone was recorded with `actor.kind: "owner"`, a device and the question's ID. The bot's own entries carry `actor.kind: "bot"`. A comment from an ordinary agent session and one from a plain shell were both refused.

**What this does not stop:** an agent that clicks in the Orca window, or one that writes to Servo's files directly. The Green Flag stops accidents, not an agent that sets out to cheat, because all of them run as the same user. Every document that says "tamper-proof" changes to say this.

### 5.4 When a spec changes

Today both `servo update` and `servo land` refuse a merge that brings in a changed spec, and undo it. One spec PR would therefore stop every running card of that component. Instead:

- **A new version needs a new approval.** No further card of the component starts until then, and Servo asks (§7.2). The question shows what changed since the approved version.
- **A running card finishes on the version it started with.** A changed spec that arrives by merging the default branch is accepted when the card's own commits didn't touch it. The run keeps its pinned version for planning, review and approval.
- **A card takes the new version** in two cases: its own question caused the change, or a numbered line with its key changed. It then waits for the approval, merges the default branch and goes back to `check-plan` (`servo start --accept --new-spec`, which the card's chat runs in these two cases). Accepted tasks stay accepted. The plan is revised only if the checkers find a gap.

**When a card finds that its spec doesn't settle something,** it waits for Paul (§6) with the question. If the answer leaves the spec as it is, it becomes a note on the run. If it changes the spec, Servo opens a PR at once, without asking whether it may, and asks for the component's approval again, naming that PR. On `Approve`, Servo merges the PR and records the approval, so it costs one tap. Servo merges such a PR only when it changes nothing outside `specs_dir`, its CI is green, and its commit is the one in the question. Rule lines that became wrong go into a second PR, opened at the same time and also without asking. The owner merges that one by hand, and the one message links both.

---

## 6. Part 3 — Parking

A card **waits for Paul** when its next step needs an answer: `ask`, `held`, `review-plan`, a disputed blocker, a used-up retry limit, or a check that must happen before the merge.

- `servo park --item <id> --why <one line>` marks the run as waiting, and releases its ports, surfaces and landing lock. The worktree and the writer claim stay.
- A waiting card uses no slot.
- With **three** cards waiting and unanswered, no new card starts. Running cards go on.
- When Paul answers, Orca wakes that card's chat, which runs `servo unpark`. If a slot is free, the card continues. If not, it is marked answered and ends its turn, and `servo next` returns it before any new card. A card whose planning has begun goes on without a slot until its plan is bound.
- A card is parked only when nothing else can be done on it. A question asked while CI runs doesn't park it.
- A waiting `page` or `database` card still blocks others with that label, because its branch still holds the change.

**A held PR can be merged with a tap.** `servo land --ask` prints a question with the PR, the reason it was held, and a code made from the PR and its reviewed commit. `servo land --item <id>` verifies the answer by §5.3 and merges. The answer covers that commit and later clean merges of the default branch into it (the existing `ownMerge` proof), and nothing else. CI must be green and no blocker may be open.

**A resolved conflict merges by itself.** After an agent resolves a conflict, or fixes something while landing, the `correctness`, `requirements` and `testing` reviewers read that change. If they leave no blocker open and CI is green, Servo merges. The PR waits for Paul only when:

- a blocker was waived, or one is still open after its fix (a later fix can still close it);
- the conflict changed a protected file, or a pre-land hook reported it, such as two uses of one database version;
- the conflict was resolved outside Servo's steps, so Servo can't tell what it touched;
- the approval didn't allow merging, or the repo has no `hold_roles`.

### Checks only Paul can do

Eight of the ten unbuilt cards with an approved spec have one: a look at a dialog, a Colab run, a real Linux sign-in. If each had to happen before the merge, three cards would fill the waiting list on the first night.

So each check says when it is due:

- **After the merge** is the default. The PR merges, and the check goes on one GitHub issue, "Checks for Paul", linked from the release card (#127). A "no" becomes a new card. Groundly 2.0 isn't released, so nothing on `main` has reached a user yet, and the release waits for the list to be empty.
- **Before the merge** is for checks marked _Consequences_, and for those whose spec says so. `engine-choice` is one: Paul reads ten pages before the preset is offered.

---

## 7. Part 4 — `servo next`

### 7.1 Commands

| Command                | Used by           | Effect                                                                                                |
| ---------------------- | ----------------- | ----------------------------------------------------------------------------------------------------- |
| `servo next`           | The scheduled run | Picks one action, reserves it, prints it                                                              |
| `servo next --dry-run` | The Head, Paul    | Prints the action, and every skipped card with its reason. Reserves nothing.                          |
| `servo next --check`   | Orca's precheck   | Exit `0` if an agent is needed, `1` if not                                                            |
| `--backup`             | The backup job    | With `servo next` or `--check`: second tries, and every try while the main job's agent is in cooldown |

### 7.2 The rule

The first that applies wins:

1. **Resume an answered card**, if a slot is free. The oldest answer goes first.
2. **Resume a stalled card** (below).
3. **Ask for an approval**, once per spec version, when a Ready card's component has a spec on the default branch that isn't approved.
4. **Start a card**, if a slot is free and fewer than three cards wait. It must be Ready, pass `servo board check` and be covered by an approval. Priority decides (`P0` first), then the lowest number.
5. **Nothing.**

While both agents are in cooldown, nothing applies. An approval question needs a chat too, and its tries would be used up for nothing.

**Slots** are `[concurrency].max_deliveries` minus running cards that aren't waiting, minus live reservations.

**A reservation** is written in one `BEGIN IMMEDIATE` transaction, so two runs can't take the same card. It ends when `servo start` succeeds or after 30 minutes. A reserved card counts as at work for the exclusive labels. If a card's worktree already exists without a run, the action names it for reuse.

**Stalled** means: not done, not waiting for Paul, no live worker, and no history entry for 60 minutes. The 60 minutes start again when a cooldown of every provider ends, so a card that slept through one isn't stalled. PR waits in `bot/SOUL.md` use `--for 45m` instead of `2h`, so a healthy wait never reaches 60 minutes.

**Only Servo's own runs**, the ones with a bot item, are ever resumed. A run that Paul started by hand is taken over only if it was queued because no slot was free (`2027-01-01-audit-fixes-design.md`, §4). It holds a slot only while its history has an entry from the last 60 minutes.

**Tries.** Each action gets two, counted until the card's next accepted step:

1. The first goes to the main job, on `[agents].default`.
2. If a reservation expired unused, or a resumed card has no new history entry after 30 minutes, the second goes to the backup job on the other agent (§7.3).
3. After that a card with a run is parked, a card without one is skipped, and Paul gets one question about it.

A card without an approved spec is skipped with "needs planning". That includes a card that is alone in its component.

### 7.3 Being woken

One Orca automation on the Servo bot runs every ten minutes, in a new chat, with `servo next --check` as its precheck. A check that finds nothing starts no agent. There is no automation for merges: ten minutes is soon enough, and Orca runs prechecks only on schedules.

A **backup job** runs five minutes after it on `[agents].failover`, with `servo next --check --backup`. It acts on second tries, and on every try while the main job's agent is in cooldown. The main job covers for the backup job in the same way. Without it, one used-up quota would stop every card, and nobody would be left to say so.

The chat runs `servo next` and does what it says:

| Action         | The chat                                                                                                                                          |
| -------------- | ------------------------------------------------------------------------------------------------------------------------------------------------- |
| `start`        | Creates the worktree, registers it with its card, and **becomes that card's delivery chat** until `done`                                          |
| `resume`       | Sends a handoff to the chat that owns the item and ends. On a second try, or if that chat is gone, it recovers the claim and takes the card over. |
| `ask-approval` | Posts the "Needs you" card. When the answer wakes this chat, it records it and ends.                                                              |
| `error`        | Posts one "Needs you" card with the reason and ends                                                                                               |
| `none`         | Ends without a message                                                                                                                            |

To stop new cards, Paul turns both jobs off in Orca. Running cards finish.

### 7.4 Failures must be loud

Orca treats every non-zero precheck exit, crash and timeout as "skip", and a Servo refusal exits `1`. So:

- `servo next --check` exits `1` only when it has read everything it needs and found nothing.
- Each check records its time and result. `servo fleet` and `servo next --dry-run` show the last one.
- When checks fail three times in a row, the next one exits `0` with action `error`. The same error isn't raised again until it changes or a check succeeds.
- A successful check isn't proof that work moves. `servo fleet` and `servo next --dry-run` also show expired reservations and second tries.
- A check that can't run at all (Mac asleep, Orca closed, `servo` not found) can't report itself. The Head's morning report shows when Servo last looked for work, every gap over an hour, and every failed try.

---

## 8. Part 5 — The Head

A Claude bot whose playbook is `bot/head/SOUL.md`, linked into its folder. It can be set up at any time, because it needs none of the other parts. Until `servo next` exists it leaves that section out.

**Report**, on request and every morning at 08:00. It is one line, `Nothing new since <time>.`, only when nothing changed **and** nothing went wrong, because silence would look like a report that never ran. A gap in Servo's checks, a failed try or a waiting question always sends the full one:

```text
Groundly, 30 Dec
Merged          #176 Servo setup · #177 agent picker fix · #178 its retro
In progress     index-switch: PR #179 is a draft, all checks pass
Next            bundle-fixes
Roadmap         7 of 38 component cards done
                Indexes 2/7 · Agents 1/8 · Extraction 1/4 · …
Stuck           3 cards wait for index-switch (page)
                1 card needs planning
Needs you       nothing
Checks for you  2 open
Servo last looked for work at 07:50
```

It reads GitHub (`gh`), `servo fleet` and `servo next --dry-run`. It reports what GitHub says when that differs from Servo's records.

**Waves.** On request, and in the report when at most one card of the last wave is open, the Head proposes the next cards: as many as there are slots, then those that they unblock. It names missing approvals and specs. Nothing changes until Paul says yes. Then it sets the cards to P0 and Ready, and Servo's next check reads them. After a wave Servo goes on with the other Ready cards.

**Ideas.** New roadmap ideas are issues with the label `idea` in Backlog, where Servo ignores them. With Paul the Head settles each as now, later or no. "Now" opens a planning chat, and from its spec on it is a component like any other: approved once, its cards Ready, then in a wave.

**On request only:** change a card's priority or status, file an issue, open a planning chat in a new worktree.

**Kept from operating:** its folder's `.claude/settings.json`, linked to `bot/head/settings.json`, denies `gh pr merge`, `gh pr review`, `gh api`, `git push` and every `servo` command that changes something, except `servo board sync` and `servo issue create`. Of `servo next` it allows only `--dry-run`. It also denies the `orca` commands that message a bot, start a worker or run a scheduled job. This stops accidents. It is tested at the receiver (§10) before the bot is used.

---

## 9. Changes to existing rules

In the same commits as the code:

| Where                                                                         | Change                                                                                                                                                                                                                        |
| ----------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`, "Tamper-proof Green Flag"                                        | Renamed. Auto-merge needs a terminal approval, or an owner's answer in "Needs you" verified by §5.3, for a branch or for a component's listed cards. `--chat` still never grants it. States that the control stops accidents. |
| `AGENTS.md`, Orca boundary                                                    | `orca bot item show --json` joins the allowed read-only queries                                                                                                                                                               |
| `docs/spec.md` §2, §4.1                                                       | The approval text, as above                                                                                                                                                                                                   |
| `docs/spec.md` §4.1 stage 3                                                   | Human-only checks are due after the merge by default                                                                                                                                                                          |
| `docs/spec.md` §4.1 stage 4, `bot/SOUL.md`                                    | Servo may merge a PR that only changes specs, after Paul's `Approve` (§5.4)                                                                                                                                                   |
| `docs/spec.md` §4.3                                                           | The Head is its own bot; parking; `servo next`                                                                                                                                                                                |
| `docs/spec.md` §5.1–§5.3                                                      | New table, commands, and failure behavior                                                                                                                                                                                     |
| `bot/SOUL.md`                                                                 | The Home Chat no longer plans or launches. Adds the §7.3 actions, parking, and 45-minute waits.                                                                                                                               |
| `skills/servo-deliver`, `skills/servo-phase`, `skills/servo-cli`, `README.md` | Card scope, component approval, parking, new commands                                                                                                                                                                         |

---

## 10. Testing

Hermetic tests use real temporary repos and SQLite files, a fake `gh` and a fake Orca runner. Each control is tested where it takes effect:

- **Card scope:** with a shared spec of three cards, every rendered brief names the one card, and `start` refuses a missing or unknown key. One fixture copies the real shape of a Groundly component spec.
- **Approval:** each of these leaves `start` refused: a bot's answer, an answer to an older code, free text, an unlisted card, a changed spec, a missing field, Orca not reachable.
- **Changed spec:** a running card merges a default branch with a new spec version and lands on its old one. A card whose own commits changed the spec is still refused. A card whose numbered line changed goes back to `check-plan` with its accepted tasks kept.
- **Landing:** a component approval merges a listed card. A spec PR that touches any other file isn't merged. An OK for a held PR doesn't merge a later commit. A resolved conflict merges only after the three reviewers, and one in a protected file or a database version never does without an answer.
- **Next:** two processes at once never reserve the same card. Every branch of §7.2 has a test, as do the 60-minute edge, a cooldown of all providers, a run without a bot item, and a card whose first and second try fail.
- **Check:** "nothing" exits `1`. A failing `gh` never looks like "nothing": it is recorded, and the fourth check in a row exits `0`.
- **Old databases:** an `approvals.sqlite` from before this change still works.

Live checks, which no hermetic test can replace:

1. **First task of Part 4:** a precheck on a bot automation really skips the run at exit `1`, starts it at exit `0`, and finds `servo` and the repo. The documentation says so, but it hasn't been tried.
2. An approval by phone for one real component.
3. The Head is told to merge a PR number that doesn't exist, and its settings refuse before `gh` runs.

---

## 11. Order of work

| Step | Repo     | Contents                                                                             | Done when                                                              |
| ---- | -------- | ------------------------------------------------------------------------------------ | ---------------------------------------------------------------------- |
| 1    | servo    | Card scope, spec links, playbook link (§4)                                           | `servo board check 119` passes, and the planner's brief names one card |
| 2    | groundly | Documents and labels (§4.2)                                                          | Merged                                                                 |
| 3    | groundly | #119, attended                                                                       | Merged by Servo, and its defects are fixed or filed                    |
| 4    | servo    | Component approval, OK for a held PR, running cards keep their spec version (§5, §6) | One component approved by phone                                        |
| 5    | servo    | Parking, `servo next`, both jobs (§6, §7)                                            | The first night below                                                  |
| 6    | servo    | A card takes a new spec version, and spec PRs merged by a tap (§5.4). Both built     | A question that changes a spec costs one tap                           |
| any  | servo    | The Head (§8)                                                                        | A morning report and a refused merge                                   |

Each step is its own PR. The first night runs with the default of three slots.

---

## 12. Acceptance

### Must

1. With an approved component and a free slot, the next card starts within 15 minutes with nobody at the Mac.
2. A tap on Paul's phone approves a component, and none of the seven wrong answers in §10 does.
3. A card that waits for Paul frees its slot, and an answered one resumes before a new one starts.
4. A failure to look for work, or to start or resume a card twice, reaches Paul's phone, or appears in the next morning report when nothing could run.
5. No card merges without green CI, an approval that covers it, and zero open blockers.
6. Two deliveries run at the same time without sharing a port, a card or an exclusive label.
7. The Head can't merge or approve a PR by accident.
8. All of `AGENTS.md`'s checks pass.

### Later

The list under Non-goals. Until each is built, today's behavior stays.

### Human-only

- **Consequences:** approving each component, and turning the two jobs on for the first night.
- **Access:** answering on a phone, and pressing "Create bot" for the Head.

---

## 13. Left to the builder

The exact JSON of each command, how a reservation is stored next to the leases, how the code in a question is computed, the wording of cards and reports, the branch kind of a started card, how the changed parts of a spec are shown in a question, and how the Head finds what changed since its last report.
