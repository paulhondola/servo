# Milestone 5 Design Specification — Two-Tier `/retro`, Layer 3 Skill Audit, Telemetry & Global Watch Ledger

**Status:** Draft for review (2026-12-30)
**Parent Spec:** [`docs/spec.md`](../spec.md) (§1–§2, §4.4–§4.5, §5.1–§5.3, §6.1–§6.3)
**Baseline:** `main` at `34fb073` (Milestone 4 — 3-Tier Parallel Delivery, Leases, Failover & Agent Discoverability merged via PR #5)
**Rule files changed:** none

---

## 1. Intent, Scope & Boundaries

### Intent

Close the autonomous delivery feedback loop with evidence-backed **Two-Tier Retrospectives (`/servo-retro`)**, deterministic **Layer 3 transcript skill-attestation auditing**, cross-repo **telemetry (`telemetry.sqlite` + `servo stats`)**, and an atomic **global Watch ledger (`lessons/watch.jsonl` + `servo watch`)** — while preserving every `servo` trust boundary:

- **No hand-edited global state:** Agents never directly edit `~/.local/state/servo/telemetry.sqlite` or `~/.local/state/servo/lessons/watch.jsonl`; deterministic CLI subcommands (`servo retro archive`, `servo failover set`, `servo watch`) own every write atomically.
- **Read-only Orca boundary preserved:** `src/adapters/orca.ts` adds strictly read-only transcript and session-search queries (`orca orchestration worker-read`, `orca search --index-status`, `orca search`) with graceful offline degradation; mutating worktree removal (`orca worktree rm`) stays in `skills/servo-retro/SKILL.md` after a deterministic `servo retro check-cleanup` gate.
- **Governed self-improvement:** Retro reports live on dedicated `docs/retro-<slug>` branches, follow the two-strike graduation rule (seen twice or once if severe) preferring **Deterministic Check / Linter / Test → Repo Rule → Agent Prompt**, and separate follow-up proposals into **Tier 1 (`~/Developer/servo`)** and **Tier 2 (target repo)** PRs opened only after explicit human approval.
- **Clean repository boundary:** M5 builds, tests, and live-rehearses everything inside `servo` on a disposable sandbox repository first. Onboarding `~/Developer/groundly` (`.servo/config.toml`, `.servo/hooks/`, `.servo/reviewers/`) executes in its own follow-up PR in `~/Developer/groundly` using the checklist in Appendix A, keeping Groundly's legacy `factory/` intact until the first Groundly card ships cleanly.

### In Scope (M5)

- **`src/adapters/orca.ts`** — Add strictly read-only `readOrcaWorkerTranscript()` (`orca orchestration worker-read`), `getOrcaSearchStatus()` (`orca search --index-status`), and `searchOrcaSessions()` (`orca search`) honoring `ORCA_CLI_COMMAND ?? "orca"`, with injectable runners, bounded pagination/timeouts, untrusted-data tagging, and graceful offline degradation.
- **`src/core/run.ts`** — Add `Run.dispatches?: RecordedDispatch[]` + `recordDispatch()` (`servo dispatch record`), pin `Run.historyFile` on `start()` so full-mode runs no longer split `.jsonl` logs when spec and plan basenames differ, and export `collectRunHistoryPaths()` / `readMergedRunHistory()` to read legacy split logs chronologically.
- **`src/core/retro.ts`** — Implement `resolveRetro()` (`servo retro resolve`), deterministic Layer 3 skill-attestation verification `auditRetro()` (`servo retro audit`), guarded `archiveRetro()` (`servo retro archive` + automatic telemetry recording), and shared read-only `validateWorkspaceRemoval()` (`servo retro check-cleanup`).
- **`src/core/workspace.ts`** — Upgrade `removeWorkspace()` to enforce the exact same 7-point `validateWorkspaceRemoval()` gate (archived matching `run.start`, clean tree, no ignored file that can be lost, zero active claims/leases, surviving branch/tag for retro commit & `HEAD`).
- **`src/core/telemetry.ts`** — Global `~/.local/state/servo/telemetry.sqlite` (`0o700`, `BEGIN IMMEDIATE`, `PRAGMA foreign_keys = ON`) with 4 normalized tables (`runs`, `reviewer_scores`, `skill_audits`, `failover_events`), `recordFailoverEvent()`, `recordRunTelemetry()`, and read-only `queryStats()` (`servo stats`).
- **`src/core/watch.ts`** — Atomic, symlink-safe manager for `~/.local/state/servo/lessons/watch.jsonl` (`list`, `add`, `bump`, `remove`) powering `servo watch` and shared with `src/core/context.ts`.
- **`src/core/failover.ts`** — Wire best-effort `recordFailoverEvent()` into `setFailover()` so provider rate limits record live into `telemetry.sqlite` without ever blocking cooldown writes.
- **`src/core/prepare.ts`** — Support `servo prepare retro [--selector <plan|PR>] [--agent <id>] [--no-orca]` outside the active-delivery gate, rendering a self-contained 4-part `--spec-file` with `prompts/retro.md`, resolved run summary, audit summary, recent `servo stats`, and `watch` entries routed via `[agents.roles].retro` (honoring failover).
- **Prompts, skills, Bot playbook & CLI wiring:**
  - `prompts/retro.md`: canonical provider-neutral retrospective analyst brief.
  - `skills/servo-retro/SKILL.md`: interactive Worktree Chat & Bot-compatible `/servo-retro` workflow (auto-symlinked by `servo setup`).
  - `skills/servo-deliver/SKILL.md` & `bot/SOUL.md`: add `servo dispatch record` after `orca orchestration worker-start`, plus optional post-`done` Bot retro flow gated by `Needs you`.
  - `bin/servo.ts`, `src/core/cli-schema.ts`, `skills/servo-cli/SKILL.md`: wire and document `dispatch record`, `retro resolve|audit|archive|check-cleanup`, `stats`, `watch list|add|bump|remove`, and `prepare retro`.
- **Verification:** Hermetic zero-network `bun test` suites + live sandbox rehearsal across mixed Claude/Antigravity workers.

### Out of Scope (Deferred to Follow-Up Groundly PR)

- Modifying files inside `~/Developer/groundly` (adding `.servo/config.toml`, `.servo/hooks/`, `.servo/reviewers/`, or removing legacy `factory/` and `.claude/skills/{phase,deliver,wave,review,retro}`). Tracked in Appendix A and executed in a separate Groundly PR after `servo` M5 merges.
- Mutating Orca CLI calls inside `src/` (worktree teardown uses `orca worktree rm` from `skills/servo-retro/SKILL.md` after `servo retro check-cleanup`).
- Automatic/unattended PR creation or silent edits to `~/Developer/servo` or target-repo rules during `/retro`.

---

## 2. Read-Only Orca Transcript & Search Adapter (`src/adapters/orca.ts`)

### Architecture Boundary

Every function in `src/adapters/orca.ts` remains strictly **read-only**, honors `ORCA_CLI_COMMAND ?? "orca"`, accepts injectable `{ runner?, timeoutMs? }` options for hermetic tests, and never throws on Orca errors, timeouts, or malformed JSON.

### Operations

1. **`readOrcaWorkerTranscript(dispatchId, options?)`**
   - Options: `{ source?: "transcript" | "auto"; limit?: number; maxPages?: number; runner?: OrcaRunner; timeoutMs?: number }` (defaults: `source = "transcript"`, `limit = 100`, `maxPages = 10`, `timeoutMs = 10_000`).
   - Loops calling `["orchestration", "worker-read", "--dispatch", dispatchId, "--source", source, "--limit", String(limit), "--json", ...(cursor ? ["--cursor", cursor] : [])]` until no `nextCursor` is returned or `maxPages` is reached (guarding against repeated cursors to prevent infinite loops).
   - Defensive payload parsing across Orca transcript shapes (`result.rows`, `result.messages`, `result.entries`, or `result.items`), extracting each item into:
     ```ts
     export interface OrcaTranscriptEntry {
       untrusted: true;
       role: string | null;
       kind: string | null;
       text: string;
       raw: string;
     }
     ```
   - Recognizes explicit unavailability codes (`transcript_required`, `source_changed`, `not_found`, or `ok: false`) and returns:
     ```ts
     export interface OrcaWorkerTranscriptResult {
       available: boolean;
       dispatchId: string;
       source: string;
       reason?: string;
       entries: OrcaTranscriptEntry[];
       truncated: boolean;
       warning?: string;
     }
     ```

2. **`getOrcaSearchStatus(options?)`**
   - Calls `["search", "--index-status", "--json"]`.
   - Parses `result.enabled` (boolean), `result.phase` (string, e.g. `"current"` | `"indexing"`), `result.filesIndexed` (number | null), and `result.sessionsByAgent` (`Record<string, number>`).
   - Returns `{ available, enabled, phase, filesIndexed, sessionsByAgent, warning? }`.

3. **`searchOrcaSessions(query, options?)`**
   - Options: `{ path?: string; since?: string; agent?: string; limit?: number; sort?: "newest" | "relevance"; runner?: OrcaRunner; timeoutMs?: number }` (defaults: `limit = 20`, `sort = "newest"`, `timeoutMs = 10_000`).
   - Calls `["search", query, ...(path ? ["--path", path] : []), ...(since ? ["--since", since] : []), ...(agent ? ["--agent", agent] : []), "--limit", String(limit), "--sort", sort, "--json"]`.
   - Parses `result.hits[]` into:
     ```ts
     export interface OrcaSearchHit {
       untrusted: true;
       agent: string;
       sessionId: string;
       title: string | null;
       cwd: string | null;
       branch: string | null;
       updatedAt: string | null;
       messageCount: number | null;
       snippet: string | null;
       sourcePath: string | null;
     }
     ```
   - Returns `{ available, hits, truncated: boolean, warning? }` (checking `result.truncated?.candidates === true || result.page?.hasMore === true`).

---

## 3. Dispatch Recording & Stable History Logs (`src/core/run.ts`)

### 3.1 `Run.dispatches` & `servo dispatch record`

Add optional `dispatches?: RecordedDispatch[]` to `Run`:

```ts
export interface RecordedDispatch {
  dispatchId: string;
  step: string;
  role: string;
  agent?: string;
  model?: string;
  specFile?: string;
  recordedAt: string;
}
```

- **`recordDispatch(root, input)`** (exposed as guarded CLI `servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <agent>] [--model <model>] [--spec-file <path>]`, requiring active `SERVO_CLAIM`):
  - Requires an active delivery run (`run !== null && !run.done`).
  - Validates `dispatchId` (non-empty, no whitespace/control chars, max 128 chars), `step` (non-empty safe token), and `role` (non-empty safe token).
  - If `--spec-file` is provided, verifies it is not a symlink and resolves strictly inside `join(stateDirectory(root), "specs")` (matching `prepare.ts`'s spec directory).
  - Upserts into `run.dispatches` by `dispatchId` (idempotent on retries) and logs `["dispatch", "record", dispatchId]` with `{ outcome: recorded }` via `remember()`.

### 3.2 Stable `Run.historyFile` & Legacy Split-Log Merging

Previously `remember()` derived the `.jsonl` filename dynamically from `run.plan ?? run.spec ?? phase`, which caused full-mode runs with different spec and plan basenames to split events across two `.jsonl` files before and after `plan bind`.

- Add `historyFile?: string` to `Run`.
- In `start()`, pin `historyFile` once as `${basename(spec ?? plan, ".md")}.jsonl` (or `${phaseWorkspace(root)?.phase ?? "run"}.jsonl`).
- `remember()` writes to `join(stateDirectory(root), run.historyFile)` when pinned, falling back to the legacy basename formula only for pre-M5 `run.json` records without `historyFile`.
- Export two helpers for `retro.ts`:
  - **`collectRunHistoryPaths(root, run)`:** Returns existing deduplicated `.jsonl` paths under `stateDirectory(root)` matching `run.historyFile`, `run.spec` basename, `run.plan` basename, and `phaseWorkspace(root)?.phase` (skipping symlinks).
  - **`readMergedRunHistory(paths)`:** Parses all JSONL lines across those files, sorts chronologically by `entry.at` (stable tie-breaker on file/line index), and returns `{ entries: HistoryEvent[], rawJsonl: string, warnings: string[] }`.

---

## 4. Retro Resolution, Layer 3 Audit, Archiving & Teardown (`src/core/retro.ts`, `src/core/workspace.ts`)

### 4.1 `servo retro resolve [plan-or-PR] [--no-orca]`

```ts
export interface RetroArchive {
  repository: string;
  phase: string | null;
  pr: { url: string; number: number };
  run: Run;
  dispatches: RecordedDispatch[];
  history: string;
  report: { path: string; commit: string };
  mergedBeforeReady?: boolean;
}
```

Resolution rules:

1. **Selector classification:**
   - Empty selector: inspects `load(root)` in the current checkout and any matching archive in `<commonGitDir>/servo-delivery/archive/`.
   - PR selector (`#123`, `123`, or `https://.../pull/123`): checks exact archive match first, then resolves PR metadata via `gh pr view` and matches archives and live runs across `workspaceRoots(root)`.
   - Path/stem/slug selector: matches `archive.phase`, `run.plan`, `run.spec`, basenames, stems, or branch phase slug across archives and `workspaceRoots(root)`.
2. **Validation:**
   - Refuses when multiple distinct deliveries match (`Several deliveries match: ...`).
   - When an archive and its own live run both match, the archive wins if it has a report. Without one, the live run wins, because its retrospective is still to come.
   - An archive without a report has `report: null`. One whose `report` is malformed is skipped.
   - For `live` runs, requires `pr.state === "MERGED"` and `pr.baseRefName === config.defaultBranch`. Sets `mergedBeforeReady = !(run.done || Boolean(run.landing) || (run.readyPending && run.pr?.url === pr.url && pr.headRefOid === run.head))`.
   - For a merged PR with no matching live run or archive, returns `{ kind: "pr", pr, retrosDir, previousRetros }`.
   - Refuses if no matching finished delivery exists.
3. **Evidence & Locators payload (for `live` / `archive`):**
   - `historyPaths`, `eventCount`, `retrosDir` (`config.paths.retrosDir`), `previousRetros` (up to 3 newest regular `.md` files in `retrosDir`, symlink-safe).
   - `recordedDispatches`: from `run.dispatches ?? []` (or `archive.dispatches ?? []`).
   - When `--no-orca` is not set (live runs, or archived runs with a recorded worktree path):
     - `discoveredWorkers`: `listOrcaWorkers()` entries whose `workspacePath === realpath(checkout)` and whose `dispatchId` is not already in `recordedDispatches`.
     - `sessionSearch`: queries `getOrcaSearchStatus()`. If `available && enabled`, runs `searchOrcaSessions(searchToken, { path: checkout, since: run.start, limit: 20, sort: "newest" })` where `searchToken = phaseWorkspace(checkout)?.phase ?? run.branch`. If `phase === "indexing"`, adds a warning that results may be incomplete; if `enabled === false`, records `enabled: false` with a clear note.

### 4.2 `servo retro audit [plan-or-PR] [--max-pages <n>]` (Layer 3 Skill-Attestation Audit)

Deterministic verification that skills injected by `servo prepare` (Layer 1) and claimed in `task`/`review` (Layer 2) were actually read or invoked in the worker's Orca transcript (Layer 3):

1. **Correlate `<slug>.jsonl` events:**
   - Collect every `prepare` event's dispatches (`{ step, head, role, agent, model, specFile, requiredSkills: [{ name, path }], recommendedSkills }`).
   - Match each prepared dispatch to its `dispatchId` via `run.dispatches` / `["dispatch", "record", ...]` events by exact `specFile` first, falling back to latest matching `(step, role)` if `specFile` was omitted. Re-preparing at one head reuses the spec path, so prefer the dispatch recorded before the next brief of that step and role. A dispatch is audited once, with the last brief prepared before it started.
   - Tie each claim to the one dispatch that made it; never merge claims across a run:
     - `task` / `fix`: `skillsApplied` of the accept event, else the commit trailers in that event's own range (previous run head to new head, via `parseSkillTrailers` from `src/core/skills.ts`). A later commit's `not_applicable` doesn't replace an earlier `applied` in that range, unless the gate would refuse the evidence of the `applied`. The claim belongs to the `implementer` (`task`) or `ci-fixer` / `review-fixer` (`fix`) brief prepared at the previous run head. Refused events claim nothing.
     - `review`: each coverage entry's `skills_applied` belongs to the reviewer prepared for that role and head since the role's last report. A report resubmitted without a new brief or dispatch replaces the earlier claims.
     - A follow-up recorded without its own brief counts for the brief its `specFile` names, else by the time it was recorded.
     - If several recorded dispatches fit, no new brief was prepared at that head, or the commits can't be read, the claim is untied: `claimedStatus` is `null`, and the cause goes in `warnings` and, unless the row already has one, the dispatch's `reason`.
2. **Inspect worker transcripts via `src/adapters/orca.ts`:**
   - For each dispatch that has at least one `required` or `recommended` skill:
     - If no `dispatchId` is linked, emit `transcript_unavailable` with reason `"no recorded dispatchId"`.
     - Otherwise call `readOrcaWorkerTranscript(dispatchId, { source: "transcript", maxPages })`.
     - If the transcript is truncated (tail window, page cap, or an Orca warning that items were omitted or clipped), read the full local session found by `orca search`. Only a session whose own user prompt carries `--dispatch-id <dispatchId>` counts; a later session such as a retro merely mentions it. If none is found, the row stays truncated, and a skill without evidence reads `transcript_unavailable`, never `missed_required`.
     - If `!result.available`, emit `transcript_unavailable` with `result.reason ?? result.warning`.
   - **Evidence matching (avoiding self-echo false positives):**
     - Skip user prompt turns (`role === "user"`) so the injected Mandatory Step 1 text inside the `--spec-file` does not self-verify the skill. If a transcript entry has `role === null`, ignore lines matching the injected `Mandatory Step 1` / `Required skill:` prompt headers before matching.
     - Search remaining assistant/tool transcript entries (case-sensitive for paths, case-insensitive for skill invocation tokens) for any of:
       1. Exact normalized resolved `SKILL.md` path (e.g., `/.../skills/impeccable/SKILL.md`).
       2. Parent directory + `SKILL.md` suffix (e.g., `impeccable/SKILL.md`, handling tilde/relative reads).
       3. Explicit skill invocation marker containing the skill name (e.g., `Skill` tool call / `skill: <name>` / `/<name>`).
3. **Verdict table per `(dispatch, skill)`:**

| Required? | Claimed Status                         | Transcript Readable? | Transcript Evidence Found? | Verdict                                                                   |
| --------- | -------------------------------------- | -------------------- | -------------------------- | ------------------------------------------------------------------------- |
| Yes/No    | Any                                    | No                   | —                          | `transcript_unavailable`                                                  |
| Yes/No    | `not_applicable`                       | Yes                  | Any                        | `not_applicable_claimed`                                                  |
| Yes/No    | `applied` (or omitted for recommended) | Yes                  | Yes                        | `verified`                                                                |
| Yes/No    | `applied`                              | Yes                  | No                         | `unverified_claim`                                                        |
| Yes       | None / omitted                         | Yes                  | No                         | `missed_required`                                                         |
| Yes       | None / omitted                         | Yes                  | Yes                        | `verified`                                                                |
| No        | None / omitted                         | Yes                  | No                         | `missed_recommended` _(excluded from failure counts; reported in detail)_ |
| Yes/No    | Untied (see step 1)                    | Yes                  | No                         | `transcript_unavailable`                                                  |

4. **Output JSON:**
   ```json
   {
     "selector": "...",
     "pr": { "number": 42, "url": "..." },
     "summary": {
       "dispatchesAudited": 6,
       "verified": 8,
       "unverifiedClaim": 1,
       "missedRequired": 0,
       "notApplicableClaimed": 1,
       "transcriptUnavailable": 0
     },
     "dispatches": [
       {
         "dispatchId": "...",
         "step": "review",
         "role": "testing",
         "agent": "claude",
         "specFile": "...",
         "transcriptAvailable": true,
         "truncated": false,
         "skills": [
           {
             "name": "mattpocock:tdd",
             "path": "/.../SKILL.md",
             "required": true,
             "claimedStatus": "applied",
             "evidenceFound": true,
             "verdict": "verified"
           }
         ]
       }
     ],
     "warnings": []
   }
   ```

### 4.3 `servo retro archive [<report-path> [<selector>] [--scores <file>] [--audit <file>]]`

Guarded command (requires `SERVO_CLAIM`, verified via `withClaim`). Without arguments it archives the merged run of this worktree without a report (`archiveRun()`), from any branch: steps 1 and 2 don't apply. `servo land` does the same for a run that it finishes, right after its own history entry, and prints `archived: { path }` or, if that failed, `archived: { warning }` with exit code `0`.

1. **Path & commit validation:**
   - Validate `reportPath` is a safe relative `.md` path strictly inside `config.paths.retrosDir` (reject `..`, leading `/`, backslashes, symlinks).
   - Resolve live run with `includeArchive = false` and require `source.kind === "live" && realpath(source.root) === realpath(root)` (must archive from the original phase worktree).
   - Verify `git ls-tree HEAD -- <reportPath>` is a regular file blob (`100644` or `100755`, never `120000`) with no uncommitted changes.
   - Verify current branch is a non-detached separate branch (`reportBranch.length > 0 && reportBranch !== config.defaultBranch && reportBranch !== run.branch`).
   - Verify `reportPath` is a newly added file relative to `merge-base(origin/<defaultBranch>, HEAD)` (`git diff --diff-filter=A --name-only`).
   - Or accept a report that is already merged, when all of these hold (squash, rebase, and merge commits alike):
     - its blob at `HEAD` equals its blob at that merge base;
     - the delivery PR's `mergeCommit` is an ancestor of that merge base and does not contain `reportPath`;
     - its name is `YYYY-MM-DD-<slug>.md`, where `<slug>` is the phase or the delivery branch's slug (another phase's report can merge after the same delivery).
2. **Optional `--scores <file>` & `--audit <file>` validation:**
   - Reject symlinks / non-regular files; parse strict JSON schemas:
     - `--scores`: `{ reviewers?: Array<{ role, confirmed, falseAlarm, missed, unchecked? }>, postMergeFixes?: number, laterFallout?: number }` (non-negative finite integers; `false_alarm` accepted as an input alias for `falseAlarm`, normalized to `falseAlarm`).
     - `--audit`: output of `servo retro audit` (uses `dispatches[].skills[]` to populate `skill_audits`).
3. **Atomic archive write:**
   - Target path: `<commonGitDir>/servo-delivery/archive/<encodeURIComponent(repository)>-<prNumber>.json` (`0o700` dir, `0o600` file via temp-file rename).
   - **Idempotency:** If an archive file already exists, its `run.start` must be the run's (`A different run already uses this archive key.`). One without a report is replaced, with the history read again from the worktree. One with a report never changes: for the same path and commit, or for a call without a report, telemetry is upserted and `saved` returned. Any other report fails closed (`A different retrospective already uses this archive key.`).
4. **Automatic telemetry write:**
   - Comes before the archive file, because the cleanup check takes the file as proof that nothing is missing.
   - Calls `recordRunTelemetry(...)` in `telemetry.sqlite` (deriving mechanical metrics from `archive.run`, merged `history`, `pr`, and optional `--scores` / `--audit`). A run without a report stores `''` in `report_path` and `report_commit`, and never overwrites a stored report.

### 4.4 `servo retro check-cleanup <phase>` & Hardened `servo workspace remove <phase>`

Shared read-only validator `validateWorkspaceRemoval(fromRoot, phase)` checks **all 7 invariants** and fails closed with the exact blocking cause:

1. Valid phase slug with a registered workspace found via `findWorkspace()`.
2. Not the primary repository worktree (`workspace.gitDir !== commonGitDir(fromRoot)`) and invoked from outside the target worktree (`gitDir(fromRoot) !== workspace.gitDir`).
3. Clean working tree (`isClean(workspace.root)`).
4. **No ignored file that can be lost:** `git ls-files --others --ignored --exclude-standard` in `workspace.root` lists only files that an install, a build or a test run makes again. Those have `.venv`, `node_modules`, `__pycache__`, `.pytest_cache`, `.ruff_cache`, `.import_linter_cache`, `.svelte-kit` or `.DS_Store` in their path. Any other file refuses, by name. `dist/` does too, because it can hold a release.
5. **Zero active locks:**
   - No active writer claim in `writer.sqlite` (`currentClaim(workspace.root) === undefined`).
   - No active `port_blocks` or `resource_leases` rows in `resources.sqlite` referencing `realpath(workspace.root)`.
6. **Matching archive when `run.json` exists:** If `run.json` exists in `workspace.root`, an archive entry must exist in `<commonGitDir>/servo-delivery/archive/` matching `run.start` AND `run.branch` (preventing false positives from an older archived run with a reused slug).
7. **Surviving refs:** Both `archive.report.commit` (when archived) AND `head(workspace.root)` must be contained by at least one local branch or tag, or by `origin/<defaultBranch>` (`git for-each-ref --contains <sha> refs/heads refs/tags refs/remotes/origin/<defaultBranch>`). Other remote-tracking branches do not count, since the remote may already have deleted them. With an archive, the worktree must also be on the run's branch, at the report's commit, or at a commit on `origin/<defaultBranch>`. Anything else can be another phase that is planned there and has no run yet.

- **`servo retro check-cleanup <phase>`:** Runs `validateWorkspaceRemoval()` read-only and returns `{ ok: true, phase, worktreePath, branch, archivePath, nextAction: "orca worktree rm --worktree path:<worktreePath>" }`.
- **`servo workspace remove <phase>`:** Acquires the phase lock, runs `validateWorkspaceRemoval()`, and removes the worktree via `git worktree remove` (preserving safe fallback outside Orca).

---

## 5. Telemetry SQLite (`src/core/telemetry.ts`) & Global Watch Ledger (`src/core/watch.ts`)

### 5.1 `telemetry.sqlite` Schema (`~/.local/state/servo/telemetry.sqlite`)

Created lazily on first write inside `stateHome()` (`0o700` directory, `PRAGMA busy_timeout = 5000`, `PRAGMA foreign_keys = ON`, `BEGIN IMMEDIATE` transactions):

```sql
CREATE TABLE IF NOT EXISTS runs (
  run_key TEXT PRIMARY KEY,
  repo TEXT NOT NULL,
  phase TEXT,
  branch TEXT NOT NULL,
  pr_number INTEGER NOT NULL,
  pr_url TEXT NOT NULL,
  mode TEXT NOT NULL CHECK (mode IN ('full', 'fast')),
  outcome TEXT NOT NULL CHECK (outcome IN ('auto_merged', 'held_merged', 'merged_before_ready')),
  started_at TEXT NOT NULL,
  archived_at TEXT NOT NULL,
  cycle_seconds INTEGER,
  task_count INTEGER NOT NULL,
  plan_rounds INTEGER NOT NULL,
  ci_rounds INTEGER NOT NULL,
  review_rounds INTEGER NOT NULL,
  landing_laps INTEGER NOT NULL,
  blockers_total INTEGER NOT NULL,
  blockers_waived INTEGER NOT NULL,
  blockers_deferred INTEGER NOT NULL,
  failover_count INTEGER NOT NULL,
  post_merge_fixes INTEGER NOT NULL DEFAULT 0,
  later_fallout INTEGER NOT NULL DEFAULT 0,
  report_path TEXT NOT NULL,
  report_commit TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS reviewer_scores (
  run_key TEXT NOT NULL REFERENCES runs(run_key) ON DELETE CASCADE,
  role TEXT NOT NULL,
  confirmed INTEGER NOT NULL DEFAULT 0,
  false_alarm INTEGER NOT NULL DEFAULT 0,
  missed INTEGER NOT NULL DEFAULT 0,
  unchecked INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (run_key, role)
);

CREATE TABLE IF NOT EXISTS skill_audits (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  run_key TEXT NOT NULL REFERENCES runs(run_key) ON DELETE CASCADE,
  dispatch_id TEXT,
  role TEXT NOT NULL,
  skill_name TEXT NOT NULL,
  required INTEGER NOT NULL CHECK (required IN (0, 1)),
  verdict TEXT NOT NULL CHECK (
    verdict IN (
      'verified',
      'unverified_claim',
      'missed_required',
      'not_applicable_claimed',
      'transcript_unavailable',
      'missed_recommended'
    )
  )
);

CREATE TABLE IF NOT EXISTS failover_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  occurred_at TEXT NOT NULL,
  repo TEXT,
  phase TEXT,
  from_provider TEXT NOT NULL,
  to_provider TEXT,
  until TEXT NOT NULL,
  reason TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_runs_repo_archived ON runs (repo, archived_at);
CREATE INDEX IF NOT EXISTS idx_skill_audits_run ON skill_audits (run_key);
CREATE INDEX IF NOT EXISTS idx_failover_events_occurred ON failover_events (occurred_at);
```

### 5.2 Mechanical Metric Extraction & Live Failover Logging

- **Run key:** `${repo}#${pr.number}@${run.start}` — re-archiving the exact same run upserts `runs`, replaces `reviewer_scores` and `skill_audits` for `run_key` inside one `BEGIN IMMEDIATE` transaction, and stays idempotent.
- **Outcome classification:**
  - `merged_before_ready` when `archive.mergedBeforeReady === true`.
  - `held_merged` when `run.landing?.hold !== undefined` or `!run.autoMerge`.
  - `auto_merged` otherwise.
- **Cycle time:** Difference in whole seconds between earliest and latest valid `at` timestamps in merged `<slug>.jsonl` (or `null` if fewer than 2 valid timestamps exist).
- **Counts:**
  - `task_count`: count of unique tasks recorded in `run.planBlob` (fallback: count of `["task", ...]` history entries).
  - `plan_rounds`, `ci_rounds`, `review_rounds`: lengths of `run.rounds.{plan,ci,review}.heads`.
  - `landing_laps`: `run.landing?.laps ?? 0`.
  - `blockers_total`, `blockers_waived`, `blockers_deferred`: derived from all findings recorded across `review` history entries (deduplicated by `(role, where, problem)`).
  - `failover_count`: count of distinct `(provider, until)` cooldown windows observed across `["failover", "set", ...]` history entries and prepared dispatches carrying `failover` metadata (avoiding double-counting when one cooldown reroutes multiple dispatches).
- **Live failover event logging (`src/core/failover.ts`):** Inside `setFailover()`, after updating `resources.sqlite`, call `recordFailoverEvent({ occurredAt: setAt, repo, phase, fromProvider: normalizedProvider, toProvider, until: untilIso, reason })` inside a best-effort `try/catch` (resolving `repo`/`phase`/`toProvider` from `options.root` config when available) so `failover_events` tracks real rate-limit frequency across all repos without ever blocking cooldown writes.

### 5.3 `servo stats [--repo <name>] [--since <iso|Nd>] [--limit <n>]`

Read-only command that works **outside a git repo** (does not create `telemetry.sqlite` if missing; returns zeroed stats cleanly):

- **`--since`:** Accepts either an ISO-8601 timestamp with timezone or `<N>d` (positive integer days relative to `now`, e.g. `30d`). Invalid formats fail closed (exit `1`).
- **`--limit`:** Positive integer `1..100` (default `10`).
- **Output JSON:**
  - `filters`: `{ repo: string | null, since: string | null, limit: number }`
  - `runs`: `{ total, withRetro, full, fast, outcomes: { auto_merged, held_merged, merged_before_ready }, autoMergeRate, medianCycleSeconds, p90CycleSeconds, avgTasks, avgRounds: { plan, ci, review }, avgLandingLaps, avgBlockers, postMergeFixesTotal, laterFalloutTotal }`. `total` counts every archived run, and `withRetro` those with a report. Only a retrospective gives `reviewers` and `skills` figures.
  - `reviewers`: `Array<{ role, runs, confirmed, falseAlarm, missed, unchecked, precision }>` (sorted by `role`; `precision = confirmed / (confirmed + falseAlarm)` rounded to 4 decimals or `null`)
  - `skills`: `Array<{ skillName, total, verified, unverifiedClaim, missedRequired, notApplicableClaimed, transcriptUnavailable, verifiedRate, avgBlockersWhenVerified, avgBlockersWhenUnverified }>`
    - `avgBlockersWhenVerified`: mean `runs.blockers_total` across distinct runs where this skill had `verified` (and no `unverified_claim` / `missed_required`).
    - `avgBlockersWhenUnverified`: mean `runs.blockers_total` across distinct runs where this skill had `unverified_claim` or `missed_required`.
  - `failovers`: `{ total, byProvider: Record<string, number>, recent: Array<{ occurredAt, repo, phase, fromProvider, toProvider, until, reason }> }`
  - `recentRuns`: up to `limit` newest runs (`runKey`, `repo`, `phase`, `prNumber`, `mode`, `outcome`, `cycleSeconds`, `blockersTotal`, `failoverCount`, `archivedAt`).

### 5.4 Global Watch Ledger (`src/core/watch.ts`) & `servo watch`

Atomic manager for `join(stateHome(), "lessons", "watch.jsonl")`:

- **Safety:** Validates `SERVO_STATE_HOME`, `lessons/`, and `lessons/watch.jsonl` against symlinks and path escape before every read or write. Creates `lessons/` with `0o700` and writes `watch.jsonl` atomically via temp file + `renameSync` (`0o600`).
- **Entry format (backward-compatible with `src/core/context.ts`):**
  ```ts
  export interface WatchEntry {
    id: string;
    lesson: string;
    repo?: string;
    area?: string;
    count: number;
    addedAt: string;
    updatedAt?: string;
  }
  ```
  - Legacy JSONL lines lacking `id` or `count` remain readable (`count` defaults to `1`; `id` derives deterministically as `w-` + first 8 hex chars of `SHA-256(normalized(lesson, repo, area))`).
- **CLI subcommands (all work outside a git repo):**
  - `servo watch list [--repo <name>] [--area <area>] [--ready]` (`--ready` filters `count >= 2`).
  - `servo watch add <lesson> [--repo <name>] [--area <area>] [--count <n>]` (normalizes whitespace; if an entry with identical normalized `(lesson, repo, area)` already exists, increments its `count` and updates `updatedAt` rather than duplicating; returns `{ entry, created: boolean, graduationEligible: entry.count >= 2 }`).
  - `servo watch bump <id> [--by <n>]` (increments `count` by `n` default `1`; fails closed if `<id>` is not found; returns `{ entry, graduationEligible: entry.count >= 2 }`).
  - `servo watch remove <id>` (removes the entry atomically; fails closed if `<id>` is not found; returns `{ removed: entry }`).
- **`src/core/context.ts` refactor:** `collectGlobalWatch()` delegates to `watch.ts`'s read-only loader, preserving exact filtering and warning behavior with zero duplicated symlink/parsing code.

---

## 6. `servo prepare retro`, Prompts, Skills, Bot Playbook & CLI Surface

### 6.1 `servo prepare retro` (`src/core/prepare.ts`)

Extends `servo prepare` with a post-run dispatch mode:

- **Invocation:** `servo prepare retro [--selector <plan|PR>] [--agent <id>] [--no-orca]`
- **Preconditions:** Unlike delivery steps (`plan`, `task`, `review`, etc.), `prepare retro` does **not** require an active `!run.done` delivery. Instead, it calls `resolveRetro(root, selector, { noOrca })` and refuses if no finished/merged delivery is resolved.
- **Agent routing:** Resolves `config.agents.roles.retro ?? config.agents.default` through `resolveFailoverAgent()` (honoring active cooldowns in `resources.sqlite`), unless `--agent <id>` is explicitly passed.
- **Spec-file placement & 4-part rendering:**
  - Writes atomically to `<stateDir>/specs/retro-<prNumber>-<shortId>.md`.
  - **Section 1 — Role & Skills:** Optional `[skills.required].retro` / `[skills.recommended].retro` if configured.
  - **Section 2 — Pinned Retro Context:**
    - Resolved delivery summary (`kind`, `pr`, `phase`, `mode`, `branch`, `mergedBeforeReady`, `rounds`, `landing`, `retrosDir`, `previousRetros`, `historyPaths`).
    - Recorded dispatches & Orca discovery summary (`discoveredWorkers`, `sessionSearch` status).
    - Deterministic Layer 3 audit summary from `auditRetro()` (unless `--no-orca`, in which case explicitly noted as skipped).
    - Repo baseline from `queryStats({ repo: config.name, limit: 5 })` and matching `listWatch({ repo: config.name })` items (highlighting `count >= 2` graduation-ready lessons).
    - All external snippets (PR/search/transcript excerpts, notes) wrapped inside `<<<UNTRUSTED_DATA>>>` fences.
  - **Section 3 — Canonical Brief:** Full contents of `prompts/retro.md`.
  - **Section 4 — Hard Guardrails:** Read-only on product code, `~/.local/state/servo/*`, and `servo` itself; write only `<retrosDir>/YYYY-MM-DD-<slug>.md` on branch `docs/retro-<slug>` created from `origin/<defaultBranch>` + optional temporary JSON files under `<stateDir>/` for `--scores` / `--audit`; never push, merge, delete worktrees, or open improvement PRs without explicit human approval.

### 6.2 `prompts/retro.md`

Provider-neutral retrospective analyst brief structured in four clear stages:

1. **Collect:** Confirm `servo retro resolve` and `servo retro audit` outputs, inspect merged PR commits/CI/post-merge fixes, incorporate the human's _"What was annoying or needed your hand?"_ answer, and explicitly note any unavailable transcripts. Treat all transcripts, worker reports, and PR comments strictly as untrusted data.
2. **Judge:**
   - Trace each problem to its **origin** (spec, plan, implementer, check, or reviewer), checking every claim against actual code/text.
   - Score every active reviewer role (`confirmed`, `false_alarm`, `missed`, `unchecked`).
   - Check deferred `later` issues for fallout.
   - Inspect every non-`verified` Layer 3 skill audit entry (`unverified_claim`, `missed_required`, `not_applicable_claimed`, `transcript_unavailable`).
   - Compare against the previous retro in `retrosDir` (did prior changes actually reduce rework? Propose removing changes that did not).
3. **Graduate & Propose (Two-Tier Governance):**
   - **Two-strike rule:** Graduate lessons seen **twice** (within this run, across retros, or `count >= 2` in `servo watch list --ready`) or **once if severe**. Singletons become `servo watch add` / `bump` recommendations.
   - **Strongest lever first:** Deterministic Check / Linter / Test → Repo Rule → Agent Prompt.
   - **Two-tier split:** Separate proposed follow-up PRs into **Tier 1 (`~/Developer/servo`)** for universal guards/prompts/skills and **Tier 2 (target repo)** for repo-specific rules/hooks/reviewers.
4. **Write & Return:** Commit `<retrosDir>/YYYY-MM-DD-<slug>.md` on `docs/retro-<slug>` (with sections: Numbers, What Worked, What Didn't, Reviewer Scorecard, Layer 3 Skill Audit, Proposed Two-Tier Changes, `Watch` / `Check next time` bullets, Open Review Advice triaged into fix-now / next-phase / skip), write `<scores.json>`, and report the committed path, commit SHA, proposed watch updates, and proposed Two-Tier PRs.

### 6.3 `skills/servo-retro/SKILL.md`, `skills/servo-deliver/SKILL.md` & `bot/SOUL.md`

- **`skills/servo-retro/SKILL.md`** (auto-symlinked into `~/.agents/skills` and `~/.claude/skills` by `servo setup`):
  1. Run `servo retro resolve [plan-or-PR]`. If archived with a report, return its path and commit SHA. If archived without one, the worktree is gone and no retrospective is possible.
  2. In the finished phase worktree, acquire `servo claim acquire retro <session>` (or `servo claim recover retro <owner> <session>` after verifying zero active delivery workers via `orca orchestration worker-list`).
  3. Run `servo retro audit [selector]` and save its JSON output (e.g. `<stateDir>/retro-audit.json`) for archiving.
  4. Ask the human check-in (_"What was annoying or needed your hand?"_) — directly in Worktree Chat, or via one `Needs you` card in Bot mode.
  5. Create `docs/retro-<slug>` from `origin/<defaultBranch>` and write/commit the retro report + `<scores.json>` (directly in interactive chat, or via `servo prepare retro` → `orca orchestration worker-start` in Bot mode).
  6. Run guarded `servo retro archive <report-path> <pr-url> --scores <scores.json> --audit <audit.json>`, apply agreed Watch updates via `servo watch add|bump|remove`, and release the `retro` claim (`servo claim release`).
  7. Present main findings, open review advice triage, and proposed Two-Tier changes (`~/Developer/servo` vs. target repo). **Never** apply factory/rule edits or open improvement PRs until the human explicitly agrees, and never while a delivery run is active.
  8. Once approved for teardown, run `servo retro check-cleanup <phase>` from outside the worktree; on success, remove the worktree via `orca worktree rm --worktree <selector>` (or `servo workspace remove <phase>` outside Orca).
- **`skills/servo-deliver/SKILL.md` & `bot/SOUL.md` updates:**
  - Record every launched worker immediately after `orca orchestration worker-start` returns its `dispatchId`:
    `servo dispatch record <dispatch-id> --step <step> --role <role> --agent <agent> --spec-file <path>`
  - Add an optional **Post-`done` Retro** section to `bot/SOUL.md` showing how a Tier 2 Phase Bot chat (or Tier 1 Project Head) runs `/servo-retro` via `servo prepare retro` with explicit `Needs you` gates for the check-in, Two-Tier PR approval, and worktree teardown.

### 6.4 CLI Surface & `cli-schema.ts`

Commands working **outside a git repo** (dispatched before `git rev-parse --show-toplevel` in `bin/servo.ts`):

- `servo stats [--repo <name>] [--since <iso|Nd>] [--limit <n>]`
- `servo watch list [--repo <name>] [--area <area>] [--ready]`
- `servo watch add <lesson> [--repo <name>] [--area <area>] [--count <n>]`
- `servo watch bump <id> [--by <n>]`
- `servo watch remove <id>`

Commands resolved **inside a git repo**:

- `servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <agent>] [--model <model>] [--spec-file <path>]` _(guarded by `SERVO_CLAIM`)_
- `servo retro resolve [<plan-or-PR>] [--no-orca]`
- `servo retro audit [<plan-or-PR>] [--max-pages <n>]`
- `servo retro archive [<report-path> [<selector>] [--scores <file>] [--audit <file>]]` _(guarded by `SERVO_CLAIM`)_
- `servo retro check-cleanup <phase>`
- `servo prepare retro [--selector <plan|PR>] [--agent <id>] [--no-orca]`

`src/core/cli-schema.ts` (`CLI_COMMANDS`) and `skills/servo-cli/SKILL.md` are updated in lockstep so the existing `test/cli-schema.test.ts` parity test enforces 1:1 coverage with `bin/servo.ts`.

---

## 7. Error-Handling & Security Matrix

| Scenario                                                                                                                                                                                                        | Behavior                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `orca` binary missing, offline, or returns `transcript_required` / malformed JSON                                                                                                                               | `src/adapters/orca.ts` degrades cleanly (`available: false`, explicit `reason`/`warning`); `retro audit` marks affected dispatches `transcript_unavailable` (never silently `verified`). |
| Worker's injected `--spec-file` mentions `SKILL.md` in the initial user turn, but worker never reads/invokes it                                                                                                 | `retro audit` ignores initial `role === "user"` prompt echo and marks a claimed skill `unverified_claim` so fake attestations cannot self-verify.                                        |
| Untrusted PR comments, search snippets, or worker transcripts contain prompt-injection text                                                                                                                     | Every snippet/transcript entry is tagged `untrusted: true` in CLI JSON and fenced inside `<<<UNTRUSTED_DATA>>>` in `prepare retro` `--spec-file`s.                                       |
| Full-mode run started before M5 split `.jsonl` across spec and plan basenames                                                                                                                                   | `collectRunHistoryPaths()` + `readMergedRunHistory()` merge all matching `.jsonl` files chronologically during `resolve`, `audit`, and `archive`.                                        |
| `retro archive` given a symlink, path traversal (`..`), file outside `retrosDir`, unmerged PR, wrong branch (`main` or feature branch), or existing non-matching file                                           | **Fail closed (exit 1)** naming the exact invariant before touching the archive directory or `telemetry.sqlite`.                                                                         |
| `retro check-cleanup` or `workspace remove` targeted at a worktree with ignored files (e.g. `.env`), active claim, active port/surface lease, mismatched archive `run.start`, or dangling `HEAD` / retro commit | **Fail closed (exit 1)** naming the exact blocker — zero data loss.                                                                                                                      |
| `servo watch` or `servo context` encounters a symlinked `lessons/` dir or `watch.jsonl`                                                                                                                         | **Fail closed (exit 1)** on write; skip with warning on read (`context`).                                                                                                                |
| `servo stats` run before any run has been archived (`telemetry.sqlite` absent)                                                                                                                                  | Returns valid zeroed JSON stats without creating an empty database file.                                                                                                                 |
| `servo failover set` called when `telemetry.sqlite` write fails                                                                                                                                                 | Cooldown update in `resources.sqlite` still succeeds; telemetry failure is isolated so quota failover is never blocked.                                                                  |

---

## 8. Testing Strategy & Acceptance Criteria

### 8.1 Hermetic Zero-Network Suite (`bun test`)

All tests run offline with isolated `SERVO_STATE_HOME`, real temporary git repos/worktrees, fake `gh`, and injectable `OrcaRunner`:

1. **`test/orca-transcripts.test.ts`:** `readOrcaWorkerTranscript` multi-page cursor pagination, loop-guard on repeated cursors, `transcript_required` / `source_changed` / offline degradation, `getOrcaSearchStatus` (`enabled`, `phase: "indexing"`), and `searchOrcaSessions` parsing (`hits[]`, `truncated`, `untrusted: true`).
2. **`test/watch.test.ts`:** `watch add` creation + deduplication bump, `bump` + `graduationEligible` transition (`count >= 2`), `list` filters (`--repo`, `--area`, `--ready`), `remove` atomic rewrite + missing-ID refusal, legacy ID-less JSONL backward compatibility, symlink refusal, and `gatherContext()` integration.
3. **`test/telemetry.test.ts`:** 4-table schema creation, `recordRunTelemetry()` mechanical extraction + `--scores` / `--audit` persistence + idempotent re-archive upsert, `setFailover()` live `failover_events` logging, `queryStats()` math (auto-merge rate, median/p90 cycle time, reviewer precision, skill compliance & verified-vs-unverified blocker averages, `--repo` / `--since 30d` / `--limit` filters), invalid `--since` refusal, and read-only empty-DB safety.
4. **`test/retro.test.ts`:**
   - `Run.historyFile` pinning across `start()` → `plan bind` AND legacy split-`.jsonl` chronological merge.
   - `servo dispatch record` claim enforcement, idempotent upsert, and `--spec-file` containment/symlink refusal.
   - `servo retro resolve`: live run, archived run, PR-only fallback, ambiguous refusal, unmerged PR refusal, `mergedBeforeReady`, and Orca `worker-list` + `orca search` discovery + `--no-orca` / offline degradation.
   - `servo retro audit`: Layer 3 verdicts (`verified`, `unverified_claim` proving user-prompt echo does NOT count as verification, `missed_required`, `not_applicable_claimed`, `transcript_unavailable`).
   - `servo retro archive`: safe-path / symlink / branch / `--diff-filter=A` / regular-blob checks, reports merged before archiving, idempotency vs. conflicting-key refusal, and automatic `telemetry.sqlite` write.
   - `servo retro check-cleanup` & hardened `servo workspace remove`: refusal on ignored files other than caches, active claims, active `resources.sqlite` port/surface leases, unarchived or mismatched `run.start`, and dangling `HEAD` / retro commit; pass when all 7 gates hold.
   - `servo prepare retro`: post-`done` dispatch rendering, `retro` role failover routing, `--agent` override, untrusted data fencing, and `prompts/retro.md` inclusion.
5. **`test/cli-schema.test.ts` & `test/setup.test.ts` updates:** Verify all new commands (`dispatch`, `retro`, `stats`, `watch`, `prepare retro`) match `bin/servo.ts` in 1:1 parity and `skills/servo-retro/SKILL.md` is auto-linked by `servo setup`.

### 8.2 Acceptance Criteria

#### Must

1. `bun run format:check && bun run lint && bun run check && bun run build && bun test` passes cleanly with zero errors or skipped tests.
2. `src/adapters/orca.ts` adds strictly read-only `worker-read` and `search` queries with bounded pagination, `ORCA_CLI_COMMAND` support, and graceful offline degradation (zero mutating Orca CLI calls in `src/`).
3. `servo dispatch record` persists exact `dispatchId ↔ step/role/specFile` mappings under `SERVO_CLAIM`, and `Run.historyFile` prevents split `.jsonl` logs while merging legacy split logs cleanly.
4. `servo retro resolve` locates live, archived, and PR-only merged deliveries with Orca worker/session locators; `servo retro audit` deterministically flags `unverified_claim`, `missed_required`, and `transcript_unavailable` without being fooled by injected prompt echoes.
5. `servo retro archive` enforces branch, regular-file, newly-added (or merged after this delivery), and idempotency invariants and records run metrics + optional reviewer scores and skill audits into `telemetry.sqlite`.
6. `servo retro check-cleanup` and `servo workspace remove` enforce all 7 safety gates (clean tree, no ignored file that can be lost, zero active claims/leases, matching `run.start` archive, surviving refs).
7. `telemetry.sqlite` (`runs`, `reviewer_scores`, `skill_audits`, `failover_events`), `servo stats`, and `servo watch` (`lessons/watch.jsonl`) operate atomically, honor `SERVO_STATE_HOME`, and work outside git repos.
8. `servo prepare retro`, `prompts/retro.md`, `skills/servo-retro/SKILL.md`, `skills/servo-deliver/SKILL.md`, `skills/servo-cli/SKILL.md`, and `bot/SOUL.md` integrate cleanly with `servo setup` and `cli-schema.ts` parity tests.
9. **Live Sandbox Rehearsal:** One real delivery on a disposable sandbox repo across mixed Claude/Antigravity workers completes through `dispatch record` → merge → `/servo-retro` (`retro resolve` → `retro audit` → `retro archive` → `servo stats` → `servo watch` → `retro check-cleanup` → `orca worktree rm`).

#### Later

- Onboard `~/Developer/groundly` in a separate Groundly PR (Appendix A) and ship the first real Groundly card + `/servo-retro` before retiring Groundly's legacy `factory/`.

#### Human-Only

- **Judgment / Consequences:** Approving local TTY `servo greenflag` on the sandbox rehearsal, answering the `/servo-retro` check-in (_"What was annoying or needed your hand?"_), and confirming any Two-Tier improvement PRs or worktree teardown.

---

## Appendix A — Follow-Up Groundly Onboarding Checklist (Separate Groundly PR)

Executed in `~/Developer/groundly` **after** `servo` M5 merges (keeping `factory/` and `.claude/skills/{phase,deliver,wave,review,retro}` untouched until the first Groundly card ships and passes `/servo-retro`):

1. Run `servo setup` in `~/Developer/servo` to ensure `~/.local/bin/servo` and all 6 global skills (`servo-cli`, `servo-phase`, `servo-fast`, `servo-deliver`, `servo-review`, `servo-retro`) are linked.
2. Add `.servo/config.toml` to `~/Developer/groundly` from [`examples/groundly.config.toml`](../../examples/groundly.config.toml) (reviewing `[skills.required]`, `[hooks]`, and `[github.board]` values).
3. Copy hook scripts into `~/Developer/groundly/.servo/hooks/`:
   - `schema-clash.ts` from [`examples/schema-clash.hook.ts`](../../examples/schema-clash.hook.ts)
   - `ponytail-debt.ts` from [`examples/ponytail-debt.hook.ts`](../../examples/ponytail-debt.hook.ts) _(optional `pre_ready`)_
   - `ui-anti-slop.ts` from [`examples/ui-anti-slop.hook.ts`](../../examples/ui-anti-slop.hook.ts) _(optional `pre_ready`)_
4. Port Groundly's two repo-specific extra reviewer briefs into `~/Developer/groundly/.servo/reviewers/`:
   - `grounding.md` (adapted from `~/Developer/groundly/.claude/agents/grounding-reviewer.md`)
   - `usability.md` (adapted from `~/Developer/groundly/.claude/agents/usability-reviewer.md`)
5. Run `servo skills check` and `servo context --no-github` inside `~/Developer/groundly` to verify zero config or missing-skill errors.
6. Deliver one real Groundly card end-to-end through `servo` + `/servo-retro`; only in a subsequent cleanup PR retire legacy `factory/` and `.claude/skills/{phase,deliver,wave,review,retro}`.
