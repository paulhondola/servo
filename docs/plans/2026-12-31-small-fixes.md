# Small Bug Fixes by Themselves: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** When no approved card can start, Servo takes up to three small bugs, fixes them in one PR and merges it by itself.

**Architecture:** A fix is a queued `start` whose key lists its bugs (`fix:185,186`), so slots, reservations and resuming work as for a card. `servo start` accepts its fast plan from that reservation and `[fixes]` on the default branch, and the run keeps its bugs in `run.fixes`. Review, landing and the board read `run.fixes`.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, `gh`.

**Spec:** `docs/specs/2026-12-31-small-fixes-design.md`

## Global Constraints

- `max_issues = 0` is the default and turns fixes off. `max_lines = 300` counts added and removed lines, tests included, the plan excluded.
- Only the default branch's `[fixes]` counts. A user's `defaults.toml` can't turn fixes on.
- Only issues by the board's owner. Never read comments.
- One fix run at a time in a repo. Approved cards go first.
- Two tries a day for one set of bugs. A fix that didn't start never asks the owner anything.
- A fix run changes no rule file.

## Review Focus

- A bug that somebody else wrote, or that got its label from somebody else, is never chosen.
- The setting is turned off while a fix run is going: it must not merge by itself.
- A dropped bug: the plan has fewer bugs than the reservation, possibly without the first one.
- Failing `gh` during the choice is an error, never "no bugs".
- A fix run that is parked, stalled or held still counts as the one fix run.

---

### Task 1: The setting and the choice

**Files:** Modify `src/core/config.ts`, `src/adapters/board.ts`, `src/core/queue.ts`, `src/core/deliveries.ts`, `src/core/next.ts`. Test: `test/fixes.test.ts`, `test/config.test.ts`.

**Interfaces:**

- Produces: `config.fixes: { maxIssues: number; maxLines: number }`; `fixableBugs(root, config, busy: ReadonlySet<number>): Bug[]` with `Bug = { number, title }`; `FIX_KEY = "fixes"`; `fixBugs(action: QueuedAction): number[]`; `reservedStart(root, card)` matches any bug of a fix; action `{ action: "fix", id, try, card, bugs, branch, worktree }`.

- [ ] Write failing tests: the choice, its exclusions (author, labels, status, blocked, exclusive label), cards first, one at a time, two tries a day, off by default, `gh` failure thrown
- [ ] Implement and see them pass
- [ ] Commit

### Task 2: Start, review and landing of a fix run

**Files:** Modify `src/core/plan.ts` (header `**Fixes:** #185, #186`), `src/core/run.ts`, `src/core/review.ts`, `src/core/land.ts`, `src/adapters/github.ts`. Test: `test/fixes.test.ts`.

**Interfaces:**

- Consumes: Task 1's queue key and config.
- Produces: `run.fixes?: number[]`, `status.fixes`; `fixPermission(root, plan, card)`; hold reason `the change has <n> lines, more than a small fix (<max>)`.

- [ ] Write failing tests: `start` accepts a plan inside the reservation; refuses a bug outside it, no reservation, a rule file, a file changed in another worktree, and `[fixes]` off on the default branch; the four core reviewers are required; an oversized change makes no merge call; turning the setting off holds; every bug is moved on the board
- [ ] Implement and see them pass
- [ ] Commit

### Task 3: Playbooks and documents

**Files:** Modify `bot/SOUL.md`, `bot/head/SOUL.md`, `skills/servo-fast/SKILL.md`, `skills/servo-deliver/SKILL.md`, `docs/spec.md`, `AGENTS.md`, `README.md`, `src/core/cli-schema.ts`, `examples/groundly.config.toml`, both design documents. Test: `test/prompts-skills.test.ts`, `test/head-bot.test.ts`.

- [ ] Write the `fix` action into the Servo playbook, and the dropped bugs into the Head's
- [ ] Run every check and the whole suite
- [ ] Commit
