# Servo: fewer tokens per card

**Status:** Approved by Paul on 2 January 2027
**Extends:** [`../spec.md`](../spec.md) §4 and [`2027-01-01-audit-fixes-design.md`](2027-01-01-audit-fixes-design.md)

---

## 1. Why

Servo and the chats around it used far more of the weekly limit than planned. The numbers behind this section are in a private report of 2 January 2027.

| #   | Where it goes                                   | Evidence                                                                                                                                                              |
| --- | ----------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Reviews                                         | The largest part. Ten reviewers each open the same code: 82% of what they read was read by at least two of them                                                       |
| 2   | Plan checks                                     | From the second recheck on, hardly any serious defect was found by just one of the two checkers                                                                       |
| 3   | The coordinator                                 | It runs on Opus                                                                                                                                                       |
| 4   | The start of every worker                       | 51,200 tokens before it does anything. Most of it is plugins, connectors and tools that Servo's workers almost never use                                              |
| 5   | The advisor, which sends the whole chat to Opus | About half of what coding tasks cost                                                                                                                                  |
| 6   | Reading source files                            | About half of what workers read. CodeGraph could replace part of it, but worktrees have no index, and no coding task or plan check ever called it (reviews: about 1%) |

The private report has the average cost of a full card.

**Goal:** about half the cost per full card, with no more bugs reaching `main` than today.

**Not a goal:** fewer deliveries at once, fewer reviewer roles, weaker merge gates, or changes to how Paul's own chats work.

**This has failed if** cards get cheaper because reviewers look at less, or if a missing index or settings file stops unattended work without saying why.

## 2. Settled by Paul on 2 January 2027

- All parts at once (approach B), not in two steps.
- Every new workspace gets a CodeGraph index, and we check that workers really call CodeGraph.
- Lean workers and fewer reviewer sessions.
- The coordinator runs on Sonnet. If bugs rise, it goes back to Opus.
- The number of deliveries stays as it is.

## 3. Approaches

| Approach                                                                                  | Saving (estimate) | Trade-off                                                                        |
| ----------------------------------------------------------------------------------------- | ----------------- | -------------------------------------------------------------------------------- |
| A. CodeGraph, lean workers, advisor off                                                   | about a third     | Almost no risk for quality, but reviews and the coordinator stay as they are     |
| **B. A, plus combined reviewers, a Sonnet coordinator and one checker for late rechecks** | **about half**    | Each reviewer covers two roles, and a cheaper model coordinates. **Paul's pick** |
| C. B, plus only the three core reviewers on most cards                                    | not estimated     | Roles disappear. Retros confirmed findings from exactly the roles that would go  |

The saving from CodeGraph isn't in these numbers, because nobody has measured it yet.

## 4. PR 1: the worktree that workers start in

### CodeGraph index

- A repo opts in by tracking a `.codegraph/` directory, as Groundly does. Other repos see no change.
- Servo builds the index (`codegraph init`, 10 s and 53 MB for Groundly) when a phase worktree is created or registered. A failure there is a warning in the JSON output, so that Paul can still plan.
- `servo prepare` refreshes the index (`codegraph sync`, 0.4 s) before it writes worker briefs, and builds it if it is missing. If that fails or `codegraph` isn't installed, it refuses and names the cause. This is the enforcement: in a repo that opted in, no worker starts without an index.
- All calls to `codegraph` live in one adapter with a time limit and an injectable runner, so tests stay offline.

### Workers call it

- The briefs for planning, plan checks, coding, fixes, merge conflicts and reviews get the same rule: to find or understand code, call `codegraph_explore` first, and open files only for what it didn't show, for non-code files, or right before an edit. Servo adds the rule only if the repo has an index.
- The rule names both ways in: the MCP tool, which Claude loads through ToolSearch, and `codegraph explore` in the shell, which also works for Antigravity and Codex.
- `servo retro audit` reports for each worker how many CodeGraph calls it made, by MCP and by shell, and says so if the transcript can't be read. It includes workers without any required skills, such as plan checkers, which the audit leaves out today. This is a count and never blocks a merge.
- If fewer than half of the coding, plan-check and review workers on the first five cards call it, we add a hook that insists. Not before: workers open most files with shell commands, so such a hook would have to guess what a command reads.

### Lean settings

`servo prepare` writes `.claude/settings.local.json` into the phase worktree. Measured in a real Groundly worktree, it cuts the start from 51,200 to 20,800 tokens:

| Setting                                             | Value                                                                                                                                                                                                                                                                                                                                   |
| --------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `enabledPlugins`                                    | `false` for every plugin listed in the user's `~/.claude/settings.json`, and for every plugin synced from the user's claude.ai account                                                                                                                                                                                                  |
| `disableClaudeAiConnectors`, `disableBundledSkills` | `true`                                                                                                                                                                                                                                                                                                                                  |
| `skillListingBudgetFraction`                        | `0.0001`                                                                                                                                                                                                                                                                                                                                |
| `autoMemoryEnabled`                                 | `false`                                                                                                                                                                                                                                                                                                                                 |
| `env.CLAUDE_CODE_DISABLE_ADVISOR_TOOL`              | `"1"`                                                                                                                                                                                                                                                                                                                                   |
| `permissions.deny`                                  | `Workflow`, `Agent`, `AskUserQuestion`, `ScheduleWakeup`, `ReportFindings`, `ListAgents`, `Artifact`, `NotebookEdit`, `EnterPlanMode`, `ExitPlanMode`, `EnterWorktree`, `ExitWorktree`, `CronCreate`, `CronDelete`, `CronList`, `RemoteTrigger`, `SavePlugin`, `SendToProject`, `SendToProjectContext`, `PushNotification`, `WebSearch` |

