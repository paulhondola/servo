<div align="center">
  <img src="assets/servo-icon.svg" alt="servo logo" width="120" height="120" />
  <h1>servo</h1>
  <p><strong>A standalone, Orca-native autonomous software factory.</strong></p>
  <p>Human-directed planning upfront. Deterministic Bun guardrails and Orca-supervised autonomous delivery downstream.</p>

  <p>
    <img src="https://img.shields.io/badge/status-M1%E2%80%93M5%20implemented-2ea043?style=flat-square" alt="Status: M1–M5 implemented" />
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

> [!NOTE]
> **Early Preview:** **Milestones 1–5** (the zero-dependency deterministic core CLI, `.servo/config.toml`, Spec-level Green Flag, `--fast` mode, canonical prompts & 4-layer skill enforcement, `servo prepare`, the `servo` Orca Bot, `watch-pr`, opt-in GitHub Projects v2 board sync, scrubbed `later` issues, 3-tier parallel delivery, `resources.sqlite` port/surface/`land` leases, shared provider failover, `servo fleet`, `agent-context`, `skills/servo-cli/SKILL.md`, two-tier `/servo-retro`, Layer 3 transcript skill-attestation audit, `telemetry.sqlite` + `servo stats`, and the global `lessons/watch.jsonl` ledger + `servo watch`) are implemented and usable today—see [docs/spec.md](docs/spec.md) for the full architecture specification.

---

## Why `servo`?

- **Human taste upfront, machine discipline downstream:** Interactive planning (`/phase`) explores, grills open decisions, tests unproven doubts in disposable worktrees, and produces a committed `spec.md`. One local-TTY **Green Flag** hands execution off to an autonomous pipeline.
- **Deterministic gatekeeper, not prompt hope:** An LLM conducts judgment calls; a thin, zero-dependency Bun CLI mechanically enforces commit linearity, immutable `specBlob` / `planBlob`, protected paths, waiver carry-forward, `ownMerge` byte-for-byte proofs, retry caps, and guarded auto-merge.
- **Orca-native, zero custom daemon:** `servo` never rebuilds terminal orchestration, webhook servers, or token-burning polling loops. Orca supervises every live worker, sleeps at zero tokens with `watch-pr`, and surfaces decisions as desktop/mobile `Needs you` cards.
- **Closed-loop self-improvement:** Just like a servo actuator correcting against feedback, every development iteration closes with a two-tier `/retro` that audits real transcripts and feeds lessons, hooks, and rules straight into the next iteration.

---

## How an Iteration Works

Every feature or fix moves through a strict trust boundary: interactive design in an Orca **Worktree Chat**, one tamper-proof **Local-TTY Green Flag**, and autonomous delivery conducted by the **`servo` Orca Bot** under deterministic CLI gates.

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
        HOLD["Held — Needs you card<br/>(waiver, conflict, post-review fix, or --chat)"]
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

| Invariant                       | Mechanical Enforcement                                                                                                                                                                                    |
| ------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Auto-merge authority**        | Requires a live local-TTY entry in `~/.local/state/servo/approvals.sqlite` matching the exact committed `specBlob` (or `planBlob` in `--fast`). Chat/mobile approvals (`--chat`) always pause at `held`.  |
| **Protected & forbidden paths** | Delivery branches can never touch `servo` itself or `forbidden_delivery` paths (e.g., `.servo/hooks`, `.mcp.json`). Edits to `protected_rules` must be declared upfront on the approved spec/plan header. |
| **Bounded retry budgets**       | CLI-enforced caps: max **3** plan-check rounds, **3** CI fix rounds (1 rerun per flake signature), **2** review fix rounds (+1 `--extra` for invariant-breaking defects), and **5** landing merge laps.   |
| **No silent drops**             | Spec differences (`Differs from the spec:`), waivers, and review advice carry forward deterministically across rounds; `pre_plan_check`, `pre_ready`, and `pre_land` repo hooks fail closed.              |
| **Quota failover**              | Claude rate limits fail over automatically to `antigravity` at **zero retry-round cost** and switch back once the cooldown expires.                                                                       |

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

