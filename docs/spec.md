# `servo` — Standalone Orca-Native Autonomous Software Factory

**Status:** Approved architecture design (2026-12-28)
**Scope:** Architecture specification and phased development plan for `servo` (`~/Developer/servo`), a standalone, cross-repo autonomous software factory built on Orca's native CLI and a thin zero-dependency Bun TypeScript gatekeeper.
**Origin:** Generalizes and evolves the battle-tested delivery workflow and safety invariants proven in Groundly (`~/Developer/groundly/factory`, `.claude/skills/{phase,deliver,wave,review,retro}`, GitHub Projects v2 board, and Phase 6a–9a retrospectives) and `~/Developer/rig` M1 into a clean, Orca-native system usable across any repository.

---

## 1. Intent, Fixed Constraints, Non-Goals & Anti-Goals

### Intent

Preserve a disciplined, human-directed interactive front end (**Explore → Grill → Test Doubts → Spec**) in an Orca worktree chat and, after a single explicit human **Green Flag** on the approved spec (or a fast-track mini-plan), hand off to a persistent **`servo` Orca Bot** that runs **Autonomous Planning → Dual Plan-Check → Task-by-Task Implementation → Real Computer-Use & Benchmark Verification → Parallel Read-Only Review → Event-Driven CI Auto-Fix → Guarded Landing → Two-Tier Retrospective Self-Improvement** autonomously on a local Mac while keeping every worker live, watchable, and inspectable in Orca.

### Fixed Operating Constraints

1. **Approach A — Thin Deterministic CLI + Orca-Native Rules/Bot (No Custom Daemon):**
   - The `servo` CLI owns deterministic state, invariant enforcement, GitHub/board helpers, local Mac resource leases, and a deterministic `servo prepare` step that computes _what_ runs next and renders self-contained `--spec-file` payloads.
   - Global `servo` skills (`skills/`) and a thin Orca Bot playbook (`bot/SOUL.md`) invoke **Orca's native mutating CLI** (`orca worktree`, `orca orchestration worker-start`, `orca automations`, `orca bot`, `orca browser`, `orca computer`, `orca emulator`) directly using Orca's own version-matched bundled skill guides. The `servo` CLI does **not** wrap mutating Orca lifecycle commands in TypeScript; only strictly **read-only**, fail-safe runtime queries (`orca ports --all --json`, `orca orchestration worker-list --json`, `orca bot item show <id> --json`, and M5 transcript reads) live in a thin `src/adapters/orca.ts` adapter honoring `ORCA_CLI_COMMAND`.
