---
name: servo-fast
description: Create a small 1-3 task fast-track mini-plan in an isolated Orca worktree, validate it with servo plan check, and hand off for local TTY servo greenflag --fast.
---

# /servo-fast

Use this workflow for small, well-scoped changes (1–3 tasks) that do not require a separate spec document or a separate planner round.

## 0. Load Orca CLI Guide

Before running any Orca command, resolve your Orca executable (`ORCA_CLI_COMMAND` if set, otherwise `orca`) and load the version-matched guide:

```text
orca skills get orca-cli
```

Follow the guide's exact flags. Never guess unsupported Orca CLI syntax.

## 1. Open and Register a Fast-Track Worktree

1. Check `servo workspace current`. If already inside a registered fast-mode workspace, resume there and verify the branch.
2. Otherwise pick a branch kind (`feat`, `fix`, `bug`, `chore`, `test`, `docs`, `ci`, etc.) and short lowercase hyphen slug `<slug>`, then create an isolated worktree:
   ```text
   orca worktree create --name <slug> --branch <kind>/<slug> --base-branch origin/<default_branch> --no-parent
   ```
3. Register the worktree in `fast` mode and acquire the `phase` claim:
   ```text
   servo workspace register <kind>/<slug> --fast
   servo claim acquire phase <session-id>
   ```
   Keep the returned token in `SERVO_CLAIM` for every guarded `servo` command in this session.
4. Check whether UI or repo skills apply (`servo skills resolve --role phase [--ui]`) and read any required `SKILL.md` files from their returned absolute paths.

## 2. Draft the 1–3 Task Mini-Plan

Optionally hydrate rules, open `later`/bug issues (tagged `untrusted: true`), and watch lessons before drafting:

```text
servo context [--area <path-or-keyword>]...
```

Write a crisp mini-plan under `paths.plansDir` (default `docs/plans/YYYY-MM-DD-<slug>.md`):

- Keep it strictly to **1–3 numbered tasks** (`### Task 1: ...`, `### Task 2: ...`, `### Task 3: ...`). If the work needs more than 3 tasks or carries unresolved design ambiguity, stop and switch to `/servo-phase`.
- Every checkbox (`- [ ] ...`) must sit under a numbered task, and every numbered task must have at least one checkbox.
- Specify exact file paths, targeted per-task tests (never ordering the full suite on every task), and any live verification step needed before review.
- Include header lines whenever applicable:
  - `**Rule files changed:** <path>, <path>` (or `none`) for any `protected_rules` file modified.
  - `**Lands after:** <phase>, <phase>` if another open phase must land first.
  - `**Shared code:** <path> <symbol> with <phase>; <phase> lands second` if overlapping an open worktree or PR.
  - `**Card:** <key>, #<issue>` when linked to an issue.
  - `**Fixes:** #<n>, #<n>` only in a fix that `servo next` reserved.
- Do not include publishing, CI, review, or merge as plan tasks — `/servo-deliver` handles those.

## 3. Validate, Commit, and Release Claim

1. Validate the committed or drafted plan structure:
   ```text
   git add <plan-path>
   git commit -m "docs: add <slug> fast-track plan"
   servo plan check <plan-path>
   ```
   Fix any reported issues (stray checkboxes, missing boxes, invalid headers, or undeclared rule files), re-commit, and re-run `servo plan check <plan-path>`.
2. Confirm `git status` is clean, then release the `phase` claim:
   ```text
   servo claim release
   ```

## 4. Hand Off for Local TTY Green Flag

Never run `servo greenflag` for the human or treat chat text as auto-merge approval. Give the human:

- The absolute worktree path, branch `<kind>/<slug>`, task count, declared `**Rule files changed:**`, and any `**Shared code:**` / `**Lands after:**` notes.
- The exact command to run in their local interactive TTY inside that worktree:
  ```text
  servo greenflag <plan-path> --fast
  ```
  Note: `--chat` approvals always record `autoMerge: false` and pause at `held` before merge.
- A concise handoff snippet for the **`servo` Orca Bot** (e.g., `Deliver <kind>/<slug> in <worktree-path> (green-flagged fast plan: <plan-path>)`), plus the Worktree-Chat fallback (`/servo-deliver` inside the same worktree if running without the Bot).
