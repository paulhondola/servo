# `servo` Milestone 5 — Two-Tier `/retro`, Layer 3 Skill Audit, Telemetry & Global Watch Ledger Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Milestone 5 of `servo`: strictly read-only Orca transcript/search queries (`src/adapters/orca.ts`), dispatch recording & stable `.jsonl` history logs (`src/core/run.ts`), retrospective resolution, Layer 3 skill-attestation audit, archiving & 7-point teardown pre-flight (`src/core/retro.ts`, `src/core/workspace.ts`), cross-repo `telemetry.sqlite` & `servo stats` (`src/core/telemetry.ts`, `src/core/failover.ts`), atomic global Watch ledger (`src/core/watch.ts`, `src/core/context.ts`), `servo prepare retro` & `prompts/retro.md`, CLI/schema wiring (`bin/servo.ts`, `src/core/cli-schema.ts`), and `skills/servo-retro/SKILL.md` + `bot/SOUL.md` updates.

**Architecture:** Extends Milestone 1–4's zero-dependency Bun TypeScript core with three focused core modules (`watch.ts`, `telemetry.ts`, `retro.ts`) plus read-only Orca transcript/search reads in `src/adapters/orca.ts`. Global writes (`telemetry.sqlite`, `lessons/watch.jsonl`) happen exclusively through atomic `servo` CLI subcommands (`failover set`, `retro archive`, `watch`), while `prepare retro` operates as a clean post-run dispatch mode outside the active delivery state machine and `skills/servo-retro/SKILL.md` retains exclusive ownership of mutating `orca worktree rm`.

**Tech Stack:** Bun >= 1.5 (native TypeScript, `bun:sqlite`, `Bun.spawnSync`, `bun test`), TypeScript (`tsc --noEmit`), Biome (`format:check`, `lint`), zero runtime dependencies, `git`, `gh`, and read-only `orca` CLI.

**Spec:** [docs/specs/2026-12-30-milestone-5-design.md](../specs/2026-12-30-milestone-5-design.md) (parent: [docs/spec.md](../spec.md))

## Global Constraints

- Zero runtime npm dependencies (`dependencies` omitted in `package.json`); use Bun and `node:*` built-ins only.
- Bun >= 1.5 native TypeScript with `strict: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`, `printWidth = 100`. Every task must pass `bun run format:check && bun run lint && bun run check && bun run build && bun test`.
- Strict Orca CLI boundary in TypeScript: never invoke mutating Orca lifecycle commands (`worktree`, `worker-start`, `automations`, `bot`, `browser`, `computer`, `emulator`) in `src/` or `bin/`; only read-only `orca ports`, `orca orchestration worker-list`, `orca orchestration worker-read`, and `orca search` live in `src/adapters/orca.ts` (honoring `ORCA_CLI_COMMAND ?? "orca"`, injectable runner, graceful offline degradation).
- Structured JSON on stdout; single-line plain-English refusal on stderr with exit code `1`. Never mix prose into stdout JSON.
- Global state lives under `stateHome()` (`SERVO_STATE_HOME` or `~/.local/state/servo`, dir mode `0o700`, files `0o600`), with SQLite using `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`, and `BEGIN IMMEDIATE` transactions; read-only queries (`servo stats`, `servo watch list`) never create files when absent.
- Hermetic, zero-network `bun test`: never touch `~/.local/state/servo` or live remotes; use real temp git repos, isolated `SERVO_STATE_HOME`, fake `gh` shims, and injectable `OrcaRunner`s.
- Zero target-repo hardcoding (`GROUNDLY_HOME`, `GROUNDLY_PORT`, `pyrefly`, `ruff`, `uv lock`, `Paul`, `factory/`) in `src/`, `bin/`, `prompts/`, `bot/`, or `skills/`.

## Review Focus

1. **Prompt self-echo false positives in Layer 3 audit:** If a worker's transcript contains the injected `--spec-file` (`role === "user"` or a plain entry containing `Mandatory Step 1` / `Required skill:` lines) referencing `/.../SKILL.md` but the worker never actually reads or invokes the skill, `auditRetro()` must report `unverified_claim` (not `verified`) (`test/retro.test.ts`).
2. **Legacy split `.jsonl` history logs on pre-M5 full-mode runs:** When a full-mode run started before M5 wrote planning events to `<spec-stem>.jsonl` and task/review/land events to `<plan-stem>.jsonl`, `collectRunHistoryPaths()` + `readMergedRunHistory()` must chronologically merge both files so `retro resolve`, `retro audit`, `retro archive`, and `telemetry.sqlite` lose zero events (`test/retro.test.ts`).
3. **Teardown data loss via ignored files, active leases, or reused phase slugs:** `validateWorkspaceRemoval()` (enforced by both `servo retro check-cleanup` and `servo workspace remove`) must fail closed if ignored files exist (e.g. `.env`), if `resources.sqlite` holds an active port block or surface lease for that worktree, if an archive exists only for a _different_ `run.start`, or if `HEAD` / `archive.report.commit` is detached with no surviving branch or tag (`test/retro.test.ts`).
4. **Symlink escape on global `watch.jsonl` and retro report / `--scores` / `--audit` paths:** `watch.ts` must refuse writes when `lessons/` or `lessons/watch.jsonl` is a symlink; `archiveRetro()` must refuse symlinked or `..`-traversing `reportPath`, `--scores`, or `--audit` files (`test/watch.test.ts`, `test/retro.test.ts`).
5. **Infinite pagination or failover-telemetry coupling:** `readOrcaWorkerTranscript()` must terminate cleanly (setting `truncated: true`) when Orca repeats the same `nextCursor` or hits `maxPages` (`test/orca-transcripts.test.ts`), and `setFailover()` must still write `provider_cooldowns` in `resources.sqlite` even if `telemetry.sqlite` cannot be written (`test/telemetry.test.ts`).

---

## File Structure