| Orca Primitive                                                     | Role in `servo`                                                                                                                                                                                                                                                                             |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Worktree Chat & `orca worktree`**                                | Hosts interactive `/phase` and `/fast` sessions in isolated `<kind>/<slug>` worktrees (plus disposable child worktrees for probing unproven assumptions).                                                                                                                                   |
| **`servo` Orca Bot (`orca bot`)**                                  | Drives autonomous `/deliver` and `/wave` runs with one tracked **Item** per phase (`In progress`, `Waiting`, `Needs you`, `Done`) and quick-reply escalation cards on desktop and mobile.                                                                                                   |
| **Live Workers (`orca orchestration`)**                            | Spawns fresh per-step workers (`planner`, `plan-checker`, `implementer`, `reviewers`, `ci-fixer`, `review-fixer`) from deterministic `--spec-file` payloads, supporting automatic Claude → Antigravity quota failover and provider-neutral transcript reads (`worker-read`, `orca search`). |
| **Event-Driven Waits (`orca automations`)**                        | Uses `watch-pr` and `github.workflow_finished` to sleep at zero tokens until CI finishes, fails, conflicts, or gets review comments—and schedules one-shot wakeups when both model quotas hit cooldown.                                                                                     |
| **Real Verification (`browser`, `computer`, `emulator`, `ports`)** | Executes each phase's `"Check it for real"` task against live local services, browsers, desktop apps, and iOS/Android simulators inside isolated data directories and leased port blocks.                                                                                                   |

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

Create a persistent `servo` Orca Bot pointing at the canonical playbook reported in `servo setup` (`botSoulPath`, i.e., `bot/SOUL.md`):

```sh
# Confirm the canonical playbook path printed by setup
servo setup

# Propose/create the servo Bot in Orca (follow `orca skills get orca-cli` for exact flags)
orca bot create --offer --name servo --soul-file "$(pwd)/bot/SOUL.md"
```

After running a local interactive TTY `servo greenflag <spec>` (or `servo greenflag <plan> --fast`), hand the worktree off to the `servo` Bot. It binds a Bot Item (`servo item bind <id>`), dispatches live watchable workers with `--item <id>`, waits at zero tokens with `servo ci --once` + `watch-pr` / `github.workflow_finished`, and batches `Human-Only` checks and escalations into `Needs you` quick-reply cards.

### Configuration (`.servo/config.toml`)

Any repository works with **zero configuration** using lean universal defaults (`core` 4 reviewers: `correctness`, `requirements`, `security`, `testing`; universal invariants: `main path`, `data integrity`, `privacy`, `security`).

