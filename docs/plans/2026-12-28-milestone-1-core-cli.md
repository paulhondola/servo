# `servo` Milestone 1 — Core CLI on Bun Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the standalone, zero-dependency Bun TypeScript `servo` CLI core in `~/Developer/servo` by porting and evolving `~/Developer/rig`'s hardened deterministic engine onto `.servo/config.toml`, adding Spec-level Green Flag (`specBlob` → autonomous planning stages → `planBlob`), `--fast` mode, `--review-plan`, `core` (4) vs. `full` (8) reviewer presets, and `servo setup`, verified end-to-end against both a zero-config repo and a Groundly-style fixture.

**Architecture:** Three clean internal layers inside `~/Developer/servo`: `src/adapters/` wraps `git`, `gh`, and fail-closed repo hooks; `src/core/` holds pure deterministic config parsing (`Bun.TOML.parse`), spec/plan parsing, worktree/claim/approval SQLite stores, the full + fast-track delivery state machine, preset-driven review validation, guarded landing, and `setup`; `bin/servo.ts` exposes every M1 subcommand with JSON stdout and single-sentence stderr refusals on exit code `1`. Per-worktree state lives under `<git-dir>/servo-delivery/`; per-repo locks/archives live under `<common-git-dir>/servo-delivery/`; global approvals and optional user-wide defaults live under `$SERVO_STATE_HOME` (default `~/.local/state/servo/`).

**Tech Stack:** Bun >= 1.5 (native TypeScript execution, built-in `Bun.TOML.parse`, built-in `node:sqlite`, built-in `bun test`), TypeScript (`tsc --noEmit` with `@types/bun` and `@types/node` in `devDependencies` only), zero runtime dependencies, `git`, and `gh` CLI.

**Spec:** [docs/spec.md](../spec.md)

## Global Constraints

- Zero runtime npm dependencies (`dependencies` omitted in `package.json`); dev tooling only (`typescript`, `@types/bun`, `@types/node`).
- Bun >= 1.5 native TypeScript execution (`"type": "module"`, `strict: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`, `noEmit: true`); zero build step required to run `bin/servo.ts`.
- All tests run via `bun test` with zero network access: real temporary Git repos/worktrees and fake `gh` executables on `PATH` that record every received argv.
- Global state root defaults to `~/.local/state/servo/` (mode `0o700`) and honors `SERVO_STATE_HOME` when set (used by tests to avoid touching user state).
- Every refusal throws an `Error` with one plain-English sentence; `bin/servo.ts` prints formatted JSON to stdout on success and one line to stderr with `process.exitCode = 1` on failure.
- Zero `rig` or Groundly-specific identifiers (`rig-delivery`, `RIG_CLAIM`, `SCHEMA_VERSION`, `study data`, `citations`, `macos-models`, `grounding`) anywhere in `src/` or `bin/`; all repo specifics come from `.servo/config.toml` or repo hooks.
- No `src/adapters/orca.ts` in M1 (Approach A keeps Orca CLI invocation in `skills/` and `bot/SOUL.md`).

## Review Focus

1. **Spec tampered or undeclared rule file introduced during autonomous planning:** Modifying `spec.md` after `servo greenflag`, or an autonomous `planner` listing a protected rule file on `plan.md` that was not declared on the approved `spec.md`, must make `plan bind`, `task`, and `land` refuse rather than proceeding or auto-merging (`test/approvals.test.ts`, `test/run.test.ts`, `test/land.test.ts`).
2. **Non-TTY / agent self-approval attempt:** Running `servo greenflag` with non-TTY stdin (even with `--yes` or `--fast`) must be refused for `autoMerge: true`; `--chat` is the sole non-TTY path and always stores `autoMerge: false` (`test/approvals.test.ts`, `test/cli-e2e.test.ts`).
3. **Malformed TOML, path traversal, or symlinked config/spec/plan files:** Invalid `.servo/config.toml` or `defaults.toml`, any configured path containing `..` or a leading `/`, or a symlinked config, spec, or plan file must fail closed before running git or hooks (`test/config.test.ts`, `test/run.test.ts`).
4. **Malformed, crashing, or timed-out repo hook:** A `pre_plan_check`, `pre_ready`, or `pre_land` hook emitting invalid JSON, empty conflicts, exiting non-zero without structured JSON, or exceeding its timeout must fail closed (`test/plan-hooks.test.ts`, `test/land.test.ts`).
5. **Waived blocker dropped/downgraded in follow-up review, or `--review-plan` pause bypassed:** Re-filing a previously waived blocker as `advice` or `deferred` must preserve the waiver so `servo land` still holds the PR; a run stamped with `reviewPlan: true` must pause at `next.step === "review-plan"` and refuse `task` until explicitly accepted via `servo start --accept` (`test/review-github.test.ts`, `test/run.test.ts`, `test/land.test.ts`).

---

## File Structure

