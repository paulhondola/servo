# Servo: fixes from the first audit

**Status:** Approved by Paul on 1 January 2027
**Extends:** [`2026-12-30-work-while-away-design.md`](2026-12-30-work-while-away-design.md) and [`2026-12-31-small-fixes-design.md`](2026-12-31-small-fixes-design.md)

---

## 1. Why

Servo's first day of unattended work (31 December 16:40 to 1 January 17:50) merged 5 cards and 3 bug-fix PRs. The audit of that day found time and records lost in six ways:

| #   | Problem                                                        | Evidence                                                                                                                     |
| --- | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| 1   | `servo start` never checks for a free slot                     | `engine-choice` (P0) had Paul's answer and was refused a slot. 17 seconds later `semantic-chunking` (P2) was started by hand |
| 2   | An answered card waits for a slot even to plan                 | `engine-choice` and `cancel-frozen-rag` each waited over three hours, `replace-safety` most of 2 h 34 min                    |
| 3   | A run's history goes with its worktree unless a retro saved it | 6 of 10 merged runs have no archive, so `servo stats` covers four                                                            |
| 4   | Flaky tests are fixed last                                     | #219 had a known cause and failed CI again 14 hours later, because approved cards held every slot                            |
| 5   | Specs leave cases open that only the plan check finds          | 7 of 10 card runs had to ask Paul after the approval                                                                         |
| 6   | A dependency without backticks is read as none                 | The `engine-choice` plan. Servo's own spec template shows this form                                                          |

**Goal:** an answer from Paul is used at once, every run leaves its record, and fewer questions come after the approval.

**Not a goal:** more slots, more questions, or a Servo process that always runs.

## 2. Settled by Paul on 1 January 2027

- A card started by hand waits by default when every slot is in use. An override exists for something urgent.
- An answered card plans without a slot. It needs one when coding starts.
- A fix for a flaky test goes before new cards. This replaces "Approved cards always go first" for flaky tests only.
- Sweep may remove what is provably safe without asking, and asks about the rest.

## 3. Approaches

| For    | Considered                                                                          | Chosen                                                                                       |
| ------ | ----------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------- |
| Slots  | (A) plan without a slot after an answer; (B) only enforce the limit; (C) four slots | **A.** B still leaves answered cards waiting. C loads the Mac more and keeps the wrong order |
| Sweep  | (A) remove by itself what is safe; (B) ask each time                                | **A.** A daily run that asks could mean a question every day                                 |
| Others | One sensible way each                                                               | As below                                                                                     |

## 4. PR 1: slots and flaky tests

**Starting by hand.** When `servo start` creates a run, no slot is free and `servo next` didn't reserve this start, the run is saved as queued: a waiting card that counts as answered from now. So it comes after the cards Paul answered earlier, and `servo next` continues it like them.

- `servo start` prints `waiting` with the reason. The chat then ends its turn. In a Bot chat it first binds its Item, so that `servo next` wakes the same chat.
- A queued run without an Item is taken over by a chat of Servo's, as for any card whose chat is gone. This is the one case in which Servo resumes a run that was started by hand.
- `servo start --now` skips the queue. A chat uses it only when Paul asks for it in that chat.
- Where no scheduled job runs, `servo unpark` continues the run once a slot is free. The printed reason says so.
- The check for a slot and the queue entry are one `BEGIN IMMEDIATE` transaction, so two starts can't take the same slot.

**Planning without a slot.** `servo unpark` with no free slot marks the card as answered, as today. If its planning has begun (a planner was dispatched) and no plan is bound, it also prints `planning: true`, and the chat goes on.

- `servo prepare` then accepts only the steps `plan` and `check-plan` for that card. Every other step still refuses. A card that hasn't begun planning, such as a queued start, gets no workers.
- After `servo plan bind` the chat runs `servo unpark` again. With a free slot it starts coding. Without one it ends its turn, and the card keeps the place that its first answer gave it. A slot that frees up in the meantime is kept for it.
- A new question parks it again, as today.
- `servo fleet` and `servo next --dry-run` show that such a card is planning.

**Flaky tests.** Bugs get the label `flaky`, a fixed name like `needs-planning`, when a test fails by chance. `servo-deliver` adds it when it files one.