Add `.servo/config.toml` to customize invariants, reviewer presets (`core` or `full` + repo `extra`), CI `slow_jobs` / `fast_workflow`, protected paths, external skill enforcement, opt-in GitHub Projects v2 board sync (`[github.board]` and `[github.board.statuses]`), or fail-closed JSON stdin/stdout repo hooks. User-wide defaults live in `~/.local/state/servo/defaults.toml`.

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
| `servo greenflag <spec-or-plan> [--fast] [--review-plan] [--chat]`                                                            | Stamp tamper-proof approval in `approvals.sqlite` (TTY required for `autoMerge: true`)                                                                                      |
| `servo plan check <plan> \| bind <plan> <checked-sha>`                                                                        | Validate plan structure/hooks and bind checked `planBlob` against pinned `specBlob`                                                                                         |
| `servo start [<spec-or-plan>] [--accept]`                                                                                     | Start or resume delivery in `full` (autonomous planning) or `fast` mode                                                                                                     |
| `servo status`                                                                                                                | Compute deterministic `next.step` (`plan`, `check-plan`, `review-plan`, `task`, `publish`, `ci`, `review`, `ready`, `land`, `resolve`, `held`, `ask`, `done`)               |
| `servo context [--area <keyword>]... [--no-github]`                                                                           | Hydrate repo rules, open `later`/bug issues (tagged `untrusted: true`), global `watch.jsonl`, and repo retro `Watch` items                                                  |
| `servo item bind <id>`                                                                                                        | Persist the active Orca Bot Item ID on `run.json` (requires `SERVO_CLAIM`, surfaced on `servo status`)                                                                      |
| `servo board check <card> [--key <card-key>]`                                                                                 | Fail-closed pre-flight gate on card status, open `blockedBy`, exclusive labels, and multi-card shared specs                                                                 |
| `servo board sync <card> [--status <backlog\|ready\|in_progress\|in_review\|done>] [--unblock]`                               | Fail-soft GitHub Projects v2 column update and downstream `blockedBy` unblock                                                                                               |
| `servo board link-spec <component> <spec-path>`                                                                               | Idempotently link a merged shared spec onto a Component issue and unblock eligible child cards                                                                              |
| `servo issue create <later\|bug\|enhancement> [--title ...] [--item ...] [--component <n>]`                                   | Create or deduplicate scrubbed public-repo issues (appending missing items to `<slug>: later` and parenting to Component)                                                   |
| `servo issue takeover`                                                                                                        | Tick matching `**Takes over:**` checklist items on referenced GitHub issues                                                                                                 |
| `servo prepare [step\|retro] [--agent <spec>] [--selector <plan\|PR>] [--no-orca]`                                            | Render deterministic provider-neutral `--spec-file` manifests for Orca workers (including post-`done` `retro`)                                                              |
| `servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <a>] [--model <m>] [--spec-file <p>]`               | Record a launched Orca worker `dispatchId` on `run.json` and run history (`SERVO_CLAIM`) for Layer 3 retro audits                                                           |
| `servo task <n> \| fix \| note <text> \| round <plan\|ci\|review> [--extra]`                                                  | Gate commits, track spec differences, and enforce bounded retry budgets                                                                                                     |
| `servo ci [--wait \| --once] \| review <report.json> \| ready \| update \| land`                                              | Poll or snapshot CI (`--once` exits `0` on `pending` for `watch-pr`), validate review coverage, prove `ownMerge`, sync board/takeover, and merge or hold                    |
| `servo lease acquire <resource> [--ttl <s>] [--no-probe] \| release <r\|all> \| list [--all] \| recover [<r\|all>] [--force]` | Manage disjoint `port_blocks`, exclusive surfaces (`ios-simulator`, `android-emulator`, `benchmark`, `heavy-test`, allowlisted `gui:<bundleId>`), and per-repo `land` locks |
| `servo failover set <provider> --until <iso> [--reason <text>] \| clear [<p> \| --all] \| status`                             | Manage shared provider quota cooldowns in `resources.sqlite` used automatically by `servo prepare` (works outside a git repo)                                               |
| `servo fleet [--no-github]`                                                                                                   | Read-only portfolio view across registered workspaces, slot headroom, leases, Orca worker liveness, and failover (redacts `claim.token`)                                    |
| `servo retro resolve\|audit\|archive\|check-cleanup [...]`                                                                    | Resolve merged deliveries, audit Layer 3 worker transcripts for skill attestation, archive reports + telemetry (`SERVO_CLAIM`), and verify the 7-point teardown gate        |
| `servo stats [--repo <name>] [--since <iso\|Nd>] [--limit <n>]`                                                               | Query cross-repo telemetry in `telemetry.sqlite` (cycle time, reviewer precision, skill compliance, failovers; works outside a git repo)                                    |
| `servo watch list\|add\|bump\|remove [...]`                                                                                   | Manage the global `~/.local/state/servo/lessons/watch.jsonl` ledger atomically with symlink checks (works outside a git repo)                                               |

</details>

---

## Roadmap

Full design details live in [docs/spec.md](docs/spec.md).

| Milestone | Scope                                                                                                                                                                                                                                                                                             | Status          |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------- |
| **M1**    | Generalized Core CLI on Bun, `.servo/config.toml`, Spec-level Green Flag, `--fast`, `servo setup` ([plan](docs/plans/2026-12-28-milestone-1-core-cli.md))                                                                                                                                         | **Implemented** |
| **M2**    | Canonical `prompts/`, `src/core/skills.ts` (4-layer skill enforcement), `servo prepare`, global Orca skills ([design](docs/specs/2026-12-28-milestone-2-design.md) · [plan](docs/plans/2026-12-28-milestone-2-prompts-skills-prepare.md))                                                         | **Implemented** |
| **M3**    | `servo` Orca Bot (`bot/SOUL.md`), `watch-pr`, opt-in GitHub Projects v2 board & scrubbed `later` issues                                                                                                                                                                                           | **Implemented** |
| **M4**    | 3-tier parallel delivery (Project Head + per-phase Bot chats), `resources.sqlite` leases, Claude → Antigravity failover, `servo fleet` & `agent-context` ([design](docs/specs/2026-12-30-milestone-4-design.md) · [plan](docs/plans/2026-12-30-milestone-4-parallel-delivery-leases-failover.md)) | **Implemented** |
| **M5**    | Two-tier `/servo-retro`, `telemetry.sqlite` + `servo stats`, global `lessons/watch.jsonl` + `servo watch`, Layer 3 transcript skill-attestation audit ([design](docs/specs/2026-12-30-milestone-5-design.md))                                                                                     | **Implemented** |
