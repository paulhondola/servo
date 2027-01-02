# Servo: small bug fixes by themselves

**Status:** Approved by Paul on 31 December 2026
**Extends:** [`2026-12-30-work-while-away-design.md`](2026-12-30-work-while-away-design.md), the first item under Non-goals

---

## 1. Goal

When no approved card can start and a slot is free, Servo takes up to three small bugs, fixes them in one PR and merges it. Nobody has to plan, approve or tap anything. Tests that fail by chance (`flaky`) don't wait for that: their fix comes before new cards (`2027-01-01-audit-fixes-design.md`, §4).

Settled by Paul on 30 and 31 December: only issues that Paul or Servo wrote, within limits set per repo, only when no other open session changes the same files, bundled into one PR, read by four reviewers, merged by itself from the first one on.

## 2. Which bugs

A bug is taken when all of these hold:

- It is open and has the repo's `bug_label`, and not `later`, `idea` or `needs-planning`.
- Its author is the board's owner. Servo files its issues with the same account. Comments are never read, because anyone can write one.
- Its board status isn't In progress, In review or Done, and no open issue blocks it. It doesn't need to be Ready.
- It has none of the board's `exclusive_labels`.
- It isn't a card that the spec of its component names: that one waits for the component's approval. If that spec can't be read, the bug waits too.

Priority decides, then the lowest number, as for cards. One fix run exists at a time in a repo, and it uses one slot. A run that Paul left alone ("Not now") doesn't count. In the first 30 minutes after a card asked Paul something, no fix starts, so that the card finds a slot after a quick answer. Approved cards go first, except before a fix of `flaky` bugs, which takes only those.

Groundly today: #182, #185, #186 and #142 qualify. #78 and #138 have `later`.

## 3. Permission

The Green Flag needs a permission from Paul for everything that merges by itself. For fixes it is a setting on the default branch:

```toml
[fixes]
max_issues = 3    # 0, the default, turns fixes off
max_lines = 300   # added and removed lines, tests included, plan excluded
```

`.servo/config.toml` is always a protected file, so no delivery can change it without saying so in its approved spec. Servo reads it only from the default branch. Paul turns fixes on by merging the PR that adds the section, and off by removing it.

A fix run may change no rule file at all, declared or not.

## 4. How it runs

1. **`servo next`** has a new last action, `fix`, after "start a card". It names the issues and the branch, and reserves them for 90 minutes, for one start. The same bugs get two tries a day, then other bugs come next, and a fix that didn't start never asks Paul anything. The chat gives a reservation up with `servo next --release <id>`. Its bugs come back once the default branch changes, or the next day.
2. **The chat** opens the worktree and reads each issue. A bug that isn't small, can't be reproduced on this Mac or leaves a decision open is dropped: the chat adds the label `needs-planning` and a comment that says why. The Head reports those.
3. **The plan** is a `/servo-fast` plan with one task per bug. Each task starts with a test that fails because of the bug.
4. **`servo start`** accepts the plan without a stored approval when the branch is reserved for a fix, `[fixes]` is on, every bug of the plan is in the reservation and has a task, the branch changes nothing but the plan, and it declares no rule file and no approved runs. It refuses when a file that the plan names is changed in another open worktree.
5. **Delivery** is the normal loop: a worker per task, CI, review by the four core reviewers, landing. The PR closes its bugs.

A fix gets a branch name that no local branch and no archived run has: `bugs-<number>` of one of its bugs, or else with a number from `-2` on. Every finished run is archived, and an archived name can't be registered again.

## 5. When the PR waits for Paul

The reasons in §6 of the main design, and one more: the change is larger than `max_lines`. It then waits as a held PR, with one question on the phone.

## 6. Not included

- `enhancement` and `later` issues. They are something new or left out on purpose.
- Bugs written by other people. Paul can file one again, or plan it.
- A second fix run at the same time.

## 7. Testing

Each rule is tested where it takes effect, with real repos and a fake `gh`: a bug by another author, one with an excluded label and one in progress are never chosen; a card always wins over a fix; a second fix isn't chosen while one runs; `start` refuses a plan with a bug outside the reservation, a rule file, a file changed in another worktree, or `[fixes]` off on the default branch even when it is on in the branch; a change over the limit makes no merge call.

Live: #185 and #186, both with a known cause and fix, are the first run.