- When a bug that may be fixed has the label, the fix takes only such bugs, up to `max_issues`, and comes before "start a card". Answered and stalled cards still go first.
- Everything else about fixes stays: one at a time, two tries a day, the same permission, limits and reviewers.

## 5. PR 2: history and cleanup

**Archive when a run finishes.** When `servo land` marks a run as done, it writes the archive and the telemetry row: run, dispatches, history and PR, without a report. `servo retro archive` later adds the report, the scores and the skill audit to the same file.

- A failed archive doesn't undo the merge. `servo land` reports it as a warning, and the cleanup check goes on refusing that worktree. `servo retro archive` without arguments tries again, and also archives a run that finished before this rule or whose PR was merged before it was ready.
- `servo stats` counts runs without a retro, and says how many have one. Reviewer and skill figures cover only those.
- The six lost histories stay lost.

**Cleanup check.** `servo retro check-cleanup` ignores files that any install or test run makes again: `.venv`, `node_modules`, `__pycache__`, `.pytest_cache`, `.ruff_cache`, `.import_linter_cache`, `.svelte-kit` and `.DS_Store`. Any other ignored file still refuses, by name. Benchmark results are such files.

**Sweep** is set up in Orca, outside this repo, after PR 2 is merged and live:

- It runs daily at 16:00 for Groundly and Servo.
- It removes a worktree by itself only if its PR is merged, `servo retro check-cleanup` passes, no agent or open chat is there, and the run's Item is done or canceled. Until then "Run a retrospective?" may still be open, and its report can be archived only from that worktree.
- It deletes a local branch by itself only if its tip is on `origin/<default branch>` after a fetch, and no worktree has it checked out. It never touches `main` or `v1`.
- Everything else goes in one question, and only when something in it is new. With nothing to ask, it posts only what it removed.

## 6. PR 3: specs and plans

**Look for open cases before the approval.** After `/servo-phase` has written a spec, one fresh read-only worker reads it against the code with a new prompt, `prompts/spec-checker.md`. It reports only:

- a reachable case that the spec leaves open;
- a rule that would make the product worse than today, with what happens today;
- a check whose value can change before it is used.

The chat asks Paul about those that need a decision, in that session, and corrects the spec before the Green Flag. It runs once per spec. The plan check stays as it is, because some gaps show only in a concrete plan.

**Headers.** `servo plan check`, `servo plan bind` and `servo greenflag` refuse a `**Lands after:**` or `**Rule files changed:**` line that isn't empty or `none` and has no name in backticks. The refusal shows the right form. Runs whose plan is already bound aren't checked again. The templates in `servo-phase` and `servo-fast` get backticks.

## 7. Order

1. PR 1, because it costs the most time now.
2. PR 2, then Sweep's settings.
3. PR 3.

Each PR updates `docs/spec.md`, `AGENTS.md` and the two designs above where they say otherwise. Paul merges each one. Before PR 1 goes live, #219, #232 and #243 get the label `flaky` in Groundly.

## 8. Testing

Each rule is tested where it takes effect, with real repos, real SQLite files and a fake `gh` and `orca`:

- With every slot in use, a start by hand gets no workers, and `servo next` continues it after a card that was answered earlier. `--now` and a reserved start aren't queued. Of two starts for one free slot, one is queued.
- An answered card without a slot gets a planner and checkers, and no implementer. It uses no slot until coding starts.
- A flaky bug is chosen before a Ready card and after an answered one. Without the label, the order is today's.
- After `servo land`, the archive exists without a retro. A retro adds its report to it. A failed write leaves the run done and the cleanup check refusing.
- The cleanup check passes with `.venv` and refuses with a benchmark result.
- A header without backticks is refused by all three commands, and `none` passes.

Live: the next card that waits for an answer while every slot is in use continues planning within minutes. Sweep's first run is read by Paul.

## 9. Not included

- Spec PRs merged by a tap (§5.4 of the main design). `engine-choice` needs one, so Paul still merges that PR and approves the new version.
- A second fallback agent while Antigravity is rate limited.
- Quiet time for benchmarks, and lessons that reach the next run.

## 10. Left to the builder

Where the slot check sits inside `servo start`, the exact JSON, the wording of refusals, and how an archive without a report is stored next to older ones.