| Path                                                             | Responsibility                                                                                                                                                                                        |
| ---------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `package.json`, `tsconfig.json`, `.gitignore`                    | Bun >= 1.5 native TS config, `bin.servo`, `bun run check` (`tsc`) & `bun test`                                                                                                                        |
| `src/adapters/git.ts`                                            | `git`/`gh` subprocess runners, `fetchMain`, `ownMerge`, `head`, `branch`, `isClean`, `isAncestor`, `requireCondition`                                                                                 |
| `src/core/config.ts`                                             | `.servo/config.toml` + optional `$SERVO_STATE_HOME/defaults.toml` loader via `Bun.TOML.parse`, reviewer presets (`core` 4 vs. `full` 8), safe-path & symlink validation                               |
| `src/adapters/hooks.ts`                                          | Uniform JSON stdin/stdout repo hook runner (`/bin/sh -c`) with 30s timeout and fail-closed parsing                                                                                                    |
| `src/core/plan.ts`                                               | Fenced-code-safe Markdown parser for `spec.md` headers/criteria and `plan.md` (`### Task N`, checkboxes, `ruleFiles`, `landsAfter`, `sharedCode`, `card`, `approvedRuns`, `takesOver`)                |
| `src/core/workspace.ts`                                          | Worktree discovery, `registerWorkspace` (for Orca-created worktrees), headless `ensureWorkspace`, branch kind checks, `phase.json` (`mode`, `spec`, `plan`, `card`), per-phase SQLite inventory locks |
| `src/core/claim.ts`                                              | Single-writer per-worktree SQLite lock (`writer.sqlite`) and `withClaim` write guard                                                                                                                  |
| `src/core/approvals.ts`                                          | Global `$SERVO_STATE_HOME/approvals.sqlite` Green-Flag ledger keyed by `(repoRoot, branch, artifactPath, artifactBlob, mode)` with `autoMerge`, `reviewPlan`, `allowedRuleFiles`, and TTY gate        |
| `src/core/run.ts`                                                | Delivery state machine (`run.json`, `<slug>.jsonl`, full autonomous planning + fast-track modes, `draftPlan`, `registerPhasePlan`, `start`, `task`, `fix`, `note`, `round`, `status`)                 |
| `src/adapters/github.ts`                                         | `gh` PR lookup, `ciRun`, early-review `ci` loop (`workflow`, `slowJobs`), `ready` (`pre_ready` hooks, race-safe undo)                                                                                 |
| `src/core/review.ts`                                             | Preset-aware review gate (`core`/`full` + `extra`, narrowed follow-ups, `follow_up_whole_pr`, `hold_roles`, `invariants`, deferrals, waiver & advice carry-forward)                                   |
| `src/core/land.ts`                                               | `update` & `land` (`ownMerge` proof, `pre_land` hooks, `LAPS <= 5`, live `approvals.sqlite` + `specBlob`/`planBlob` check before auto-merge vs. `held`)                                               |
| `src/core/setup.ts`                                              | Global `~/.local/bin/servo` Bun-pinned shim installer, skill directory symlinker, and environment probe (`bun`, `git`, `gh`, `orca`)                                                                  |
| `bin/servo.ts`                                                   | Global CLI entrypoint dispatching all M1 commands                                                                                                                                                     |
| `examples/groundly.config.toml`, `examples/schema-clash.hook.ts` | Reference Groundly `.servo/config.toml` + extracted `SCHEMA_VERSION` hook exercised by E2E tests                                                                                                      |
| `test/*.test.ts`                                                 | Zero-network `bun test` unit and real-git + fake-`gh` integration suite                                                                                                                               |

---

### Task 1: Package Setup, Git Adapter & `.servo/config.toml` Loader

**Files:**

- Create: `package.json`, `tsconfig.json`, `.gitignore`
- Create: `src/adapters/git.ts`
- Create: `src/core/config.ts`
- Test: `test/config.test.ts`

**Interfaces:**

- Consumes: Bun built-ins (`Bun.TOML.parse`), Node built-ins (`node:child_process`, `node:fs`, `node:os`, `node:path`)
- Produces:
  - `src/adapters/git.ts`:
    - `export function git(root: string, ...args: string[]): string`
    - `export function gh(root: string, ...args: string[]): string`
    - `export function fetchMain(root: string, defaultBranch?: string): void`
    - `export function ownMerge(root: string, ours: string, theirs: string): string | null`
    - `export function head(root: string): string`
    - `export function branch(root: string): string`
    - `export function isClean(root: string): boolean`
    - `export function isAncestor(root: string, older: string, newer: string): boolean`
    - `export function requireCondition(condition: unknown, message: string): asserts condition`
  - `src/core/config.ts`:
    - `export const CORE_REVIEWERS: readonly string[]` (`["correctness", "requirements", "security", "testing"]`)
    - `export const FULL_REVIEWERS: readonly string[]` (`["correctness", "architecture", "security", "simplicity", "testing", "reliability", "performance", "requirements"]`)
    - `export type ReviewerPreset = "core" | "full"`
    - `export interface ServoConfig` (all sections from Spec Section 3: `schemaVersion`, `name`, `defaultBranch`, `branchKinds`, `invariants`, `paths`, `ci`, `reviewers` including `preset` and resolved `activeCore`, `agents`, `verification`, `hooks`, `skills`, `github` + `github.board`)
    - `export const DEFAULT_CONFIG: Omit<ServoConfig, "name">`
    - `export function stateHome(): string` (`process.env.SERVO_STATE_HOME` or `join(homedir(), ".local", "state", "servo")`)
    - `export function loadConfig(root: string): ServoConfig`

- [ ] **Step 1: Create `package.json`, `tsconfig.json`, `.gitignore` and install devDependencies**

`package.json`: `"name": "servo"`, `"private": true`, `"type": "module"`, `"bin": { "servo": "./bin/servo.ts" }`, `"scripts": { "check": "tsc", "test": "bun test" }`, `devDependencies`: `typescript`, `@types/bun`, `@types/node` (no `dependencies`).
`tsconfig.json`: strict ESNext/Bundler or NodeNext with `strict: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`, `noEmit: true`, `types: ["bun", "node"]`, `include: ["bin", "src", "test", "examples"]`.
`.gitignore`: `node_modules/`, `.codegraph/`.
Run: `bun install`

- [ ] **Step 2: Write the failing tests in `test/config.test.ts`**