| Path                                                                                                                                                            | Responsibility                                                                                                                                                        |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/adapters/orca.ts`                                                                                                                                          | Add strictly read-only `readOrcaWorkerTranscript`, `getOrcaSearchStatus`, and `searchOrcaSessions` with bounded pagination and offline degradation                    |
| `src/core/watch.ts`                                                                                                                                             | Atomic, symlink-safe global `lessons/watch.jsonl` ledger (`readWatchEntries`, `listWatch`, `addWatch`, `bumpWatch`, `removeWatch`)                                    |
| `src/core/context.ts`                                                                                                                                           | Refactor `collectGlobalWatch()` to reuse `src/core/watch.ts`'s read-only loader                                                                                       |
| `src/core/telemetry.ts`                                                                                                                                         | Global 4-table `telemetry.sqlite` (`runs`, `reviewer_scores`, `skill_audits`, `failover_events`), `recordFailoverEvent`, `recordRunTelemetry`, read-only `queryStats` |
| `src/core/failover.ts`                                                                                                                                          | Wire best-effort `recordFailoverEvent` into `setFailover()`                                                                                                           |
| `src/core/run.ts`                                                                                                                                               | Add `Run.dispatches`, `Run.historyFile`, `recordDispatch()`, `collectRunHistoryPaths()`, `readMergedRunHistory()`                                                     |
| `src/core/retro.ts`                                                                                                                                             | `resolveRetro`, Layer 3 `auditRetro`, guarded `archiveRetro`, and `checkCleanup` wrapper                                                                              |
| `src/core/workspace.ts`                                                                                                                                         | Implement shared 7-point `validateWorkspaceRemoval()` and enforce it inside `removeWorkspace()`                                                                       |
| `src/core/prepare.ts`                                                                                                                                           | Add post-run `prepareRetro()` dispatch renderer routing via `[agents.roles].retro` + failover                                                                         |
| `prompts/retro.md`                                                                                                                                              | Canonical provider-neutral retrospective analyst brief                                                                                                                |
| `bin/servo.ts`                                                                                                                                                  | Wire repo-independent (`stats`, `watch`) and repo-scoped (`dispatch record`, `retro resolve\|audit\|archive\|check-cleanup`, `prepare retro`) commands                |
| `src/core/cli-schema.ts`                                                                                                                                        | Register all M5 commands/subcommands in `CLI_COMMANDS` in 1:1 parity with `bin/servo.ts`                                                                              |
| `skills/servo-retro/SKILL.md`                                                                                                                                   | Two-tier `/servo-retro` skill (auto-symlinked by `servo setup`)                                                                                                       |
| `skills/servo-deliver/SKILL.md`, `skills/servo-cli/SKILL.md`, `bot/SOUL.md`, `README.md`                                                                        | Add `servo dispatch record`, post-`done` Bot retro workflow, and CLI/skill catalog updates                                                                            |
| `test/orca-transcripts.test.ts`, `test/watch.test.ts`, `test/telemetry.test.ts`, `test/retro.test.ts`, `test/cli-schema.test.ts`, `test/prompts-skills.test.ts` | Hermetic zero-network Bun unit, integration, and CLI E2E tests                                                                                                        |

---

### Task 1: Read-Only Orca Transcript & Search Adapter (`src/adapters/orca.ts`)

**Files:**

- Modify: `src/adapters/orca.ts:1-236`
- Create: `test/orca-transcripts.test.ts`

**Interfaces:**

- Consumes: existing `OrcaCommandResult`, `OrcaRunner`, `parseOrcaEnvelope`, `defaultOrcaRunner` in `src/adapters/orca.ts`.
- Produces (exported from `src/adapters/orca.ts`):
  - `export interface OrcaTranscriptEntry { untrusted: true; role: string | null; kind: string | null; text: string; raw: string }`
  - `export interface OrcaWorkerTranscriptResult { available: boolean; dispatchId: string; source: string; reason?: string; entries: OrcaTranscriptEntry[]; truncated: boolean; warning?: string }`
  - `export interface OrcaSearchStatusResult { available: boolean; enabled: boolean; phase: string | null; filesIndexed: number | null; sessionsByAgent: Record<string, number>; warning?: string }`
  - `export interface OrcaSearchHit { untrusted: true; agent: string; sessionId: string; title: string | null; cwd: string | null; branch: string | null; updatedAt: string | null; messageCount: number | null; snippet: string | null; sourcePath: string | null }`
  - `export interface OrcaSearchResult { available: boolean; hits: OrcaSearchHit[]; truncated: boolean; warning?: string }`
  - `export function readOrcaWorkerTranscript(dispatchId: string, options?: { source?: "transcript" | "auto"; limit?: number; maxPages?: number; runner?: OrcaRunner; timeoutMs?: number }): OrcaWorkerTranscriptResult`
  - `export function getOrcaSearchStatus(options?: { runner?: OrcaRunner; timeoutMs?: number }): OrcaSearchStatusResult`
  - `export function searchOrcaSessions(query: string, options?: { path?: string; since?: string; agent?: string; limit?: number; sort?: "newest" | "relevance"; runner?: OrcaRunner; timeoutMs?: number }): OrcaSearchResult`

- [ ] **Step 1: Write failing tests in `test/orca-transcripts.test.ts`**

Create `test/orca-transcripts.test.ts` using injectable `OrcaRunner` stubs verifying:

1. `readOrcaWorkerTranscript("disp-1")` paginates across 2 pages (`nextCursor: "c2"` then `null`), passes `["orchestration", "worker-read", "--dispatch", "disp-1", "--source", "transcript", "--limit", "100", "--json"]` and `"--cursor", "c2"` on page 2, normalizes `rows`/`messages`/`entries` objects and strings into `{ untrusted: true, role, kind, text, raw }`, and returns `available: true, truncated: false`.
2. `readOrcaWorkerTranscript` guards against repeated cursors (e.g. page 2 returns `"c2"` again) and `maxPages: 2` cap, stopping cleanly with `truncated: true`.
3. `readOrcaWorkerTranscript` handles `ok: false` / `reason: "transcript_required"` / `source_changed`, non-zero exit, timeout, and malformed JSON by returning `{ available: false, entries: [], truncated: false, reason/warning }` without throwing.
4. `getOrcaSearchStatus()` parses `["search", "--index-status", "--json"]` with `enabled: true`, `phase: "current"`, `filesIndexed: 11656`, `sessionsByAgent: { antigravity: 138, claude: 10156 }`, and degrades cleanly on failure.
5. `searchOrcaSessions("slug", { path: "/repo/wt", since: "2026-12-30T00:00:00Z", agent: "claude", limit: 10, sort: "newest" })` passes exact flags, parses `hits[]` (including `evidence.snippet` and `source.filePath`), tags every hit `untrusted: true`, sets `truncated: true` when `result.truncated.candidates === true` or `result.page.hasMore === true`, and degrades cleanly when Orca fails.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/orca-transcripts.test.ts`
Expected: FAIL because `readOrcaWorkerTranscript`, `getOrcaSearchStatus`, and `searchOrcaSessions` are not exported yet.

