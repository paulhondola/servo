<div align="center">
  <img src="assets/servo-icon.svg" alt="servo logo" width="120" height="120" />
  <h1>servo</h1>
  <p><strong>A standalone, Orca-native autonomous software factory.</strong></p>
  <p>Human-directed planning upfront. Deterministic Bun guardrails and Orca-supervised autonomous delivery downstream.</p>

  <p>
    <img src="https://img.shields.io/badge/bun-%3E%3D%201.5-f9f1e1?style=flat-square&logo=bun&logoColor=14151a" alt="Bun >= 1.5" />
    <img src="https://img.shields.io/badge/dependencies-zero-1f6feb?style=flat-square" alt="Zero runtime dependencies" />
    <a href="https://orca.dev"><img src="https://img.shields.io/badge/runtime-Orca--native-24272c?style=flat-square" alt="Orca-native" /></a>
  </p>

  <p>
    <a href="#how-an-iteration-works">How It Works</a> ·
    <a href="#sprints-waves-and-retros">Waves &amp; Retros</a> ·
    <a href="#the-self-improvement-loop">Self-Improvement</a> ·
    <a href="#how-servo-uses-orca">Orca Integration</a> ·
    <a href="#quick-start">Quick Start</a> ·
    <a href="#roadmap">Roadmap</a>
  </p>
</div>

---

## Why `servo`?

- **Human taste upfront, machine discipline downstream:** Interactive planning (`/phase`) explores, grills open decisions, tests unproven doubts in disposable worktrees, and produces a committed `spec.md`. One local-TTY **Green Flag** hands execution off to an autonomous pipeline.
- **Deterministic gatekeeper, not prompt hope:** An LLM conducts judgment calls; a thin, zero-dependency Bun CLI mechanically enforces commit linearity, immutable `specBlob` / `planBlob`, protected paths, waiver carry-forward, `ownMerge` byte-for-byte proofs, retry caps, and guarded auto-merge.
- **Orca-native, zero custom daemon:** `servo` never rebuilds terminal orchestration, webhook servers, or token-burning polling loops. Orca supervises every live worker, sleeps at zero tokens with `watch-pr`, and surfaces decisions as desktop/mobile `Needs you` cards.
- **Closed-loop self-improvement:** Just like a servo actuator correcting against feedback, every development iteration closes with a two-tier `/retro` that audits real transcripts and feeds lessons, hooks, and rules straight into the next iteration.

---

## How an Iteration Works

Every feature or fix moves through a strict trust boundary: interactive design in an Orca **Worktree Chat**, one **Green Flag** from the owner, and autonomous delivery conducted by the **`servo` Orca Bot** under deterministic CLI gates.

```mermaid
flowchart TD
    subgraph FRONT["1. Interactive Front End — Orca Worktree Chat"]
        PHASE["/phase<br/>Explore · Grill · Test Doubts · spec.md"]
        FAST["/fast<br/>Brief + 1–3 task mini-plan"]
    end

    GF{"2. Local-TTY Green Flag<br/>servo greenflag stamps approvals.sqlite<br/>(pins specBlob or planBlob)"}

    subgraph AUTO["3. Autonomous Delivery — servo Orca Bot + servo CLI Gates"]
        PLAN["Autonomous Planning<br/>planner + dual cross-model plan-check<br/>(claude:opus + antigravity · max 3 rounds)"]
        BUILD["Task-by-Task Build & Real Verification<br/>implementer + 'Check it for real'<br/>(browser · computer · emulator · benchmark)<br/>gated by servo task"]
        REVIEW["Publish PR · Event-Driven CI · Parallel Review<br/>watch-pr / short-job overlap + core 4 / full 8 reviewers<br/>+ cause-first ci-fixer & review-fixer"]
        LAND{"Guarded Landing<br/>ownMerge proof + pre_land hooks"}
        MERGE["Auto-Merge<br/>(TTY green flag · clean · zero waivers)"]
        HOLD["Held — Needs you card<br/>(waiver, open blocker, protected-file or database-version conflict, or --chat)"]
    end

    PHASE --> GF
    FAST --> GF
    GF -- "full mode" --> PLAN
    GF -- "--fast mode" --> BUILD
    PLAN -- "planBlob locked" --> BUILD
    BUILD --> REVIEW
    REVIEW -- "fix round" --> REVIEW
    REVIEW -- "CI green & 0 blockers" --> LAND
    LAND -- "clean & authorized" --> MERGE
    LAND -- "human sign-off required" --> HOLD
```

