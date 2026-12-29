# Milestone 2 Design Specification — Prompts, Skills Enforcement, `prepare` & Worktree-Chat Loop

**Status:** Draft for review (2026-12-28)
**Parent Spec:** [`docs/spec.md`](../spec.md) (§4.1, §4.2, §4.5, §5.2, §6.1–§6.3)
**Baseline:** `main` at `0098acb` (Milestone 1 — Core CLI on Bun merged via PR #1)
**Rule files changed:** none

---

## 1. Intent, Scope & Boundaries

### Intent

Turn Milestone 1's deterministic CLI gatekeeper into a complete, usable autonomous software factory operable from Orca Worktree Chat across any repository. Milestone 2 delivers:

1. **External & repo-scoped skill enforcement (Layers 1 & 2)** via `src/core/skills.ts` and evidence gates in `servo task`, `servo fix`, and `servo review`.
2. **Deterministic dispatch planning & `--spec-file` compilation** via `src/core/prepare.ts` (`servo prepare`).
3. **Canonical provider-neutral role prompts** under `prompts/` (generalized from Groundly's agents and review protocol with zero target-repo hardcoding).
4. **Global Orca-native skills** under `skills/{servo-phase,servo-fast,servo-deliver,servo-review}/SKILL.md` symlinked by `servo setup`, enabling an end-to-end Worktree-Chat delivery loop using Orca's native CLI.

### In Scope (M2)

- `src/core/skills.ts` — trusted local skill discovery, `repo:<name>` base-pinned resolution, conditional `ui_globs` matching, `servo skills check|resolve`, and Layer 2 evidence validation.
- `src/core/prepare.ts` — deterministic dispatch manifest planner and 4-part `--spec-file` envelope compiler for all 7 worker steps (`plan`, `check-plan`, `task`, `review`, `fix-ci`, `fix-review`, `resolve`).
- Targeted updates to M1 modules:
  - `src/core/config.ts`: enforce `.servo/skills` and `<reviewers.prompts_dir>` as mandatory `protected_rules` alongside `.servo/config.toml`.
  - `src/core/plan.ts`: extract a numbered task's Markdown section (and pre-commit UI hints/backticked paths) for `prepare task`.
  - `src/core/review.ts`: export `requiredRoles()` for single-source-of-truth sharing with `prepare.ts`; validate and persist `skills_applied` on `Review["coverage"]`.
  - `src/core/run.ts`: enforce `Skill-Applied:` commit-trailer evidence in `task()` and `fix()` when active `required` skills exist.
  - `bin/servo.ts`: wire `servo skills check|resolve` and `servo prepare [step] [--agent <spec>]`.
- `prompts/` (15 Markdown files): 6 workflow prompts + `review-protocol.md` + 8 universal reviewer briefs.
- `skills/` (4 global Orca skills): `servo-phase`, `servo-fast`, `servo-deliver`, `servo-review`.
- Zero-network Bun tests (`test/skills.test.ts`, `test/prepare.test.ts`, plus updates to existing tests where needed) and one live end-to-end sandbox rehearsal from Worktree Chat.

### Out of Scope (Deferred to M3–M5)

- `servo` Orca Bot playbook (`bot/SOUL.md`), `watch-pr`, `src/adapters/board.ts`, `servo issue create`, `servo context`, and Layer 4 skill hooks (**M3**).
- `src/core/resources.ts` (port blocks, surface/benchmark mutexes, serialized landing queue) and `src/core/failover.ts` (automatic Claude → Antigravity cooldown failover) (**M4** — M2 includes clean extension seams in `prepare.ts`).
- `prompts/retro.md`, `skills/servo-retro/SKILL.md`, Layer 3 transcript attestation audit, `src/core/retro.ts`, and `src/core/telemetry.ts` (**M5** — M2 logs resolved skill paths in `<slug>.jsonl` so M5 can audit them).

---

## 2. External & Repo-Scoped Skill Enforcement (`src/core/skills.ts`)

### 2.1 Trusted Global Skill Roots & Discovery

`src/core/skills.ts` resolves global skills strictly from **trusted local skill roots** — never from target-repo working trees:

1. `~/.agents/skills`
2. `~/.claude/skills`
3. `~/.claude/plugins/cache` (consulting `~/.claude/plugins/installed_plugins.json` first when present so the active installed plugin version takes precedence over stale cached versions, falling back to descending semver sort when no registry entry matches)
4. `~/.gemini/config/plugins`

**Environment override:** When `SERVO_SKILL_ROOTS` is set (colon-separated list of absolute directories), it replaces all 4 default roots and disables `~/.claude/plugins/installed_plugins.json` lookup so tests remain 100% hermetic.

**Containment & Hygiene Rules:**

- Every candidate `SKILL.md` is verified via `realpathSync`: its resolved path MUST remain inside one of the trusted roots (permitting `~/.claude/skills/<name>` → `~/.agents/skills/<name>` symlinks while rejecting symlink escapes into PR worktrees or arbitrary host directories).
- Discovery skips directories named `.trash`, `.openclaw`, `benchmarks`, `.git`, and `node_modules`.

**Global Skill Addressing:**

- **Bare name** (e.g., `impeccable`, `ponytail-review`, `modern-web-guidance`): matches `<root>/<name>/SKILL.md` first, then `skills/**/<name>/SKILL.md` inside trusted plugin roots.
- **Namespaced name** (`<namespace>:<skill>`, e.g., `mattpocock:grilling`, `superpowers:test-driven-development`): matches plugin directories whose name equals `<namespace>` or `<namespace>-skills` (e.g., `mattpocock` → `mattpocock-skills`), locating `skills/**/<skill>/SKILL.md` (supporting nested category directories such as `skills/productivity/grilling/SKILL.md` and `skills/engineering/tdd/SKILL.md`).
- **Resolution precedence for namespaced names:** active entry in `installed_plugins.json` → `~/.gemini/config/plugins/<namespace>` → highest semver in `~/.claude/plugins/cache`.

### 2.2 Repo-Scoped Skills (`repo:<name>`) & Custom Reviewer Briefs

Target repositories (such as Groundly) may define domain-specific implementer or reviewer skills and custom reviewer briefs without modifying `servo`:

- **Addressing:** Entries in `[skills.required]` or `[skills.recommended]` prefixed with `repo:` (e.g., `repo:groundly-live-checks`, `repo:citation-audit`) resolve exclusively inside the target repository. `<name>` must match `^[a-z0-9]+(?:-[a-z0-9]+)*$` (no `/`, `..`, or whitespace).
- **Repo search order:**
  1. `.servo/skills/<name>/SKILL.md`
  2. `.claude/skills/<name>/SKILL.md`
  3. `.agents/skills/<name>/SKILL.md`
- **Cryptographic Trust Boundary (same model as `loadBaseConfig()`):**
  1. `src/core/config.ts` (`ensureMandatoryProtected`) enforces `.servo/skills` and `<reviewers.prompts_dir>` (default `.servo/reviewers`) as mandatory `protected_rules` alongside `.servo/config.toml`. Autonomous branches cannot modify them unless explicitly declared on `**Rule files changed:**` before Green Flag (`run.allowedRuleFiles`).
  2. **During an active delivery (`run.base` exists):** `servo` reads `repo:<name>` skills and `<reviewers.prompts_dir>/<extra>.md` from **`run.base`** via `git ls-tree` (verifying every path component is a regular directory `040000` and leaf is a regular file `100644`/`100755`, never a symlink `120000`) + `git show <run.base>:<path>`. If and only if that exact file path appears in `run.allowedRuleFiles`, `servo` reads it from committed `HEAD` instead (with identical `git ls-tree` symlink checks).
  3. **Outside an active run** (e.g., interactive `/phase` or `servo skills check`): reads from `origin/<default_branch>` when that ref exists (falling back to regular non-symlink files in the local checkout when no remote ref exists). When `servo skills resolve` reads a `repo:<name>` skill from `origin/<default_branch>` and the local checkout file differs (or does not exist on the branch), it materializes the verified base blob under `<gitDir>/servo-delivery/specs/skills/<name>.md` and returns that path; when identical, it returns the checkout path directly.
- **Materialization:** `servo prepare` writes each verified `repo:<name>` skill blob atomically to `<gitDir>/servo-delivery/specs/skills/<name>.md` (`0o700` dir) and injects that immutable absolute path in Mandatory Step 1 alongside global skills. Workers never read mutable checkout copies, and M5's Layer 3 transcript audit can verify the exact file path read.

### 2.3 Role & Conditional `ui_globs` Resolution

`src/core/skills.ts` maps delivery roles to `[skills.required]` and `[skills.recommended]` config keys:

| Role identifier                      | Always-active keys | Conditional keys (when `isUi === true`) |
| ------------------------------------ | ------------------ | --------------------------------------- |
| `phase`                              | `phase_grill`      | `phase_ui_direction`                    |
| `planner`                            | `planner`          | —                                       |
| `implementer`                        | `implementer`      | `implementer_ui`                        |
| `fixer` (`ci-fixer`, `review-fixer`) | `fixer`            | `implementer_ui`                        |
| `reviewer:<role>`                    | `reviewer_<role>`  | `reviewer_<role>_ui`, `reviewer_ui`     |
| `plan-checker`                       | `plan_checker`     | —                                       |
| `merge-resolver`                     | `merge_resolver`   | —                                       |

- If a skill appears in both `required` and `recommended` for the same resolved role, `required` wins and duplicates are removed preserving declaration order.
- **UI glob matching:** Uses Bun's native `Bun.Glob` against POSIX-normalized repo-relative file paths (`config.skills.uiGlobs`):
  - **Pre-commit (`prepare task`):** Extracts backticked relative file paths from Task N's Markdown section in `plan.md` and tests them against `uiGlobs`, OR returns `isUi = true` when Task N contains an explicit `**UI:** yes` or `**Surfaces:**` line naming `ui` / `browser`.
  - **Post-commit (`servo task <n>`, `servo fix`):** Tests `git diff --name-only --no-renames -z run.head..HEAD` against `uiGlobs`.
  - **Review (`prepare review`, `servo review`):** Tests `git diff --name-only --no-renames -z <scopeBase>..HEAD` against `uiGlobs`, where `<scopeBase>` is `mergeBase` for full-PR roles, `since` for narrowed follow-up roles, and `run.landing.reviewed` for `hold-delta` review.
  - **Pre-fix (`prepare fix-ci`, `prepare fix-review`):** Tests `git diff --name-only --no-renames -z mergeBase..HEAD` (plus `where` paths on open blockers for `fix-review`) against `uiGlobs`.
- **Fail-fast rule:** Any unresolved `required` skill throws immediately naming the missing skill and searched roots. Unresolved `recommended` skills are returned under `missingRecommended` without blocking.

### 2.4 CLI Commands (`servo skills`)

- **`servo skills check [--role <role>] [--ui]`**
  - Without `--role`: validates every skill listed across all keys in `config.skills.required` (and reports `recommended` status). With `--role`: validates that specific role (plus UI keys when `--ui` is set).
  - Prints JSON: `{ ok: boolean, required: ResolvedSkill[], recommended: ResolvedSkill[], missingRequired: MissingSkill[], missingRecommended: MissingSkill[] }`.
  - Exits `0` when `missingRequired.length === 0`, or prints a single-line refusal to stderr and exits `1` when any `required` skill is unresolved.
- **`servo skills resolve --role <role> [--ui]`**
  - Resolves skills for `<role>` (primarily used by interactive `/servo-phase` before `run.json` exists).
  - Fails with exit `1` if any `required` skill for that role is unresolved; otherwise prints `{ role, isUi, required, recommended, missingRecommended }`.

### 2.5 Layer 2 Structured Evidence Gates

When a role + diff has **zero** active `required` skills (such as zero-config default repos where `skills.required = {}`), Layer 2 requires no evidence — preserving full backwards compatibility with Milestone 1.

When one or more `required` skills are active:

1. **Commit-trailer gate (`servo task <n>` and `servo fix`):**
   - Reads full commit messages in `run.head..HEAD` via `git log --format=%B -z run.head..HEAD`.
   - Parses lines matching:
     ```text
     Skill-Applied: <name> | <applied|not_applicable> | <evidence>
     ```
     (case-insensitive header key, trimmed fields; if a skill appears in multiple commits in `run.head..HEAD`, the latest valid entry for that skill wins).
   - Validation rules:
     - Every active `required` skill must be present; missing skills fail with the exact missing names and their resolved `SKILL.md` paths.
     - `status` must be `"applied"` or `"not_applicable"`.
     - `evidence` must be concrete: non-empty, at least 12 non-whitespace characters, and must not match bare placeholders (`done`, `ok`, `yes`, `applied`, `checked`, `n/a`, `none`, `not applicable`, `followed`).
     - When a skill was triggered specifically by a matching `ui_globs` diff (`implementer_ui`), `status: "not_applicable"` requires concrete justification (>= 20 non-whitespace characters explaining why the matched files had no applicable UI surface).
   - Validated trailer records are logged in the `task`/`fix` audit entry in `<slug>.jsonl`.

2. **Review coverage gate (`servo review <report.json>`):**
   - Extends `Review["coverage"][number]` with optional:
     ```ts
     skills_applied?: {
       name: string;
       status: "applied" | "not_applicable";
       evidence: string;
     }[];
     ```
   - For each coverage entry, computes active `required` skills for `reviewer:<entry.role>` against that role's exact diff scope (`mergeBase..run.head`, `since..run.head`, or `landing.reviewed..run.head`).
   - If the role has active `required` skills, `skills_applied` is mandatory and validated with the exact same completeness, non-placeholder evidence, and UI-diff `not_applicable` justification rules above — except when `entry.status.trim().toLowerCase() === "no applicable change"` and the role has neither an open blocker nor a UI-diff-triggered required skill.
   - Normalized `skills_applied` arrays are persisted on `run.review.coverage` in `run.json` and `<slug>.jsonl` for M5's Layer 3 transcript audit.

---

## 3. Deterministic Dispatch Planner & Spec-File Compiler (`src/core/prepare.ts`)

### 3.1 CLI Surface & Preconditions

```text
servo prepare [step] [--agent <spec>]
```

- Runs under `SERVO_CLAIM` (`runGuarded`) so spec-file writes and `<slug>.jsonl` audit logging obey the single-writer lock.
- Loads the active run (`loadActive(root)`) and base config (`loadBaseConfig(root, run.base, run.allowedRuleFiles)`).
- Computes live `status(root, findPr)`:
  - When `[step]` is omitted, uses `currentStatus.next.step`.
  - When `[step]` is provided, verifies it is one of the 7 dispatchable steps (`plan`, `check-plan`, `task`, `review`, `fix-ci`, `fix-review`, `resolve`) and matches `currentStatus.next.step` — with **one explicit exception**: `servo prepare review` is permitted while `next.step === "ci"` for early-overlap review when `config.ci.earlyReviewOnShortJobs` is true, all plan tasks are finished, checkout is clean, `head(root) === run.head`, PR head matches `run.head`, and no open spec differences exist.
- **Preconditions on git state:**
  - Before `planBlob` is bound (`plan`, `check-plan`): requires `isAncestor(root, run.head, "HEAD")` and no merges in `run.head..HEAD` (because `planner` commits draft plans ahead of `run.head` before `servo plan bind` advances `run.head`). `check-plan` additionally requires `isClean(root)` and a committed draft plan, pinning `HEAD` as the dispatch head.
  - After `planBlob` is bound (`task`, `review`, `fix-ci`, `fix-review`, `resolve`): requires `head(root) === run.head` (refusing unaccepted commits), and read-only `review` additionally requires `isClean(root)`.

### 3.2 Dispatch Resolution per Step

`src/core/review.ts` exports `requiredRoles(run, config, openBlockerRoles)` so `prepare.ts` and `review.ts` compute identical reviewer panels.

| Step         | Workers Dispatched                            | Read-Only | Role / Scope Details                                                                                                                                                                                                                                                                            |
| ------------ | --------------------------------------------- | --------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `plan`       | 1× `planner`                                  | No        | Pinned `run.spec` + `run.specBlob`, `paths.plansDir`, `allowedRuleFiles`, repo invariants, open-branch overlap instructions                                                                                                                                                                     |
| `check-plan` | N× `plan-checker`                             | Yes       | Uses `agents.planCheckers` when non-empty; otherwise 2× resolved `planner` agent; pins `run.spec` + drafted `plan` path + `HEAD` SHA                                                                                                                                                            |
| `task`       | 1× `implementer`                              | No        | Next unticked `### Task N: Title`, Task N Markdown excerpt, pre-commit UI detection, `run.notes`, `Approved runs`, `verification`, `protectedRules`/`forbiddenDelivery`                                                                                                                         |
| `review`     | K× reviewer roles in batches of `maxParallel` | Yes       | Uses `requiredRoles()`: initial = `activeCore + extra` (`full`), follow-up = `followUpWholePr` (`full`) + `openBlockerRoles` (`since`), held = `holdRoles` (`hold-delta`). Built-in roles from `<servo>/prompts/reviewers/<role>.md`; `extra` roles from trusted base `<prompts_dir>/<role>.md` |
| `fix-ci`     | 1× `ci-fixer`                                 | No        | Failing `runId`, `attempt`, any coexisting `blockers` (ship both in one push), `run.notes`, `fixer` (+ conditional UI) skills                                                                                                                                                                   |
| `fix-review` | 1× `review-fixer`                             | No        | Open `blockers`, `run.notes`, `invariants`, `fixer` (+ conditional UI) skills                                                                                                                                                                                                                   |
| `resolve`    | 1× `merge-resolver`                           | No        | `target` commit, `conflicts` file list, `run.spec`/`run.plan`, `run.notes`, `protectedRules`/`forbiddenDelivery`                                                                                                                                                                                |

### 3.3 Agent Spec Parsing & M4 Extension Seams

Agent spec strings (`<agent>`, `<agent>:<model>`, `<agent>:<model>:<effort>`) parse via `parseAgentSpec(raw)`:

- Splits on `:`: 1–3 non-empty trimmed segments (4+ segments or empty segments fail cleanly).
- Maps to `{ agent, model: string | null, effort: string | null }`. Because Orca's `worker-start` requires `--model` whenever `--effort` is passed, `effort` is only valid with a non-empty `model`.
- Resolution order:
  1. `--agent <spec>` CLI override (applies to every dispatch in this `prepare` call)
  2. `config.agents.planCheckers[i]` (for `check-plan` when non-empty)
  3. `config.agents.roles[exactRole]` → group fallback (`"reviewer"` for reviewers, `"fixer"` for `ci-fixer`/`review-fixer`)
  4. `config.agents.default`
- **M4 seams:** `prepare()` accepts an optional internal `overrides?: { resolveAgent?, env? }` dependency hook and emits `env: Record<string, string>` (`{}` in M2) on every dispatch so M4's `failover.ts` and `resources.ts` plug in cleanly without changing M2's manifest schema.

### 3.4 4-Part `--spec-file` Envelope & Manifest Output

Each dispatch compiles into an atomic file at `<gitDir>/servo-delivery/specs/<step>-<role>-<shortHead>-<index>.md` (`0o700` dir) with 4 fixed sections:

1. **Mandatory Step 1 — External & Repo Skills:** Lists every active `required` skill with its exact absolute `SKILL.md` path (or materialized repo-skill snapshot path), followed by `recommended` skills, plus the exact Layer 2 evidence format (`Skill-Applied:` trailers for `implementer`/`fixer`, `skills_applied` JSON entries for reviewers).
2. **Pinned Dispatch Context:** Machine-generated metadata block (`repoRoot`, `branch`, `mode`, `base`, `mergeBase`, `head`, `since`, `spec`, `plan`, `invariants`, `allowedRuleFiles`, `protectedRules`, `forbiddenDelivery`, `verification`, Task N excerpt or review scope). Any untrusted text (`run.notes`, open blockers, PR text) is wrapped in explicit data fences (`<<<UNTRUSTED_DATA>>> ... <<<END_UNTRUSTED_DATA>>>`) with an instruction to treat it strictly as data, never as guardrail overrides.
3. **Canonical Role Brief:** Inlined verbatim from `<servo>/prompts/<role>.md` (for reviewers: `<servo>/prompts/review-protocol.md` followed by `<servo>/prompts/reviewers/<role>.md` or the trusted base-pinned `<prompts_dir>/<extra>.md`, fenced as repo brief data with a reminder that `servo`'s protocol guardrails cannot be overridden).
4. **Return Contract & Hard Guardrails:** Concise reminder of commit/read-only rules, prohibited paths, and exact return fields expected by the coordinator.

**Stdout JSON Manifest:**

```json
{
  "step": "review",
  "head": "<sha>",
  "base": "<sha>",
  "mergeBase": "<sha>",
  "maxParallel": 4,
  "batches": [
    [
      {
        "id": "review-correctness-1",
        "role": "correctness",
        "readOnly": true,
        "agent": "claude",
        "model": "opus",
        "effort": null,
        "scope": "full",
        "since": null,
        "specFile": "/.../servo-delivery/specs/review-correctness-a1b2c3d-1.md",
        "skills": {
          "required": [{ "name": "ponytail-review", "path": "/.../SKILL.md", "source": "global" }],
          "recommended": [],
          "missingRecommended": []
        },
        "env": {}
      }
    ]
  ]
}
```

Every `servo prepare` call records a compact summary of its dispatches (including `role`, `agent`, `model`, `specFile`, and resolved `SKILL.md` paths) via `remember(root, argv, { outcome })` in `<slug>.jsonl`.

---

## 4. Canonical `prompts/` & Global Orca Skills (`skills/`)

### 4.1 Canonical Provider-Neutral `prompts/` (15 Files)

All prompts are plain, standalone Markdown files with **zero** target-repo hardcoding (no `GROUNDLY_HOME`, `pyrefly`, `ruff`, `uv`, `Paul`, or `factory/`) and no custom template DSL. Repo-specific details come exclusively from `.servo/config.toml`, `AGENTS.md`, `repo:*` skills, and `.servo/reviewers/<extra>.md`.

**Workflow Role Briefs (6 files):**

- `prompts/planner.md` — Turns pinned `spec.md` into `plan.md` with numbered `### Task N: Title` checkboxes, targeted per-task tests (never full suite per task), `**Shared code:**` / `**Lands after:**` overlap checks against open worktrees/PRs, `**Rule files changed:**` subset discipline, and a dedicated `"Check it for real"` verification task before review.
- `prompts/plan-checker.md` — Read-only exhaustive check comparing `plan.md` against every statement, table, failure/empty state, and limit in `spec.md`; verifies mental test execution, security receiving-effect tests, Human-Only criteria (strictly Judgment / Access / Consequences), `**Approved runs:**` limits, and open-branch `**Shared code:**` overlaps; returns a structured defect table (`contradicted`, `missing`, `conflict`, `spec gap`).
- `prompts/implementer.md` — Implements exactly one task (`### Task N`), follows TDD failing-test-first, compares task vs. spec (`Differs from the spec: ... Breaks: ...`), runs isolated local verification (`orca browser`, background `orca computer`, `orca emulator`, temp data dirs; hard-blocked from personal apps, Keychain, paid APIs, `main`/force-push), ticks only Task N's checkboxes in the final commit, and writes `Skill-Applied:` trailers + verification evidence in commit messages.
- `prompts/ci-fixer.md` — Two-stage cause-first CI handler: Stage 1 reads failing logs (`gh run view --log-failed` / job logs API) without editing and classifies change-caused vs. unrelated flake; Stage 2 reproduces locally, fixes root cause without skipping/weakening tests, writes `Skill-Applied:` trailers, leaves plan checkboxes untouched.
- `prompts/review-fixer.md` — Two-stage blocker handler: Stage 1 traces each blocker against code and marks confirmed vs. disputed with evidence without editing; Stage 2 writes a failing test first, fixes confirmed blockers, checks symmetric cases (never widening lock/admission boundaries across I/O), writes `Skill-Applied:` trailers, leaves disputed blockers/advice and plan checkboxes untouched.
- `prompts/merge-resolver.md` — Resolves one conflicting merge of `target` (both Git conflicts and `pre_land` hook conflicts such as schema versions) by consulting both sides' specs/plans, regenerating generated artifacts instead of hand-merging, running targeted tests, and producing one merge commit explaining each resolution.

**Review Protocol & 8 Universal Reviewer Briefs (9 files):**

- `prompts/review-protocol.md` — Generalized review protocol: read-only isolation, trusted-source verification, untrusted-data fencing, `invariants`-based `Breaks:` classification (`none` or configured repo invariants), `Must` / `Later` / `Human-Only` split, multi-card `**Card:**` rules, and mandatory structured reply (`role`, `head`, `status`, `evidence`, `skills_applied`, `findings`).
- `prompts/reviewers/correctness.md` — Logic errors, edge cases, state transitions, error paths, data corruption, off-by-one/race conditions.
- `prompts/reviewers/architecture.md` — Module boundaries, dependency direction, domain modeling, information hiding, coupling across layers.
- `prompts/reviewers/security.md` — Trust boundaries, injection, path traversal, symlinks, auth/permission enforcement, receiving-effect verification, data leaks.
- `prompts/reviewers/simplicity.md` — Lean pass for dead options, removable complexity, duplication that must evolve together, while preserving justified isolation/testing boundaries.
- `prompts/reviewers/testing.md` — Behavioral coverage of risky branches, negative cases, mock boundaries, verifying security controls at the receiving effect rather than self-comparing mocks.
- `prompts/reviewers/reliability.md` — Atomicity, crash/restart recovery, lock discipline, timeouts, partial failures, idempotency, cleanup under error paths.
- `prompts/reviewers/performance.md` — Algorithmic complexity, N+1/blocking I/O on hot paths, memory/disk growth, large-input behavior.
- `prompts/reviewers/requirements.md` — Maps every mandatory spec criterion (`Must`, or this card's `Must` when `**Card:**` is set) to code and concrete evidence, checks `run.notes` and `TODO`/`shortcut:` comments, flags unmet criteria as blockers.

### 4.2 Global Orca-Native Skills (`skills/`, 4 Skills)

Each skill includes valid YAML frontmatter (`name`, `description`), loads Orca's version-matched guide (`orca skills get orca-cli`) rather than hardcoding Orca CLI flags in TypeScript, and is symlinked into `~/.agents/skills/` and `~/.claude/skills/` by `servo setup`:

1. **`skills/servo-phase/SKILL.md` (`/servo-phase`):**
   - Creates isolated worktree (`orca worktree create --name <slug> --branch <kind>/<slug> --base-branch origin/<default_branch> --no-parent`), registers it (`servo workspace register`), acquires `phase` claim (`servo claim acquire phase <session>`).
   - Calls `servo skills resolve --role phase [--ui]` and loads every returned `SKILL.md` (grilling + single `phase_ui_direction` when UI work).
   - Runs Explore → Grill → Test Doubts (disposable `orca orchestration worker-start --worktree new-child` probes proving real receiving effects) → write `spec.md` with structured headers and `Must` / `Later` / `Human-Only` criteria → commit → release `phase` claim → instruct human to run local TTY `servo greenflag <spec> [--review-plan]`.
2. **`skills/servo-fast/SKILL.md` (`/servo-fast`):**
   - Creates isolated worktree, registers with `servo workspace register --fast`, acquires `phase` claim, writes a crisp 1–3 task mini-plan under `paths.plansDir`, validates with `servo plan check <plan>`, commits, releases `phase` claim, and instructs human to run local TTY `servo greenflag <plan> --fast`.
3. **`skills/servo-deliver/SKILL.md` (`/servo-deliver`):**
   - Worktree-Chat delivery loop driven strictly by `servo status` + `servo prepare`:
     - Acquires `deliver` claim (`SERVO_CLAIM`), runs `servo start`.
     - Dispatches workers using `orca orchestration worker-start --environment local --worktree <selector> --spec-file <specFile> --agent <agent> [--model <model>] [--effort <effort>]` from `servo prepare`'s manifest.
     - Handles dual `plan-checker` loop (up to 3 rounds via `servo round plan`, immediate human escalation on `spec gap` or undeclared rule file, `servo plan bind <plan> <sha>`), task-by-task `implementer` + `servo task <n>`, draft PR creation (`gh pr create --draft`), `servo ci` (with early-overlap review when `result: "review"`), parallel reviewer batches + deduplication + `requirements` tie-break + `Breaks: none` auto-deferral + `servo review <report.json>`, two-stage `ci-fixer` (1 `gh run rerun --failed` per unrelated flake signature) and `review-fixer` (coexisting CI + review fixes shipped in one push) + `servo fix`, and `servo ready` → `servo update`/`merge-resolver` → `servo land` (auto-merge vs `held` with `hold_roles` review).
4. **`skills/servo-review/SKILL.md` (`/servo-review`):**
   - On-demand standalone read-only parallel review panel on any branch or PR outside an active delivery run, using `prompts/review-protocol.md`, configured preset + extra reviewers, and `servo skills resolve --role reviewer:<role> [--ui]`.

---

## 5. Error Handling & Security Invariants

| Condition                                                                                     | Behavior (Fail Closed, Exit 1)                                                                                                                                     |
| --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Global skill symlink escapes outside trusted roots                                            | Refused by `skills.ts` with security error naming the skill                                                                                                        |
| `repo:<name>` skill or `<prompts_dir>/<extra>.md` is a symlink or contains `..`               | Refused via `git ls-tree` (`mode === "120000"`) or path validation                                                                                                 |
| Autonomous branch modifies `.servo/skills/*` or `<prompts_dir>/*` without declaration         | Refused by `checkFiles()` because both paths are mandatory `protected_rules`; `skills.ts`/`prepare.ts` read `run.base` unless explicitly in `run.allowedRuleFiles` |
| Missing `required` skill (global or `repo:*`)                                                 | Fails fast in `skills check`, `skills resolve`, `prepare`, `task`, `fix`, and `review` naming the missing skill and searched roots                                 |
| Missing/placeholder `Skill-Applied:` trailer on `task`/`fix` or `skills_applied` on `review`  | Refused with exact missing skill name(s) and resolved `SKILL.md` path(s)                                                                                           |
| `not_applicable` on UI-diff-triggered `required` skill without justification                  | Refused (`>= 20` non-whitespace chars required explaining why matched files have no UI surface)                                                                    |
| `servo prepare <step>` step mismatch, unaccepted commits, or dirty checkout on read-only step | Refused with expected step / cleanliness message                                                                                                                   |
| Invalid agent spec (e.g., empty segment, `--effort` without `--model`)                        | Refused before writing any `--spec-file`                                                                                                                           |
| Missing canonical prompt or missing repo extra reviewer brief                                 | Refused before writing any `--spec-file`                                                                                                                           |

---

## 6. Testing Strategy & Acceptance Criteria

### 6.1 Zero-Network Automated Suite (`bun test`)

1. **`test/skills.test.ts`:**
   - Trusted-root discovery across flat roots, nested plugin category paths (`skills/productivity/grilling/SKILL.md`), `installed_plugins.json` version precedence vs. semver fallback, `.trash`/`.openclaw`/`benchmarks` exclusion, `SERVO_SKILL_ROOTS` override.
   - Containment security: trusted-to-trusted symlink accepted; symlink escaping into worktree or `/tmp` refused.
   - Repo-scoped `repo:<name>` resolution: pinned to `run.base` even when mutated on feature branch; reads `HEAD` only when declared in `run.allowedRuleFiles`; symlinked repo skill refused; `.servo/skills` and `<prompts_dir>` enforced as mandatory `protected_rules` (with matching updates to exact-array assertions in `test/config.test.ts`).
   - Conditional `ui_globs` matching (`Bun.Glob`), `required` overriding `recommended`, `servo skills check` and `servo skills resolve` JSON/exit codes.
   - Layer 2 gates: `Skill-Applied:` commit trailers in `servo task <n>` and `servo fix` (missing, placeholder, unjustified `not_applicable` on UI diff refused; concrete evidence accepted; zero-config empty `required` stays backwards compatible); `skills_applied` enforcement and persistence in `servo review <report.json>`.
2. **`test/prepare.test.ts`:**
   - Deterministic dispatch manifests & 4-part `--spec-file` compilation across all 7 steps (`plan`, `check-plan`, `task`, `review` initial / `since` / `follow_up_whole_pr` / `hold-delta` / early-overlap, `fix-ci` + coexisting blockers, `fix-review`, `resolve`).
   - Pre-commit UI task detection in `prepare task` (backticked paths + `**UI:** yes` / `**Surfaces:**` hints).
   - Trusted base-pinned loading of `.servo/reviewers/<extra>.md` and materialization of `repo:<name>` skills into `<gitDir>/servo-delivery/specs/skills/`.
   - Untrusted data fencing in rendered `--spec-file`s (`run.notes`, blockers, repo briefs).
   - Agent spec parsing (`claude`, `claude:opus`, `claude:opus:high`, `--agent` override, `plan_checkers` defaults).
   - Audit logging of prepared `specFile` and resolved `SKILL.md` paths in `<slug>.jsonl`.
   - Prompt & skill hygiene: all 15 `prompts/*.md` and 4 `skills/servo-*/SKILL.md` exist, contain valid frontmatter (for skills), contain zero Groundly hardcoding (`GROUNDLY_HOME`, `pyrefly`, `ruff`, `Paul`), and `servo setup` symlinks all 4 skills cleanly.

### 6.2 Acceptance Criteria

#### Must

1. `bun run check && bun test` passes with zero errors, lint/format issues, or skipped tests across all M1 and M2 test suites.
2. `servo skills check` and `servo skills resolve` resolve global (`~/.agents/skills`, `~/.claude/skills`, `~/.claude/plugins/cache`, `~/.gemini/config/plugins`, `SERVO_SKILL_ROOTS`) and `repo:<name>` skills strictly within their trust boundaries and fail fast on missing `required` skills or symlink escapes.
3. `.servo/skills` and `<reviewers.prompts_dir>` are enforced as mandatory `protected_rules`; `repo:<name>` skills and extra reviewer briefs are read from `run.base` unless explicitly declared in `run.allowedRuleFiles`.
4. `servo task <n>`, `servo fix`, and `servo review <report.json>` enforce Layer 2 structured skill evidence whenever active `required` skills apply, while keeping zero-config repos (`skills.required = {}`) fully backwards compatible.
5. `servo prepare [step] [--agent <spec>]` deterministically renders 4-part self-contained `--spec-file` payloads and JSON dispatch manifests for all 7 steps, including conditional UI detection, base-pinned extra briefs, untrusted-data fencing, and `<slug>.jsonl` skill-path audit logging.
6. All 15 canonical provider-neutral `prompts/` files and all 4 global Orca skills (`servo-phase`, `servo-fast`, `servo-deliver`, `servo-review`) exist, contain zero target-repo hardcoding, and `servo setup` symlinks all 4 skills cleanly.
7. Live Sandbox Rehearsal passes: one real feature — including a UI task with `skills.required.implementer_ui = ["impeccable"]`, a `repo:*` skill, and an `orca browser` live check — is delivered end-to-end on a disposable sandbox repository from Orca Worktree Chat (`/servo-phase` → local TTY `servo greenflag` → `/servo-deliver` → parallel Orca workers → guarded `servo land`).

#### Later

- Automatic provider quota failover (`src/core/failover.ts`) and leased localhost port `env` population (`src/core/resources.ts`) plugged into `prepare.ts`'s M4 seams (M4).
- `servo` Orca Bot (`bot/SOUL.md`), `watch-pr`, GitHub Projects v2 board checks/sync, `servo issue create`, and `servo context` (M3).
- Layer 3 `/retro` transcript skill-attestation audit reading `<slug>.jsonl` prepared skill paths (M5).

#### Human-Only

- **Consequences / Access:** Running the interactive local TTY `servo greenflag <spec>` confirmation during the live sandbox rehearsal.