- [ ] **Step 3: Implement read-only transcript & search queries in `src/adapters/orca.ts`**

Add `readOrcaWorkerTranscript`, `getOrcaSearchStatus`, and `searchOrcaSessions` in `src/adapters/orca.ts` with default `timeoutMs = 10_000`, `limit = 100` (transcript) / `20` (search), `maxPages = 10`, cursor loop detection (`seenCursors: Set<string>`), defensive entry extraction across `rows | messages | entries | items`, and explicit `reason` extraction (`transcript_required`, `source_changed`, `not_found`) when Orca reports unavailability.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/orca-transcripts.test.ts test/orca-adapter.test.ts && bun run check`
Expected: PASS across both Orca adapter test files and clean typecheck.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/orca.ts test/orca-transcripts.test.ts
git commit -m "feat: add read-only Orca transcript and session search queries"
```

---

### Task 2: Global Watch Ledger (`src/core/watch.ts`) & `context.ts` Refactor

**Files:**

- Create: `src/core/watch.ts`
- Modify: `src/core/context.ts:27-35, 319-435`
- Create: `test/watch.test.ts`
- Test: `test/context.test.ts`

**Interfaces:**

- Consumes: `stateHome` in `src/core/config.ts`; `requireCondition` in `src/adapters/git.ts`.
- Produces (exported from `src/core/watch.ts`):
  - `export interface WatchEntry { id: string; lesson: string; repo?: string; area?: string; count: number; addedAt: string; updatedAt?: string }`
  - `export interface WatchReadResult { entries: WatchEntry[]; warnings: string[] }`
  - `export interface WatchMutationResult { entry: WatchEntry; created: boolean; graduationEligible: boolean }`
  - `export function watchFilePath(): string`
  - `export function readWatchEntries(options?: { repo?: string; area?: string; areas?: readonly string[]; readyOnly?: boolean }): WatchReadResult`
  - `export function listWatch(options?: { repo?: string; area?: string; readyOnly?: boolean }): WatchReadResult`
  - `export function addWatch(lesson: string, options?: { repo?: string; area?: string; count?: number; now?: Date }): WatchMutationResult`
  - `export function bumpWatch(id: string, options?: { by?: number; now?: Date }): { entry: WatchEntry; graduationEligible: boolean }`
  - `export function removeWatch(id: string): { removed: WatchEntry }`

- [ ] **Step 1: Write failing tests in `test/watch.test.ts`**

Create `test/watch.test.ts` with isolated `SERVO_STATE_HOME` verifying:

1. `listWatch()` on an empty/absent `SERVO_STATE_HOME` returns `{ entries: [], warnings: [] }` without creating `lessons/` or `watch.jsonl`.
2. `addWatch("Check ignored files before rm", { repo: "servo", area: "retro" })` creates `lessons/` (`0o700`) and `watch.jsonl` (`0o600`), returns `created: true`, `entry.count === 1`, `graduationEligible: false`, and deterministic `w-<8hex>` `id`.
3. Calling `addWatch` again with whitespace-equivalent `(lesson, repo, area)` deduplicates by incrementing `count` to `2`, updating `updatedAt`, and returning `{ created: false, graduationEligible: true }`.
4. `bumpWatch(id, { by: 1 })` increments `count` and flips `graduationEligible: true` at `>= 2`; unknown ID fails closed.
5. `listWatch({ repo: "servo", readyOnly: true })` returns only entries matching `repo` (or global entries with `repo === undefined`) with `count >= 2`; `listWatch({ area: "retro" })` filters by area/lesson token.
6. `removeWatch(id)` atomically removes the entry and refuses unknown IDs.
7. Legacy JSONL lines without `id` or `count` (written in pre-M5 format `{ "lesson": "...", "repo": "servo" }`) remain readable with derived deterministic `id` and `count: 1`, and malformed lines produce warnings without crashing reads.
8. **Symlink defense:** When `lessons/` or `lessons/watch.jsonl` is a symlink, `addWatch` / `bumpWatch` / `removeWatch` throw a refusal error (fail closed), and `readWatchEntries` skips it with a warning.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/watch.test.ts`
Expected: FAIL because `src/core/watch.ts` does not exist yet.

- [ ] **Step 3: Implement `src/core/watch.ts` and refactor `src/core/context.ts`**

- Implement `src/core/watch.ts` using `lstatSync` + `realpathSync` containment checks under `stateHome()`, `crypto.createHash("sha256")` for deterministic `w-<8hex>` IDs on normalized `(lesson, repo, area)`, atomic temp-file + `chmodSync(0o600)` + `renameSync` writes, and strict input validation (`lesson` non-empty, `count`/`by` positive integers).
- Refactor `collectGlobalWatch()` in `src/core/context.ts` to call `readWatchEntries({ repo: repoName, areas })` and map each entry cleanly into `GlobalWatchEntry` (preserving `warnings` and exact `context.test.ts` contract).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/watch.test.ts test/context.test.ts && bun run check`
Expected: PASS across both `test/watch.test.ts` and existing `test/context.test.ts`.

- [ ] **Step 5: Commit**

```bash
git add src/core/watch.ts src/core/context.ts test/watch.test.ts
git commit -m "feat: add atomic global watch ledger and share reader with context"
```

---