- **Required skills still work.** Briefs give each one as an absolute path, and workers read that file. Turning a plugin off doesn't remove it.
- **Why at `prepare`:** Paul plans in the same worktree before that and keeps every plugin and tool. A chat that also coordinates from that worktree loses them at the first `prepare` and asks in plain text. Servo's Bot chats run elsewhere and aren't affected.
- **All repos get this**, because it changes nothing in the repo. `[agents] lean_workers = false` in `.servo/config.toml` turns it off.
- **Servo writes only its own file.** It remembers the hash of what it wrote in the run's state directory. If a file exists that it didn't write, or that changed since, or if git doesn't ignore the path, Servo leaves everything as it is, and `prepare` prints a warning. It follows no symlinks. Lean settings only save tokens, so they never block work.

### Cleanup

The cleanup check refuses a worktree that holds ignored files, so both additions would block every cleanup. The check will ignore exactly two things: files under `.codegraph/` if the repo opted in, and `.claude/settings.local.json` if its hash is the one Servo wrote. Everything else blocks as today.

## 5. PR 2: fewer reviewer and checker sessions

### Combined reviewers

All roles, their briefs, required skills, coverage rules, blockers and scores stay. Only the number of sessions changes.

- `[reviewers] groups` lists the roles that share a worker. Default:

  ```toml
  groups = [
    ["requirements", "testing"],
    ["correctness", "reliability"],
    ["simplicity", "architecture"],
    ["security", "performance"],
  ]
  ```

  A role in no group runs alone. `groups = []` restores one worker per role. Config loading refuses a role listed twice. A name that isn't a role of this repo is skipped, so that presets with fewer roles can keep the default.

- Groundly gets `["security", "grounding"]` and `["usability", "performance"]` instead of the last pair, so its ten roles run in five workers. Its config is a protected file, so Paul merges that line.
- `servo prepare review` first decides which roles are due, as today. Roles of one group share a worker only if they also have the same scope, base commit, agent, model and effort. Otherwise they run apart. Follow-up and hold passes therefore need no rules of their own.
- A combined brief contains the review protocol once, then each role's brief and open blockers under its own heading. It tells the worker to read the change once and then go through it once per role, finishing one role before the next.
- The worker returns one structured reply per role. `servo review` keeps demanding one coverage entry for each role, with that role's skills, so a worker that skips a role can't pass.
- The dispatch record and the retro audit know every role of a worker, so each role's required skills are still checked against the transcript.

### One checker from the second recheck on

`servo prepare check-plan` sends one checker per entry in `plan_checkers`, two for Groundly. That stays for a plan's first check and first recheck. Later rechecks in the same series get only the first entry. A newly approved spec version starts a new series with all of them. The first recheck keeps both, because there each checker still misses as much as in the first check.

## 6. The coordinator on Sonnet

No code. After both PRs are merged, and with Paul's yes: `orca bot set --bot Servo --model sonnet`, and the scheduled job "Servo: next" goes back to the bot's own agent (`--agent bot`), because it starts the delivery chats with an agent setting of its own. `docs/spec.md` and the README name Sonnet as the coordinator's model.

## 7. Did it work?

After the first five full cards, compare with the numbers in §1:

| Check                               | Today                                  | Act if                                                                                         |
| ----------------------------------- | -------------------------------------- | ---------------------------------------------------------------------------------------------- |
| Cost per full card                  | in the private report                  | above the limit in the private report: find the part that didn't save what it should           |
| Workers that call CodeGraph         | almost none                            | below half: add the hook from §4                                                               |
| Bugs that got past review, per card | 0 fixes after merge in 7 archived runs | 2 or more in five cards: coordinator back to Opus with `orca bot set --bot Servo --model opus` |
| Findings that a reviewer missed     | 4 in 7 archived runs                   | more than 4 in five cards: `groups = []`                                                       |

- The bug numbers come from what `servo retro` already records. Seven runs in three days are a thin baseline, so Paul can switch back sooner on his own impression.
- The cost comes from the scripts behind the report of 2 January, run again by hand. Servo itself gets no token accounting.

## 8. Constraints

- Everything in `AGENTS.md`: no runtime dependencies, offline tests, external processes only in `src/adapters/`, no Orca command that changes something in `src/`, controls tested where they take effect.
- `docs/spec.md`, `AGENTS.md`, the skills and the prompts change in the same commit as the behavior they describe.
- Build on `main` after PRs #29, #30 and #31 and the branch `history-and-cleanup` are merged. They touch the same prompts, the deliver skill and the cleanup check.
- Runs in progress must survive the update: the live `servo` is a checkout of `main`, so the next `prepare` of an open run uses the new code.

## 9. Accepted when

1. A new Groundly worktree has an index without anyone asking, and `servo prepare` refuses if the index can't be built.
2. A real worker that Orca starts in a prepared worktree begins with at most 25,000 tokens, doesn't have the advisor, reads its required skills and can call CodeGraph.
3. A settings file that Paul wrote survives `prepare` and cleanup unchanged.
4. A finished worktree with the index and Servo's settings file passes the cleanup check. One more ignored file makes it fail.
5. A full Groundly review needs five workers, and `servo review` refuses the result if one of the ten roles is missing.
6. The third check of a plan sends one checker, the first two send two.

Check 2 needs a live worker, so it runs once by hand before PR 1 merges. The others are tests.

## 10. Later, not now

- The coordinator wakes for each worker instead of once per batch, polls without news, and rebuilds its cache after long breaks. Sonnet halves these first.
- A hook that insists on CodeGraph (§4).
- Cheaper models for reviewers.

## 11. Left to the builder

Names of functions and fields, the format of combined role names in dispatch records (the current token rules must hold), the exact words of the briefs, time limits for `codegraph`, and how the work is split into commits.
