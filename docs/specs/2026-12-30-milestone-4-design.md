# Milestone 4 Design Specification — 3-Tier Parallel Delivery, Resource Leases, Quota Failover & Agent Discoverability

**Status:** Draft for review (2026-12-30)
**Parent Spec:** [`docs/spec.md`](../spec.md) (§1–§2, §4.3, §5.1–§5.3, §6.1–§6.3)
**Baseline:** `main` at `a78ff4a` (Milestone 3 — `servo` Orca Bot, `watch-pr` & GitHub Board merged via PR #4)
**Rule files changed:** `AGENTS.md`

---

## 1. Intent, Scope & Boundaries

### Intent

Enable safe, streaming parallel delivery of multiple features on a single Mac under a clean **3-tier operating model**, backed by deterministic local resource leases, shared provider quota failover, and first-class agent CLI self-discovery:

- **Tier 1 — Project Head (`servo` Orca Bot Home Chat):** Your single strategic partner for roadmap and portfolio state (_"what phases/cards are next?"_, _"what's ready vs. blocked?"_, _"what's currently delivering or waiting on me?"_). Queries deterministic fleet/board/context state (`servo fleet`, `servo board check`, `servo context`) and spawns isolated Phase Agents without ever mixing low-level code diffs, spike throwaway work, or CI logs into its Home Chat.
- **Tier 2 — Phase Agent (1 isolated agent per phase/worktree):**
  - _Interactive stage (before Green Flag):_ A dedicated Worktree Chat running `/servo-phase` (or `/servo-fast`) that handles codebase exploration, disposable child-worktree spikes, grilling, and writing `spec.md` until the human runs local TTY `servo greenflag`.
  - _Autonomous delivery stage (after Green Flag):_ A dedicated per-phase Bot chat (separate from Home Chat, bound to its Bot Item) running `/servo-deliver`, sleeping at zero tokens on `watch-pr --runs-in chat`, `github.workflow_finished`, lease backoff, and quota cooldown reminders.
- **Tier 3 — Ephemeral Workers:** Short-lived, fresh-context workers (`planner`, dual `plan-checker`, per-task `implementer`, parallel read-only `reviewers`, `ci-fixer`, `review-fixer`, `merge-resolver`) dispatched via `servo prepare` → `orca orchestration worker-start --item <id>`.

All cross-phase safety is enforced deterministically in `servo`'s global coordination database (`~/.local/state/servo/resources.sqlite`) — never in LLM memory — so parallel deliveries never clash on localhost ports, exclusive Mac verification surfaces (`ios-simulator`, `android-emulator`, `gui:<bundleId>`, `benchmark`, `heavy-test`), serialized per-repo landing (`land:<repoRoot>` + `**Lands after:**`), or provider rate limits (`claude` → `antigravity`).

### In Scope (M4)

- **`src/adapters/orca.ts`** — Narrow, strictly **read-only**, fail-safe Orca CLI adapter (`ORCA_CLI_COMMAND ?? "orca"`) for `orca ports --all --json` and `orca orchestration worker-list --json` (injectable runner for zero-network tests; degrades gracefully with warnings when Orca is unreachable).
- **`src/core/resources.ts`** — Unified global `~/.local/state/servo/resources.sqlite` (`0o700`, `BEGIN IMMEDIATE`) managing `port_blocks` (reconciled with SQLite + live Orca ports + localhost TCP bind probe), exclusive `resource_leases` (`ios-simulator`, `android-emulator`, `benchmark`, `heavy-test`, allowlisted `gui:<bundleId>`, and per-repo `land:<repoRoot>`), and liveness-checked stale-lease recovery (`servo lease acquire|release|list|recover`).
- **`src/core/failover.ts`** — Shared provider cooldown table (`provider_cooldowns` in `resources.sqlite`), `servo failover set|clear|status`, `resolveFailoverAgent()` routing (`primary → failover`, reverse failover for backup slots, fail-closed refusal + earliest `wakeAt` when all configured providers are exhausted), and `<slug>.jsonl` audit logging with 0 retry rounds consumed.
- **`src/core/fleet.ts`** — Read-only portfolio snapshot (`servo fleet [--no-github]`) aggregating registered workspaces, active run states (`next.step`, `itemId`, PR, `landsAfter`), concurrency headroom (`activeDeliveries / maxConcurrent`), active claims (redacting secret `token`), held ports/leases, Orca worker liveness, and provider cooldowns.
- **`src/core/cli-schema.ts` & `skills/servo-cli/SKILL.md`** — Declarative machine-readable CLI registry powering `servo agent-context`, `servo help [command]`, and `servo --help` / `servo <cmd> --help` (drift-tested against `bin/servo.ts`), plus the global `servo-cli` discovery skill auto-symlinked by `servo setup`.
- **Targeted integrations into existing modules:**
  - `src/core/config.ts`: backward-compatible `[verification].port_range_start`, `[verification].port_range_end`, and `[concurrency].max_deliveries`.
  - `src/core/run.ts`: add `runLandsAfter(root, run)` helper reading deduplicated `**Lands after:**` entries from committed `specBlob`/`planBlob`.
  - `src/core/prepare.ts`: auto-wire `resolveFailoverAgent()` (unless explicit `--agent` override is passed), record optional `failover` metadata on `PreparedDispatch` and `<slug>.jsonl`, and inject active worktree `port_blocks` env vars (`SERVO_PORT_BASE`, `SERVO_PORT_COUNT`, `SERVO_PORTS`, `SERVO_PORT_0..N`) + Section 2 `--spec-file` port summary on writable execution steps.
  - `src/core/land.ts`: verify all `**Lands after:**` dependencies are merged into `origin/<defaultBranch>` _before_ taking the lock; automatically acquire/re-enter `land:<repoRoot>` across `mergeMain` → CI → `gh pr merge` (and active `resolve`); auto-release `land:<repoRoot>` on `done`, `held`, or closed PR.
  - `bin/servo.ts`: wire `lease`, `failover`, `fleet`, `agent-context`, `help`, and `--help` / `-h`.
- **Playbook & skill updates:**
  - `bot/SOUL.md`: upgrade to the 3-tier **Project Head (Home Chat)** + **Per-Phase Delivery (dedicated Bot chat)** model with lease backoff, failover sleep, and `servo fleet`.
  - `skills/servo-deliver/SKILL.md`: document lease acquire/release/recover, `land` lock + `**Lands after:**` backoff, and `servo failover` workflow.
  - `skills/servo-cli/SKILL.md`: new general-purpose discovery skill for any agent interacting with `servo`.
  - `examples/groundly.config.toml`: commented reference entries for `[concurrency]` and `[verification].port_range_*`.
- **Verification:** Hermetic zero-network `bun test` suites + one live two-phase concurrent sandbox rehearsal with simulated Claude → Antigravity quota failover.

### Out of Scope (Deferred to M5)

- `src/core/retro.ts`, `src/core/telemetry.ts` (`telemetry.sqlite` + `servo stats`), Layer 3 transcript skill-attestation audit (`orca orchestration worker-read` / `orca search`), `prompts/retro.md`, `skills/servo-retro/SKILL.md`, and Groundly repository onboarding (**M5**).
- Mutating Orca CLI commands (`worktree create/rm`, `worker-start`, `automations`, `bot`, `browser`/`computer`/`emulator`) inside TypeScript — these remain strictly in skills and `bot/SOUL.md`.
- Stateful `/wave` batch objects on disk — parallel delivery is streaming concurrency over independent Phase Agents gated by `resources.sqlite` and `[concurrency].max_deliveries`.

---

## 2. Read-Only Orca Adapter (`src/adapters/orca.ts`)

### Architecture Boundary

`src/adapters/orca.ts` is strictly **read-only** and fail-safe. It never spawns workers, creates worktrees, registers automations, or mutates Orca state. Its sole job is querying runtime facts Orca already tracks on the local Mac so `servo` does not duplicate OS/process discovery.

### Executable & Runner Contract

- Resolves executable from `process.env.ORCA_CLI_COMMAND?.trim() || "orca"`.
- Executes via `Bun.spawnSync([executable, ...args], { stdin: "ignore", stdout: "pipe", stderr: "pipe", timeout: 5_000 })` (default 5s timeout, overridable in options).
- Accepts an optional injectable `runner?: (args: readonly string[]) => { ok: boolean; stdout: string; stderr: string; error?: string }` for zero-network tests.

### Operations

1. **`listOrcaPorts(options?)`**
   - Runs `[...portsArgs] = ["ports", "--all", "--json"]`.
   - Parses `{ ok: true, result: { ports: [{ port, ... }], unavailableReason? } }`.
   - Collects unique valid TCP port integers (`1..65535`).
   - Degrades gracefully without throwing when `orca` is missing, times out, exits non-zero, emits invalid JSON, returns `ok: false`, or sets `unavailableReason`: returns `{ available: false, ports: [], warning: "<concise cause>" }`.

2. **`listOrcaWorkers(options?)`**
   - Runs `["orchestration", "worker-list", "--json"]`.
   - Parses `{ ok: true, result: { workers: [{ dispatchId, taskId?, state, liveness?, workspace?, host? }] } }`.
   - Extracts `workspacePath` from `workspace` by stripping an optional `<repo-id>::` prefix and normalizing via `realpathSync` when the directory exists on disk (falling back to the trimmed raw path when deleted).
   - Classifies `active: boolean`:
     - Terminal states: `succeeded`, `failed`, `stopped`, `cancelled`, `abandoned` (case-insensitive).
     - `active = (liveness?.toLowerCase() === "running") || (!TERMINAL_STATES.has(state.toLowerCase()))`.
   - Degrades gracefully without throwing when `orca` is unavailable: returns `{ available: false, workers: [], warning: "<concise cause>" }`.

---

## 3. Unified Global Coordination DB & Resource Leases (`src/core/resources.ts`)

### 3.1 Storage & Schema (`~/.local/state/servo/resources.sqlite`)

Located at `join(stateHome(), "resources.sqlite")` inside a `0o700` directory, opened with `PRAGMA busy_timeout = 5000;` and mutated strictly inside `BEGIN IMMEDIATE` transactions (matching `approvals.ts` and `claim.ts`):

```sql
CREATE TABLE IF NOT EXISTS port_blocks (
  worktree_path TEXT PRIMARY KEY,
  repo_root TEXT NOT NULL,
  branch TEXT NOT NULL,
  base_port INTEGER NOT NULL,
  port_count INTEGER NOT NULL,
  owner TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS resource_leases (
  resource_key TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK (kind IN ('surface', 'land')),
  worktree_path TEXT NOT NULL,
  repo_root TEXT NOT NULL,
  branch TEXT NOT NULL,
  owner TEXT NOT NULL,
  acquired_at TEXT NOT NULL,
  expires_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS provider_cooldowns (
  provider TEXT PRIMARY KEY,
  until TEXT NOT NULL,
  reason TEXT NOT NULL,
  set_at TEXT NOT NULL,
  set_by TEXT NOT NULL
);
```

All three tables are initialized via one shared schema helper (`ensureResourcesSchema(db)`) so read-only queries from `resources.ts`, `failover.ts`, and `fleet.ts` never encounter missing-table races.

### 3.2 Supported Resource Keys & Trust Checks

| CLI Resource Arg   | Stored Table / Key                               | Kind       | Default TTL        | Rules & Security Invariants                                                                                                                                                                                                                                                                |
| ------------------ | ------------------------------------------------ | ---------- | ------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `ports`            | `port_blocks` (`worktree_path = realpath(root)`) | port block | 4 hours (`14400s`) | Allocates `config.verification.portsPerWorktree` contiguous ports inside `[portRangeStart, portRangeEnd]`.                                                                                                                                                                                 |
| `ios-simulator`    | `resource_leases` (`ios-simulator`)              | `surface`  | 2 hours (`7200s`)  | Global Mac-wide exclusive mutex.                                                                                                                                                                                                                                                           |
| `android-emulator` | `resource_leases` (`android-emulator`)           | `surface`  | 2 hours (`7200s`)  | Global Mac-wide exclusive mutex.                                                                                                                                                                                                                                                           |
| `benchmark`        | `resource_leases` (`benchmark`)                  | `surface`  | 2 hours (`7200s`)  | Global Mac-wide exclusive mutex so concurrent phases never skew timings.                                                                                                                                                                                                                   |
| `heavy-test`       | `resource_leases` (`heavy-test`)                 | `surface`  | 2 hours (`7200s`)  | Global Mac-wide exclusive mutex for heavy CPU/memory suites.                                                                                                                                                                                                                               |
| `gui:<bundleId>`   | `resource_leases` (`gui:<bundleId>`)             | `surface`  | 2 hours (`7200s`)  | `<bundleId>` must match `/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/` **and** must be explicitly listed in `config.verification.allowedAppBundleIds`. Refuses fail-closed if allowlist is empty or does not contain `<bundleId>` (blocking Mail, Messages, password managers, personal browsers). |
| `land`             | `resource_leases` (`land:<repoKey(root)>`)       | `land`     | 2 hours (`7200s`)  | Per-repository serialized landing mutex (`repoKey(root) = realpath(commonGitDir)`). Two different repos may land concurrently; two worktrees in the same repo serialize.                                                                                                                   |

Any unknown resource name fails closed with a single-line refusal naming the allowed forms.

### 3.3 Port Block Allocation (`acquirePorts`)

1. Determine `worktreePath = realpathSync(root)`, `repoRoot = repoKey(root)`, `currentBranch = branch(root)`, `portCount = config.verification.portsPerWorktree`, `[rangeStart, rangeEnd] = [config.verification.portRangeStart, config.verification.portRangeEnd]`.
2. Query live ports via `listOrcaPorts()` (outside the SQLite write lock so the transaction stays sub-millisecond) and active workers via `listOrcaWorkers()` (only if expired rows exist and need pruning).
3. Inside `BEGIN IMMEDIATE`:
   - **Auto-prune expired blocks safely:** For any `port_blocks` row with `expires_at <= now`, delete it **only if** the holder's `worktree_path` no longer exists on disk OR `listOrcaWorkers()` confirmed `available: true` with zero active workers in that `worktree_path`.
   - **Idempotent re-entry:** If `worktree_path` already owns a block with `port_count >= portCount` and its range still fits `[rangeStart, rangeEnd]`, refresh `branch`, `owner`, and `expires_at`, and return the existing block.
   - **Find free aligned block:** Build occupied set from all remaining `port_blocks` plus `orcaPorts.ports`. Scan `candidate = rangeStart, rangeStart + portCount, ...` while `candidate + portCount - 1 <= rangeEnd`. Skip any block overlapping occupied ports.
   - **Localhost TCP probe (unless `probe: false` / `--no-probe`):** For a candidate block, verify every port in `[candidate, candidate + portCount - 1]` binds cleanly on `127.0.0.1` via `Bun.listen({ hostname: "127.0.0.1", port, socket: { data() {} } })` followed immediately by `.stop(true)`. If any port throws `EADDRINUSE` / bind failure, skip the block and continue scanning.
   - Insert/replace `port_blocks` row and commit.
4. Build deterministic environment variables:
   - `SERVO_PORT_BASE = String(basePort)`
   - `SERVO_PORT_COUNT = String(portCount)`
   - `SERVO_PORTS = ports.join(",")`
   - `SERVO_PORT_0 = String(basePort)` ... `SERVO_PORT_<n-1> = String(basePort + n - 1)`
5. Return `{ resource: "ports", acquired: true, reused: boolean, worktreePath, repoRoot, branch, basePort, portCount, ports, env, acquiredAt, expiresAt, warnings }`.
6. Fail closed if no free contiguous block exists in `[rangeStart, rangeEnd]`.

### 3.4 Exclusive Lease Acquire, Release, List & Safe Recovery

- **`acquireLease(root, resource, options?)`:**
  - Expands `"land"` → `"land:<repoKey(root)>"`; validates `"surface"` names and `gui:<bundleId>` allowlist.
  - Inside `BEGIN IMMEDIATE`:
    - If an existing row is held by the **same** `worktreePath`: refresh `branch`, `owner`, and `expires_at`, return `{ acquired: true, reused: true, ... }`.
    - If an existing row is held by **another** `worktreePath`:
      - If `expires_at <= now` AND (`!existsSync(row.worktree_path)` OR (`orcaWorkers.available` and zero active workers in `row.worktree_path`)), reclaim it.
      - Otherwise **fail closed** (exit `1`) with: `Resource "${resourceKey}" is currently leased by branch "${row.branch}" (${row.worktree_path}) until ${row.expires_at}.`
- **`releaseLease(root, resourceOrAll)`:**
  - `"ports"` deletes `port_blocks` where `worktree_path = realpath(root)`.
  - `"all"` deletes both `port_blocks` and all `resource_leases` owned by `realpath(root)`.
  - Specific `<surface|land>` deletes `resource_leases` where `resource_key = key AND worktree_path = realpath(root)`. Returns `{ released: false }` idempotently when no worktree holds that key, and **refuses** (exit `1`) if a _different_ worktree owns that key (so one phase can never release another phase's active lease).
- **`listLeases(root | null, { all?: boolean })`:**
  - Read-only snapshot of `port_blocks` and `resource_leases`, flagging `expired: boolean` and `sameRepo: boolean`. When `all !== true` and inside a repo, filters to leases matching `repoKey(root)` plus global surfaces (`kind === "surface"`).
- **`recoverStaleLeases(root | null, target, { force?: boolean })`:**
  - Queries `listOrcaWorkers()` first.
  - Selects candidate rows (`target === "all"` or matching resource key; if `target === "ports"`, all `port_blocks`).
  - For each candidate row:
    - If `existsSync(row.worktree_path)` and `orcaWorkers.available` and any worker in `row.worktree_path` is `active`, **refuses** (fail closed) naming the live `dispatchId` and `worktree_path`.
    - If `existsSync(row.worktree_path)` and `!orcaWorkers.available` and `!force`, **refuses** explaining that Orca liveness could not be verified and `--force` is required to override.
    - Otherwise deletes the stale row and adds it to `recovered[]`.

---

## 4. Guarded Serialized Landing (`src/core/land.ts`)

### 4.1 `**Lands after:**` Dependency Extraction (`src/core/run.ts`)

Add `runLandsAfter(root: string, run: Run): string[]`:

- Reads `headers.landsAfter` from `run.specBlob` (when present) and `run.planBlob` (when present).
- Trims, filters out empty strings and sentinel tokens (`none`, `n/a`, case-insensitive), and deduplicates preserving order.

### 4.2 Dependency Verification (Fail Closed, Before Taking `land:<repoRoot>`)

Before `land(root)` acquires `land:<repoRoot>` or fetches/merges `origin/<defaultBranch>`:

1. Skip if `runLandsAfter(root, run)` is empty.
2. Fetch `origin/<defaultBranch>` once if any branch-ancestry check is needed, and check every declared dependency against `defaultBranch`:
   - **`#<number>`** (e.g. `#42`): run `gh pr view <number> --json number,state,baseRefName`. Satisfied iff `state === "MERGED"` and `baseRefName === defaultBranch`.
   - **Branch name containing `/`** (e.g. `feat/auth-tokens`):
     - Check `gh pr list --state merged --base <defaultBranch> --head <branch> --limit 5 --json number,headRefName,state` (satisfied if non-empty).
     - Fallback when `origin/<branch>` ref exists locally: satisfied if `isAncestor(root, "origin/<branch>", "origin/<defaultBranch>")`.
   - **Bare phase slug** (no `#`, no `/`, e.g. `auth-tokens`):
     - Run `gh pr list --state merged --base <defaultBranch> --limit 100 --json number,headRefName,state` (queried once and reused across all bare-slug deps) and check if any merged PR has `headRefName.endsWith("/" + dep)`.
3. If any dependency is unmerged or cannot be verified (`gh` error), **fail closed** without acquiring `land:<repoRoot>` and without mutating `run.json`:
   `Cannot land yet: waiting for Lands after dependencies to merge into <defaultBranch>: <dep1>, <dep2>.`

### 4.3 Automatic `land:<repoRoot>` Lock Lifecycle

Inside `land(root)`:

1. **Already merged or closed PR:** If `pr?.state === "MERGED"` (marks `done: true`) or PR is closed/wrong base, release `land:<repoRoot>` if held by this worktree and return.
2. **Pre-lock validation:** Existing checks (`isClean`, `pendingTask === null`, bound `plan`/`spec`, open non-fork PR) + **`**Lands after:**` verification**.
3. **Acquire / re-enter `land:<repoRoot>`:** Call `acquireLease(root, "land", { branch: run.branch })`. If another worktree in the same repo holds `land:<repoRoot>`, fail closed immediately naming the holder's branch, worktree path, and expiry — zero side effects on git or `run.json`.
4. **Active landing lane:** Keep `land:<repoRoot>` held across clean `mergeMain` → `publish` → CI → `gh pr merge` (and during active `resolve`), preventing a sibling PR from merging `origin/<defaultBranch>` concurrently and burning laps.
5. **Auto-release on `done` or `held`:**
   - When `land()` returns `next.step === "done"` (after `gh pr merge` succeeds) OR `next.step === "held"` (conflict resolved by agent, waived blocker, `autoMerge: false`, missing live approval, or hold-delta review), release `land:<repoRoot>` for this worktree automatically so a PR waiting hours for human review never starves the landing queue.

---

## 5. Shared Quota Failover (`src/core/failover.ts`) & `prepare.ts` Integration

### 5.1 Provider Cooldown State (`provider_cooldowns` in `resources.sqlite`)

- **`setFailover(provider, { until, reason?, root?, now? })`:**
  - Validates `provider` (`/^[a-z0-9][a-z0-9._-]{0,63}$/`), validates `until` is a strict ISO-8601 timestamp with explicit timezone (`Z` or `±HH:MM`) strictly greater than `now`, and normalizes it to UTC via `.toISOString()` so string and timestamp comparisons are always consistent.
  - Upserts `(provider, until, reason, set_at, set_by)` in `provider_cooldowns` inside `BEGIN IMMEDIATE`.
  - When `root` is inside an active delivery workspace and caller's claim permits writing (best-effort, never blocking global failover writes), appends a `failover-set` event to `<slug>.jsonl` with `{ provider, until, reason }` — **0 retry rounds consumed**.
- **`clearFailover(provider?)`:**
  - Deletes matching `provider` row, or all rows when omitted / `--all`.
- **`failoverStatus({ config?, now? })`:**
  - Prunes expired rows (`until <= now`) inside `BEGIN IMMEDIATE` (or filters in read-only mode if DB doesn't exist yet).
  - Returns:
    ```json
    {
      "active": [
        {
          "provider": "claude",
          "until": "2026-12-30T05:00:00.000Z",
          "reason": "rate limit",
          "setAt": "...",
          "setBy": "..."
        }
      ],
      "exhausted": false,
      "wakeAt": "2026-12-30T05:00:00.000Z"
    }
    ```
  - When `config` is supplied:
    - `primary = parseAgentSpec(config.agents.default).agent`
    - `backup = parseAgentSpec(config.agents.failover).agent`
    - `exhausted = activeSet.has(primary) && activeSet.has(backup)`
    - `wakeAt` = earliest `until` among active cooldowns in `{ primary, backup }` (or earliest active cooldown overall when outside a repo), or `null` if none active.

### 5.2 Routing Rules (`resolveFailoverAgent`)

Given `(role, requestedSpec, config, options?)`:

1. Look up active non-expired cooldowns at `now`.
2. If `requestedSpec.agent` is **not** in cooldown → return `{ spec: requestedSpec, failover: null }`.
3. If `requestedSpec.agent` **is** in cooldown:
   - Determine candidate backup spec:
     - Default candidate: `parseAgentSpec(config.agents.failover)`.
     - Reverse fallback: if `requestedSpec.agent === parseAgentSpec(config.agents.failover).agent`, use `parseAgentSpec(config.agents.default)` (so a cross-model `plan_checkers` slot targeting `antigravity` gracefully falls back to `claude` if `antigravity` cools down while `claude` is healthy).
   - If the candidate backup provider is **not** in cooldown (and differs from `requestedSpec.agent`):
     - Return `{ spec: backupSpec, failover: { from: requestedSpec.agent, to: backupSpec.agent, until: requestedCooldown.until, reason: requestedCooldown.reason } }`.
     - Provider-specific `model`/`effort` from the rate-limited primary (e.g., `claude:opus`) is cleanly replaced by `backupSpec`'s `model`/`effort`, never leaking Claude model IDs to Antigravity.
   - If **both** primary and backup are in cooldown (or primary === backup):
     - Compute `wakeAt = earliest(requestedCooldown.until, backupCooldown.until)` and **fail closed**:
       `All configured providers (${providers.join(", ")}) are in cooldown until ${wakeAt}; run servo failover status and wait until reset.`

### 5.3 Wiring into `src/core/prepare.ts`

- **Failover routing:** When `options?.agent` (explicit CLI `--agent <spec>`) is **not** provided and no custom `options?.overrides?.resolveAgent` is injected, `prepare()` routes every resolved role spec (including each slot in `plan_checkers`, keeping 2 checkers active on the backup provider) through `resolveFailoverAgent()`.
  - Adds optional `failover?: { from: string; to: string; until: string; reason: string }` on `PreparedDispatch` and includes it in `summarizePrepareOutcome()` logged to `<slug>.jsonl`.
  - When explicit `--agent <spec>` is passed, it takes precedence as an explicit operator override.
- **Leased port env injection:** For writable build/fix steps (`task`, `fix-ci`, `fix-review`, `resolve`), when no custom `options?.overrides?.env` overrides it, `prepare()` checks `getActivePortBlock(root)` in `resources.sqlite`:
  - If the worktree holds a valid non-expired port block, merges `{ SERVO_PORT_BASE, SERVO_PORT_COUNT, SERVO_PORTS, SERVO_PORT_0..N }` into `dispatch.env` (with `options?.overrides?.env` layered on top if provided) and adds a `- **leasedPorts:** \`<base>..<end>\` (\`SERVO_PORT_BASE=<base>\`, \`SERVO_PORT_COUNT=<count>\`)`line to Section 2 ("Pinned Dispatch Context") of the rendered`--spec-file`.

---

## 6. Fleet Overview (`src/core/fleet.ts`)

Read-only command `servo fleet [--no-github]` for the Tier 1 Project Head and operators:

1. Loads repo config (`loadBaseConfig(root)`) and enumerates registered phase workspaces via `listWorkspaces(root)`.
2. Queries global `resources.sqlite` once (`listLeases(root, { all: true })` and `failoverStatus({ config })`) and `listOrcaWorkers()` once (collecting any non-fatal Orca warning).
3. For each registered workspace `ws`:
   - Inspects `load(ws.root)` and computes `status(ws.root, noGithub ? () => null : findPr)` (catching per-worktree errors cleanly into `ws.error` rather than crashing the whole fleet view).
   - Reads `currentClaim(ws.root)` and returns `{ owner, activity, session }` — **strictly omitting `claim.token`**.
   - Extracts `landsAfter` from active `run` (or committed spec/plan if run not yet started).
   - Attaches matching `portBlock`, held `leases`, and active `workers` (`dispatchId`, `taskId`, `state`, `liveness`) for `realpathSync(ws.root)`.
4. Computes top-level summary:
   ```json
   {
     "repoRoot": "/abs/path/to/common-git-dir",
     "repoName": "servo",
     "maxConcurrent": 3,
     "activeDeliveries": 2,
     "availableSlots": 1,
     "workspaces": [ ... ],
     "leases": {
       "portBlocks": [ ... ],
       "exclusive": [ ... ]
     },
     "failover": { "active": [], "exhausted": false, "wakeAt": null },
     "warnings": []
   }
   ```

---

## 7. Agent Discoverability (`src/core/cli-schema.ts` & `skills/servo-cli/SKILL.md`)

### 7.1 Declarative CLI Schema (`src/core/cli-schema.ts`)

Single source of truth documenting every top-level command supported by `bin/servo.ts`:

- Each command entry declares: `name`, `summary`, `usage`, `subcommands[]` (`name`, `usage`, `summary`, `flags[]`), `requiresClaim: boolean`, `requiresGitRepo: boolean`, `mutatesState: boolean`, `notes?: string[]`.
- Top-level `agentContext()` returns `{ schemaVersion: 1, cliContract, trustBoundaries, commands }`.
- CLI commands (all work **outside** a git repo and return exit `0` JSON on stdout; passing an unknown command name to `servo help <cmd>` fails closed with exit `1` on stderr):
  - `servo agent-context` → full machine-readable catalog for agents.
  - `servo help [command]` / `servo --help` / `servo -h` → overview of all commands (or single command detail when `[command]` is passed).
  - `servo <command> --help` / `servo <command> -h` → single command detail JSON.
- **Anti-drift test invariant:** `test/cli-schema.test.ts` parses the command dispatch list in `bin/servo.ts` and asserts exact 1:1 parity with `CLI_COMMANDS` in `src/core/cli-schema.ts`, so adding or renaming a CLI command can never leave agent documentation stale.

### 7.2 Global Discovery Skill (`skills/servo-cli/SKILL.md`)

Auto-symlinked into `~/.agents/skills/servo-cli` and `~/.claude/skills/servo-cli` by `servo setup` (no changes needed to `linkSkillDirectories()` — it already auto-discovers every `skills/<name>/SKILL.md` directory!). Covers:

1. When to use `servo` and how to query live flags (`servo agent-context`, `servo help <cmd>`).
2. Quick command map (`fleet`, `status`, `context`, `lease`, `failover`, `board`, `issue`, `prepare`, `skills`).
3. Routing table to workflow skills (`servo-phase`, `servo-fast`, `servo-deliver`, `servo-review`).
4. Non-negotiable trust boundaries (`SERVO_CLAIM`, never forge `greenflag --yes`, never edit `run.json`, never bypass refusals, untrusted data fencing).

---

## 8. Config, CLI Surface & 3-Tier Playbook Updates

### 8.1 `.servo/config.toml` Extensions (`src/core/config.ts`)

Backward-compatible optional fields with zero-config defaults:

```toml
[verification]
surfaces = []
allowed_app_bundle_ids = []
emulators = []
ports_per_worktree = 10
port_range_start = 18000     # optional, int 1024..65535
port_range_end = 29999       # optional, int >= port_range_start + ports_per_worktree - 1

[concurrency]
max_deliveries = 3           # optional, positive int (default 3)
```

### 8.2 New CLI Surface (`bin/servo.ts`)

Commands that work **outside a git repo** (handled before `git rev-parse --show-toplevel`):

- `servo setup [...]` (existing)
- `servo agent-context`
- `servo help [command]` / `servo --help` / `servo -h` / `servo <cmd> --help`
- `servo failover set <provider> --until <iso> [--reason <text>]`
- `servo failover clear [<provider> | --all]`
- `servo failover status`
- `servo lease list --all`
- `servo lease recover [<resource|all>] [--force]` (when `--all` / global target outside repo)

Commands resolved inside a git repo:

- `servo lease acquire <ports|ios-simulator|android-emulator|benchmark|heavy-test|gui:<bundleId>|land> [--ttl <seconds>] [--no-probe]`
- `servo lease release <resource|all>`
- `servo lease list [--all]`
- `servo lease recover [<resource|all>] [--force]`
- `servo fleet [--no-github]`

### 8.3 3-Tier `bot/SOUL.md` & `skills/servo-deliver/SKILL.md`

- **`bot/SOUL.md`** splits cleanly into:
  - **Tier 1 — Project Head (Home Chat):** Queries `servo fleet`, `servo context`, `servo board check`, and repo specs to advise on next phases/cards; spawns isolated interactive Worktree Chats (`/servo-phase` or `/servo-fast`) for spikes and specs; checks `availableSlots > 0` after local TTY `servo greenflag` and kicks off each phase's autonomous delivery in its **own dedicated Bot chat** (`--runs-in new`). Never pollutes Home Chat with per-task diffs, CI logs, or review reports.
  - **Tier 2 — Per-Phase Delivery Coordinator (Dedicated Bot Chat per Phase):** Owns one worktree, one Bot Item (`servo item bind <id>`), and one `run.json`. Passes `--runs-in chat` on every `watch-pr`, `github.workflow_finished`, lease-backoff (`+5m`), and failover-sleep (`--by <wakeAt>`) automation so wakes return exclusively to that phase's chat. Acquires `ports` before execution tasks, acquires/releases exclusive surface leases around verification tasks, handles provider rate limits via `servo failover set` → re-`prepare` → sleep-on-`wakeAt`, and runs `servo lease release all` + `servo claim release` + `orca bot item done <id>` on `done`.
- **`skills/servo-deliver/SKILL.md`** documents the exact same lease, `land`, `**Lands after:**`, and `servo failover` transitions for both Bot mode and Worktree-Chat fallback.

---

## 9. Error-Handling & Security Matrix

| Scenario                                                                                                        | Behavior                                                                                                                                                                                                                       |
| --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `orca` binary missing, offline, or returns malformed JSON / `unavailableReason`                                 | `src/adapters/orca.ts` degrades cleanly with `{ available: false, warning }`; port allocation still uses `resources.sqlite` + localhost TCP probe; `lease recover` refuses without `--force` when liveness cannot be verified. |
| Worker requests `gui:<bundleId>` not in `verification.allowed_app_bundle_ids` (or allowlist is empty)           | **Fail closed (exit 1)** — blocks personal apps (Mail, Messages, password managers, personal browsers).                                                                                                                        |
| Second worktree requests an occupied `benchmark`, `ios-simulator`, `gui:<bundleId>`, or `land:<repoRoot>` lease | **Fail closed (exit 1)** naming holding branch, worktree path, and expiry; caller sleeps on short one-shot reminder instead of polling.                                                                                        |
| `servo lease recover` targeted at a worktree with an active Orca worker                                         | **Fail closed (exit 1)** naming live `dispatchId` and `worktreePath` — prevents yanking locks from live workers.                                                                                                               |
| `servo land` invoked while a `**Lands after:**` dependency is still open or `gh` lookup fails                   | **Fail closed (exit 1)** naming unmerged dependencies _before_ acquiring `land:<repoRoot>` or modifying `run.json`.                                                                                                            |
| `servo land` pauses at `held` or completes `done`                                                               | Automatically releases `land:<repoRoot>` for this worktree so sibling PRs in the same repo are never starved.                                                                                                                  |
| Primary provider hits rate limit while backup is healthy                                                        | `servo failover set <provider> --until <iso>` logs to `<slug>.jsonl` (0 retry rounds consumed); `servo prepare` automatically routes to backup (`antigravity`) and strips primary-only `model`/`effort`.                       |
| Both primary and backup providers in active cooldown                                                            | `servo prepare` **fails closed (exit 1)** naming the earliest `wakeAt` ISO timestamp; `servo failover status` & `servo fleet` expose `exhausted: true, wakeAt` for one-shot Bot wakeup.                                        |
| `servo fleet` inspects claimed worktrees                                                                        | Exposes `{ owner, activity, session }` only — **never** emits `claim.token`.                                                                                                                                                   |

---

## 10. Testing Strategy & Acceptance Criteria

### 10.1 Hermetic Zero-Network Suite (`bun test`)

All tests run offline with isolated `SERVO_STATE_HOME`, real temporary git repos/worktrees, fake `gh`, and injectable `OrcaRunner`:

1. **`test/orca-adapter.test.ts`:** Parses real `orca ports --all --json` and `orca orchestration worker-list --json` payloads (`<repo-id>::<path>`, terminal vs. running liveness), honors `ORCA_CLI_COMMAND`, degrades cleanly on exit code != 0 / invalid JSON / `unavailableReason` / missing binary.
2. **`test/resources.test.ts`:** Disjoint port block allocation across concurrent worktrees, idempotent re-entry, skipping Orca-reported live ports and actually-bound local TCP ports (`Bun.listen` in test!), exhaustion refusal, exclusive surface mutexes (`benchmark`, `ios-simulator`, `android-emulator`, `heavy-test`), `gui:<bundleId>` allowlist enforcement (refusing unlisted or empty allowlist), same-repo vs. cross-repo `land:<repoRoot>`, cross-worktree release refusal, expired auto-prune vs. live-worker protection, and `lease recover` refusal on live worker vs. recovery on exited worker / deleted worktree / `--force`.
3. **`test/failover.test.ts`:** `set`/`clear`/`status` CRUD, past-timestamp refusal, expiry auto-pruning, `prepare()` automatic failover (`claude:sonnet` / `claude:opus` → `antigravity`, dual `plan_checkers` preserving 2 checkers, reverse failover if backup cools down), explicit `--agent` override precedence, fail-closed refusal + `wakeAt` when both providers are exhausted, `<slug>.jsonl` audit event with 0 retry rounds consumed, and leased `port_blocks` env + Section 2 `--spec-file` injection on writable steps (omitted on read-only steps).
4. **`test/land-concurrency.test.ts`:** `**Lands after:**` verification for `#<n>`, branch name (`feat/foo`), bare slug (`foo`), and ignored `none`/`n/a` — failing closed _before_ taking `land:<repoRoot>` when open or on `gh` error; automatic `land:<repoRoot>` lock blocking a second worktree in the same repo; holding lock across `mergeMain` → CI; auto-release on `done` and `held`.
5. **`test/fleet.test.ts`:** `servo fleet --no-github` aggregating multiple worktrees, `activeDeliveries` / `availableSlots`, `landsAfter`, held ports/leases (sameRepo vs. otherRepo), Orca active workers, failover status, and strict redaction of `claim.token`.
6. **`test/cli-schema.test.ts`:** `servo agent-context`, `servo help`, `servo help <cmd>`, `servo --help`, `servo <cmd> --help` (including outside a git repo), parity check against every command in `bin/servo.ts`, and validation that `skills/servo-cli/SKILL.md` is auto-linked by `servo setup`.
7. **`test/config.test.ts` updates:** Validation of `[verification].port_range_start`, `[verification].port_range_end`, range-width check against `ports_per_worktree`, and `[concurrency].max_deliveries`.

### 10.2 Acceptance Criteria

#### Must

1. `bun run format:check && bun run lint && bun run check && bun run build && bun test` passes cleanly with zero errors or skipped tests.
2. `src/adapters/orca.ts` performs strictly read-only `orca ports --all --json` and `orca orchestration worker-list --json` queries with graceful offline degradation and zero mutating Orca CLI calls in TypeScript.
3. `src/core/resources.ts` (`resources.sqlite`) enforces disjoint per-worktree port blocks (reconciled with SQLite, live Orca ports, and localhost TCP probes), exclusive local surface locks (with fail-closed `gui:<bundleId>` allowlisting), per-repo `land:<repoRoot>` locks, and live-worker-safe stale recovery.
4. `src/core/land.ts` verifies all `**Lands after:**` dependencies (`#PR`, branch, slug) fail-closed before taking `land:<repoRoot>`, serializes landing per repo across `mergeMain` → CI → `gh pr merge`, and auto-releases `land:<repoRoot>` on `done` or `held`.
5. `src/core/failover.ts` + `src/core/prepare.ts` automatically reroute rate-limited providers to the configured backup with 0 retry rounds consumed, strip primary-only model/effort, inject leased port env vars into writable worker dispatches, and fail closed with earliest `wakeAt` when all providers are in cooldown.
6. `src/core/fleet.ts` (`servo fleet`) provides a read-only multi-worktree portfolio view for the Tier 1 Project Head without leaking `claim.token`.
7. `src/core/cli-schema.ts` (`servo agent-context`, `servo help`, `--help`) stays in tested 1:1 parity with `bin/servo.ts`, and `skills/servo-cli/SKILL.md` is auto-installed by `servo setup`.
8. `bot/SOUL.md` and `skills/servo-deliver/SKILL.md` implement the 3-tier **Project Head (Home Chat) → Per-Phase Delivery (dedicated Bot chat) → Ephemeral Workers** model cleanly with zero target-repo hardcoding.
9. **Live Sandbox Rehearsal:** Two concurrent phases run simultaneously in separate Orca worktrees on a disposable sandbox repo with disjoint leased port blocks, mutually exclusive `benchmark` lease, and serialized `land:<repoRoot>` + `**Lands after:**` ordering; a simulated Claude rate limit (`servo failover set claude --until <+2m>`) fails over cleanly to `antigravity` (0 retry rounds consumed) and automatically resumes `claude` after cooldown expires.

#### Later

- Two-tier `/retro`, Layer 3 transcript skill-attestation audit (`orca orchestration worker-read` / `orca search`), `telemetry.sqlite` (`servo stats`), and Groundly onboarding (M5).

#### Human-Only

- **Access / Consequences:** Running local TTY `servo greenflag` confirmations on the two sandbox phases during the live concurrent rehearsal.