### Task 3: Telemetry SQLite (`src/core/telemetry.ts`) & Live Failover Logging (`src/core/failover.ts`)

**Files:**

- Create: `src/core/telemetry.ts`
- Modify: `src/core/failover.ts:135-190`
- Create: `test/telemetry.test.ts`
- Test: `test/failover.test.ts`

**Interfaces:**

- Consumes: `stateHome`, `loadConfig` in `src/core/config.ts`; `requireCondition` in `src/adapters/git.ts`; `phaseWorkspace` in `src/core/workspace.ts`.
- Produces (exported from `src/core/telemetry.ts`):
  - `export type RunOutcome = "auto_merged" | "held_merged" | "merged_before_ready"`
  - `export type SkillAuditVerdict = "verified" | "unverified_claim" | "missed_required" | "not_applicable_claimed" | "transcript_unavailable" | "missed_recommended"`
  - `export interface ReviewerScoreInput { role: string; confirmed: number; falseAlarm: number; missed: number; unchecked?: number }`
  - `export interface SkillAuditRecordInput { dispatchId?: string | null; role: string; skillName: string; required: boolean; verdict: SkillAuditVerdict }`
  - `export interface RunTelemetryInput { runKey: string; repo: string; phase: string | null; branch: string; prNumber: number; prUrl: string; mode: "full" | "fast"; outcome: RunOutcome; startedAt: string; archivedAt: string; cycleSeconds: number | null; taskCount: number; planRounds: number; ciRounds: number; reviewRounds: number; landingLaps: number; blockersTotal: number; blockersWaived: number; blockersDeferred: number; failoverCount: number; postMergeFixes?: number; laterFallout?: number; reportPath: string; reportCommit: string; reviewerScores?: readonly ReviewerScoreInput[]; skillAudits?: readonly SkillAuditRecordInput[] }`
  - `export interface FailoverEventInput { occurredAt: string; repo?: string | null; phase?: string | null; fromProvider: string; toProvider?: string | null; until: string; reason: string }`
  - `export interface StatsQueryOptions { repo?: string; since?: string; limit?: number; now?: Date }`
  - `export interface StatsResult { filters: { repo: string | null; since: string | null; limit: number }; runs: { total: number; full: number; fast: number; outcomes: Record<RunOutcome, number>; autoMergeRate: number | null; medianCycleSeconds: number | null; p90CycleSeconds: number | null; avgTasks: number | null; avgRounds: { plan: number | null; ci: number | null; review: number | null }; avgLandingLaps: number | null; avgBlockers: number | null; postMergeFixesTotal: number; laterFalloutTotal: number }; reviewers: Array<{ role: string; runs: number; confirmed: number; falseAlarm: number; missed: number; unchecked: number; precision: number | null }>; skills: Array<{ skillName: string; total: number; verified: number; unverifiedClaim: number; missedRequired: number; notApplicableClaimed: number; transcriptUnavailable: number; verifiedRate: number | null; avgBlockersWhenVerified: number | null; avgBlockersWhenUnverified: number | null }>; failovers: { total: number; byProvider: Record<string, number>; recent: Array<{ occurredAt: string; repo: string | null; phase: string | null; fromProvider: string; toProvider: string | null; until: string; reason: string }> }; recentRuns: Array<{ runKey: string; repo: string; phase: string | null; prNumber: number; mode: "full" | "fast"; outcome: RunOutcome; cycleSeconds: number | null; blockersTotal: number; failoverCount: number; archivedAt: string }> }`
  - `export function telemetryDbPath(): string`
  - `export function recordFailoverEvent(input: FailoverEventInput): void`
  - `export function recordRunTelemetry(input: RunTelemetryInput): { runKey: string }`
  - `export function queryStats(options?: StatsQueryOptions): StatsResult`

- [ ] **Step 1: Write failing tests in `test/telemetry.test.ts`**

Create `test/telemetry.test.ts` with isolated `SERVO_STATE_HOME` verifying:

1. `queryStats()` when `telemetry.sqlite` does not exist returns valid zeroed `StatsResult` and does **not** create `telemetry.sqlite`.
2. `recordRunTelemetry()` writes `runs`, `reviewer_scores`, and `skill_audits` atomically; re-calling with the exact same `runKey` upserts cleanly without duplicating `reviewer_scores` or `skill_audits` rows.
3. `queryStats()` computes exact `autoMergeRate`, `medianCycleSeconds`, `p90CycleSeconds`, `avgTasks`, `avgRounds`, `reviewers[].precision` (`confirmed / (confirmed + falseAlarm)` and `null` when 0), and `skills[]` compliance + defect correlation (`avgBlockersWhenVerified` vs `avgBlockersWhenUnverified` across runs with verified vs unverified/missed skills).
4. `queryStats({ repo: "alpha", since: "7d", limit: 1, now })` filters runs & failovers accurately; invalid `--since` (e.g. `"yesterday"`, `"0d"`) or invalid `--limit` (`0`, `101`) fails closed.
5. Calling `setFailover("claude", { until, reason: "429", root })` in `src/core/failover.ts` records a matching row in `failover_events` visible via `queryStats().failovers`.
6. **Fault isolation:** If `telemetry.sqlite` path is unwritable (e.g. occupied by a directory in a test temp `SERVO_STATE_HOME`), `setFailover()` still persists the cooldown in `resources.sqlite` without throwing.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/telemetry.test.ts`
Expected: FAIL because `src/core/telemetry.ts` does not exist yet.

- [ ] **Step 3: Implement `src/core/telemetry.ts` and wire `recordFailoverEvent` in `src/core/failover.ts`**

- Implement the 4-table schema from Spec §5.1 (`runs`, `reviewer_scores`, `skill_audits`, `failover_events`, plus indexes) inside `src/core/telemetry.ts` using `bun:sqlite`, `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`, `BEGIN IMMEDIATE`, and strict validation of `--since` (`ISO-8601` with timezone or `<positiveInt>d`) and `--limit` (`1..100`).
- In `src/core/failover.ts` `setFailover()`, after updating `resources.sqlite`, invoke `recordFailoverEvent(...)` inside a best-effort `try/catch` (populating `repo`, `phase`, and `toProvider` from `options.root` config/workspace when available).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/telemetry.test.ts test/failover.test.ts && bun run check`
Expected: PASS across both test files and clean typecheck.