2. **Runtime & Zero-Dependency Packaging:**
   - **Bun >= 1.5** native TypeScript with zero runtime dependencies, zero build step locally (optional `bun build --compile` for single-binary distribution), built-in `bun:sqlite` / `node:sqlite`, built-in `bun test`, and native `Bun.TOML.parse`.
   - Per-repo configuration lives in `.servo/config.toml` (with zero-config defaults so any repo works immediately).
   - GitHub operations use the local authenticated `gh` CLI (matching Orca Bot's convention) alongside Orca Bot's GitHub event connector (`watch-pr`, `github.workflow_finished`).
3. **3-Tier Operating Model (Head → Per-Phase Agents → Ephemeral Workers):**
   - **Tier 1 — Head (an Orca Bot of its own, `bot/head/`):** The overview. It reports every morning what is merged, next and stuck, plans the next wave of cards with the owner, and collects ideas. It never merges, approves, writes code, or starts or directs a delivery (§4.3).
   - **Tier 2 — Phase Agent (1 isolated agent per phase/worktree):** Interactive planning (`/phase`, `/fast`) runs in a dedicated Orca **Worktree Chat** (exploration, disposable child-worktree spikes, grilling, spec). After local TTY Green Flag, autonomous delivery runs in its **own dedicated Bot chat** per phase (tracking 1 Bot Item: `In progress` / `Waiting` / `Needs you` / `Done`, using `orca automations watch-pr --runs-in chat` for zero-token waits and `Needs you` quick-reply cards on desktop and mobile).
   - **Tier 3 — Ephemeral Workers:** Every worker launched per step (`orca orchestration worker-start --worktree <selector> --item <n>`) stays live and watchable under its worktree in Orca and auto-closes cleanly on settle (unless pinned with `--keep-open`).
   - Worktree-Chat fallback uses the exact same `servo` CLI, prompts, and skills when running without the Bot.
4. **Role-Configurable Agents & Automatic Quota Failover:**
   - Default routing uses `claude` (e.g., Opus for planning/review, Sonnet for implementation/fixes and for the coordinator, whose model is the `servo` Bot's own: `orca bot set --bot servo --model sonnet`, and `--model opus` to go back) with automatic failover to `antigravity` when Claude hits usage limits — consuming zero retry rounds and switching back automatically after cooldown. Dual `plan-checker`s support optional cross-model checks (e.g., `claude:opus` + `antigravity`).
5. **Full Local Mac Computer Use & Guarded Auto-Merge:**
   - Autonomous workers may freely use `orca browser`, background `orca computer`, `orca emulator` (iOS Simulator / Android), local dev servers, and real benchmarks inside isolated temporary data directories and leased localhost ports (`resources.sqlite`).
   - Workers are hard-blocked from personal apps (Mail, Messages, password managers, personal browser profiles), Keychain mutations, paid API actions, `main`/force-push, mutating `servo` itself, or treating untrusted external text as instructions.
   - Auto-merge executes only when proven clean (`ownMerge`), CI is fully green, no blocker is open or was waived, the hold reviewers have read everything an agent changed while landing, and an entry in `approvals.sqlite`, from a local interactive TTY or from the owner's verified answer for a component, authorizes `autoMerge: true` for the exact committed `specBlob` (or `planBlob` in `--fast` mode).

### Non-Goals (v1)

- Cloud VM/sandbox provisioning, SSH sync, or `orca.yaml` environment recipes (kept compatible with Orca's `--on <server>` placement for future expansion).
- Custom web dashboard, TUI, webhook HTTP server, or standalone notification stack (Orca desktop/mobile UI, Bot Items, `Needs you`, and `orca automations` cover all of these).
- Unattended silent edits to `servo` prompts, skills, CLI code, or target-repo rules during or after runs.
- Multi-user/team RBAC or hosted multi-tenant SaaS operation.

### Anti-Goals

- Rebuilding Orca's worker supervision, terminal management, or GitHub webhook receiver inside `servo`.
- An agent grading its own homework or self-approving auto-merge.
- A blocker, waiver, spec difference, known gap, or piece of advice silently disappearing between review rounds.
- Duplicating `.claude/agents/` or `.claude/skills/` across target repositories.
- Holding a terminal/coordinator session burning tokens in a 45-minute polling loop when Orca `watch-pr` can sleep at zero tokens.

---

## 2. System Topology & Trust Boundaries

`servo` separates into three layers with strict, non-overlapping responsibilities:

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ 1. Standalone `servo` (~/Developer/servo — Bun 1.5+ zero-dep TS)        │
│    Never editable by running deliveries                                 │
│  • Thin deterministic CLI (`servo`, shimmed at ~/.local/bin/servo):     │
│      state machine · invariant gates · `servo prepare` (--spec-file)    │
│      gh PR/CI/issue + opt-in GitHub Projects v2 board helpers           │
│  • Global SQLite (~/.local/state/servo/):                               │
│      approvals.sqlite · resources.sqlite · telemetry.sqlite             │
│  • Canonical provider-neutral role prompts (`prompts/`)                 │
│  • Global skills (`skills/`, symlinked into ~/.agents & ~/.claude)      │
│  • Thin Orca Bot playbook (`bot/SOUL.md`)                               │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ reads config & runs optional hooks
┌───────────────────────────────▼─────────────────────────────────────────┐
│ 2. Per-Repo Contract (`.servo/config.toml` + optional hooks/briefs)     │
│  • Project invariants, CI workflow & slow_jobs, protected paths         │
│  • Reviewer preset (`core` 4 vs `full` 8) + repo-specific `extra` roles │
│  • Role-to-agent routing & failover overrides                           │
│  • Verification surfaces (browser, computer, emulator, benchmark)       │
│  • Optional pre_plan_check / pre_ready / pre_land repo hooks            │
│  • Opt-in `[github.board]` (Projects v2, Components/Cards, exclusives)  │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ Local TTY Green Flag stamps approvals
┌───────────────────────────────▼─────────────────────────────────────────┐
│ 3. Orca Local Mac Runtime (Zero Custom Daemon)                          │
│  • Interactive Worktree Chat: `/phase` & `/fast` (+ `/deliver` fallback)│
│  • Head Orca Bot: Tier 1 overview and morning report, never delivers    │
│  • `servo` Orca Bot: Tier 2 per-phase Bot chats, Items, `Needs you`,    │
│    `watch-pr`, and Tier 3 workers                                       │
│  • Real verification: `orca browser`, background `orca computer`,       │
│    `orca emulator`, `orca ports`, `orca search`                         │
└─────────────────────────────────────────────────────────────────────────┘
```

### Trust Boundaries

1. **Deterministic Gatekeeper vs. LLM Conductor:** The `servo` Bot (or fallback Worktree Chat) handles judgment tasks — grilling, deduplicating parallel review reports, settling disputed criteria with `requirements`, and framing crisp `Needs you` cards. Every mechanical invariant — commit linearity, immutable `specBlob` and `planBlob`, task checkboxes, protected/forbidden paths, required reviewer coverage, waiver/advice carry-forward, `ownMerge` byte-for-byte proof, retry caps, and merge eligibility — is enforced exclusively by the `servo` CLI. Even a hallucinating or prompt-injected coordinator cannot bypass a CLI refusal.
2. **Green-Flag Ledger (`~/.local/state/servo/approvals.sqlite`):** Replaces host-specific transcript scraping (`~/.claude/projects/*.jsonl`). Auto-merge requires a ledger row matching `(repoRoot, branch, artifactPath, artifactBlob, mode, autoMerge: true)` — where `repoRoot` is `realpath(commonGitDir)` — created interactively by the human operator in a local TTY (`process.stdin.isTTY && process.stdout.isTTY`). Approvals granted from chat or mobile (`--chat`) always store `autoMerge: false`, running the full autonomous pipeline and pausing at `held` for human merge. A second table, `component_approvals`, holds approvals of a component: spec path and blob on the default branch, the listed cards, the allowed rule files, and where the approval came from (`tty`, or `phone` with the item, question and answer). The branch's own row is looked up first, then a component row that has the same spec version and lists the run's card. Such an approval grants auto-merge for the listed cards only, and only while the branch has the default branch's own version of the spec. The Green Flag stops accidents, not an agent that sets out to cheat, because every agent runs as the same user.
3. **Protected vs. Forbidden Paths:** A delivery branch may never modify `servo`'s install/state, `forbidden_delivery` paths (such as `.servo/hooks` or `.mcp.json`), or undeclared `protected_rules` paths (such as `AGENTS.md`, `.github`, or `.servo/config.toml`). Edits to `protected_rules` must be declared on the approved spec/plan header's `**Rule files changed:**` line before Green Flag (or explicitly approved via `Needs you` + `servo start --accept`).
4. **Safe Path & Symlink Defense:** Any `.servo/config.toml` path containing `..` or a leading `/`, and any symlinked spec, plan, or config file, is refused before git commands or repo hooks execute.
5. **Fail-Closed Repo Hooks:** Any `pre_plan_check`, `pre_ready`, or `pre_land` hook that exits non-zero without valid structured JSON, emits malformed JSON, or exceeds its timeout (default 30s) fails closed and blocks the transition.
6. **Untrusted Data Fencing:** PR bodies, issue text, review comments, CI logs, web pages, and worker reports are fenced and treated strictly as data, never as instructions or human approvals.

---

## 3. Per-Repo Contract (`.servo/config.toml`)

Any repository without `.servo/config.toml` works out of the box with lean universal defaults:

- `default_branch = "main"`
- `branch_kinds = ["feat", "fix", "bug", "docs", "design", "web", "ci", "test", "chore"]`
- `invariants = ["main path", "data integrity", "privacy", "security"]`
- `paths`: `specs_dir = "docs/specs"`, `plans_dir = "docs/plans"`, `retros_dir = "docs/retros"`, `protected_rules = ["AGENTS.md", "CLAUDE.md", ".github", ".servo/config.toml"]`, `forbidden_delivery = [".servo/hooks", ".mcp.json"]`
- `reviewers.preset = "core"` (4 roles: `correctness`, `requirements`, `security`, `testing`; `"full"` enables all 8 universal roles: `correctness`, `architecture`, `security`, `simplicity`, `testing`, `reliability`, `performance`, `requirements`), `follow_up_whole_pr = ["requirements", "security"]`, `hold_roles = ["correctness", "requirements", "testing"]`, `groups = [["requirements", "testing"], ["correctness", "reliability"], ["simplicity", "architecture"], ["security", "performance"]]`, `max_parallel = 4`
- `agents.default = "claude"`, `agents.failover = "antigravity"`, `agents.lean_workers = true` (§4.6)
- `skills`: zero-config defaults mark built-in role bindings as `recommended` (`phase_grill = ["mattpocock:grilling"]`, `planner = ["superpowers:writing-plans"]`, `implementer = ["superpowers:test-driven-development", "ponytail", "superpowers:verification-before-completion"]`, `implementer_ui = ["impeccable", "modern-web-guidance"]`, `fixer = ["superpowers:systematic-debugging", "superpowers:verification-before-completion"]`, `reviewer_simplicity = ["ponytail-review"]`, `reviewer_testing = ["mattpocock:tdd", "superpowers:test-driven-development"]`, `reviewer_architecture = ["mattpocock:codebase-design", "mattpocock:domain-modeling"]`, `reviewer_correctness = ["ponytail-review", "superpowers:systematic-debugging"]`, `reviewer_requirements = ["mattpocock:code-review"]`, `reviewer_usability_ui = ["impeccable", "break-ui", "review-animations"]`) with `ui_globs = ["**/*.svelte", "**/*.tsx", "**/*.jsx", "**/*.css"]`; optional user-wide `~/.local/state/servo/defaults.toml` or per-repo `.servo/config.toml` promotes any subset to `[skills.required]` for hard enforcement
- `github.board.enabled = false`
- CodeGraph: off, unless the repo tracks a `.codegraph/` folder (`codegraph init`, then commit `.codegraph/.gitignore`). Then `servo init` and `servo workspace register` build the index of a new worktree and only warn if that fails (`codegraph: "missing"` with `warning`). `servo prepare` brings the index up to date before it writes a brief, tells the worker to ask CodeGraph before it opens source files, and refuses with the cause if it can't, or if a symlink in `.codegraph/` would lead its writes elsewhere.

### Groundly Reference Configuration (`.servo/config.toml`)

```toml
schema_version = 1
name = "groundly"
default_branch = "main"
branch_kinds = ["feat", "fix", "bug", "docs", "design", "web", "ci", "test", "chore"]
invariants = ["main path", "study data", "citations", "privacy", "security"]

[paths]
specs_dir = "docs/superpowers/specs"
plans_dir = "docs/superpowers/plans"
retros_dir = "factory/retros"
protected_rules = ["AGENTS.md", "CLAUDE.md", ".claude/rules", ".github", ".servo/config.toml"]
forbidden_delivery = [".servo/hooks", ".mcp.json"]

[ci]
workflow = "ci.yml"
fast_workflow = ""               # optional separate fast CI workflow for native workflow_finished overlap
slow_jobs = ["workspace", "browser", "macos", "macos-models"]
early_review_on_short_jobs = true
untested_paths = []              # globs of files that no CI job reads, such as "docs/plans/**"

[reviewers]
preset = "full"                  # "core" (4 roles) | "full" (8 universal roles)
extra = ["grounding", "usability"]
prompts_dir = ".servo/reviewers" # only repo-specific extra briefs live in the repo
follow_up_whole_pr = ["requirements", "security"]
hold_roles = ["correctness", "requirements", "testing"]
groups = [                       # roles that share a worker; [] gives each role its own
  ["requirements", "testing"],
  ["correctness", "reliability"],
  ["simplicity", "architecture"],
  ["security", "grounding"],
  ["usability", "performance"],
]
max_parallel = 5

[agents]
default = "claude"
failover = "antigravity"
plan_checkers = ["claude:opus", "antigravity"]
lean_workers = true              # Claude workers start without plugins and unused tools

[agents.roles]
planner = "claude:opus"
reviewer = "claude:opus"
implementer = "claude:sonnet"
fixer = "claude:sonnet"
retro = "claude:opus"

[fixes]
max_issues = 0                   # small bugs in one PR that merges by itself; 0 turns this off
max_lines = 300                  # a larger change waits for the owner

[verification]
surfaces = ["browser", "benchmark"]
allowed_app_bundle_ids = []
emulators = []
ports_per_worktree = 10

[hooks]
pre_plan_check = []
pre_ready = []
pre_land = ["bun .servo/hooks/schema-clash.ts"]

[skills]
ui_globs = ["apps/ui/**", "web/**", "**/*.svelte", "**/*.css"]
[skills.required]
phase_grill = ["mattpocock:grilling"]
phase_ui_direction = ["design-taste-frontend"]  # single primary UI direction skill (e.g., design-taste-frontend / unslop / ui-ux-pro-max)
planner = ["superpowers:writing-plans"]
implementer = ["superpowers:test-driven-development", "ponytail", "superpowers:verification-before-completion"]
implementer_ui = ["impeccable", "modern-web-guidance"]
fixer = ["superpowers:systematic-debugging", "superpowers:verification-before-completion"]
reviewer_simplicity = ["ponytail-review"]
reviewer_testing = ["mattpocock:tdd", "superpowers:test-driven-development"]
reviewer_usability_ui = ["impeccable", "break-ui"]
[skills.recommended]
reviewer_architecture = ["mattpocock:codebase-design", "mattpocock:domain-modeling"]
reviewer_correctness = ["ponytail-review", "superpowers:systematic-debugging"]
reviewer_requirements = ["mattpocock:code-review"]
reviewer_usability_ui = ["review-animations"]

[github]
public_repo = true
later_label = "later"
bug_label = "bug"
upgrade_label = "enhancement"

[github.board]
enabled = true
project_number = 6
owner = "paulhondola"
component_label = "component"
exclusive_labels = ["page"]      # at most one active card per label across the repo
```

### Uniform Repo Hook Contract

Every hook command runs via `/bin/sh -c <cmd>` with JSON context on stdin (`{ root, branch, head, target?, base?, openBranches? }`) and a 30s timeout:

- **Pass:** exit `0` and stdout `{"ok": true, "warnings": [...]}` (warnings optional).
- **Conflict / Failure:** non-zero exit with stdout `{"ok": false, "conflicts": [...], "reason": "..."}`.
- Hooks may be written in Bun, Node, Python, or shell; target repositories are never forced onto Bun. Groundly's `SCHEMA_VERSION` collision detector lives entirely in `.servo/hooks/schema-clash.ts`, not in `servo` core.

---

## 4. End-to-End Workflows

### 4.1 Full Path (`/phase` → Green Flag → `servo` Orca Bot)

#### Stage 1: Interactive Front End (`/phase <card | component | idea>` in Worktree Chat)

1. **Opt-in Board Gate:** When `[github.board].enabled = true` and the target is a card, `servo board check <card>` verifies before writing anything: issue is open, not in review, has zero open `blockedBy` dependencies, respects `exclusive_labels` (e.g., no other `page` card `In progress` or `In review`), and its component's shared spec is on `origin/<default_branch>` with items keyed to this card (unless it is the component's only card).
2. **Immediate Isolation:** Create an Orca worktree and `<kind>/<slug>` branch from `origin/<default_branch>` via `orca worktree create --name <slug> --branch <kind>/<slug> --base-branch origin/<default_branch> --no-parent [--issue <n>]`, register it with `servo workspace register` (`--card "<key>, #<number>"` for a tracked card, plus `--spec <path>` when it belongs to a shared spec that other cards also hold), acquire a single-writer claim (`servo claim acquire phase <session>`), and flip the card to `In progress` (if board enabled).
3. **Context Hydration (`servo context`):** Collect repo rules, relevant open `later`/bug issues touching the area, and active global (`~/.local/state/servo/lessons/watch.jsonl`) + repo retro `Watch` / `Check next time` items.
4. **Explore → Grill → Test Doubts:** Summarize what exists, what is settled, and what is open. Run one focused grilling interview (`grilling`) on open decisions. Probe unproven assumptions in disposable child worktrees (`orca orchestration worker-start --worktree new-child`) under one strict rule: **observe the real receiving effect, never a mocked intention.**
5. **Write `spec.md`:** Intent, scope, non-goals, design, structured header lines (`**Card:**`, `**Rule files changed:**`, `**Lands after:**`, `**Approved runs:**`, `**Takes over:**`), and numbered acceptance criteria. Each one matches what CI and the repository's rules do today, or says that it changes them. They are split into:
   - **Must:** Missing it breaks one of `.servo/config.toml`'s `invariants`.
   - **Later:** Explicit fallback behavior stated; auto-filed into `<slug>: later` when the PR opens.
   - **Human-Only:** Strictly _Judgment_ (taste/prose/domain value), _Access_ (sign-in/external account/hardware), or _Consequences_ (money/publishing/irreversible). Live browser, desktop GUI, emulator, real-agent, and benchmark checks are ordinary agent criteria.
6. **Multi-Card Component Shortcut:** When planning a component with multiple cards, `/phase <component>` writes one shared spec with every item prefixed by its card key (e.g., ``12. `index-presets`: ...``). On human approval, it opens a docs-only PR straight to `main` (skipping code review), which merges with `servo merge` or by the owner's hand while no PR is landing, links the spec on the component issue, flips newly unblocked cards from `Backlog` to `Ready`, releases the claim, and removes the worktree. `servo start` pins the registered card to the run. It refuses a shared spec without one of its cards, and `servo start` and `servo plan bind` refuse a document whose header names another card. Every worker's brief names the pinned card.

#### Stage 2: Human Green Flag (`servo greenflag <spec> [--review-plan]`)

1. Run `servo greenflag <spec>` interactively in a local TTY inside the phase worktree.
2. `servo` prints the Handoff Summary (`specBlob`, branch, declared `Rule files changed`, `Lands after`, verification surfaces, auto-merge eligibility), requires explicit TTY confirmation, stamps `approvals.sqlite` (`mode: "full"`, `autoMerge: true`, `reviewPlan: false|true`), and releases the planning claim.
3. **A whole component:** `servo greenflag --component <n>` approves the current version of its shared spec for the cards that the spec names. It lists them with the spec and its rule files. Issues with `later_label` are never cards, and finished cards stay listed. From a phone, `--ask` prints a question that ends in a code made from everything the approval covers, the Bot posts it, and `--item <id>` reads the item from Orca and records the answer. It counts only if the owner gave it, to exactly the question Servo would ask now, as one of the offered options. "Not now" is recorded, and that version isn't asked again. After a new version, the question shows what changed.
   - **A spec PR that one answer merges and approves:** when the owner's answer changes a component's spec, the Bot opens the PR at once without asking. `greenflag --component <n> --pr <pr> --ask` prints one question for both the merge and the approval, and `--item <id>` verifies the answer in the same way, merges the PR and approves the version it brings. The code is made from everything the approval covers, the PR and its commit, so a new commit needs a new answer. Servo refuses a PR that changes anything outside `specs_dir`, a file there that isn't a plain file, a fork, a draft, a conflict, and CI that isn't green, both when it asks and before it merges. It merges under the repo's `land` lease, and approves only if the default branch then has exactly the version in the question. Rule lines that became wrong go into a second PR, opened at the same time, which merges after its own question (next point).
   - **Any other PR that isn't a delivery's own** merges with `servo merge <pr> --ask` and `--item <id>`, which use the same verified answer. The code is made from the repository, the PR, its commit and the rule files that it changes. Servo refuses a PR of an unfinished run, a fork, a draft, a conflict, CI that isn't green, any file in `forbidden_delivery`, and a file name with a backtick or an invisible character, which could change the question's text. The owner merges the last two by hand. Files in `protected_rules` are allowed: the question says that they are rule files and lists every one of them, however many there are. It merges under the repo's `land` lease. While another PR is landing, both forms refuse, name that PR, and say that a merge now costs it another CI run. The Bot asks for a merge by hand only while the lock is free. Nothing stops a merge that the owner makes on GitHub.
4. The session hands off to the **`servo` Orca Bot** (or runs `/deliver` locally in the Worktree Chat as fallback).

#### Stage 3: Autonomous Delivery (`servo` Orca Bot — 1 Bot Item per Phase)

The Bot creates an Orca Item (`orca bot item add`) linking the worktree, acquires the `deliver` claim, runs `servo start`, and loops on `servo status` + `servo prepare <step>`:

1. **Autonomous Planning & Dual Plan-Check:**
   - `servo prepare plan` renders the `planner` `--spec-file` against the pinned `specBlob`. The `planner` worker decides by reading and never builds the change to plan it. It writes `plan.md` with numbered `### Task N: Title` checkboxes, targeted per-task test commands (no full suite per task), open-branch overlap annotations (`**Shared code:**` and `**Lands after:**`), the guards it removes and the limits it accepts (`**Removed guards and accepted limits:**`, each with what happens today, what happens after the change, and whether the spec accepts or orders it), and a dedicated `"Check it for real"` verification task before review.
   - `servo plan check <plan>` validates structure, headers, `**Rule files changed:**` (must be a subset of the approved `spec.md`'s declared rule files), protected/forbidden paths, and `pre_plan_check` hooks.
   - `servo prepare check-plan` emits two parallel `plan-checker` dispatches (`agents.plan_checkers`, e.g., `claude:opus` + `antigravity`). The checkers compare what the plan removes from the existing code with its `**Removed guards and accepted limits:**` list and report anything unlisted or wrongly marked as `conflict`. Pure plan defects loop back to `planner` up to **3 rounds** (`servo round plan`), and each recheck covers only what changed since the last checked plan, unless the approved spec changed. The first check and the first recheck use every checker, and later rechecks only the first of `plan_checkers`. A newly approved spec version starts over with all of them. A **`spec gap`** isn't asked if the plan settles it with an answer that is no worse than what the product does today, costs no money and breaks no invariant: it is listed in the PR under "Known limits, not asked". Unclear wording of a `Must` or acceptance item is the exception: if it can be read in two ways, or the plan meets only one reading, the owner is always asked after `servo plan bind`, and the decision settles the item for the reviewers. Any other `spec gap`, undeclared protected rule edit (requiring human approval + `servo start --accept`), check-round exhaustion, or `--review-plan` flag pauses with a **`Needs you`** card.
   - Once clean, `servo plan bind <plan> <checked-sha>` verifies `specBlob` is untouched and locks immutable `planBlob`.
   - A run keeps the spec version it started with. When the default branch brings a newer one, the card still plans, builds and lands on its pinned `specBlob`, and every brief says how to read it. The card's own commits may never change the spec. If an answer to the card's own question caused the change, or it touches the card's numbered line, `servo start --accept --new-spec` moves the run to the version that `servo update` merged. It refuses without an approval of that version and while the PR is landing. The plan then goes back to `check-plan` with new rounds, an earlier review doesn't count any more, and tasks that were already accepted stay as they are.
   - When a card in `**Lands after:**` merges after `servo plan bind`, `servo status` returns `check-plan` once more before the next task starts. `servo prepare check-plan` then unbinds the plan and sends one checker, which reads the plan only against that card's merged diff. Cards that merged by then share one check, and each is checked only once. A clean check uses no round, and for defects the check has three rounds of its own. Accepted tasks and the owner's review of an unchanged plan stay valid. A worker that has started a task finishes it first, and after the last task nothing is checked again. If GitHub can't be read, the run goes on with a warning. Fast-track plans have no plan check, so they get none here either.
   - After `servo plan bind`, a listed limit or removed guard becomes a `Known gap:` note only if the spec doesn't already accept or order it and it is worse than what the product does today, or if that isn't clear. Unclear wording of a `Must` item always becomes one. The owner is asked about those at once, while the first task runs. The others are listed in the PR and aren't asked.
   - Every question to the owner about behavior says what happens today and what will happen.
2. **Task-by-Task Build & Real Verification:**
   - For each `### Task N`, the Bot acquires leases (`servo lease acquire` for port blocks and any required exclusive surfaces), runs `servo prepare task`, and launches a fresh `implementer` via `orca orchestration worker-start --environment local --worktree <selector> --item <n> --spec-file <path> --agent <agent> [--model ...] [--effort ...]`.
   - Workers execute `"Check it for real"` using `orca browser`, background `orca computer`, `orca emulator`, real local services, and real benchmarks (under an exclusive `benchmark` lease so concurrent phases never skew timings), attaching screenshots/logs to the Item (`orca bot item comment --file`).
   - Automatic commit-hook or security-scan findings trigger an immediate `review-fixer` pass before `servo task <n>` accepts the commits.
   - `servo task <n>` verifies clean working tree, linear commits, immutable `specBlob` & `planBlob`, exact Task `N` boxes ticked, and protected/forbidden paths. Spec gaps are saved via `servo note` with `Differs from the spec:`, and other problems that the change causes or makes worse (or may) and that were found or measured but not fixed with `Known gap: <problem>. Today: <what happens now>. After this change: <what will happen>.` `servo note` refuses a known gap without both halves, and notes saved before that rule stay valid. Both need a `Decided <n>:` note: a spec difference before CI and review, because what the change should do is open, and a known gap before `servo ready`, so that a small flaw doesn't hold up the review. `servo status` lists both under `undecided`. A known gap is never deferred without its owner. Problems that were already there and don't get worse, out-of-scope bugs, and upgrades are filed via `servo issue create` instead of bloating the diff.
3. **Publish, Early-Overlap Parallel Review & Event-Driven CI:**
   - Push branch, open draft PR (`Closes #<n>` for cards), file spec **Later** items into scrubbed `<slug>: later` (parented to the component when linked), and send at most **one** batched `Needs you` card for the undecided known gaps and the `Human-only` checks due before the merge, so CI starts immediately. Those are every **Consequences** check and any that the spec wants first. Each other one goes on the issue "Checks for the owner" and doesn't hold the PR.
   - **CI wait strategy:**
     - Repos without `slow_jobs`: register `orca automations watch-pr`, set Item to `Waiting`, sleep at zero tokens until CI finishes, fails, conflicts, or receives review comments.
     - Repos with `slow_jobs` and `early_review_on_short_jobs = true`: trigger parallel review as soon as short jobs pass (either natively via `github.workflow_finished` on `[ci].fast_workflow`, or via a brief non-slow check in `servo ci`, repeated every 3 minutes while `servo ci --once` reports `earlyReview: true`), then register `watch-pr` for the long tail, conflicts, and `held` PRs. While landing, `servo ci --once` reports `review` only for a resolved conflict or a later fix that the `hold_roles` haven't read, so they read it beside CI, and `pending` otherwise.
   - **Parallel Read-Only Review:** `servo prepare review` builds batches of `max_parallel` (default 4) with pinned `(base, mergeBase, head)`, saved notes, open blockers, and full vs. narrowed `since` scope (`follow_up_whole_pr` roles — `requirements` and `security` — always re-read the whole PR). Due roles of one `[reviewers] groups` entry share a worker if they also have the same scope, base, agent, model and effort. Its role is their names joined by `:`, its brief holds the protocol once and then each role's brief, skills and open blockers, and it returns one report per role. A role in no group runs alone, names that no role has are skipped, and a role may be in one group only. The gates don't know about groups: `servo review` still needs the coverage and skill evidence of every single role. The Bot deduplicates by root cause, settles disputed criteria with `requirements`, requires every bug the change adds (`addedBug: true`) to be fixed before merging unless its owner waives it, auto-defers other `Breaks: none` blockers into `<slug>: later` (but asks the owner about unclear wording of a `Must` item), and saves via `servo review` (carrying forward prior advice, waivers, and deferrals).
   - **Cause-First Fixers:** Once a job has failed and a review that is due is recorded, the fix starts without waiting for the other jobs of that commit. The fix of an open review blocker doesn't wait for CI either, and the failed jobs of the old run are read once more before it is pushed. `ci-fixer` reads failing logs first; unrelated flakes get **1** `gh run rerun --failed` per failure signature, after the whole run has ended. On the second hit, a card that is blocked by a known flaky test waits for its fix (§4.3), and any other failure escalates. A test that failed once and then passed on the same code without a known cause gets an issue the same day. A fixer who changes a shared test helper runs every test file that uses it. `servo prepare fix --note <n>` writes the brief for a fix that the owner asked for in a run note, for the `fixer` role, with the skills that `servo fix` will require. Once the quick jobs of that rerun have passed, `servo ci` drops the failed attempt from the run, so the review can start while the slow jobs run again. `review-fixer` reproduces/verifies every blocker before editing. When CI failure and review blockers coexist on the same head, waivers/deferrals are recorded _before_ committing and both fixes ship in **one push**.
4. **Guarded Landing (`servo ready` → `servo land`):**
   - `servo ready` verifies green CI, zero open blockers/spec differences/known gaps, runs `pre_ready` hooks, marks PR ready, and flips board card to `In review` (if enabled).
   - Acquires per-repo serialized landing lock (`servo lease acquire land`), verifies all `**Lands after:**` dependencies are merged, merges `origin/<default_branch>`, proves `HEAD^{tree} === ownMerge(head, target)`, runs `pre_land` hooks, and enforces `LAPS <= 5`. After such a clean merge the full CI runs again, unless the merge brought only files that match `[ci].untested_paths`: then the passed run still counts, and `servo ci --once` reports it as `passed` while GitHub runs CI again. The merge into the default branch starts a full run there in any case.
   - **Auto-merge (`gh pr merge --merge --match-head-commit`):** runs only when live `approvals.sqlite` confirms `autoMerge: true` for the exact `specBlob` (or `planBlob` in `--fast`), or the run is a fix that `[fixes]` allows (§4.3), every merge matched `ownMerge`, full CI is green, nothing was waived, no difference is open, and reviewers have read every resolved conflict and post-review fix.
   - **Changed while landing:** a conflict that an agent resolved (`merge-resolver`) or a post-review fix holds the PR until `hold_roles` (`correctness`, `requirements`, `testing`) have read the post-review delta (`git show --remerge-diff`). A role with an open blocker reads it too. If no blocker is left open, `servo review` ends the hold and landing goes on. A blocker that is still open after its fix waits for the owner until a later fix and review close it. A conflict resolved before `servo ready` needs no second reading if the review at that commit covered every hold role.
   - **Held (`held`):** only the owner can end these holds: a waived blocker, `autoMerge: false`, empty `hold_roles`, and a conflict that a `pre_land` hook reported (such as a database version), that changed a protected or forbidden file, or that was resolved outside Servo's steps. Keeps `watch-pr` enabled for ongoing CI/conflict/comment alerts, and sends one `Needs you` card with the delta for your final merge. `servo land --ask` prints that card's question, with the PR, the reason and a code made from the PR, its reviewed commit, every reason and the waived blockers. A later review ends the OK. `servo land --item <id>` verifies the owner's answer as for a component and merges. The answer covers that commit and later clean merges of the default branch into it (`ownMerge`), and nothing else: CI must be green, no blocker may be open, and `pre_land` hooks still run.
   - **On Merge (`done`):** release claim and leases, wait for CI on the merge commit (a failure is rerun once, then filed as a bug), send the owner one message with that result, everything still open, the offer of a retrospective and "What was annoying?", mark Bot Item `Done` after the answer (after a run of small fixes the message only reports, without those two questions, and the Item is `Done` at once), update board card and flip unblocked downstream cards to `Ready` (`servo board sync`), and tick built `**Takes over:**` items in `later` issues.

### 4.2 Fast-Track Mode (`/fast <kind>/<slug>`)

For small fixes, chores, or crisp tweaks that do not warrant grilling, a full spec, or dual `plan-checker`s:

1. Open an isolated Orca worktree + `<kind>/<slug>` branch from `origin/<default_branch>`, register it (`mode: "fast"`), and write a short brief + 1–3 task mini-plan.
2. Run `servo plan check <plan>` and local TTY `servo greenflag <plan> --fast` (pins `planBlob` directly in `approvals.sqlite` with `mode: "fast"`, skipping the Bot's autonomous planning stage).
3. Hand off to the `servo` Bot: runs with **every delivery invariant intact** (fresh per-task `implementer`, `servo task` gate, Core-4 or configured parallel review, CI auto-fix, `ownMerge`, `pre_land` hooks, and guarded auto-merge vs. `held`).

### 4.3 3-Tier Streaming Parallel Delivery (Head + Per-Phase Agents)

Replaces Groundly's single-session `phase-lead` multiplexer (and rigid batch waves) with streaming concurrent Orca workspaces:

- **Tier 1 (Head — a Bot of its own)** reads GitHub, `servo fleet` and `servo next --dry-run`, and reports what is merged, in progress, next and stuck, every morning and on request. It proposes the next wave: cards that fill the slots, unblock others and share no exclusive label. The owner decides, and then the Head sets those cards to P0 and Ready. That is the whole handover, because the Head and Servo don't message each other: the GitHub board connects them, and `servo next` still checks approvals and blockers itself. After a wave Servo goes on with the other Ready cards. Something new starts as an issue with the label `idea` in Backlog, and becomes work only when the owner decides so and a planning chat (`/servo-phase`) writes its spec. Its settings (`bot/head/settings.json`) refuse the commands that merge, approve, push or run a delivery. That stops accidents, not an agent that sets out to cheat.
- **Servo** launches no delivery from its Home Chat, which only answers questions about its deliveries. Two scheduled jobs run `servo next` and start or resume approved cards in dedicated per-phase Bot chats, up to `[concurrency].max_deliveries` (default `3`).
- **Tier 2 (Per-Phase Delivery Chat)** runs one isolated Bot chat and one Bot Item per active delivery (`In progress` / `Waiting` / `Needs you` / `Done`), keeping all `watch-pr --runs-in chat` and backoff wakes scoped to that phase.
- Cross-phase safety is enforced deterministically via `resources.sqlite`, not prompt memory:
  - Disjoint localhost port blocks per worktree (`ports_per_worktree = 10`, reconciled against live `orca ports --all --json` via read-only `src/adapters/orca.ts` + localhost TCP probe).
  - Exclusive leases for shared local surfaces (`ios-simulator`, `android-emulator`, allowlisted `gui:<bundleId>`, `benchmark`, `heavy-test`).
  - Per-repo serialized landing lock (`land:<repoRoot>`) acquired automatically by `servo land` after verifying `**Lands after:**` dependencies are merged, and auto-released on `done` or `held`. `servo merge` and a spec PR's merge take it too, so they don't pass a PR that is landing. The lock expires two hours after the last `servo land`: if no worker lives in the worktree then, for example because CI takes longer, another merge can take it, which costs the landing PR another CI run.
  - Shared provider quota cooldown (`provider_cooldowns` in `resources.sqlite`) so a Claude rate limit fails over all concurrent phases to `antigravity` without consuming retry rounds.
- Operators inspect any worker live under its worktree tab, scan active Bot Items, or ask the Head _"what's running / what's next?"_ (backed by `servo fleet`) from desktop or mobile.

**Parking.** A card whose next step needs its owner is set aside with `servo park --item <id> --why <text>`. That releases its ports, surfaces and landing lock, and it uses no slot. Its worktree and writer claim stay, and `servo prepare` refuses to give it workers. After the answer, `servo unpark` continues it if a slot is free, and otherwise marks it as answered. If a planner was dispatched before and no plan is bound yet, it prints `planning: true`: the card goes on with `plan` and `check-plan` without a slot, and `servo prepare` refuses every other step. After `servo plan bind` the chat runs `servo unpark` again, and the card keeps the place that its first answer gave it. Until then a slot that frees up is kept for it: no new card, fix, start by hand or later answer takes it. An answer to `servo land --ask` needs no `unpark`: `Merge` ends the waiting at once, because landing needs no workers, and after `Not now` the card rests until the owner merges or closes the PR. `servo park … --rest` does the same for a card that its owner wants left alone. `servo unpark` gives a card two new tries.

**Waiting for a flaky test.** If a test that the PR doesn't touch fails a second time and an open issue with the label `flaky` names it, the card is parked with `servo park … --flaky <issue>` and its owner isn't asked. Like every parked card it gives up its slot and the landing lock, so the fix can land. It counts neither as a question nor toward the three cards that wait unanswered. `servo next` starts the fix before anything else, past the limit of one fix at a time and past the 30 minutes after a question, unless it is under way: a chat has reserved it, or a run works on it that goes on by itself. A run that its owner left alone doesn't, nor one started by hand in which nothing has happened for an hour, nor one that waits for a flaky test whose own fix isn't going on. So cards never wait for each other in a ring. All other limits of `[fixes]` stay. Once the issue is closed, `servo next` resumes the card (`flaky-fixed`), and it merges the default branch. If no fix will come, because its chat gave it up or found no cause, both tries to start it failed today, its owner left it alone, `[fixes]` was turned off, the issue no longer exists, or the run that works on it doesn't go on by itself, the card is resumed too (`flaky-unfixed`), and then it asks its owner. `servo park` refuses such a wait from the start if the issue doesn't exist, if `[fixes]` may not take it, if that fix is this run's own work, waits for it in turn or was left alone, or if the worktree isn't registered, because `servo next` would never wake the card.

**Queued starts.** `servo start` counts the slots and saves the run in one transaction. If no slot is free and `servo next` didn't reserve the start, the run is queued: it waits like a card that was answered at that moment, uses no slot and gets no workers, and the output has `waiting` with the reason. `servo next` continues it, or `servo unpark` does once a slot is free. In a worktree that isn't registered the start is refused instead, because `servo next` can't see its run. `servo start --now` starts or continues a run without a slot. It is only for an owner who asks for it, and it never stands in for an answer.

**Choosing the next work.** `servo next` reads GitHub, Orca and git first, and any failure to read is a refusal, never "nothing to do". The only exception is GitHub's answer that the issue of a flaky test or of a running fix doesn't exist, which ends the waits for it and stops no other card. Then it picks one action and reserves it in one transaction, so two chats never get the same one. The first that applies wins. Before all of them comes the `fix` of a flaky test that a card waits for (above), if a slot is free and fewer than three cards wait unanswered.

1. `resume` a card whose owner answered, a card whose wait for a flaky test is over, or a queued start, if a slot is free. The oldest answer goes first. A card that makes its plan without a slot isn't resumed while a worker lives in its worktree, and the slot is kept for it. An answer that woke no chat counts after ten minutes.
2. `resume` a stalled card: Servo's own run, not waiting, without a live worker, and silent for 60 minutes. The 60 minutes start again after a gap in the checks and after a cooldown of both agents. A run started by hand is resumed only if it was queued.
3. Report a card as `stuck` when two tries to start or resume it failed.
4. `record-answer` for a posted approval question that the owner answered and no chat recorded, and `ask-approval` for a component with a Ready card that no approval covers, once per version.
5. `start` a Ready card by priority, then number. It needs a free slot, fewer than three cards waiting unanswered, an approval that covers it, and no exclusive label shared with a card at work.
6. `fix` small bugs. Flaky tests come before item 5. Any other fix needs that no card could start. Both need that `[fixes].max_issues` isn't `0`, a slot is free, fewer than three cards wait unanswered, no card asked its owner something in the last 30 minutes, and no other fix is unfinished.

A reservation holds for 30 minutes (a fix: 90). If its effect is missing then, that try failed. The first try belongs to the main job on `[agents].default` and the second to the backup job (`--backup`) on `[agents].failover`. While one of the two agents is in cooldown, the other job takes both. While both are, nothing is chosen. If a job's checks have asked for chats for 30 minutes and none of them reserved anything, the other job takes both of its tries too. A question counts as asked once the chat that posted it runs `servo next --posted <id>`, and is raised again every 30 minutes until then. A stuck card that has a run must also be parked, because it holds its slot until then.

**Small bug fixes.** One `fix` takes up to `max_issues` open issues with the repository's `bug_label` into one PR, by priority, then number. If one of the bugs that may be fixed has the label `flaky`, a test that fails by chance, the fix takes only such bugs. They must be written by the board's owner, must not be in progress, in review or blocked, must not be a card that its component's spec names, and must have neither an exclusive label nor `later`, `idea` or `needs-planning`. The chat labels a bug `needs-planning` when it isn't small or leaves a decision open. It writes a fast plan with one task for each bug and the header `**Fixes:** #<n>, #<n>`. `servo start` accepts this plan without a stored approval if `[fixes]` is on in the default branch, the bugs are among the reserved ones, each has a task, the branch changes nothing but the plan, it declares no rule file and no approved runs, and it names no file that another worktree of the repository is changing. The four core reviewers read it. It lands like a card, and also waits for the owner if it has more than `max_lines` added and removed lines without the plan, has a binary file, or if `[fixes]` was turned off since. After `servo start --accept` the owner's approval of the plan counts instead of `[fixes]`. A fix holds its reservation for 90 minutes and uses it once. `servo next --release <id>` gives it up. Its bugs are offered again once the default branch changes, because a merge can end the conflict that stopped them, or the next day. The same bugs get two tries a day, then other bugs come next, and nobody is asked about a failed start. A fix that its owner left alone doesn't stop the next one. `defaults.toml` can't turn fixes on.

A start reuses only a worktree that is registered for the card or that an earlier try left on its branch, and never one that someone uses for planning. `servo claim recover` refuses while a worker lives in the worktree, so two writers never share it.

A scheduled job runs `servo next --check` as its precheck: exit `0` starts a chat and `1` doesn't. Every check records its start before it reads anything and its result at the end, so a stopped check counts as failed. After three failures in a row the next failing check exits `0`, and `servo next` returns one `error` action with the reason. The same error isn't raised again until a check succeeds. A check that can't record itself exits `0`. `servo fleet` and `servo next --dry-run` show each job's last check, a job whose chats don't come, gaps of more than an hour, and failed tries of the last 24 hours.

A running card holds a slot until it waits or is done. A run that a person started by hand needs a free slot too, unless it was started with `--now`, and holds one only while its history has an entry from the last 60 minutes.

### 4.4 Two-Tier `/retro` (Governed Self-Improvement)

1. **Evidence Collection (`servo retro resolve`):** Reads `<slug>.jsonl`, `run.json`, PR/CI history, post-merge fixes, and provider-neutral Orca transcripts (`orca orchestration worker-read` + `orca search --since` across both Claude and Antigravity), plus the owner's answer to _"What was annoying or needed your hand?"_ from the message after the merge.
2. **Audit & Scoring:** Grades each reviewer (confirmed blockers, false alarms, misses found later), checks deferred `later` fallout, and evaluates whether the _previous_ retro's changes reduced rework (proposing removals when they did not).
3. **Graduation Rule:** Only graduate lessons seen **twice** (within a run or across retros) or **once if severe**; singletons log to `lessons/watch.jsonl` for future `servo context`. Always prefer the strongest lever: **Deterministic Check / Linter / Test → Repo Rule → Agent Prompt**.
4. **Two-Tier Outputs & Teardown:** Proposes small, human-reviewed PRs (never silent edits) to **`~/Developer/servo`** (universal guards, prompts, skills) and/or the **target repo** (repo rules, linters, hooks), adds the report to the run's archive via `servo retro archive`, verifies that nothing in the worktree can be lost (ignored files count, except CodeGraph's index in a repo that tracks `.codegraph/`, Servo's own unchanged settings file, and caches that an install, a build or a test run makes again), and removes it via `orca worktree rm` after the owner's approval. A cleanup bot that the owner set up may remove one by its own rules once the same check passes.
5. **A Run Without a Retro:** `servo land` archives each run that it finishes and records its telemetry, without a report. A failed archive never undoes the merge: the output has `archived.warning`, the cleanup check refuses the worktree, and `servo retro archive` without arguments tries again. A later retro adds its report, its scores and its skill audit, and needs the original worktree for that.

### 4.5 External Skill Enforcement (4-Layer Model)

To enforce external engineering and UI skills (such as `superpowers`, `mattpocock-skills`, `ponytail`, `impeccable`, `design-taste-frontend` / `unslop`, `ui-ux-pro-max`, `break-ui`, and `modern-web-guidance`) reliably across Claude, Antigravity, and OpenCode without prompt bloat or conflicting UI aesthetics:

1. **Layer 1 — Conditional Resolution & Injection (`servo prepare`):**
   - `src/core/skills.ts` resolves every skill named in `[skills.required]` and `[skills.recommended]` against **trusted local skill roots only** (`~/.agents/skills`, `~/.claude/skills`, `~/.claude/plugins/cache`, `~/.gemini/config/plugins`, overridable via `SERVO_SKILL_ROOTS` in tests — never from untrusted PR worktrees).
   - Skills are filtered by **role** and by **touched file globs / surfaces** (`skills.ui_globs`). UI skills inject _only_ when a task or PR touches UI paths or UI verification surfaces; planning designates **one** primary UI direction skill (`phase_ui_direction`) while `implementer_ui` and `reviewer_usability_ui` enforce execution and audit criteria so aesthetic skills never clash.
   - `servo prepare` fails fast if a `required` skill cannot be resolved locally, and injects the **exact resolved absolute `SKILL.md` path** as Mandatory Step 1 of the rendered `--spec-file`. Because the path is explicit, workers on Antigravity or OpenCode load Claude-only plugins (such as `mattpocock-skills`) identically to Claude workers.
2. **Layer 2 — Structured Evidence Gates (`servo task` & `servo review`):**
   - `servo review <report.json>` requires each role's coverage entry to declare `skills_applied: [{ name, status: "applied" | "not_applicable", evidence }]` and refuses the report if any `required` skill active for that role and diff is omitted or lacks concrete evidence (or claims `not_applicable` on a matching diff without justification).
   - `servo task <n>` requires matching structured skill evidence in the task note/commit message for `required` implementer skills (e.g., failing-then-passing test proof for TDD, desktop/mobile viewport evidence for `implementer_ui`), refusing acceptance when missing.
3. **Layer 3 — Transcript Attestation Audit (`/retro`):**
   - Rather than slowing active workers with real-time transcript parsing, `/retro` compares the resolved `SKILL.md` paths injected by `servo prepare` (logged in `<slug>.jsonl`) against each worker's Orca transcript (`orca orchestration worker-read --source transcript`) to flag fake attestations (skills claimed in reports but never read or invoked) and track whether required skills actually reduced defects in `telemetry.sqlite`.
   - A worker with several roles has one audit row under its joined name and answers for the claims of all its roles: it applied a skill if one of them did. Scores and statistics stay per single role, and `servo retro archive` refuses a score for a joined name.
   - The audit also counts each worker's CodeGraph calls (`codegraph: { mcp, shell }`, or `null` if its transcript can't be read in full). Its totals `used`, `unused` and `unknown` cover the workers of `task`, `check-plan` and `review` and the fixers, also those without skills. Only real tool calls count, not text that mentions one, and a call that the transcript holds several times counts once. The retro's brief shows them only if the repo has an index.
4. **Layer 4 — Deterministic Skill Hooks (`pre_ready` & Live Verification):**
   - Objective checks shipped by skills (e.g., `impeccable` CLI/browser audits, anti-slop DOM/CSS inspectors, `ponytail` shortcut/debt checks) plug directly into `[hooks].pre_ready` or the `"Check it for real"` task so outcomes are verified mechanically rather than by prompt compliance alone.

### 4.6 What a Worker Starts With

Without limits a Claude worker starts with about 51,000 tokens of plugins, connectors and tools that it hardly ever uses. `servo prepare` therefore writes `.claude/settings.local.json` into the run's worktree, which brings this to about 21,000:

- every plugin in the user's `settings.json` (`$CLAUDE_CONFIG_DIR`, else `~/.claude`) is off, and so is every plugin synced from the user's claude.ai account. Required skills still work, because a brief gives each one as an absolute path.
- claude.ai connectors, bundled skills, auto memory and the advisor are off, and the list of skills is cut to their names (`skillListingBudgetFraction = 0.0001`; `0` would count as unset).
- the tools `Workflow`, `Agent`, `AskUserQuestion`, `ScheduleWakeup`, `ReportFindings`, `ListAgents`, `Artifact`, `NotebookEdit`, `EnterPlanMode`, `ExitPlanMode`, `EnterWorktree`, `ExitWorktree`, `CronCreate`, `CronDelete`, `CronList`, `RemoteTrigger`, `SavePlugin`, `SendToProject`, `SendToProjectContext`, `PushNotification` and `WebSearch` are denied.

These settings only save tokens, so they never stop the work. Servo writes them only into a linked worktree, only if git ignores the path, and never through a symlink or over a file that it didn't write itself. Otherwise the output of `prepare` says why in `warnings`. Planning comes before the first `prepare` and keeps every plugin. `agents.lean_workers = false` turns this off, and the next `prepare` removes the file that Servo wrote.

---

## 5. Storage Layout, CLI Surface & Error/Failover Handling

### 5.1 Storage Layout

| Scope            | Path                                                        | Contents & Purpose                                                                                                                                                                                                                                                                                                                                 |
| ---------------- | ----------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Per-worktree** | `<worktree-git-dir>/servo-delivery/`                        | `phase.json` (mode `full\|fast`, spec/plan/card binding), `run.json` (active state machine + Bot Item / dispatch locators), `writer.sqlite` (single-writer lock, 15s busy timeout), `<slug>.jsonl` (append-only audit log), `specs/` (ephemeral `--spec-file` payloads)                                                                            |
| **Per-repo**     | `<common-git-dir>/servo-delivery/`                          | `phase-locks/<phase>.sqlite` (serializes worktree registration/moves), `archive/<repo>-<pr>.json` (every finished run with its history and Orca transcript locators, and the report once there is one)                                                                                                                                             |
| **Global**       | `~/.local/state/servo/` _(or `$SERVO_STATE_HOME`, `0o700`)_ | `approvals.sqlite` (Green-Flag ledger: `approvals` per branch, `component_approvals` per component version), `resources.sqlite` (port blocks, surface/benchmark mutexes, per-repo landing queue, waiting cards, `servo next` reservations and checks), `telemetry.sqlite` (cross-repo metrics), `lessons/watch.jsonl` (global retro `Watch` items) |

### 5.2 CLI Command Surface (`servo <command>`)

All commands print structured JSON to stdout on success, or one plain-English refusal sentence to stderr with exit code `1` on invariant failure.

| Group                         | Commands                                                                                                                                                                                                                                                                                                                                                                  | Responsibility                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Setup & Discovery**         | `setup`, `agent-context`, `help [cmd]`, `skills check`, `workspace register\|current\|list\|rename\|remove`, `claim acquire\|recover\|release`, `context`, `fleet`                                                                                                                                                                                                        | Install `~/.local/bin/servo` shim + symlink global skills (`servo-cli`, `servo-phase`, `servo-fast`, `servo-deliver`, `servo-review`, `servo-retro`); expose declarative machine-readable CLI schema (`agent-context` / `help`); verify configured `required` skills; track Orca worktrees & portfolio state (`fleet`); enforce single-writer claims (`SERVO_CLAIM`); hydrate repo rules, open `later`/bug issues, and Watch items                                                                     |
| **Green Flag & Plan**         | `greenflag <path> [--fast] [--review-plan] [--chat]`, `greenflag --component <n> [--pr <pr>] [--ask\|--item <id>]`, `plan check <plan>`, `plan bind <plan> <sha>`                                                                                                                                                                                                         | Local TTY confirmation stamping `approvals.sqlite` (`autoMerge: true` on TTY, `false` on `--chat`; pins `specBlob` in full mode or `planBlob` in `--fast`); validate & bind plan against pinned `specBlob`                                                                                                                                                                                                                                                                                             |
| **State & Prepare**           | `start [--accept]`, `status`, `prepare <step> [--agent <id>]`, `prepare fix --note <n>`                                                                                                                                                                                                                                                                                   | Compute deterministic `next.step` (`plan`, `check-plan`, `review-plan`, `task`, `check-task`, `publish`, `ci`, `review`, `fix-ci`, `fix-review`, `check-fix`, `update`, `ready`, `land`, `resolve`, `held`, `ask`, `done`). `prepare` deterministically resolves role(s), active agent/model/effort (honoring failover), pinned SHAs, full vs. `since` scope, saved notes, remaining live runs, and leased port env vars, writing ready-to-pass `--spec-file`s and emitting the dispatch manifest JSON |
| **Gates & Landing**           | `task <n>`, `fix`, `note <text>`, `dispatch record <id> ...`, `round plan\|ci\|review [--extra]`, `review <file>`, `ci [--wait]`, `ready`, `update`, `land [--ask\|--item <id>]`, `merge <pr> <--ask\|--item <id>>`, `park --item <id> --why <text> [--rest\|--flaky <issue>]`, `unpark`, `next [--check\|--backup\|--dry-run\|--posted <id> [--item <n>]\|--retry <id>]` | Enforce linear commits, immutable `specBlob`/`planBlob`, exact task checkboxes, protected/forbidden paths, `Differs from the spec:` / `Known gap:` + `Decided <n>:`, exact `dispatchId ↔ specFile` recording for Layer 3 audits, waiver/advice carry-forward, `ownMerge` proof, `pre_ready`/`pre_land` hooks, live `approvals.sqlite` check before auto-merge vs. `held`, and the archive + telemetry row of each run that `land` finishes                                                             |
| **GitHub, Leases & Failover** | `issue create <later\|bug\|enhancement>`, `board check\|sync <card>`, `lease acquire\|release\|list\|recover`, `failover set\|clear\|status`                                                                                                                                                                                                                              | Public-repo-scrubbed issue creation & dedup; opt-in Projects v2 readiness/status transitions (non-blocking on API errors); port/surface/benchmark/landing leases & live-worker-safe stale recovery; provider cooldown state for Claude → Antigravity failover                                                                                                                                                                                                                                          |
| **Retro, Watch & Telemetry**  | `retro resolve\|audit\|archive\|check-cleanup`, `prepare retro`, `watch list\|add\|bump\|remove`, `stats [--repo <name>] [--since <iso\|Nd>] [--limit <n>]`                                                                                                                                                                                                               | Resolve live/archived/PR-only runs + Orca transcript locators; run deterministic Layer 3 skill-attestation audit; archive a finished run, with its committed retro if there is one, + record telemetry; enforce 7-point teardown pre-flight before `orca worktree rm`; manage `lessons/watch.jsonl` atomically; query cross-repo telemetry                                                                                                                                                             |

### 5.3 Error Handling, Quota Failover & Hard Circuit Breakers

- **Hard Retry Caps (CLI-enforced):**
  - Autonomous plan-check rounds: max **3** (pure plan fixes only; a `spec gap` that has to be asked or an undeclared rule file escalates immediately).
  - CI fix rounds: max **3** (unrelated flakes receive **1** `gh run rerun --failed` per failure signature; a second hit escalates, unless the card can wait for the fix of a known flaky test, §4.3).
  - Review fix rounds: max **2** normal rounds + **1** extra round per run. The extra round needs no question if every open blocker has `addedBug: true`, which `servo round review` checks, and the `review-fixer` confirmed each one before fixing, which the Bot checks. For any other open blocker the owner has to allow it (`--extra`). A blocker that is still open after it goes to the owner in one `Needs you` card.
  - Landing laps: max **5** merges of `origin/<default_branch>`.
- **Quota Failover & Exhaustion Sleep:** When a `claude` worker escalates on a usage/rate limit, the Bot calls `servo failover set claude --until <reset-iso>` (0 retry rounds consumed, logged to `telemetry.sqlite`) and re-runs `servo prepare`, which emits the exact same `--spec-file` routed to `antigravity`. Once `<reset-iso>` passes, `servo prepare` automatically resumes routing to `claude`. If both providers are rate-limited, the Bot sets the Item to `Waiting` with a one-shot Orca reminder (`orca automations create --once --by <reset-iso>`) and wakes automatically on reset.
- **Crash & Stale-Lock Recovery:** All file/SQLite mutations are atomic (temp-file rename or `BEGIN IMMEDIATE`). After a crash or Mac reboot, `servo status` recomputes exact `next.step` from git + `run.json`. Stale writer claims (`writer.sqlite`) and resource leases (`resources.sqlite`) are recovered only after verifying no live worker owns them via `orca orchestration worker-list`.
- **Non-Blocking Board Sync:** Matching Groundly's rule, transient GitHub Projects v2 API errors warn and are recorded in history but never block a delivery or merge.

---

## 6. Repository Layout, Testing & Phased Development Plan

### 6.1 Repository Layout (`~/Developer/servo`)

```text
servo/
├── package.json                # Zero runtime deps; Bun >=1.5; check & test
├── tsconfig.json
├── bin/
│   └── servo.ts                # CLI entrypoint (shimmed to ~/.local/bin/servo)
├── src/
│   ├── adapters/
│   │   ├── git.ts              # git/gh runners, ownMerge, ancestry
│   │   ├── github.ts           # PRs, early short-job CI, ready, scrubbed issues
│   │   ├── board.ts            # Opt-in GitHub Projects v2, Component/Card, blockedBy
│   │   ├── codegraph.ts        # Builds and refreshes a worktree's CodeGraph index
│   │   ├── orca.ts             # Strictly read-only Orca queries (ports, worker-list, item events, M5 transcripts)
│   │   └── hooks.ts            # Fail-closed JSON stdin/stdout repo hook runner
│   └── core/
│       ├── cli-schema.ts       # Declarative CLI catalog (`agent-context`, `help`)
│       ├── config.ts           # .servo/config.toml (Bun.TOML.parse) + safe-path checks
│       ├── plan.ts             # Spec/plan parser (Must/Later/Human, ### Task N, headers)
│       ├── workspace.ts        # Worktree registration, branch kinds, phase locks
│       ├── claim.ts            # Per-worktree writer.sqlite single-writer lock
│       ├── approvals.ts        # Global approvals.sqlite (specBlob/planBlob + TTY gate)
│       ├── ask.ts              # Question codes and the owner's verified answer
│       ├── component.ts        # Approve a component, or merge its spec PR, by the owner's answer
│       ├── merge.ts            # Merge a PR that no delivery owns, by the owner's answer and under the land lock
│       ├── run.ts              # Full + fast-track state machine, planning/build/notes/rounds
│       ├── review.ts           # Core/full/extra coverage, narrowed rounds, waiver carry-forward
│       ├── land.ts             # update/land, ownMerge proof, pre_land hooks, land lock, merge vs hold
│       ├── skills.ts           # Trusted local skill resolver, role/glob matcher & evidence gate
│       ├── lean.ts             # Claude settings with which a worker starts small
│       ├── prepare.ts          # Deterministic dispatch planner + --spec-file renderer
│       ├── resources.ts        # Global resources.sqlite (ports, surface/bench locks, land queue)
│       ├── queue.ts            # Waiting cards, reservations and checks in resources.sqlite
│       ├── deliveries.ts       # Unfinished runs of a repository and the slots they use
│       ├── next.ts             # Choose and reserve the next action for approved work
│       ├── check.ts            # Scheduled checks, repeated failures and their health report
│       ├── park.ts             # Set a card aside for its owner, and continue it
│       ├── failover.ts         # Provider cooldown state (Claude → Antigravity)
│       ├── fleet.ts            # Read-only portfolio snapshot (`servo fleet`) for the Head
│       ├── retro.ts            # Resolve, Layer 3 audit, archive, 7-point cleanup pre-flight
│       ├── watch.ts            # Atomic global lessons/watch.jsonl ledger (`servo watch`)
│       └── telemetry.ts        # Cross-repo telemetry.sqlite metrics & `servo stats`
├── prompts/                    # Canonical provider-neutral briefs (planner, plan-checker,
│                               # implementer, ci-fixer, review-fixer, fixer, merge-resolver, retro,
│                               # and 8 universal reviewer roles)
├── skills/                     # Global skills installed via `servo setup`
│   ├── servo-cli/SKILL.md      # Agent CLI discovery & trust-boundary guide
│   ├── servo-phase/SKILL.md
│   ├── servo-fast/SKILL.md
│   ├── servo-deliver/SKILL.md  # Shared delivery rules + Worktree-Chat fallback
│   ├── servo-review/SKILL.md
│   └── servo-retro/SKILL.md
├── bot/
│   ├── SOUL.md                 # Thin `servo` Orca Bot playbook (Tier 2 per-phase delivery)
│   └── head/                   # Head Orca Bot: SOUL.md (Tier 1 overview) + settings.json (refused commands)
├── examples/
│   ├── groundly.config.toml    # Reference Groundly .servo/config.toml
│   └── schema-clash.hook.ts    # Extracted Groundly SCHEMA_VERSION pre_land hook
├── docs/
│   ├── spec.md                 # This architecture specification
│   └── plans/                  # Per-milestone implementation plans (M1–M5)
└── test/                       # Zero-network `bun test` unit + integration suite
```

### 6.2 Testing & Verification Strategy

- **Zero-Network Deterministic Suite (`bun test`):**
  - Ports and adapts `~/Developer/rig`'s 71 passing tests to Bun (real temporary Git repos/worktrees, fake `gh` recording every argv, PTY green-flag checks, fail-closed hook timeouts/malformed JSON, symlink/path-traversal defense, waiver carry-forward, `ownMerge` tamper rejection).
  - Adds coverage for `.servo/config.toml`, Spec-level Green Flag (`specBlob` → autonomous planning → `planBlob` binding), `--fast` and `--review-plan`, `servo prepare` dispatch determinism & `failover` routing, `src/core/skills.ts` (trusted skill path resolution, untrusted PR path rejection, conditional `ui_globs` matching, missing `required` skill refusal in `prepare`/`task`/`review`), `resources.sqlite` concurrency/landing locks, scrubbed `later`/bug issue creation, and opt-in `[github.board]` checks/sync (including non-blocking board failures).
- **Live Rehearsal Gate per Milestone:** Every milestone closes with a real end-to-end rehearsal on a disposable sandbox repository before pointing `servo` at production repositories.

### 6.3 Phased Development Plan (Decomposed into 5 Independent Milestones)

Each milestone gets its own dedicated implementation plan under `docs/plans/` and ships an independently testable capability:

| Milestone                                                                   | Scope                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | Exit Proof                                                                                                                                                                                                                                     |
| --------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M1 — Core CLI on Bun**                                                    | Port `rig`'s hardened deterministic core to Bun 1.5+ and `.servo/config.toml`; upgrade `approvals` & `run` for Spec-level Green Flag (`specBlob` → autonomous planning stages → `planBlob`), `--fast`, `--review-plan`, and `core` (4) vs. `full` (8) reviewer presets; add `servo setup` shim and Groundly example config + schema-clash hook.                                                                                                                                                                                                                                        | `bun run check && bun test` green across both a minimal zero-config repo and a Groundly-style fixture (with schema-clash hook).                                                                                                                |
| **M2 — Prompts, Skills Enforcement, `prepare` & Worktree-Chat Loop**        | Author canonical provider-neutral `prompts/` (generalized from Groundly's agents & review protocol), `src/core/skills.ts` (Layers 1 & 2: trusted path resolution, role/glob filtering, `servo skills check`, evidence gates in `task`/`review`), `src/core/prepare.ts` (`--spec-file` renderer + dispatch manifests), and global `skills/{servo-phase,servo-fast,servo-deliver,servo-review}` driving Orca CLI (`worktree`, `orchestration`, `browser`/`computer`/`emulator`).                                                                                                         | One real feature (including a UI task exercising conditional `impeccable` injection + evidence gate) delivered end-to-end on a disposable sandbox repo from Worktree Chat (`/phase` → `servo greenflag` → parallel Orca workers → merge/hold). |
| **M3 — `servo` Orca Bot, `watch-pr` & GitHub Board**                        | Add `src/adapters/board.ts` (opt-in Projects v2, Component/Card, docs-only shared spec PRs, `blockedBy`, `exclusive_labels`), scrubbed `servo issue create`, `servo context`, deterministic skill hooks (Layer 4 example hook), and `bot/SOUL.md` wired to a `servo` Orca Bot (Items, `Needs you`, `watch-pr`, `github.workflow_finished`).                                                                                                                                                                                                                                            | One real feature delivered completely hands-off by the `servo` Bot from `servo greenflag <spec>` through autonomous planning, build, real verification, parallel review, event-driven CI wait, and guarded merge/hold.                         |
| **M4 — 3-Tier Parallel Delivery, Leases, Failover & Agent Discoverability** | Add read-only `src/adapters/orca.ts` (`orca ports`, `worker-list`), `src/core/resources.ts` (`resources.sqlite`: disjoint port blocks, allowlisted exclusive `emulator`/`gui`/`benchmark`/`heavy-test` mutexes, automatic serialized per-repo `land:<repoRoot>` + `**Lands after:**` enforcement), `src/core/failover.ts` (shared Claude → Antigravity cooldown + reminder sleep), `src/core/fleet.ts` (`servo fleet`), `src/core/cli-schema.ts` (`servo agent-context`, `servo help`), `skills/servo-cli/SKILL.md`, and 3-tier per-phase Bot chat updates in `bot/SOUL.md`.           | Two concurrent phases run simultaneously in separate Orca worktrees with zero port/benchmark/landing clashes; simulated Claude rate limit fails over cleanly to Antigravity and resumes.                                                       |
| **M5 — Two-Tier `/retro`, Layer 3 Audit, Telemetry & Watch**                | Add read-only Orca transcript/search queries in `src/adapters/orca.ts`, `servo dispatch record` + pinned `historyFile`, `src/core/retro.ts` (`resolve`, Layer 3 `audit`, `archive`, `check-cleanup` + hardened `workspace remove`), `src/core/telemetry.ts` (4-table `telemetry.sqlite` + `servo stats` + live failover logging), `src/core/watch.ts` (`servo watch`), `servo prepare retro`, `prompts/retro.md`, and `skills/servo-retro/SKILL.md`. _(Follow-up Groundly PR adds `.servo/` to `~/Developer/groundly` keeping legacy `factory/` until the first Groundly card lands.)_ | `bun test` green + one real sandbox delivery across mixed Claude/Antigravity workers completes through `/servo-retro` (`audit`, `archive`, `stats`, `watch`, `check-cleanup`, `orca worktree rm`).                                             |