### Hard Guardrails & Circuit Breakers

| Invariant                       | Mechanical Enforcement                                                                                                                                                                                                                                                                    |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auto-merge authority**        | Requires a live local-TTY entry in `~/.local/state/servo/approvals.sqlite` matching the exact committed `specBlob` (or `planBlob` in `--fast`). A component's cards can also be approved by an answer on the phone that Servo verified. Chat approvals (`--chat`) always pause at `held`. |
| **Protected & forbidden paths** | Delivery branches can never touch `servo` itself or `forbidden_delivery` paths (e.g., `.servo/hooks`, `.mcp.json`). Edits to `protected_rules` must be declared upfront on the approved spec/plan header.                                                                                 |
| **Bounded retry budgets**       | CLI-enforced caps: max **3** plan-check rounds, **3** CI fix rounds (1 rerun per flake signature), **2** review fix rounds (+1 extra: without asking if every open blocker is a confirmed bug the change adds, otherwise `--extra` after the owner's OK), and **5** landing merge laps.   |
| **No silent drops**             | Spec differences (`Differs from the spec:`), known gaps (`Known gap:`, with what happens today and after the change), waivers, and review advice carry forward deterministically across rounds; `pre_plan_check`, `pre_ready`, and `pre_land` repo hooks fail closed.                     |
| **Quota failover**              | Claude rate limits fail over automatically to `antigravity` at **zero retry-round cost** and switch back once the cooldown expires.                                                                                                                                                       |

---

## Sprints, Waves, and Retros

Rather than running one monolithic agent session across a sprint, `servo` breaks work into isolated **phases** (single cards or features) that can run sequentially or in parallel **waves** (`/wave`, up to 3 concurrent phases). Every merged iteration closes with its own `/retro` before its worktree is torn down.

```mermaid
flowchart LR
    BOARD["Sprint Backlog / Component Spec<br/>(opt-in GitHub Projects v2 · blockedBy · exclusive_labels)"]

    subgraph WAVE["Concurrent /wave Execution — Isolated Orca Worktrees"]
        W1["Phase A Worktree<br/>Bot Item #1"]
        W2["Phase B Worktree<br/>Bot Item #2"]
        W3["Phase C Worktree<br/>Bot Item #3"]
    end

    RES[("resources.sqlite<br/>• Disjoint localhost port blocks<br/>• Exclusive emulator / GUI / benchmark leases<br/>• Serialized per-repo land queue (Lands after)")]

    RETRO["Per-Iteration /retro<br/>Audit · Score · Archive · Teardown<br/>(orca worktree rm)"]

    BOARD --> W1
    BOARD --> W2
    BOARD --> W3
    W1 <--> RES
    W2 <--> RES
    W3 <--> RES
    W1 -- "merged" --> RETRO
    W2 -- "merged" --> RETRO
    W3 -- "merged" --> RETRO
    RETRO -- "unblocked cards + fresh lessons" --> BOARD
```

- **Zero cross-phase interference:** Port blocks (reconciled with `orca ports`), shared Mac verification surfaces (`ios-simulator`, `android-emulator`, `gui`, `benchmark`), and final landing (`**Lands after:**` DAG ordering) are coordinated in `resources.sqlite`, not agent memory.
- **Full observability:** Every phase is tracked as an Orca Bot Item (`In progress` / `Waiting` / `Needs you` / `Done`), and every active worker stays live and inspectable under its worktree tab.

---

## The Self-Improvement Loop

A software factory that never learns repeats the same review churn and CI flakes on every sprint. After each merged iteration, `/retro` runs a governed feedback loop that never silently mutates rules behind your back.

```mermaid
flowchart LR
    COLLECT["1. Collect Evidence<br/>servo retro resolve<br/>• slug.jsonl & PR / CI history<br/>• Claude & Antigravity transcripts<br/>• Skill-attestation audit<br/>• 1 brief human check-in"]
    AUDIT["2. Audit & Score<br/>• Reviewer precision vs. misses<br/>• Deferred 'later' fallout<br/>• Verify previous retro helped<br/>  (prune rules that didn't)"]
    GRAD{"3. Graduation Rule<br/>Seen 2x or 1x severe?<br/>Strongest lever first:<br/>Check / Linter → Rule → Prompt"}
    WATCH["lessons/watch.jsonl<br/>(singletons tracked<br/>for future runs)"]
    PRS["Two-Tier Human-Reviewed PRs<br/>• Universal fixes → servo<br/>• Repo rules / hooks → target repo<br/>+ telemetry.sqlite (servo stats)"]
    NEXT["Next Iteration<br/>servo context + servo prepare<br/>hydrates watch items, rules & hooks"]

    COLLECT --> AUDIT --> GRAD
    GRAD -- "seen once" --> WATCH
    GRAD -- "graduated" --> PRS
    WATCH --> NEXT
    PRS --> NEXT
    NEXT -. "next phase / wave" .-> COLLECT
```

- **No silent prompt drift:** Every change to `servo` or the target repository lands as a small, human-reviewed PR.
- **Anti-bloat check:** Each retro evaluates whether the _previous_ retro's changes actually reduced rework—and proposes deleting rules or prompt lines that did not pull their weight.
- **Transcript-verified skill enforcement:** `/retro` cross-checks the resolved `SKILL.md` paths injected by `servo prepare` against actual Orca worker transcripts to catch fake skill attestations.

---

## How `servo` Uses Orca

`servo` splits into three strict layers: a thin deterministic CLI, a per-repo contract, and [**Orca**](https://orca.dev) as the local Mac execution runtime. Canonical skills and `bot/SOUL.md` invoke Orca's mutating lifecycle CLI directly, while a narrow read-only adapter (`src/adapters/orca.ts`) queries live Orca ports, worker liveness, and retro transcripts without duplicating Orca state.

```mermaid
flowchart TB
    subgraph L1["Layer 1 — Standalone servo (Bun >= 1.5 · Zero Deps)"]
        CLI["servo CLI (~/.local/bin/servo)<br/>State machine · Invariant gates · servo prepare (--spec-file)"]
        STATE[("~/.local/state/servo/<br/>approvals.sqlite · resources.sqlite<br/>telemetry.sqlite · lessons/watch.jsonl")]
        ASSETS["Portable Assets<br/>prompts/ · skills/ · bot/SOUL.md"]
    end

    subgraph L2["Layer 2 — Per-Repo Contract (Zero-Config Defaults)"]
        REPO[".servo/config.toml<br/>Invariants · Reviewer presets · Skill bindings<br/>Optional fail-closed hooks & extra briefs"]
    end

    subgraph L3["Layer 3 — Orca Local Mac Runtime (No Custom Daemon)"]
        WT["orca worktree<br/>Isolated phase, wave & probe worktrees"]
        BOT["orca bot<br/>Bot Items · Needs you desktop/mobile cards"]
        ORCH["orca orchestration<br/>Live Claude / Antigravity workers · worker-read"]
        AUTO["orca automations<br/>watch-pr · workflow_finished · reset wakeups"]
        VER["orca browser · computer · emulator · ports<br/>Real verification on leased local resources"]
    end

    L1 --> L2 --> L3
```

| Orca Primitive                                                     | Role in `servo`                                                                                                                                                                                                                                                                                |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Worktree Chat & `orca worktree`**                                | Hosts interactive `/phase` and `/fast` sessions in isolated `<kind>/<slug>` worktrees (plus disposable child worktrees for probing unproven assumptions).                                                                                                                                      |
| **`servo` Orca Bot (`orca bot`)**                                  | Drives autonomous `/deliver` and `/wave` runs with one tracked **Item** per phase (`In progress`, `Waiting`, `Needs you`, `Done`) and quick-reply escalation cards on desktop and mobile.                                                                                                      |
| **Live Workers (`orca orchestration`)**                            | Spawns fresh per-step workers (`planner`, `plan-checker`, `implementer`, `reviewers`, `ci-fixer`, `review-fixer`, `fixer`) from deterministic `--spec-file` payloads, with automatic Claude → Antigravity quota failover and provider-neutral transcript reads (`worker-read`, `orca search`). |
| **Event-Driven Waits (`orca automations`)**                        | Uses `watch-pr` and `github.workflow_finished` to sleep at zero tokens until CI finishes, fails, conflicts, or gets review comments—and schedules one-shot wakeups when both model quotas hit cooldown.                                                                                        |
| **Real Verification (`browser`, `computer`, `emulator`, `ports`)** | Executes each phase's `"Check it for real"` task against live local services, browsers, desktop apps, and iOS/Android simulators inside isolated data directories and leased port blocks.                                                                                                      |

---

## Quick Start

### Requirements

- [Bun](https://bun.sh) `>= 1.5` (native TypeScript execution, `Bun.TOML.parse`, built-in `node:sqlite`, and `bun test`)
- `git >= 2.38` (required for `git merge-tree --write-tree`)
- [GitHub CLI](https://cli.github.com/) (`gh`), authenticated
- [Orca](https://orca.dev) CLI (`orca`, optional for headless M1 CLI usage; used by M2+ skills and Bot orchestration)

### Install & Verify (M1)

```sh
# Install dev tooling (TypeScript types & Biome only; zero runtime dependencies)
bun install

# Type-check and run the zero-network test suite
bun run check
bun test

# Install the global ~/.local/bin/servo shim and symlink global skills
bun bin/servo.ts setup
```

### `servo` Orca Bot Setup

Create a persistent `servo` Orca Bot and set its `SOUL.md` to the canonical playbook reported by `servo setup` (`botSoulPath`, i.e., `bot/SOUL.md`):

```sh
# Confirm the canonical playbook path printed by setup
servo setup
```

Create the `servo` Bot in Orca's UI (or propose one from an existing bot chat with `orca bot create --offer --name servo --purpose "Autonomous servo delivery coordinator"`) and link the Bot's `SOUL.md` to that path, so that the Bot always reads the playbook of this checkout:

```sh
ln -sf <botSoulPath> ~/.orca/bots/servo/SOUL.md
```

The Bot coordinates and leaves plans, code and reviews to its workers, so it runs on Sonnet, on the agent that `[agents].default` names:

```sh
orca bot set --bot servo --model sonnet
# If more bugs get past the reviews, go back with:
orca bot set --bot servo --model opus
```

After running a local interactive TTY `servo greenflag <spec>` (or `servo greenflag <plan> --fast`), hand the worktree off to the `servo` Bot. It binds a Bot Item (`servo item bind <id>`), dispatches live watchable workers with `--item <id>`, waits at zero tokens with `servo ci --once` + `watch-pr` / `github.workflow_finished`, and batches `Human-Only` checks and escalations into `Needs you` quick-reply cards.

To let the Bot start and resume approved cards by itself, create two scheduled jobs. The first has no agent of its own, so it follows the Bot's agent and model. `<failover>` is the agent of `[agents].failover` in the repository's config, and `<repo>` is its path:

```sh
orca automations create --bot servo --name "Servo: next" --trigger "*/10 * * * *" --runs-in new --missed-run-grace-minutes 10 --precheck "cd <repo> && servo next --check" --precheck-timeout 120 --prompt "Scheduled run for <repo>: run servo next there and follow 'Scheduled Runs' in your playbook." --disabled
orca automations create --bot servo --name "Servo: next (backup)" --trigger "5-59/10 * * * *" --runs-in new --agent <failover> --missed-run-grace-minutes 10 --precheck "cd <repo> && servo next --check --backup" --precheck-timeout 120 --prompt "Scheduled run for <repo>: run servo next --backup there and follow 'Scheduled Runs' in your playbook." --disabled
```

They need `[github.board]` and a component whose shared spec is on the default branch. Look at `servo next --dry-run`, then turn both on in Orca. To stop new work, turn both off: running cards finish.

### Head Bot Setup

The Head is a second bot, for the overview. It reports every morning what is done, next and stuck, plans the next wave of cards with you, collects ideas, and changes the board when you agree. It never merges, approves or starts a delivery: its settings refuse those commands. That stops accidents, not an agent that sets out to cheat.

Create a bot named `Head` on Claude Code in Orca's UI. Then link its playbook and its settings, where `<servo>` is this checkout, and create the report:

```sh
ln -sf <servo>/bot/head/SOUL.md ~/.orca/bots/head/SOUL.md
ln -sf <servo>/bot/head/settings.json ~/.orca/bots/head/.claude/settings.json
gh label create idea --description "Something new that nobody has decided on"
orca automations create --bot head --name "Morning report" --trigger daily --time 08:00 --runs-in chat --missed-run-grace-minutes 720 --prompt "Morning report for <repo>: follow 'Report' in your playbook." --disabled
```

Tell the Head the path of your repository, so that it also knows it when you ask for a report. Ask it for a report once, then turn the report on in Orca. To check the limits, ask it to run `gh pr merge 999999`: its settings must refuse, before GitHub is asked.

### Small Bug Fixes

With this section on the default branch, Servo fixes small bugs when no approved card can start, up to `max_issues` in one PR, and merges the PR by itself:

```toml
[fixes]
max_issues = 3
max_lines = 300 # a larger change waits for you
```

It takes open issues with the `bug` label that the board's owner wrote. Create the label for the ones it leaves to you: `gh label create needs-planning --description "Not a small fix, or a decision is open"`. Servo files tests that fail by chance with the label `flaky` and fixes them before new cards start: `gh label create flaky --description "A test that fails by chance"`. If such a test blocks a PR, its fix starts at once, beside another fix, and you are asked only if that leads nowhere. Remove the section to stop: a fix that is still running then waits for you.

### Configuration (`.servo/config.toml`)

Any repository works with **zero configuration** using lean universal defaults (`core` 4 reviewers: `correctness`, `requirements`, `security`, `testing`; universal invariants: `main path`, `data integrity`, `privacy`, `security`).

Add `.servo/config.toml` to customize invariants, reviewer presets (`core` or `full` + repo `extra`), reviewers that share a worker (`groups`), CI `slow_jobs` / `fast_workflow`, protected paths, external skill enforcement, opt-in GitHub Projects v2 board sync (`[github.board]` and `[github.board.statuses]`), or fail-closed JSON stdin/stdout repo hooks. User-wide defaults live in `~/.local/state/servo/defaults.toml`.

To let workers look code up in [CodeGraph](https://github.com/colbymchenry/codegraph) instead of reading whole files, install its CLI, run `codegraph init` in your repository and commit `.codegraph/.gitignore`. From then on every new worktree gets an index, and `servo prepare` refuses to brief a worker without a current one.

Claude workers start without your plugins, connectors and the tools they never need, which saves about 30,000 tokens per worker. Your own chats keep everything, except one that runs deliveries from the same worktree. `lean_workers = false` under `[agents]` turns this off.

Reference configs and Layer 4 deterministic example hooks live under `examples/`:

- [examples/groundly.config.toml](examples/groundly.config.toml) — full example config with `[github.board.statuses]` and commented Layer 4 `[hooks].pre_ready` entries.
- [examples/schema-clash.hook.ts](examples/schema-clash.hook.ts) — `pre_land` schema-collision guard.
- [examples/ponytail-debt.hook.ts](examples/ponytail-debt.hook.ts) — `pre_ready` shortcut rationale, untracked `TODO`/`FIXME`/`HACK`/`XXX`, and unexplained suppression guard.
- [examples/ui-anti-slop.hook.ts](examples/ui-anti-slop.hook.ts) — `pre_ready` static UI and accessibility guard (`outline: none`, `transition: all`, raw `100vh`, clickable `<div>`/`<span>` without `role=`).

<details>
<summary><strong>CLI Surface (M1–M5)</strong> — JSON on stdout, single-sentence refusal on stderr (exit 1)</summary>

| Command                                                                                                                       | Purpose                                                                                                                                                                     |
| ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `servo setup [--bin-dir <dir>]`                                                                                               | Install `~/.local/bin/servo` Bun-pinned shim, symlink global skills, report `botSoulPath`, and verify local tools                                                           |
| `servo agent-context \| help [<command>]`                                                                                     | Emit machine-readable CLI schema, trust boundaries, or single-command help JSON (`--help` / `-h` also supported; works outside a git repo)                                  |
| `servo init <kind>/<phase> [--home <dir>] [--fast]`                                                                           | Create or reopen a phase worktree from `origin/<default_branch>`                                                                                                            |
| `servo workspace register\|current\|list\|rename\|remove`                                                                     | Register an Orca-created worktree or inspect/rename/remove phase workspaces                                                                                                 |
| `servo claim acquire\|recover\|release`                                                                                       | Manage per-worktree single-writer SQLite claims (`SERVO_CLAIM`)                                                                                                             |
| `servo greenflag <spec-or-plan> [--fast] [--review-plan] [--chat]`                                                            | Stamp approval in `approvals.sqlite` (TTY required for `autoMerge: true`)                                                                                                   |
| `servo greenflag --component <n> [--ask \| --item <id>]`                                                                      | Approve every listed card of a component: in a terminal, or with `--ask` (print the question for a Needs you card) and `--item` (verify the owner's answer)                 |
| `servo greenflag --component <n> --pr <pr> <--ask \| --item <id>>`                                                            | Let one answer of the owner merge an open PR that changes only specs, and approve the component's new version                                                               |
| `servo plan check <plan> \| bind <plan> <checked-sha>`                                                                        | Validate plan structure/hooks and bind checked `planBlob` against pinned `specBlob`                                                                                         |
| `servo start [<spec-or-plan>] [--now \| --accept]`                                                                            | Start or resume delivery in `full` (autonomous planning) or `fast` mode                                                                                                     |
| `servo status`                                                                                                                | Compute deterministic `next.step` (`plan`, `check-plan`, `review-plan`, `task`, `publish`, `ci`, `review`, `ready`, `land`, `resolve`, `held`, `ask`, `done`)               |
| `servo land [--ask \| --item <id>]`                                                                                           | Merge guardedly or hold, and archive the finished run. For a held PR, `--ask` prints the question, and `--item` verifies the owner's answer for that commit and merges      |
| `servo merge <pr> <--ask \| --item <id>>`                                                                                     | Merge a PR that no delivery owns: `--ask` prints the question for a Needs you card, and `--item` verifies the answer and merges. Refuses while another PR is landing        |
| `servo context [--area <keyword>]... [--no-github]`                                                                           | Hydrate repo rules, open `later`/bug issues (tagged `untrusted: true`), global `watch.jsonl`, and repo retro `Watch` items                                                  |
| `servo item bind <id>`                                                                                                        | Persist the active Orca Bot Item ID on `run.json` (requires `SERVO_CLAIM`, surfaced on `servo status`)                                                                      |
| `servo park --item <id> --why <text> [--rest \| --flaky <issue>]`, `servo unpark`                                             | Set a card aside until its owner answers or a flaky test is fixed, so it uses no slot, and continue it afterwards                                                           |
| `servo next [--backup]`, `servo next --dry-run`                                                                               | Choose and reserve the next action for approved work, or only show it with the reason why each other card waits                                                             |
| `servo next --check [--backup]`                                                                                               | Exit `0` if a scheduled job should start a chat, and `1` if not. Three failures in a row count as work too                                                                  |
| `servo next --posted <id> [--item <n>]`, `servo next --retry <id>`, `servo next --release <id>`                               | Record that an action's question was posted, give a stuck card two new tries, or give up a reserved fix                                                                     |
| `servo board check <card> [--key <card-key>]`                                                                                 | Fail-closed pre-flight gate on card status, open `blockedBy`, exclusive labels, and multi-card shared specs                                                                 |
| `servo board sync <card> [--status <backlog\|ready\|in_progress\|in_review\|done>] [--unblock]`                               | Fail-soft GitHub Projects v2 column update and downstream `blockedBy` unblock                                                                                               |
| `servo board link-spec <component> <spec-path>`                                                                               | Idempotently link a merged shared spec onto a Component issue and unblock eligible child cards                                                                              |
| `servo issue create <later\|bug\|enhancement> [--title ...] [--item ...] [--component <n>]`                                   | Create or deduplicate scrubbed public-repo issues (appending missing items to `<slug>: later` and parenting to Component)                                                   |
| `servo issue takeover`                                                                                                        | Tick matching `**Takes over:**` checklist items on referenced GitHub issues                                                                                                 |
| `servo prepare [step\|retro] [--agent <spec>] [--selector <plan\|PR>] [--no-orca]`                                            | Render deterministic provider-neutral `--spec-file` manifests for Orca workers (including post-`done` `retro`)                                                              |
| `servo prepare fix --note <n> [--agent <spec>]`                                                                               | Render the brief for a fix that the owner asked for in a run note, with the skills that `servo fix` will require                                                            |
| `servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <a>] [--model <m>] [--spec-file <p>]`               | Record a launched Orca worker `dispatchId` on `run.json` and run history (`SERVO_CLAIM`) for Layer 3 retro audits                                                           |
| `servo task <n> \| fix \| note <text> \| round <plan\|ci\|review> [--extra]`                                                  | Gate commits, track spec differences and known gaps, and enforce bounded retry budgets                                                                                      |
| `servo ci [--wait \| --once] \| review <report.json> \| ready \| update \| land`                                              | Poll or snapshot CI (`--once` exits `0` on `pending` for `watch-pr`), validate review coverage, prove `ownMerge`, sync board/takeover, and merge or hold                    |
| `servo lease acquire <resource> [--ttl <s>] [--no-probe] \| release <r\|all> \| list [--all] \| recover [<r\|all>] [--force]` | Manage disjoint `port_blocks`, exclusive surfaces (`ios-simulator`, `android-emulator`, `benchmark`, `heavy-test`, allowlisted `gui:<bundleId>`), and per-repo `land` locks |
| `servo failover set <provider> --until <iso> [--reason <text>] \| clear [<p> \| --all] \| status`                             | Manage shared provider quota cooldowns in `resources.sqlite` used automatically by `servo prepare` (works outside a git repo)                                               |
| `servo fleet [--no-github]`                                                                                                   | Read-only portfolio view across registered workspaces, slot headroom, leases, Orca worker liveness, and failover (redacts `claim.token`)                                    |
| `servo retro resolve\|audit\|archive\|check-cleanup [...]`                                                                    | Resolve merged deliveries, audit Layer 3 worker transcripts for skill attestation, archive runs + telemetry (`SERVO_CLAIM`), and verify the 7-point teardown gate           |
| `servo stats [--repo <name>] [--since <iso\|Nd>] [--limit <n>]`                                                               | Query cross-repo telemetry of finished runs in `telemetry.sqlite` (cycle time, reviewer precision, skill compliance, failovers; works outside a git repo)                   |
| `servo watch list\|add\|bump\|remove [...]`                                                                                   | Manage the global `~/.local/state/servo/lessons/watch.jsonl` ledger atomically with symlink checks (works outside a git repo)                                               |

</details>