- [ ] **Step 5: Commit**

```bash
git add src/core/telemetry.ts src/core/failover.ts test/telemetry.test.ts
git commit -m "feat: add telemetry.sqlite stats engine and live failover event logging"
```

---

### Task 4: Dispatch Recording & Stable `historyFile` Pinning (`src/core/run.ts`)

**Files:**

- Modify: `src/core/run.ts:65-115, 454-505, 867-965`
- Create: `test/retro.test.ts`
- Test: `test/run.test.ts`

**Interfaces:**

- Consumes: `stateDirectory`, `phaseWorkspace` in `src/core/workspace.ts`; `requireCondition` in `src/adapters/git.ts`.
- Produces (exported from `src/core/run.ts`):
  - `export interface RecordedDispatch { dispatchId: string; step: string; role: string; agent?: string; model?: string; specFile?: string; recordedAt: string }`
  - `export interface HistoryEvent { at: string; head: string; command: string[]; refused?: string; outcome?: unknown; ci?: unknown; review?: unknown }`
  - `Run` extended with `dispatches?: RecordedDispatch[]` and `historyFile?: string`.
  - `export function recordDispatch(root: string, input: { dispatchId: string; step: string; role: string; agent?: string; model?: string; specFile?: string; now?: Date }): RecordedDispatch`
  - `export function collectRunHistoryPaths(root: string, run: Run): string[]`
  - `export function readMergedRunHistory(paths: readonly string[]): { entries: HistoryEvent[]; rawJsonl: string; warnings: string[] }`

- [ ] **Step 1: Write failing tests in `test/retro.test.ts`**

Create `test/retro.test.ts` (starting with the `run.ts` dispatch & history section) with real temp git repos verifying:

1. Full-mode `start()` pins `run.historyFile` (e.g. `<spec-stem>.jsonl`); events recorded before and after `plan bind` (with a differently named plan file) all append to that single `historyFile`.
2. Pre-M5 legacy run (manually removing `historyFile` from `run.json` and writing earlier events to `<spec-stem>.jsonl` and later events to `<plan-stem>.jsonl`): `collectRunHistoryPaths()` returns both regular files (skipping symlinks), and `readMergedRunHistory()` merges all lines chronologically by `at`.
3. `recordDispatch()` persists `{ dispatchId, step, role, agent, model, specFile, recordedAt }` onto `run.dispatches`, logs `["dispatch", "record", dispatchId]` via `remember()`, upserts idempotently when called again with the same `dispatchId`, refuses when no active run exists (`!run || run.done`), refuses empty/whitespace `dispatchId`/`step`/`role`, and refuses `--spec-file` outside `<stateDir>/specs/` or pointing through a symlink.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/retro.test.ts`
Expected: FAIL because `recordDispatch`, `collectRunHistoryPaths`, and `readMergedRunHistory` do not exist yet.

- [ ] **Step 3: Implement `Run.historyFile`, `recordDispatch`, and merged history readers in `src/core/run.ts`**

- Add `RecordedDispatch`, `HistoryEvent`, `Run.dispatches?`, and `Run.historyFile?` in `src/core/run.ts`.
- Pin `historyFile` in `start()` (if not already set) and have `remember()` prefer `run.historyFile` before falling back to the legacy `run.plan ?? run.spec ?? phase` derivation.
- Implement `recordDispatch()` with strict token validation and `realpathSync`/`lstatSync` containment under `join(stateDirectory(root), "specs")` when `specFile` is provided.
- Implement `collectRunHistoryPaths()` and `readMergedRunHistory()` with stable chronological sorting and malformed-line warnings.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/retro.test.ts test/run.test.ts && bun run check`
Expected: PASS across both test files and clean typecheck.

- [ ] **Step 5: Commit**

```bash
git add src/core/run.ts test/retro.test.ts
git commit -m "feat: add dispatch recording and stable run historyFile pinning"
```

---

### Task 5: Retro Resolution, Layer 3 Audit, Archiving & 7-Point Teardown Gate (`src/core/retro.ts`, `src/core/workspace.ts`)

**Files:**

- Create: `src/core/retro.ts`
- Modify: `src/core/workspace.ts:606-638`
- Modify: `test/retro.test.ts`
- Test: `test/workspace-claim.test.ts`

**Interfaces:**

- Consumes:
  - `listOrcaWorkers`, `readOrcaWorkerTranscript`, `getOrcaSearchStatus`, `searchOrcaSessions`, `type OrcaRunner` in `src/adapters/orca.ts`.
  - `load`, `collectRunHistoryPaths`, `readMergedRunHistory`, `type Run`, `type RecordedDispatch` in `src/core/run.ts`.
  - `recordRunTelemetry`, `type ReviewerScoreInput`, `type SkillAuditRecordInput`, `type SkillAuditVerdict` in `src/core/telemetry.ts`.
  - `parseSkillTrailers` in `src/core/skills.ts`; `listLeases` in `src/core/resources.ts`; `currentClaim` in `src/core/claim.ts`; `archiveDirectory`, `commonGitDir`, `findWorkspace`, `gitDir`, `phaseWorkspace`, `workspaceRoots` in `src/core/workspace.ts`.