Using `bun:test` (`describe`, `test`, `expect`) and isolated temp directories + `SERVO_STATE_HOME`:

1. `returns zero-config defaults when .servo/config.toml is absent` — asserts `name === basename(root)`, `reviewers.preset === "core"`, `reviewers.activeCore` equals `CORE_REVIEWERS` (4 roles), `invariants` equals `["main path", "data integrity", "privacy", "security"]`, `paths.specsDir === "docs/specs"`, `paths.plansDir === "docs/plans"`, `github.board.enabled === false`, and default `skills.recommended` contains the spec's default role bindings while `skills.required` is empty.
2. `merges user defaults.toml under repo .servo/config.toml` — writes `$SERVO_STATE_HOME/defaults.toml` promoting `implementer` skills to `required` and setting `agents.failover = "antigravity"`, then overrides `reviewers.preset = "full"` and `reviewers.extra = ["grounding", "usability"]` in `.servo/config.toml`; asserts `reviewers.activeCore` equals all 8 `FULL_REVIEWERS`, `extra` preserved, and `defaults.toml` skills inherited unless overridden by repo config.
3. `rejects invalid schema_version, unknown reviewer preset, or malformed TOML` (**Review Focus #3**) — asserts `loadConfig` throws a clear single-sentence error on syntax-broken TOML, `schema_version = 2`, or `preset = "unknown"`.
4. `rejects path traversal, absolute paths, and symlinked config files` (**Review Focus #3**) — asserts `loadConfig` refuses `..` or `/etc` in `paths.*` and `reviewers.prompts_dir`, and refuses when `.servo/config.toml` is a symlink (`lstatSync(...).isFile()`).
5. `ownMerge returns a tree hash on clean merge and null on conflict` — exercises `git`, `fetchMain`, `ownMerge`, `head`, `branch`, `isClean`, `isAncestor` in a real temp Git repo.

- [ ] **Step 3: Run test to verify it fails**

Run: `bun test test/config.test.ts`
Expected: FAIL (`Cannot find module '../src/core/config.ts'`)

- [ ] **Step 4: Implement `src/adapters/git.ts` and `src/core/config.ts`**

Port `src/adapters/git.ts` cleanly from `~/Developer/rig/src/adapters/git.ts` (`GIT_TERMINAL_PROMPT=0`, `GIT_OPTIONAL_LOCKS=0`, `GH_PROMPT_DISABLED=1`, 120s timeout, 64MB buffer, single lock-race retry in `fetchMain`).
In `src/core/config.ts`, parse optional `$SERVO_STATE_HOME/defaults.toml` and repo `.servo/config.toml` via `Bun.TOML.parse`, verifying neither is a symlink before reading; map snake_case TOML keys (`schema_version`, `default_branch`, `branch_kinds`, `specs_dir`, `plans_dir`, `retros_dir`, `protected_rules`, `forbidden_delivery`, `slow_jobs`, `fast_workflow`, `early_review_on_short_jobs`, `prompts_dir`, `follow_up_whole_pr`, `hold_roles`, `max_parallel`, `plan_checkers`, `allowed_app_bundle_ids`, `ports_per_worktree`, `pre_plan_check`, `pre_ready`, `pre_land`, `ui_globs`, `public_repo`, `later_label`, `bug_label`, `upgrade_label`, `project_number`, `component_label`, `exclusive_labels`) into a deep-frozen `ServoConfig`, rejecting any relative path with `..` or leading `/`.

- [ ] **Step 5: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/config.test.ts`
Expected: PASS (0 type errors, all 5 tests green)

- [ ] **Step 6: Commit**

```bash
git add package.json bun.lock tsconfig.json .gitignore src/adapters/git.ts src/core/config.ts test/config.test.ts
git commit -m "feat: add Bun project setup, git adapter, and .servo/config.toml loader"
```

---

### Task 2: Repo Hook Runner & Spec/Plan Markdown Parser

**Files:**

- Create: `src/adapters/hooks.ts`
- Create: `src/core/plan.ts`
- Test: `test/plan-hooks.test.ts`

**Interfaces:**

- Consumes: `requireCondition` from `src/adapters/git.ts`
- Produces:
  - `src/adapters/hooks.ts`:
    - `export interface HookContext { root: string; branch: string; head: string; ours?: string; target?: string; base?: string; openBranches?: string[]; resolving?: boolean }`
    - `export interface HookResult { ok: boolean; warnings?: string[]; conflicts?: string[]; reason?: string }`
    - `export function runHooks(root: string, commands: readonly string[], context: HookContext, options?: { timeoutMs?: number }): { warnings: string[]; conflicts: string[]; failures: { command: string; reason: string }[] }`
  - `src/core/plan.ts`:
    - `export interface PlanTask { number: number; title: string; marks: boolean[] }`
    - `export interface DocumentHeaders { ruleFiles: string[]; landsAfter: string[]; sharedCode: string[]; card?: string; approvedRuns: string[]; takesOver: string[] }`
    - `export interface Plan { body: string; tasks: PlanTask[]; stray: number; headers: DocumentHeaders }`
    - `export interface SpecDocument { body: string; headers: DocumentHeaders; hasMustSection: boolean; hasLaterSection: boolean }`
    - `export function parsePlan(text: string): Plan`
    - `export function parseSpec(text: string): SpecDocument`

- [ ] **Step 1: Write the failing tests in `test/plan-hooks.test.ts`**

1. `parsePlan parses numbered tasks, ignores fenced checkboxes, normalizes body, and extracts all pre-Task-1 headers` — asserts `tasks`, `stray`, normalized `body`, and `headers.{ruleFiles, landsAfter, sharedCode, card, approvedRuns, takesOver}`.
2. `parseSpec extracts headers and Must/Later sections from a spec document while ignoring fenced blocks` — asserts `parseSpec` extracts `**Rule files changed:**`, `**Lands after:**`, `**Card:**`, `**Approved runs:**`, `**Takes over:**`, and detects `##`/`###` Must and Later acceptance sections without requiring `### Task N` boxes.
3. `runHooks passes HookContext JSON on stdin and aggregates warnings and conflicts` — runs passing and conflict-reporting shell hooks.
4. `runHooks fails closed on malformed JSON, empty error stdout, ok:false on exit 0, and timeout` (**Review Focus #4**) — asserts every failure mode returns an entry in `failures` (test timeout with `timeoutMs: 200`).

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/plan-hooks.test.ts`
Expected: FAIL (`Cannot find module`)

- [ ] **Step 3: Implement `src/adapters/hooks.ts` and `src/core/plan.ts`**

Port `src/adapters/hooks.ts` from `~/Developer/rig/src/adapters/hooks.ts` (30s default timeout, strict boolean `ok` check, fail-closed on parse error / non-zero exit / timeout).
Port and extend `src/core/plan.ts` from `~/Developer/rig/src/core/plan.ts`, adding `**Card:**`, `**Approved runs:**`, and `**Takes over:**` header extraction plus `parseSpec(text)` sharing the exact same fence-aware header parser.

- [ ] **Step 4: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/plan-hooks.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/adapters/hooks.ts src/core/plan.ts test/plan-hooks.test.ts
git commit -m "feat: add fail-closed repo hook runner and spec/plan markdown parser"
```

---

### Task 3: Worktree Lifecycle, Registration, Inventory Locks & Single-Writer Claims

**Files:**

- Create: `src/core/workspace.ts`
- Create: `src/core/claim.ts`
- Test: `test/workspace-claim.test.ts`

**Interfaces:**

- Consumes: `src/adapters/git.ts`, `loadConfig`, `stateHome` from `src/core/config.ts`
- Produces:
  - `src/core/workspace.ts`:
    - `export type DeliveryMode = "full" | "fast"`
    - `export interface PhaseWorkspace { phase: string; branch: string; root: string; gitDir: string; mode: DeliveryMode; spec?: string; plan?: string; card?: string; createdAt: string }`
    - `export function gitDir(root: string): string`
    - `export function commonGitDir(root: string): string`
    - `export function stateDirectory(root: string): string` (`<gitDir>/servo-delivery`)
    - `export function archiveDirectory(root: string): string` (`<commonGitDir>/servo-delivery/archive`)
    - `export function defaultWorkspaceHome(root: string): string` (`join(stateHome(), "worktrees", loadConfig(root).name)`)
    - `export function workspaceRoots(root: string): string[]`
    - `export function phaseWorkspace(root: string): PhaseWorkspace | null`
    - `export function parsePhaseName(value: string, branchKinds: readonly string[]): { phase: string; name?: string }`
    - `export function registerCurrentWorkspace(root: string, options?: { target?: string; mode?: DeliveryMode; spec?: string; card?: string }): PhaseWorkspace` (registers an existing Orca-created worktree on a valid `<kind>/<slug>` branch without moving it)
    - `export function ensureWorkspace(root: string, value: string, workspaceHome?: string, mode?: DeliveryMode): PhaseWorkspace`
    - `export function renameWorkspace(root: string, phase: string): PhaseWorkspace`
    - `export function bindWorkspaceSpec(root: string, spec: string): PhaseWorkspace`
    - `export function bindWorkspacePlan(root: string, plan: string): PhaseWorkspace`
    - `export function listWorkspaces(root: string): PhaseWorkspace[]`
    - `export function removeWorkspace(root: string, phase: string): void` (refuses dirty tree, unarchived active run, or active writer claim)
  - `src/core/claim.ts`:
    - `export type Activity = "phase" | "deliver" | "retro" | "cleanup"`
    - `export interface Claim { owner: string; token: string; activity: Activity; session: string }`
    - `export type WriteGuard = <T>(operation: () => T) => T`
    - `export const unguarded: WriteGuard`
    - `export function acquireClaim(root: string, activity: Activity, session: string, replace?: string, token?: string): Claim`
    - `export function currentClaim(root: string): Claim | undefined`
    - `export function releaseClaim(root: string, token: string): void`
    - `export function withClaim<T>(root: string, token: string, operation: () => T): T`

- [ ] **Step 1: Write the failing tests in `test/workspace-claim.test.ts`**

1. `registerCurrentWorkspace adopts an externally created Orca worktree on <kind>/<slug> and stores mode, spec, and card atomically in servo-delivery/phase.json` — creates a linked worktree via raw `git worktree add -b feat/orca-ws`, calls `registerCurrentWorkspace(wsRoot, { mode: "full", card: "orca-ws" })`, verifies `phaseWorkspace(wsRoot)` and `listWorkspaces(mainRoot)`.
2. `ensureWorkspace creates a worktree from origin/<defaultBranch>, reopens idempotently, and refuses invalid kinds/slugs or archived phases`.
3. `renameWorkspace updates phase identity before run.json exists and refuses once a delivery has started`.
4. `removeWorkspace refuses dirty checkouts or live unarchived runs and succeeds on a clean archived or planning-only worktree`.
5. `acquireClaim, recover, release, and withClaim enforce single-writer writer.sqlite exclusivity` — verifies competing callers see the active owner/session, conditional recovery fails on owner mismatch, and `withClaim` blocks unauthenticated mutations.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/workspace-claim.test.ts`
Expected: FAIL (`Cannot find module`)

- [ ] **Step 3: Implement `src/core/workspace.ts` and `src/core/claim.ts`**

Port from `~/Developer/rig/src/core/workspace.ts` and `src/core/claim.ts`, switching storage paths from `rig-delivery` to `servo-delivery`, using `node:sqlite` `DatabaseSync` with `PRAGMA busy_timeout = 15000; BEGIN IMMEDIATE`, adding `registerCurrentWorkspace`, `bindWorkspaceSpec`, `mode` persistence, and `removeWorkspace`.

- [ ] **Step 4: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/workspace-claim.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/workspace.ts src/core/claim.ts test/workspace-claim.test.ts
git commit -m "feat: add worktree registration, inventory locks, and writer claims"
```

---

### Task 4: Global Green-Flag Approval Ledger (`approvals.sqlite`)

**Files:**

- Create: `src/core/approvals.ts`
- Test: `test/approvals.test.ts`

**Interfaces:**

- Consumes: `git`, `head`, `branch`, `requireCondition` from `src/adapters/git.ts`; `stateHome` from `src/core/config.ts`; `commonGitDir`, `type DeliveryMode` from `src/core/workspace.ts`
- Produces:
  - `src/core/approvals.ts`:
    - `export interface ApprovalRecord { repoRoot: string; branch: string; artifactPath: string; artifactBlob: string; mode: DeliveryMode; headSha: string; autoMerge: boolean; reviewPlan: boolean; allowedRuleFiles: string[]; source: "tty" | "chat"; grantedAt: string }`
    - `export function repoKey(root: string): string` (`realpathSync(commonGitDir(root))`)
    - `export function recordApproval(input: { root: string; artifactPath: string; mode: DeliveryMode; autoMerge: boolean; reviewPlan?: boolean; allowedRuleFiles?: readonly string[]; source: "tty" | "chat"; isTty?: boolean; expectedBlob?: string; expectedBranch?: string; expectedHead?: string }): ApprovalRecord`
    - `export function findApproval(root: string, branchName: string, artifactPath: string, artifactBlob: string, mode: DeliveryMode): ApprovalRecord | null`
    - `export function findLatestBranchApproval(root: string, branchName: string): ApprovalRecord | null`
    - `export function requireApproval(root: string, branchName: string, artifactPath: string, artifactBlob: string, mode: DeliveryMode): ApprovalRecord`
    - `export function revokeApproval(root: string, branchName: string, artifactPath: string): void`

- [ ] **Step 1: Write the failing tests in `test/approvals.test.ts`**

1. `recordApproval stores full-mode specBlob with allowedRuleFiles and reviewPlan in $SERVO_STATE_HOME/approvals.sqlite` — verifies both `mode: "full"` (spec) and `mode: "fast"` (mini-plan) rows round-trip cleanly.
2. `refuses autoMerge: true on non-TTY stdin or chat source` (**Review Focus #2**) — asserts `recordApproval({ ..., autoMerge: true, source: "tty", isTty: false })` and `recordApproval({ ..., autoMerge: true, source: "chat", isTty: true })` throw explicit refusals, while `autoMerge: false, source: "chat", isTty: false` succeeds.
3. `rejects stale approval when specBlob or planBlob changes after green flag` (**Review Focus #1**) — edits and commits `spec.md`, verifies `findApproval` for the new blob returns `null` and `requireApproval` throws.
4. `rejects race if HEAD or branch moved before recording approval` — passes mismatched `expectedBlob` / `expectedHead` and asserts refusal.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/approvals.test.ts`
Expected: FAIL (`Cannot find module`)

- [ ] **Step 3: Implement `src/core/approvals.ts`**

Port and generalize `~/Developer/rig/src/core/approvals.ts` to store `(repo_root, branch, artifact_path, artifact_blob, mode)` as primary key, plus `review_plan INTEGER NOT NULL CHECK (review_plan IN (0, 1))` and `allowed_rule_files TEXT NOT NULL` (sorted deduplicated JSON array). Always compute `artifactBlob` from `git rev-parse HEAD:<artifactPath>`, never from working tree bytes; default `isTty = Boolean(process.stdin.isTTY && process.stdout.isTTY)`.

- [ ] **Step 4: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/approvals.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/approvals.ts test/approvals.test.ts
git commit -m "feat: add spec/plan green-flag approval ledger"
```

---

### Task 5: Deterministic Delivery State Machine (`run.ts`)

**Files:**

- Create: `src/core/run.ts`
- Test: `test/run.test.ts`

**Interfaces:**

- Consumes: `src/adapters/git.ts`, `src/adapters/hooks.ts`, `src/core/config.ts`, `src/core/plan.ts`, `src/core/workspace.ts`, `src/core/approvals.ts`
- Produces:
  - `src/core/run.ts`:
    - `export interface CiRecord`, `Finding`, `Review`, `Landing`, `PullRequestLike`, `Status`
    - `export type RoundKind = "plan" | "ci" | "review"` (`BASE_LIMITS = { plan: 3, ci: 3, review: 2 }`)
    - `export interface Run` (includes `mode: DeliveryMode`, `spec?: string`, `specBlob?: string`, `plan?: string`, `planBlob?: string`, `allowedRuleFiles: string[]`, `reviewPlan: boolean`, `planReviewed: boolean`, `autoMerge: boolean`, `branch`, `base`, `start`, `head`, `rounds`, `notes`, `ci`, `review`, `done`, `pr?`, `readyPending?`, `landing?`, `update?`, `resolved?`)
    - `export type Next` (adds `"plan" | "check-plan" | "review-plan"` alongside `"task" | "check-task" | "fix-ci" | "fix-review" | "ask" | "resolve" | "held" | "review" | "check-fix" | "update" | "publish" | "ci" | "ready" | "land" | "done"`)
    - `export function load(root: string): Run | null`
    - `export function save(root: string, run: Run): Run`
    - `export function loadActive(root: string): Run`
    - `export function remember(root: string, command: string[], meta?: { refused?: string; outcome?: unknown }): void`
    - `export function approvedPlan(root: string, run: Run): Plan`
    - `export function checkFiles(root: string, base: string, allowedRuleFiles: readonly string[], config: ServoConfig): void`
    - `export function draftPlan(root: string, path: string): { tasks: { number: number; title: string; boxes: number }[]; headers: DocumentHeaders; warnings: string[] }`
    - `export function registerPhasePlan(root: string, path: string, checkedCommit: string): Run | null` (validates `specBlob` unchanged if in `full` mode, verifies `plan.headers.ruleFiles` is a subset of approved `allowedRuleFiles`, binds `planBlob` on workspace & active `Run`)
    - `export function validateWorkspaceArtifact(root: string, path: string, kind: "spec" | "plan"): void`
    - `export function start(root: string, artifactPath?: string, options?: { accept?: boolean }): Run`
    - `export function task(root: string, number: number): Run`
    - `export function fix(root: string): Run`
    - `export function note(root: string, text: string): Run`
    - `export function round(root: string, kind: RoundKind, options?: { extra?: boolean }): Run`
    - `export function openDifferences(run: Run): number[]`
    - `export function openBlockers(review: Review): Finding[]`
    - `export function knownBlockers(run: Run): Finding[]`
    - `export function pendingTask(root: string, run: Run): { number: number; title: string } | null`
    - `export function mergedMain(root: string, run: Run, defaultBranch?: string): string | null`
    - `export function status(root: string, findPrFn?: (root: string, run: Run) => PullRequestLike | null): Status | null`

- [ ] **Step 1: Write the failing tests in `test/run.test.ts`**

1. `full mode starts at next.step === "plan" from a specBlob approval, transitions through plan check/bind into Task 1, and enforces immutable specBlob` (**Review Focus #1**) — approves `docs/specs/demo.md`, runs `start(root, "docs/specs/demo.md")`, checks `status().next.step === "plan"`, commits `docs/plans/demo.md`, verifies `status().next.step === "check-plan"`, calls `registerPhasePlan` to bind `planBlob`, checks `status().next.step === "task"`, then tampers `docs/specs/demo.md` and asserts `task(root, 1)` refuses.
2. `full mode refuses plan bind when plan.md declares a protected rule file absent from approved spec.md` (**Review Focus #1**) — commits `plan.md` adding `AGENTS.md` to `**Rule files changed:**` when `spec.md` did not declare it; asserts `registerPhasePlan` throws.
3. `full mode with reviewPlan: true pauses at next.step === "review-plan" and refuses task until start --accept` (**Review Focus #5**) — approves spec with `reviewPlan: true`, binds plan, asserts `status().next.step === "review-plan"` and `task(root, 1)` refuses, then runs `start(root, undefined, { accept: true })` and asserts `status().next.step === "task"`.
4. `fast mode skips planning stages and starts directly at Task 1 with planBlob locked`.
5. `refuses symlinked spec or plan files` (**Review Focus #3**).
6. `enforces linear commits, exact task checkboxes, Differs from the spec: / Decided <n>: pairing, and plan/ci/review round caps (3/3/2 + --extra)` — verifies `remember` appends JSONL records under `<gitDir>/servo-delivery/<slug>.jsonl`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/run.test.ts`
Expected: FAIL (`Cannot find module`)

- [ ] **Step 3: Implement `src/core/run.ts`**

Port `~/Developer/rig/src/core/run.ts` and extend for dual `full` / `fast` modes:

- `start` resolves the active approval from `approvals.sqlite` (using `artifactPath` or workspace-bound `spec`/`plan`), checks clean checkout, `origin/<defaultBranch>` ancestry, non-symlink file, and protected/forbidden files; in `full` mode sets `spec` + `specBlob` + `allowedRuleFiles` + `reviewPlan`, allowing `plan` to start `undefined`; in `fast` mode requires valid plan format and locks `plan` + `planBlob` immediately. When resuming with `{ accept: true }`, accepts a paused `review-plan` gate (`planReviewed = true`), an explicitly updated plan/rule-file declaration (syncing `allowedRuleFiles`), or an explicit post-merge/conflict acceptance.
- `status` computes: if `run.mode === "full"` and `!run.planBlob`, return `check-plan` when a committed file under `config.paths.plansDir` exists ahead of `run.start` (or `workspace.plan` is drafted) else `plan`; if `run.reviewPlan && !run.planReviewed`, return `review-plan`; otherwise follow the existing deterministic build → publish → ci → review → ready → land → done transitions.
- `registerPhasePlan` checks `plan.headers.ruleFiles ⊆ run.allowedRuleFiles` (when `run` is active in `full` mode), checks `git rev-parse HEAD:<run.spec> === run.specBlob`, checks no spec/plan/rule edits occurred after `checkedCommit`, updates `run.plan`, `run.planBlob`, and `run.head`, and binds `phase.json`.
- `task` and `fix` verify both `planBlob` body immutability AND (in `full` mode) exact `specBlob` equality.

- [ ] **Step 4: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/run.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/run.ts test/run.test.ts
git commit -m "feat: add full and fast-track delivery state machine"
```

---

### Task 6: GitHub CI/Ready Adapter & Configurable Preset Review Gate

**Files:**

- Create: `src/adapters/github.ts`
- Create: `src/core/review.ts`
- Test: `test/review-github.test.ts`

**Interfaces:**

- Consumes: `src/adapters/git.ts`, `src/adapters/hooks.ts`, `src/core/config.ts`, `src/core/claim.ts`, `src/core/run.ts`
- Produces:
  - `src/adapters/github.ts`:
    - `export interface PullRequest`, `WorkflowJob`, `WorkflowRun`, `CiOutcome`, `ReadyResult`
    - `export function branchPrs(root: string, branchName: string): PullRequest[]`
    - `export function findPr(root: string, run: Run): PullRequest | null`
    - `export function ciRun(root: string, revision: string, workflow: string): WorkflowRun | null`
    - `export function ci(root: string, options?: { wait?: (ms: number) => Promise<unknown>; write?: WriteGuard; bind?: WriteGuard; whole?: boolean }): Promise<CiOutcome>`
    - `export function ready(root: string, options?: { wait?: (ms: number) => Promise<unknown>; write?: WriteGuard }): Promise<ReadyResult>`
  - `src/core/review.ts`:
    - `export function review(root: string, report: Review, pr?: PullRequest): { blockers: Finding[]; advice: Finding[] }`

- [ ] **Step 1: Write the failing tests in `test/review-github.test.ts`**

Using a fake `gh` on `PATH` recording every argv:

1. `review enforces Core 4 roles when preset is "core" and Full 8 + extra roles when preset is "full"` — verifies Round 1 coverage rejects missing required roles and accepts exact preset coverage.
2. `follow-up review requires follow_up_whole_pr plus open-blocker roles and preserves waived blockers even if re-filed unwaived as advice or deferred` (**Review Focus #5**).
3. `review validates breaks against config.invariants and deferred URLs against the PR repo issues prefix`.
4. `ci returns early { result: "review" } once non-slow jobs finish, { result: "failing" } on any failed job, and { result: "conflicted" } when mergeable is CONFLICTING`.
5. `ready executes pre_ready hooks (failing closed on hook error), calls gh pr ready, undoes ready if headRefOid raced, and initializes run.landing`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/review-github.test.ts`
Expected: FAIL (`Cannot find module`)

- [ ] **Step 3: Implement `src/adapters/github.ts` and `src/core/review.ts`**

Port from `~/Developer/rig/src/adapters/github.ts` and `src/core/review.ts`, updating `requiredRoles` in `review.ts` to read `config.reviewers.activeCore` (4 for `"core"`, 8 for `"full"`) + `config.reviewers.extra`, and verifying `run.planBlob` is bound before allowing `ci`, `review`, or `ready`.

- [ ] **Step 4: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/review-github.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/adapters/github.ts src/core/review.ts test/review-github.test.ts
git commit -m "feat: add GitHub CI/ready adapter and preset-aware review gate"
```

---

### Task 7: Guarded Landing (`land.ts`) & Hook Enforcement

**Files:**

- Create: `src/core/land.ts`
- Test: `test/land.test.ts`

**Interfaces:**

- Consumes: `src/adapters/git.ts`, `src/adapters/github.ts`, `src/adapters/hooks.ts`, `src/core/approvals.ts`, `src/core/config.ts`, `src/core/run.ts`
- Produces:
  - `src/core/land.ts`:
    - `export function update(root: string): Status`
    - `export function land(root: string): Status`

- [ ] **Step 1: Write the failing tests in `test/land.test.ts`**

Using real temp Git repos + fake `gh`:

1. `land proves ownMerge, runs pre_land hooks, verifies live approvals.sqlite autoMerge: true, and runs gh pr merge --merge --match-head-commit` — covers both `mode: "full"` (`specBlob` + `planBlob` intact) and `mode: "fast"` (`planBlob` intact).
2. `land refuses auto-merge and holds when approval is missing/chat/revoked or when specBlob or planBlob changed` (**Review Focus #1**).
3. `land holds whenever a blocker was waived (including preserved waivers), a conflict was resolved, or a post-review fix landed` (**Review Focus #5**).
4. `land transitions to step: "resolve" when pre_land hook reports conflicts and throws fail-closed when hook crashes or outputs invalid JSON` (**Review Focus #4**).
5. `land enforces LAPS <= 5 and closes the run (step: "done") when GitHub reports MERGED`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/land.test.ts`
Expected: FAIL (`Cannot find module`)

- [ ] **Step 3: Implement `src/core/land.ts`**

Port `~/Developer/rig/src/core/land.ts`, upgrading merge verification and live approval check so:

- In `mode: "full"`, `verifyMergeCommit` verifies BOTH `run.spec` blob equals `run.specBlob` AND `run.plan` blob equals `run.planBlob`, and `land` verifies `findApproval(root, run.branch, run.spec!, run.specBlob!, "full")?.autoMerge === true` immediately before invoking `gh pr merge --merge --match-head-commit`.
- In `mode: "fast"`, `verifyMergeCommit` verifies `run.plan` blob equals `run.planBlob`, and `land` verifies `findApproval(root, run.branch, run.plan!, run.planBlob!, "fast")?.autoMerge === true`.

- [ ] **Step 4: Run typecheck and tests to verify they pass**

Run: `bun run check && bun test test/land.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/land.ts test/land.test.ts
git commit -m "feat: add guarded landing with ownMerge proof, spec/plan checks, and pre_land hooks"
```

---

### Task 8: `servo setup` Shim, CLI Entrypoint (`bin/servo.ts`) & Dual-Repo E2E Verification

**Files:**

- Create: `src/core/setup.ts`
- Create: `bin/servo.ts`
- Create: `examples/groundly.config.toml`
- Create: `examples/schema-clash.hook.ts`
- Test: `test/cli-e2e.test.ts`

**Interfaces:**

- Consumes: All modules from Tasks 1–7
- Produces:
  - `src/core/setup.ts`:
    - `export interface SetupResult { shimPath: string; bunPath: string; linkedSkills: string[]; tools: { bun: string; git: string; gh: string; orca: string | null } }`
    - `export function runSetup(options: { repoRoot: string; binDir?: string; skillDirs?: readonly string[] }): SetupResult`
  - Executable CLI `bin/servo.ts` (`#!/usr/bin/env bun`) supporting:
    - `servo setup [--bin-dir <dir>]`
    - `servo init <kind>/<phase> [--home <abs-path>] [--fast]`
    - `servo workspace register [<kind>/<phase>] [--fast] [--card <key>] | current | list | rename <phase> | remove <phase>`
    - `servo claim acquire <activity> <session> | recover <owner> <activity> <session> | release`
    - `servo plan check <plan> | bind <plan> <checked-sha>`
    - `servo greenflag <spec-or-plan> [--fast] [--review-plan] [--yes] [--chat]`
    - `servo start [<spec-or-plan>] [--accept]`
    - `servo status`
    - `servo task <n>` | `servo fix` | `servo note <text>` | `servo round plan|ci|review [--extra]`
    - `servo ci [--wait]` | `servo review <report.json>` | `servo ready` | `servo update` | `servo land`

- [ ] **Step 1: Write the failing tests in `test/cli-e2e.test.ts`**

Spawning `bun bin/servo.ts ...` as a real subprocess with isolated `SERVO_STATE_HOME` and fake `gh` on `PATH`:

1. `servo setup installs an executable Bun-pinned shim and symlinks skills into custom target dirs` — runs `servo setup --bin-dir <tmpBin>` and executes `<tmpBin>/servo status` with a minimal `PATH` excluding Bun's directory, proving the shim works in non-interactive Orca worker shells.
2. `zero-config repo fast-track E2E` — `servo init feat/quick --fast` → `claim acquire phase s1` → commit 1-task mini-plan → `plan check` → `claim release` → (**Review Focus #2**) assert `servo greenflag <plan> --fast --yes` exits `1` on non-TTY stdin, verify `--chat` records `autoMerge: false`, then record TTY approval via real PTY (`script -q /dev/null`) or direct `recordApproval({ ..., isTty: true })` → `claim acquire deliver s2` → `start` → Task 1 commit → `task 1` → fake PR + CI pass → Core-4 review report → `review` → `ready` → `land` → assert `gh pr merge --merge --match-head-commit` ran and `status` reports `step: "done"`.
3. `Groundly-configured repo full Spec-level Green Flag + schema-clash hook E2E` — configures a repo with `examples/groundly.config.toml` (`preset = "full"`, `extra = ["grounding", "usability"]`, `pre_land = ["bun .servo/hooks/schema-clash.ts"]`, copying `examples/schema-clash.hook.ts` to `.servo/hooks/schema-clash.ts`). Registers an Orca-style worktree via `servo workspace register` → commits `spec.md` → grants TTY Spec-level Green Flag (`mode: "full"`) → `servo start` (starts at `step: "plan"`) → commits `plan.md` → `plan check` + `plan bind` → completes Task 1 → passes 10-role review + CI → advances both `main` and feature branch to bump `SCHEMA_VERSION = 2` in the same `.py` file → `servo land` detects clash via hook and enters `step: "resolve"` → renumbers to `SCHEMA_VERSION = 3` and commits merge → `servo land` accepts merge and **holds** the PR (`step: "held"`) without auto-merging.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/cli-e2e.test.ts`
Expected: FAIL (`Cannot find module` / `ENOENT`)

- [ ] **Step 3: Implement `src/core/setup.ts`, `bin/servo.ts`, `examples/groundly.config.toml`, and `examples/schema-clash.hook.ts`**

- In `src/core/setup.ts`, write an executable `0o755` POSIX wrapper (`#!/bin/sh\nexec "<process.execPath>" "<repoRoot>/bin/servo.ts" "$@"\n`) to `binDir/servo` (default `~/.local/bin/servo`), symlink any `<repoRoot>/skills/<name>` directory containing `SKILL.md` into `skillDirs` (default `~/.agents/skills` and `~/.claude/skills`), and report versions of `bun`, `git`, `gh`, and optional `orca`.
- In `bin/servo.ts`, handle `setup` before resolving `git rev-parse --show-toplevel` (deriving `repoRoot` from `fileURLToPath(new URL("..", import.meta.url))` so `servo setup` works from any working directory). For all repo commands, read writer token from `SERVO_CLAIM`, validate artifacts via `validateWorkspaceArtifact`, dispatch every M1 command, print formatted JSON on stdout, record guarded outcomes/refusals via `remember`, and never bypass TTY confirmation in production (`greenflag` requires `process.stdin.isTTY && process.stdout.isTTY` unless `--chat`).
- Author `examples/groundly.config.toml` verbatim from Spec Section 3 (`pre_land = ["bun .servo/hooks/schema-clash.ts"]`) and port `examples/schema-clash.hook.ts` (`#!/usr/bin/env bun`) from `~/Developer/rig/examples/schema-clash-hook.ts`.

- [ ] **Step 4: Run full Milestone 1 verification**

Run: `bun run check && bun test`
Expected: PASS (0 type errors, all test suites across Tasks 1–8 green)

- [ ] **Step 5: Commit**

```bash
chmod +x bin/servo.ts examples/schema-clash.hook.ts
git add src/core/setup.ts bin/servo.ts examples/groundly.config.toml examples/schema-clash.hook.ts test/cli-e2e.test.ts
git commit -m "feat: add servo setup, CLI entrypoint, and dual-repo E2E verification"
```