- Produces:
  - Exported from `src/core/workspace.ts` (keeps the module graph strictly acyclic — `workspace.ts` imports `listLeases` from `resources.ts`, and `retro.ts` imports `workspace.ts`):
    - `export interface CleanupCheckResult { ok: true; phase: string; worktreePath: string; branch: string; archivePath: string | null; nextAction: string }`
    - `export function validateWorkspaceRemoval(fromRoot: string, phase: string): CleanupCheckResult`
  - Exported from `src/core/retro.ts`:
    - `export interface RetroArchive { repository: string; phase: string | null; pr: { url: string; number: number }; run: Run; dispatches: RecordedDispatch[]; history: string; report: { path: string; commit: string }; mergedBeforeReady?: boolean }`
    - `export type RetroResolution = ...` (`kind: "live" | "archive" | "pr"` with `retrosDir`, `previousRetros`, `historyPaths`, `eventCount`, `recordedDispatches`, `discoveredWorkers`, `sessionSearch`, `warnings`)
    - `export interface RetroAuditSkill { name: string; path: string; required: boolean; claimedStatus: string | null; evidenceFound: boolean; verdict: SkillAuditVerdict }`
    - `export interface RetroAuditResult { selector: string | null; pr: { number: number; url: string }; summary: { dispatchesAudited: number; verified: number; unverifiedClaim: number; missedRequired: number; notApplicableClaimed: number; transcriptUnavailable: number }; dispatches: Array<{ dispatchId: string | null; step: string; role: string; agent: string | null; specFile: string; transcriptAvailable: boolean; truncated: boolean; reason?: string; skills: RetroAuditSkill[] }>; warnings: string[] }`
    - `export function resolveRetro(root: string, selector?: string, options?: { noOrca?: boolean; orcaRunner?: OrcaRunner }): RetroResolution`
    - `export function auditRetro(root: string, selector?: string, options?: { maxPages?: number; orcaRunner?: OrcaRunner }): RetroAuditResult`
    - `export function archiveRetro(root: string, reportPath: string, selector?: string, options?: { scoresPath?: string; auditPath?: string; now?: Date }): RetroArchive`
    - `export function checkCleanup(fromRoot: string, phase: string): CleanupCheckResult`

- [ ] **Step 1: Write failing tests in `test/retro.test.ts`**

Add tests in `test/retro.test.ts` (using real temp git repos/worktrees, fake `gh` binary on `PATH`, isolated `SERVO_STATE_HOME`, and injectable `OrcaRunner`) verifying:

1. **`resolveRetro`**:
   - Resolves live finished run in current worktree (and by PR number / URL / plan stem from main checkout), returning `historyPaths`, `previousRetros` (newest 3 `.md` files), `recordedDispatches`, `discoveredWorkers`, and `sessionSearch` hits (`untrusted: true`).
   - Resolves archived run (returning `kind: "archive"`), PR-only merged PR (`kind: "pr"`), flags `mergedBeforeReady: true` when merged before `done`/`landing`/`readyPending`, degrades gracefully with `--no-orca` or offline Orca, and refuses unmerged PRs, wrong base branch, or ambiguous selectors.
2. **`auditRetro` (Layer 3 skill-attestation audit)**:
   - `verified`: worker claimed `applied` and assistant/tool transcript entry references exact `SKILL.md` path or skill name.
   - `unverified_claim` (**Review Focus #1**): transcript contains `SKILL.md` path **only** inside a `role: "user"` prompt entry (or a `role: null` entry containing `Mandatory Step 1` / `Required skill:` header lines), while worker claimed `applied` → must report `unverified_claim`, NOT `verified`.
   - `missed_required`: required skill injected by `prepare`, transcript readable, neither claim nor evidence present → `missed_required`.
   - `not_applicable_claimed`: worker claimed `not_applicable` → `not_applicable_claimed`.
   - `transcript_unavailable`: missing `dispatchId` or Orca returns `transcript_required` / offline → `transcript_unavailable`.
3. **`archiveRetro`**:
   - Succeeds on a separate branch (`docs/retro-<slug>`) with a newly added regular `.md` file under `config.paths.retrosDir`, writes `<commonGitDir>/servo-delivery/archive/<repo>-<pr>.json` (`0o600`), records mechanical metrics + `--scores` (`falseAlarm` and `false_alarm` alias) + `--audit` into `telemetry.sqlite` (verified via `queryStats()`).
   - Idempotent re-archive succeeds when `run.start`, `report.path`, and `report.commit` match; refuses when a different retro uses the same archive key.
   - Fails closed on `..` path traversal, symlinked report/`--scores`/`--audit`, detached `HEAD`, archiving on `main` or `run.branch`, or modifying an existing retro instead of adding a new file (`--diff-filter=A`).
4. **`checkCleanup` & hardened `removeWorkspace` (Review Focus #3)**:
   - Fails closed for each of the 7 gates: running from inside target worktree, primary checkout, dirty tracked file, **ignored untracked file** (e.g. `.env` listed in `.gitignore`), active writer claim, **active `resources.sqlite` port block or surface lease**, unarchived run or archive with **different `run.start`**, and detached `HEAD` or retro commit with no surviving branch/tag.
   - Passes when all 7 gates hold (`checkCleanup` returns `{ ok: true, ..., nextAction }` read-only; `removeWorkspace` removes the worktree cleanly).

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/retro.test.ts`
Expected: FAIL because `src/core/retro.ts` does not exist yet.

- [ ] **Step 3: Implement `src/core/retro.ts` and harden `src/core/workspace.ts`**

- Implement `validateWorkspaceRemoval(fromRoot, phase)` directly in `src/core/workspace.ts` (importing `listLeases` from `resources.ts` to keep the module graph strictly acyclic) and call it inside `removeWorkspace()` under `withPhaseLock()` before `git(root, "worktree", "remove", workspace.root)`.
- Implement `resolveRetro`, `auditRetro`, `archiveRetro`, and `checkCleanup` (delegating to `validateWorkspaceRemoval`) in `src/core/retro.ts` per Spec §4.1–§4.4 (using distinct `(provider, until)` tuples for `failover_count`, `parseSkillTrailers` for implementer task claims, and strict regular-file + symlink validation for `--scores` and `--audit`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/retro.test.ts test/workspace-claim.test.ts && bun run check`
Expected: PASS across both test files and clean typecheck.

- [ ] **Step 5: Commit**

```bash
git add src/core/retro.ts src/core/workspace.ts test/retro.test.ts
git commit -m "feat: add retro resolve, Layer 3 audit, archive, and 7-point teardown gate"
```

---

### Task 6: `servo prepare retro` & Canonical `prompts/retro.md` (`src/core/prepare.ts`, `prompts/retro.md`)

**Files:**

- Create: `prompts/retro.md`
- Modify: `src/core/prepare.ts:1-125, 1170-1204`
- Modify: `test/retro.test.ts`
- Test: `test/prepare.test.ts`

**Interfaces:**

- Consumes: `resolveRetro`, `auditRetro` in `src/core/retro.ts`; `queryStats` in `src/core/telemetry.ts`; `listWatch` in `src/core/watch.ts`; `resolveFailoverAgent`, `parseAgentSpec` in `src/core/failover.ts`; `resolveSkillsForRole` in `src/core/skills.ts`; `loadConfig` in `src/core/config.ts`.
- Produces (exported from `src/core/prepare.ts`):
  - `export interface PrepareRetroOptions { selector?: string; agent?: string; noOrca?: boolean; now?: Date; promptsRoot?: string; orcaRunner?: OrcaRunner }`
  - `export interface RetroPrepareManifest { step: "retro"; pr: { number: number; url: string }; phase: string | null; dispatch: PreparedDispatch; warnings: string[] }`
  - `export function prepareRetro(root: string, options?: PrepareRetroOptions): RetroPrepareManifest`

- [ ] **Step 1: Write failing tests for `prepareRetro` in `test/retro.test.ts`**

Add tests in `test/retro.test.ts` verifying:

1. `prepareRetro(root, { noOrca: true })` succeeds **after** `run.done === true` (does not fail with "No delivery run is in progress"), writes `<stateDir>/specs/retro-<prNumber>-*.md` atomically, includes `prompts/retro.md` brief, includes resolved run summary + `queryStats` baseline + `watch` entries, fences untrusted PR/note text inside `<<<UNTRUSTED_DATA>>>`, and refuses when no finished/merged delivery exists.
2. Routes through `[agents.roles].retro` (default `claude:opus` or `config.agents.default`), fails over cleanly to `config.agents.failover` (`antigravity`) when `claude` is in active cooldown in `resources.sqlite`, and honors explicit `agent` override.
3. When `noOrca` is false/omitted, embeds `auditRetro()` Layer 3 summary counts into Section 2 of the rendered `--spec-file`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/retro.test.ts`
Expected: FAIL because `prepareRetro` and `prompts/retro.md` do not exist yet.

- [ ] **Step 3: Author `prompts/retro.md` and implement `prepareRetro()` in `src/core/prepare.ts`**

- Author `prompts/retro.md` matching the exact style of `prompts/planner.md` (Collect → Judge → Graduate & Propose with Two-Strike rule, strongest-lever priority, Two-Tier split between `~/Developer/servo` and target repo → Write & Return `<retrosDir>/YYYY-MM-DD-<slug>.md` + `<scores.json>`, zero target-repo hardcoding).
- Implement `prepareRetro()` in `src/core/prepare.ts`, reusing `writeSpecFileAtomic`, `resolveFailoverAgent`, and `<<<UNTRUSTED_DATA>>>` fencing helpers (extending `PreparedDispatch["scope"]` with `"retro"`).

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/retro.test.ts test/prepare.test.ts && bun run check`
Expected: PASS across both test files and clean typecheck.

- [ ] **Step 5: Commit**

```bash
git add prompts/retro.md src/core/prepare.ts test/retro.test.ts
git commit -m "feat: add prompts/retro.md and servo prepare retro dispatch mode"
```

---

### Task 7: CLI Wiring & Declarative Schema (`bin/servo.ts`, `src/core/cli-schema.ts`)

**Files:**

- Modify: `bin/servo.ts:1-85, 860-1436`
- Modify: `src/core/cli-schema.ts:1-526`
- Modify: `test/cli-schema.test.ts`
- Modify: `test/retro.test.ts`

**Interfaces:**

- Consumes: `recordDispatch` (`src/core/run.ts`), `resolveRetro`/`auditRetro`/`archiveRetro`/`checkCleanup` (`src/core/retro.ts`), `prepareRetro` (`src/core/prepare.ts`), `queryStats` (`src/core/telemetry.ts`), `listWatch`/`addWatch`/`bumpWatch`/`removeWatch` (`src/core/watch.ts`).
- Produces (CLI commands in `bin/servo.ts` & matching entries in `CLI_COMMANDS` in `src/core/cli-schema.ts`):
  - Pre-git (repo-independent):
    - `servo stats [--repo <name>] [--since <iso|Nd>] [--limit <n>]`
    - `servo watch <list [--repo <name>] [--area <area>] [--ready] | add <lesson> [--repo <name>] [--area <area>] [--count <n>] | bump <id> [--by <n>] | remove <id>>`
  - Inside git repo:
    - `servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <agent>] [--model <model>] [--spec-file <path>]` _(requires `SERVO_CLAIM`)_
    - `servo retro <resolve [<plan-or-PR>] [--no-orca] | audit [<plan-or-PR>] [--max-pages <n>] | archive <report-path> [<selector>] [--scores <file>] [--audit <file>] | check-cleanup <phase>>` (`archive` requires `SERVO_CLAIM`)
    - `servo prepare retro [--selector <plan|PR>] [--agent <id>] [--no-orca]`

- [ ] **Step 1: Write failing CLI tests in `test/cli-schema.test.ts` and `test/retro.test.ts`**

- In `test/cli-schema.test.ts`, add CLI E2E assertions verifying:
  - `servo stats` and `servo watch list|add|bump|remove` work **outside** a git repository (in an empty temp dir with isolated `SERVO_STATE_HOME`) and return valid JSON on stdout.
  - `servo help retro`, `servo help dispatch`, `servo help stats`, and `servo help watch` return matching schema payloads.
  - Existing 1:1 `CLI_COMMANDS` ↔ `bin/servo.ts` parity test remains enforced.
- In `test/retro.test.ts`, add CLI E2E test spawning `bin/servo.ts` through: `dispatch record` (with `SERVO_CLAIM`) → `retro resolve --no-orca` → `retro audit` → `prepare retro --no-orca` → `retro archive --scores --audit` → `stats` → `watch add/bump/list --ready` → `retro check-cleanup`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/cli-schema.test.ts test/retro.test.ts`
Expected: FAIL because `stats`, `watch`, `dispatch`, `retro`, and `prepare retro` are not wired into `bin/servo.ts` or `src/core/cli-schema.ts`.

- [ ] **Step 3: Wire CLI commands in `bin/servo.ts` and register them in `src/core/cli-schema.ts`**

- Add argument parsers and pre-git handlers for `stats` and `watch` in `bin/servo.ts`.
- Add repo-scoped `case "dispatch"`, `case "retro"`, and `rest[0] === "retro"` handling inside `case "prepare"` in `bin/servo.ts` (rejecting unknown flags with clear usage errors on stderr + exit `1`).
- Add `dispatch`, `retro`, `stats`, and `watch` command schemas and update `prepare`'s subcommands/notes in `src/core/cli-schema.ts`.

- [ ] **Step 4: Run tests to verify they pass**

Run: `bun test test/cli-schema.test.ts test/retro.test.ts test/cli-e2e.test.ts && bun run check`
Expected: PASS across all CLI schema, retro, and E2E test suites.

- [ ] **Step 5: Commit**

```bash
git add bin/servo.ts src/core/cli-schema.ts test/cli-schema.test.ts test/retro.test.ts
git commit -m "feat: wire dispatch, retro, stats, watch, and prepare retro CLI commands"
```

---

### Task 8: Skills, Bot Playbook, Docs & Full Verification (`skills/servo-retro/SKILL.md`, `skills/servo-deliver/SKILL.md`, `skills/servo-cli/SKILL.md`, `bot/SOUL.md`, `README.md`)

**Files:**

- Create: `skills/servo-retro/SKILL.md`
- Modify: `skills/servo-deliver/SKILL.md`
- Modify: `skills/servo-cli/SKILL.md`
- Modify: `bot/SOUL.md`
- Modify: `README.md`
- Modify: `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: all M5 CLI commands (`dispatch record`, `retro resolve|audit|archive|check-cleanup`, `prepare retro`, `stats`, `watch`) and `servo setup` auto-discovery of `skills/<name>/SKILL.md`.
- Produces: global `servo-retro` skill auto-linked by `servo setup`, updated delivery & Bot playbooks recording dispatches and supporting post-`done` retros, updated `servo-cli` catalog & `README.md`.

- [ ] **Step 1: Write failing tests in `test/prompts-skills.test.ts`**

Add assertions in `test/prompts-skills.test.ts` verifying:

1. `prompts/retro.md` and `skills/servo-retro/SKILL.md` exist with valid frontmatter (`name: servo-retro`), zero target-repo hardcoding (`GROUNDLY`, `Paul`, `factory/src`), and reference `servo retro resolve`, `servo retro audit`, `servo retro archive`, `servo retro check-cleanup`, `servo watch`, `servo stats`, and `orca worktree rm`.
2. `skills/servo-deliver/SKILL.md` and `bot/SOUL.md` reference `servo dispatch record` and `servo-retro` / `servo prepare retro`.
3. `skills/servo-cli/SKILL.md` lists `servo retro`, `servo stats`, `servo watch`, `servo dispatch`, and `servo-retro`.
4. `runSetup()` links all 6 bundled skills (`servo-cli`, `servo-deliver`, `servo-fast`, `servo-phase`, `servo-retro`, `servo-review`).

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/prompts-skills.test.ts`
Expected: FAIL because `skills/servo-retro/SKILL.md` does not exist and existing skills/playbook lack M5 references.

- [ ] **Step 3: Author `skills/servo-retro/SKILL.md` and update `skills/servo-deliver/SKILL.md`, `skills/servo-cli/SKILL.md`, `bot/SOUL.md`, and `README.md`**

- Create `skills/servo-retro/SKILL.md` following Spec §6.3 (resolve → claim → audit → human check-in → write on `docs/retro-<slug>` → guarded `retro archive --scores --audit` → `servo watch` → release claim → present Two-Tier proposals gated on human approval → `servo retro check-cleanup` → `orca worktree rm`).
- Update `skills/servo-deliver/SKILL.md` to call `servo dispatch record <dispatch-id> --step <step> --role <role> --agent <agent> --spec-file <path>` immediately after `orca orchestration worker-start`.
- Update `bot/SOUL.md` with `servo dispatch record` in Tier 2 and an optional **Post-`done` Retro** section using `servo prepare retro` + `Needs you` gates (and reminding agents never to hand-edit `telemetry.sqlite` or `lessons/watch.jsonl`).
- Update `skills/servo-cli/SKILL.md` and `README.md` with M5 commands, skill routing, and milestone status.

- [ ] **Step 4: Run full verification suite**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test`
Expected: Zero formatting, lint, typecheck, build, or test failures across the entire repository.

- [ ] **Step 5: Commit**

```bash
git add skills/servo-retro/SKILL.md skills/servo-deliver/SKILL.md skills/servo-cli/SKILL.md bot/SOUL.md README.md test/prompts-skills.test.ts
git commit -m "feat: add servo-retro skill, wire dispatch recording, and update Bot playbook & docs"
```

---

## Live Sandbox Rehearsal (Milestone 5 Exit Proof)

After Tasks 1–8 pass all automated checks on the branch, execute one real end-to-end sandbox rehearsal before merging:

1. Create a disposable local git sandbox repo (with a local bare remote) and run a real `/servo-fast` or `/servo-phase` delivery using mixed Claude and Antigravity workers, recording each worker via `servo dispatch record`.
2. Merge the finished sandbox PR, then run `/servo-retro` against the finished worktree:
   - Verify `servo retro resolve` locates the merged run and Orca transcripts/sessions.
   - Verify `servo retro audit` reports Layer 3 verdicts cleanly across Claude & Antigravity transcripts.
   - Commit the retro on `docs/retro-<slug>`, run `servo retro archive <report> <pr> --scores ... --audit ...`, record a lesson via `servo watch add`, and confirm `servo stats` returns accurate metrics.
   - Verify `servo retro check-cleanup <phase>` refuses if an ignored temp file exists, then passes once removed, and remove the worktree cleanly via `orca worktree rm`.
