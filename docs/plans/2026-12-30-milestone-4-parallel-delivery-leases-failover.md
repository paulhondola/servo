# `servo` Milestone 4 — 3-Tier Parallel Delivery, Resource Leases, Quota Failover & Agent Discoverability Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Milestone 4 of `servo`: strictly read-only Orca runtime queries (`src/adapters/orca.ts`), unified global resource leases & disjoint port blocks (`src/core/resources.ts` → `resources.sqlite`), shared provider quota failover (`src/core/failover.ts` wired into `src/core/prepare.ts`), automatic serialized per-repo landing & `**Lands after:**` DAG enforcement (`src/core/land.ts`), read-only portfolio inspection (`src/core/fleet.ts`), declarative agent CLI discoverability (`src/core/cli-schema.ts`, `skills/servo-cli/SKILL.md`), and the 3-tier Project Head / Per-Phase Delivery Bot playbook (`bot/SOUL.md`, `skills/servo-deliver/SKILL.md`).

**Architecture:** Extends Milestone 1–3's zero-dependency Bun TypeScript core with one global transactional SQLite coordination store (`~/.local/state/servo/resources.sqlite`) holding `port_blocks`, `resource_leases`, and `provider_cooldowns`, paired with a thin read-only `src/adapters/orca.ts` adapter (`ORCA_CLI_COMMAND ?? "orca"`). `prepare.ts`, `land.ts`, `fleet.ts`, and `bin/servo.ts` consume these modules deterministically while `bot/SOUL.md` and `skills/` retain exclusive ownership of mutating Orca lifecycle commands.

**Tech Stack:** Bun >= 1.5 (native TypeScript, `bun:sqlite`, `Bun.TOML.parse`, `Bun.spawnSync`, `Bun.listen`, `bun test`), TypeScript (`tsc --noEmit`), Biome (`format:check`, `lint`), zero runtime dependencies, `git`, `gh`, and read-only `orca` CLI.

**Spec:** [docs/specs/2026-12-30-milestone-4-design.md](../specs/2026-12-30-milestone-4-design.md) (parent: [docs/spec.md](../spec.md))

## Global Constraints

- Zero runtime npm dependencies (`dependencies` omitted in `package.json`); use Bun and `node:*` built-ins only.
- Bun >= 1.5 native TypeScript with `strict: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`, `printWidth = 100`. Every task must pass `bun run format:check && bun run lint && bun run check && bun run build && bun test`.
- Strict Orca CLI boundary in TypeScript: never invoke mutating Orca lifecycle commands (`worktree`, `worker-start`, `automations`, `bot`, `browser`, `computer`, `emulator`) in `src/` or `bin/`; only read-only `orca ports --all --json` and `orca orchestration worker-list --json` live in `src/adapters/orca.ts` (honoring `ORCA_CLI_COMMAND ?? "orca"`, injectable runner, graceful offline degradation).
- Structured JSON on stdout; single-line plain-English refusal on stderr with exit code `1`. Never mix prose into stdout JSON.
- Global SQLite state lives under `stateHome()` (`SERVO_STATE_HOME` or `~/.local/state/servo`, dir mode `0o700`) using `PRAGMA busy_timeout = 5000` and `BEGIN IMMEDIATE` transactions.
- Hermetic, zero-network `bun test`: never touch `~/.local/state/servo` or live remotes; use real temp git repos, isolated `SERVO_STATE_HOME`, fake `gh` shims, and injectable `OrcaRunner`s.
- Zero target-repo hardcoding (`GROUNDLY_HOME`, `GROUNDLY_PORT`, `pyrefly`, `ruff`, `uv lock`, `Paul`, `factory/`) in `src/`, `bin/`, `bot/`, or `skills/`.

## Review Focus

1. **Personal-app blocking on `gui:<bundleId>` leases:** `acquireLease(root, "gui:com.apple.mail")` must fail closed both when `verification.allowed_app_bundle_ids` is empty and when it contains other bundle IDs (`test/resources.test.ts`).
2. **Real TCP port collision outside Orca's awareness:** When a local socket is already listening on a port in the first candidate block and `orca ports` is offline or omits it, `acquirePorts` must detect `EADDRINUSE` via `127.0.0.1` TCP probe, skip that block, and allocate the next clean block (`test/resources.test.ts`).
3. **Failover model/effort stripping & dual `plan-checker` preservation:** Failing over `claude:opus:high` to `antigravity` must drop Claude-only `model`/`effort`, keep both `plan-checker` slots active, honor explicit `--agent` CLI override, and fail closed with the earliest `wakeAt` ISO timestamp when both primary and backup providers are cooling down (`test/failover.test.ts`).
4. **Landing lock starvation on blocked or `held` PRs:** `land()` must verify all `**Lands after:**` dependencies _before_ acquiring `land:<repoRoot>` (so a blocked PR never holds the lock) and must auto-release `land:<repoRoot>` on `held`, `done`, or closed PR (`test/land-concurrency.test.ts`).
5. **Secret `claim.token` redaction in `servo fleet` & CLI schema parity:** `gatherFleet()` must expose `{ owner, activity, session }` and never serialize `claim.token` anywhere in its JSON output (`test/fleet.test.ts`), and `test/cli-schema.test.ts` must verify exact 1:1 parity between `bin/servo.ts` commands and `src/core/cli-schema.ts`.

---

## File Structure

| Path                                                                                                                                                                                                                                           | Responsibility                                                                                                                                          |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/config.ts`                                                                                                                                                                                                                           | Add optional `[verification].port_range_start`/`port_range_end` (`18000`..`29999`) and `[concurrency].max_deliveries` (`3`)                             |
| `src/adapters/orca.ts`                                                                                                                                                                                                                         | Read-only, fail-safe Orca CLI adapter (`listOrcaPorts`, `listOrcaWorkers`, `resolveOrcaCommand`)                                                        |
| `src/core/resources.ts`                                                                                                                                                                                                                        | Unified `resources.sqlite` schema + port block allocator, exclusive surface & `land:<repoRoot>` leases, safe stale-lease recovery                       |
| `src/core/failover.ts`                                                                                                                                                                                                                         | Shared `provider_cooldowns` CRUD (`setFailover`, `clearFailover`, `failoverStatus`) + `resolveFailoverAgent`                                            |
| `src/core/prepare.ts`                                                                                                                                                                                                                          | Auto-wire `resolveFailoverAgent` (when no explicit `--agent`), log `failover` in manifest/audit, inject active `port_blocks` env & Section 2 summary    |
| `src/core/run.ts`                                                                                                                                                                                                                              | Add `runLandsAfter(root, run)` reading deduplicated `**Lands after:**` tokens from committed `specBlob`/`planBlob`                                      |
| `src/core/land.ts`                                                                                                                                                                                                                             | Fail-closed `**Lands after:**` verification before lock acquisition, automatic `land:<repoRoot>` acquire/re-enter, auto-release on `done`/`held`/closed |
| `src/core/fleet.ts`                                                                                                                                                                                                                            | Read-only `gatherFleet()` portfolio snapshot for Tier 1 Project Head (`servo fleet`)                                                                    |
| `src/core/cli-schema.ts`                                                                                                                                                                                                                       | Declarative CLI command catalog powering `servo agent-context`, `servo help [cmd]`, and `--help`                                                        |
| `bin/servo.ts`                                                                                                                                                                                                                                 | Wire `agent-context`, `help`/`--help`, `lease`, `failover`, `fleet` (handling repo-independent commands before `git rev-parse`)                         |
| `skills/servo-cli/SKILL.md`                                                                                                                                                                                                                    | General-purpose agent CLI discovery & trust-boundary skill (auto-symlinked by `servo setup`)                                                            |
| `bot/SOUL.md`, `skills/servo-deliver/SKILL.md`, `examples/groundly.config.toml`, `README.md`                                                                                                                                                   | 3-tier Project Head + per-phase delivery Bot chats, lease/failover workflow, config comments, docs                                                      |
| `test/orca-adapter.test.ts`, `test/resources.test.ts`, `test/failover.test.ts`, `test/land-concurrency.test.ts`, `test/fleet.test.ts`, `test/cli-schema.test.ts`, `test/config.test.ts`, `test/cli-e2e.test.ts`, `test/prompts-skills.test.ts` | Zero-network Bun unit, integration, and CLI E2E test suites                                                                                             |

---

### Task 1: Config Extensions & Read-Only Orca Adapter (`src/adapters/orca.ts`)

**Files:**

- Modify: `src/core/config.ts`
- Modify: `examples/groundly.config.toml`
- Create: `src/adapters/orca.ts`
- Test: `test/config.test.ts`, `test/orca-adapter.test.ts`

**Interfaces:**

- Consumes: `requireCondition` in `src/adapters/git.ts`; config table/int helpers in `src/core/config.ts`.
- Produces:
  - `src/core/config.ts`:
    - `ServoVerificationConfig` extended with `portRangeStart: number` (default `18000`) and `portRangeEnd: number` (default `29999`).
    - `export interface ServoConcurrencyConfig { maxDeliveries: number }` (default `3`).
    - `ServoConfig` extended with `concurrency: ServoConcurrencyConfig`.
  - `src/adapters/orca.ts`:
    - `export interface OrcaCommandResult { ok: boolean; stdout: string; stderr: string; error?: string }`
    - `export type OrcaRunner = (args: readonly string[], options?: { timeoutMs?: number }) => OrcaCommandResult`
    - `export interface OrcaPortsResult { available: boolean; ports: number[]; warning?: string }`
    - `export interface OrcaWorkerSummary { dispatchId: string; taskId: string | null; state: string; liveness: string | null; workspacePath: string | null; host: string | null; active: boolean }`
    - `export interface OrcaWorkersResult { available: boolean; workers: OrcaWorkerSummary[]; warning?: string }`
    - `export function resolveOrcaCommand(): string`
    - `export function listOrcaPorts(options?: { runner?: OrcaRunner; timeoutMs?: number }): OrcaPortsResult`
    - `export function listOrcaWorkers(options?: { runner?: OrcaRunner; timeoutMs?: number }): OrcaWorkersResult`

- [ ] **Step 1: Write failing tests in `test/config.test.ts` and `test/orca-adapter.test.ts`**

In `test/config.test.ts`, add tests covering:

- Zero-config defaults: `verification.portRangeStart === 18000`, `verification.portRangeEnd === 29999`, `concurrency.maxDeliveries === 3`.
- Custom `[verification]` (`port_range_start = 20000`, `port_range_end = 20500`, `ports_per_worktree = 20`) and `[concurrency]` (`max_deliveries = 5`).
- Validation refusals: `port_range_start < 1024`, `port_range_end > 65535`, `port_range_end - port_range_start + 1 < ports_per_worktree`, `concurrency.max_deliveries = 0`.

In `test/orca-adapter.test.ts`, add tests covering:

- `resolveOrcaCommand()` returns `ORCA_CLI_COMMAND` trimmed when set, otherwise `"orca"`.
- `listOrcaPorts({ runner })`:
  - Invokes `["ports", "--all", "--json"]`, deduplicates & sorts valid `1..65535` integer ports, ignores invalid/out-of-range values, returns `{ available: true, ports: [...] }`.
  - Degrades cleanly (`available: false, ports: [], warning`) when runner returns `ok: false`, invalid JSON, `ok: false` in JSON envelope, or `result.unavailableReason` is set.
- `listOrcaWorkers({ runner })`:
  - Invokes `["orchestration", "worker-list", "--json"]`.
  - Strips `<repo-id>::` prefix from `workspace`, resolves `realpathSync` when path exists on disk, preserves raw path when directory does not exist.
  - Marks `active: false` for terminal states (`succeeded`, `failed`, `stopped`, `cancelled`, `abandoned`) when `liveness !== "running"`, and `active: true` for `state: "running"` or `liveness: "running"`.
  - Degrades cleanly (`available: false, workers: [], warning`) on runner failure or malformed JSON.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/config.test.ts test/orca-adapter.test.ts`
Expected: FAIL (`src/adapters/orca.ts` not found; new config fields missing).

- [ ] **Step 3: Implement config extensions and `src/adapters/orca.ts`**

- In `src/core/config.ts`:
  - Add `portRangeStart: 18000`, `portRangeEnd: 29999` to `DEFAULT_CONFIG.verification` and `concurrency: { maxDeliveries: 3 }` to `DEFAULT_CONFIG`.
  - Parse `port_range_start`, `port_range_end` under `[verification]` and validate both are integers in `1024..65535` with `portRangeEnd - portRangeStart + 1 >= portsPerWorktree`.
  - Parse `max_deliveries` under `[concurrency]` via `readPositiveInt`.
- In `examples/groundly.config.toml`: add commented reference lines for `port_range_start`, `port_range_end`, and `[concurrency].max_deliveries`.
- In `src/adapters/orca.ts`:
  - Implement `resolveOrcaCommand()`, default `Bun.spawnSync` runner (5000ms default timeout, `stdin: "ignore"`, never throws on `ENOENT`/timeout), `listOrcaPorts()`, and `listOrcaWorkers()`.
  - Keep strictly read-only — zero mutating Orca subcommands.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/config.test.ts test/orca-adapter.test.ts && bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/config.ts examples/groundly.config.toml src/adapters/orca.ts test/config.test.ts test/orca-adapter.test.ts
git commit -m "feat: add concurrency/port-range config and read-only Orca adapter"
```

---

### Task 2: Unified Global Coordination DB & Resource Leases (`src/core/resources.ts`)

**Files:**

- Create: `src/core/resources.ts`
- Test: `test/resources.test.ts`

**Interfaces:**

- Consumes: `stateHome`, `loadBaseConfig`, `ServoConfig` from `src/core/config.ts`; `branch`, `requireCondition` from `src/adapters/git.ts`; `repoKey` from `src/core/approvals.ts`; `listOrcaPorts`, `listOrcaWorkers`, `OrcaRunner` from `src/adapters/orca.ts`.
- Produces (`src/core/resources.ts`):
  - `export type SurfaceResource = "ios-simulator" | "android-emulator" | "benchmark" | "heavy-test" | \`gui:${string}\`;`
  - `export interface PortBlockLease { resource: "ports"; acquired: true; reused: boolean; worktreePath: string; repoRoot: string; branch: string; owner: string; basePort: number; portCount: number; ports: number[]; env: Record<string, string>; acquiredAt: string; expiresAt: string; warnings: string[] }`
  - `export interface ExclusiveLease { resource: string; kind: "surface" | "land"; acquired: true; reused: boolean; worktreePath: string; repoRoot: string; branch: string; owner: string; acquiredAt: string; expiresAt: string; warnings: string[] }`
  - `export interface PortBlockRow { worktreePath: string; repoRoot: string; branch: string; owner: string; basePort: number; portCount: number; ports: number[]; env: Record<string, string>; acquiredAt: string; expiresAt: string; expired: boolean; sameRepo: boolean }`
  - `export interface ExclusiveLeaseRow { resourceKey: string; kind: "surface" | "land"; worktreePath: string; repoRoot: string; branch: string; owner: string; acquiredAt: string; expiresAt: string; expired: boolean; sameRepo: boolean }`
  - `export interface LeaseListResult { portBlocks: PortBlockRow[]; exclusive: ExclusiveLeaseRow[] }`
  - `export interface LeaseReleaseResult { released: boolean; count: number; target: string }`
  - `export interface LeaseRecoverResult { recovered: { type: "ports" | "surface" | "land"; key: string; worktreePath: string; branch: string }[]; warnings: string[] }`
  - `export interface ResourceOptions { ttlSeconds?: number; owner?: string; branch?: string; probe?: boolean; now?: Date; config?: ServoConfig; orcaRunner?: OrcaRunner }`
  - `export function resourcesDbPath(): string`
  - `export function ensureResourcesSchema(db: Database): void`
  - `export function withWritableResourcesDb<T>(operation: (db: Database) => T): T`
  - `export function withReadableResourcesDb<T>(operation: (db: Database) => T, fallback: T): T`
  - `export function buildPortEnv(basePort: number, portCount: number): Record<string, string>`
  - `export function acquirePorts(root: string, options?: ResourceOptions): PortBlockLease`
  - `export function getActivePortBlock(root: string, options?: { now?: Date }): PortBlockRow | null`
  - `export function acquireLease(root: string, resource: string, options?: ResourceOptions): PortBlockLease | ExclusiveLease`
  - `export function releaseLease(root: string, resourceOrAll: string): LeaseReleaseResult`
  - `export function listLeases(root: string | null, options?: { all?: boolean; now?: Date }): LeaseListResult`
  - `export function recoverStaleLeases(root: string | null, target?: string, options?: { force?: boolean; now?: Date; orcaRunner?: OrcaRunner }): LeaseRecoverResult`

- [ ] **Step 1: Write failing tests in `test/resources.test.ts`**

Cover all core behaviors and Review Focus items 1 & 2 (using isolated `SERVO_STATE_HOME` temp dirs and real temp git repos + worktrees):

- **Disjoint port blocks:** Two worktrees calling `acquirePorts` with `probe: false` receive non-overlapping blocks (`18000..18009` and `18010..18019`) with exact `SERVO_PORT_BASE`, `SERVO_PORT_COUNT`, `SERVO_PORTS`, `SERVO_PORT_0..9`.
- **Idempotent re-entry:** Same worktree calling `acquirePorts` again returns `reused: true` and the identical `basePort`, refreshing `expiresAt`.
- **Orca live port avoidance:** Injectable `orcaRunner` reporting port `18005` causes `acquirePorts` to skip `18000..18009` and allocate `18010..18019`.
- **Real TCP probe collision (Review Focus #2):** Bind a real `Bun.listen({ hostname: "127.0.0.1", port: 0 })` socket in the test, configure `[verification].port_range_start = boundPort`, `port_range_end = boundPort + 29`, `ports_per_worktree = 5`, with Orca returning `available: false` — verify `acquirePorts(wt, { probe: true })` skips the occupied block and allocates a clean higher block, then close the listener in `finally`.
- **Port range exhaustion:** Tiny range fitting 1 block refuses a second worktree fail-closed.
- **Exclusive surface mutexes:** `benchmark`, `ios-simulator`, `android-emulator`, `heavy-test` succeed for worktree A, idempotently re-enter for worktree A, fail closed for worktree B naming A's branch/path/expiry, and succeed for B after A releases.
- **Personal-app blocking on `gui:<bundleId>` (Review Focus #1):**
  - Empty `allowedAppBundleIds` refuses `gui:com.apple.mail`.
  - Allowlist `["com.example.App"]` allows `gui:com.example.App` and refuses `gui:com.apple.mail` and invalid bundle IDs (`gui:../bad`, `gui:`).
- **Per-repo `land` mutex:** Two worktrees in the _same_ repo serialize on `land` (`land:<repoKey>`), while a worktree in a _different_ repo can acquire its own `land` concurrently.
- **Release ownership:** Worktree B calling `releaseLease(wtB, "benchmark")` while A owns it refuses fail-closed; calling `releaseLease(wtB, "benchmark")` when nobody owns it returns `{ released: false, count: 0 }`; `releaseLease(wtA, "all")` frees both `port_blocks` and all `resource_leases` owned by A without touching B's leases.
- **Expired auto-prune & safe recovery (`recoverStaleLeases`):**
  - Expired lease with exited Orca worker (or deleted worktree dir) is auto-reclaimed on next `acquireLease` / `acquirePorts`.
  - Expired lease backed by an _active_ Orca worker in that worktree refuses auto-reclaim AND refuses `recoverStaleLeases` (naming `dispatchId`).
  - When Orca is unreachable (`available: false`), `recoverStaleLeases` refuses without `force: true` and succeeds with `force: true`.
- **Unknown resource name:** `acquireLease(wtA, "unknown-thing")` fails closed.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/resources.test.ts`
Expected: FAIL (`src/core/resources.ts` not found).

- [ ] **Step 3: Implement `src/core/resources.ts`**

- Create SQLite helpers (`ensureResourcesSchema`, `withWritableResourcesDb`, `withReadableResourcesDb`) initializing all 3 tables (`port_blocks`, `resource_leases`, `provider_cooldowns`) with `0o700` dir, `PRAGMA busy_timeout = 5000`, `BEGIN IMMEDIATE`.
- Implement `acquirePorts` (query `listOrcaPorts` outside write transaction; query `listOrcaWorkers` if expired rows exist; prune safe expired rows, idempotent re-entry, aligned scan, `127.0.0.1` `Bun.listen` probe unless `probe === false`).
- Implement `acquireLease` (dispatching `"ports"` → `acquirePorts`, `"land"` → `land:<repoKey(root)>`, validating surface names & `gui:<bundleId>` allowlist), `getActivePortBlock`, `releaseLease`, `listLeases`, and `recoverStaleLeases`.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/resources.test.ts && bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/resources.ts test/resources.test.ts
git commit -m "feat: add resources.sqlite port blocks, surface mutexes, and stale-lease recovery"
```

---

### Task 3: Shared Quota Failover (`src/core/failover.ts`) & `prepare.ts` Wiring

**Files:**

- Create: `src/core/failover.ts`
- Modify: `src/core/prepare.ts`
- Test: `test/failover.test.ts`

**Interfaces:**

- Consumes: `withWritableResourcesDb`, `withReadableResourcesDb`, `getActivePortBlock` from `src/core/resources.ts`; `ServoConfig` from `src/core/config.ts`; `requireCondition` from `src/adapters/git.ts`; `remember` from `src/core/run.ts`; `withClaim` from `src/core/claim.ts`.
- Produces:
  - `src/core/failover.ts`:
    - `export interface AgentSpec { agent: string; model: string | null; effort: string | null }` (moved here from `prepare.ts` and re-exported by `prepare.ts` to eliminate circular imports)
    - `export function parseAgentSpec(raw: string): AgentSpec` (moved here from `prepare.ts` and re-exported by `prepare.ts`)
    - `export interface ProviderCooldown { provider: string; until: string; reason: string; setAt: string; setBy: string }`
    - `export interface FailoverStatus { active: ProviderCooldown[]; exhausted: boolean; wakeAt: string | null }`
    - `export interface FailoverResolution { spec: AgentSpec; failover: { from: string; to: string; until: string; reason: string } | null }`
    - `export function setFailover(provider: string, options: { until: string; reason?: string; root?: string; claimToken?: string; now?: Date }): ProviderCooldown`
    - `export function clearFailover(provider?: string): { cleared: number; provider: string | null }`
    - `export function failoverStatus(options?: { config?: ServoConfig; now?: Date }): FailoverStatus`
    - `export function resolveFailoverAgent(role: string, requestedSpec: AgentSpec, config: ServoConfig, options?: { now?: Date }): FailoverResolution`
  - `src/core/prepare.ts`:
    - `PreparedDispatch` extended with optional `failover?: { from: string; to: string; until: string; reason: string }`.
    - `PrepareOptions` extended with optional `now?: Date` (forwarded to failover & port block expiry checks).
    - Default agent resolution invokes `resolveFailoverAgent` whenever neither `options?.agent` nor `options?.overrides?.resolveAgent` was supplied.
    - Writable execution steps (`task`, `fix-ci`, `fix-review`, `resolve`) automatically merge `getActivePortBlock(root, { now })?.env` beneath `options?.overrides?.env?.(role)` and include `- **leasedPorts:** ...` in Section 2 of the rendered `--spec-file`.
    - `summarizePrepareOutcome` includes `failover` when present.

- [ ] **Step 1: Write failing tests in `test/failover.test.ts`**

Cover all failover behaviors and Review Focus item 3 (plus `prepare.ts` port env injection):

- `setFailover` / `failoverStatus` / `clearFailover`:
  - Rejects invalid provider names, missing timezone in `until` (`"2026-12-30T05:00:00"` without `Z`/`±HH:MM`), and timestamps `<= now`.
  - Normalizes timezone offsets (`+02:00`) to UTC `.toISOString()`.
  - Auto-prunes expired cooldowns on `failoverStatus`.
  - `exhausted: false` when only `claude` is cooling down; `exhausted: true` with `wakeAt === earliest(claude.until, antigravity.until)` when both are cooling down.
  - `setFailover` inside an active delivery worktree logs a `failover` entry in `<slug>.jsonl` without modifying `run.rounds` (0 retry rounds consumed).
- `prepare()` failover wiring (Review Focus #3):
  - With `claude` in cooldown and `agents.roles.implementer = "claude:sonnet:high"`, `agents.failover = "antigravity"`, `prepare(root, { step: "task" })` emits `agent: "antigravity", model: null, effort: null` and `failover: { from: "claude", to: "antigravity", until, reason }`.
  - With `plan_checkers = ["claude:opus", "antigravity"]` and `claude` in cooldown, `prepare(root, { step: "check-plan" })` emits 2 dispatches both routed to `antigravity`.
  - Reverse fallback: with `antigravity` in cooldown and `claude` healthy, the `antigravity` `plan-checker` slot routes to `claude`.
  - Explicit `prepare(root, { step: "task", agent: "claude:opus" })` bypasses failover as manual operator override.
  - When both `claude` and `antigravity` are in cooldown, `prepare()` throws a single-line refusal containing the exact earliest `wakeAt` ISO timestamp.
  - After `until` passes (`now > until`), `prepare()` automatically resumes routing to `claude:sonnet`.
- `prepare()` leased port injection:
  - When the worktree holds an active `port_blocks` lease (`18000..18009`), `prepare(root, { step: "task" })` sets `dispatch.env.SERVO_PORT_BASE === "18000"`, `SERVO_PORT_COUNT === "10"`, `SERVO_PORT_0 === "18000"`, and includes `leasedPorts` in the rendered `--spec-file`.
  - Read-only `prepare(root, { step: "review" })` does NOT inject `SERVO_PORT_*` env vars.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/failover.test.ts`
Expected: FAIL (`src/core/failover.ts` not found).

- [ ] **Step 3: Implement `src/core/failover.ts` and wire into `src/core/prepare.ts`**

- Implement `src/core/failover.ts` using `resources.sqlite`'s `provider_cooldowns` table, strict ISO-8601 timezone validation (`/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/`), UTC normalization, and best-effort `remember()` logging when `root` has an active run and claim permits.
- Wire `resolveFailoverAgent` and `getActivePortBlock` into `src/core/prepare.ts` cleanly while keeping `options.overrides` fully backward-compatible with all existing `test/prepare.test.ts` tests.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/failover.test.ts test/prepare.test.ts && bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/failover.ts src/core/prepare.ts test/failover.test.ts
git commit -m "feat: add shared provider failover and wire failover + leased ports into prepare"
```

---

### Task 4: Guarded Serialized Landing (`**Lands after:**` + Automatic `land:<repoRoot>`)

**Files:**

- Modify: `src/core/run.ts`
- Modify: `src/core/land.ts`
- Test: `test/land-concurrency.test.ts`

**Interfaces:**

- Consumes: `acquireLease`, `releaseLease` from `src/core/resources.ts`; `gh`, `git`, `isAncestor`, `fetchMain`, `requireCondition` from `src/adapters/git.ts`; `parsePlan`, `parseSpec` from `src/core/plan.ts`.
- Produces:
  - `src/core/run.ts`:
    - `export function runLandsAfter(root: string, run: Run): string[]` — reads `headers.landsAfter` from immutable `run.specBlob` / `run.planBlob` (falling back to `run.head` if unbound), filters out empty and `none`/`n/a` sentinels (case-insensitive), deduplicates preserving order.
  - `src/core/land.ts`:
    - `land(root)` verifies `runLandsAfter(root, run)` fail-closed before taking `land:<repoRoot>`, acquires/re-enters `land:<repoRoot>` before `fetchMain` / `mergeMain` / `gh pr merge`, holds across active landing laps (`publish`/CI/`resolve`), and auto-releases `land:<repoRoot>` for `root` whenever returning `done`, `held`, or closed/wrong-base PR.

- [ ] **Step 1: Write failing tests in `test/land-concurrency.test.ts`**

Using isolated `SERVO_STATE_HOME`, real temp git repos with 2 worktrees (`wtA`, `wtB`), and a fake `gh` shim (matching `test/land.test.ts` patterns), cover Review Focus item 4 and every `**Lands after:**` format:

- **Unmerged `#<n>` dependency:** `**Lands after:** \`#42\``with fake`gh pr view 42`returning`state: "OPEN"`fails closed with`#42`in stderr AND leaves`land:<repoRoot>` **unacquired** (`listLeases`shows 0`land`leases) and`run.json` unchanged.
- **Merged `#<n>` dependency:** Same test with `state: "MERGED", baseRefName: "main"` passes and proceeds to land.
- **Branch dependency (`feat/upstream`):** Passes when `gh pr list --state merged --base main --head feat/upstream` returns a merged PR, OR when `origin/feat/upstream` is an ancestor of `origin/main`; fails closed when neither holds.
- **Bare slug dependency (`upstream-auth`):** Passes when `gh pr list --state merged --base main` includes a PR with `headRefName: "feat/upstream-auth"`; fails closed when absent.
- **Sentinel tokens (`none`, `N/A`):** Ignored without calling `gh`.
- **`gh` failure:** Fails closed without taking `land:<repoRoot>`.
- **Serialized `land:<repoRoot>` lock across 2 worktrees in the same repo:**
  - `wtA` calls `land()` and merges a new `origin/main` commit (`next.step === "publish"`): `land:<repoRoot>` stays held by `wtA`.
  - `wtB` calls `land()` while `wtA` holds the lock: fails closed naming `wtA`'s branch and path, without mutating `wtB`'s git or `run.json`.
  - `wtA` completes `land()` (`gh pr merge` → `done`): `land:<repoRoot>` is automatically released, and `wtB`'s `land()` now succeeds.
- **Auto-release on `held`:** When `wtA` lands with `autoMerge: false` (`--chat`) or a waived blocker and transitions to `next.step === "held"`, `land:<repoRoot>` is automatically released so `wtB` can land immediately.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/land-concurrency.test.ts`
Expected: FAIL (`runLandsAfter` missing; `land` does not enforce `Lands after` or `land:<repoRoot>`).

- [ ] **Step 3: Implement `runLandsAfter` in `src/core/run.ts` and integrate into `src/core/land.ts`**

- Add `runLandsAfter(root, run)` in `src/core/run.ts` (reading from `specBlob` / `planBlob` via `git cat-file blob`, filtering `none`/`n/a`).
- In `src/core/land.ts`:
  - Add `verifyLandsAfter(root, run, defaultBranch)` handling `#<n>`, branch with `/`, and bare slug (caching the single `gh pr list --state merged --base <defaultBranch> --limit 100` call per invocation for bare slugs).
  - Add helper `releaseOwnLandLease(root)` calling `releaseLease(root, "land")` safely (never failing if already unheld by `root`).
  - Wire `releaseOwnLandLease(root)` on already-merged/closed early returns, after transitioning to `held`, and after successful `gh pr merge` (`done`).
  - Call `verifyLandsAfter` after pre-lock checks and immediately before `acquireLease(root, "land", { branch: run.branch, config })`.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/land-concurrency.test.ts test/land.test.ts && bun run check`
Expected: PASS (both new concurrency suite and all existing `test/land.test.ts` tests green).

- [ ] **Step 5: Commit**

```bash
git add src/core/run.ts src/core/land.ts test/land-concurrency.test.ts
git commit -m "feat: enforce Lands after dependencies and automatic serialized land lock"
```

---

### Task 5: Read-Only Fleet Overview (`src/core/fleet.ts`)

**Files:**

- Create: `src/core/fleet.ts`
- Test: `test/fleet.test.ts`

**Interfaces:**

- Consumes: `loadBaseConfig`, `ServoConfig` from `src/core/config.ts`; `repoKey` from `src/core/approvals.ts`; `listWorkspaces`, `PhaseWorkspace` from `src/core/workspace.ts`; `load`, `status`, `runLandsAfter`, `PullRequestLike`, `Run` from `src/core/run.ts`; `currentClaim`, `Activity` from `src/core/claim.ts`; `listLeases`, `PortBlockRow`, `ExclusiveLeaseRow` from `src/core/resources.ts`; `failoverStatus`, `FailoverStatus` from `src/core/failover.ts`; `listOrcaWorkers`, `OrcaRunner` from `src/adapters/orca.ts`; `findPr` from `src/adapters/github.ts`.
- Produces (`src/core/fleet.ts`):
  - `export interface FleetClaimSummary { owner: string; activity: Activity; session: string }` (strictly omits `token`)
  - `export interface FleetWorkspaceEntry { phase: string; branch: string; mode: DeliveryMode; root: string; spec: string | null; plan: string | null; card: string | null; active: boolean; done: boolean; dirty: boolean | null; nextStep: string | null; itemId: string | null; pr: PullRequestLike | null; landsAfter: string[]; claim: FleetClaimSummary | null; portBlock: PortBlockRow | null; leases: ExclusiveLeaseRow[]; activeWorkers: { dispatchId: string; taskId: string | null; state: string; liveness: string | null }[]; error?: string }`
  - `export interface FleetOverview { repoRoot: string; repoName: string; maxConcurrent: number; activeDeliveries: number; availableSlots: number; workspaces: FleetWorkspaceEntry[]; leases: { portBlocks: PortBlockRow[]; exclusive: ExclusiveLeaseRow[] }; failover: FailoverStatus; warnings: string[] }`
  - `export function gatherFleet(root: string, options?: { noGithub?: boolean; now?: Date; findPr?: (root: string, run: Run) => PullRequestLike | null; orcaRunner?: OrcaRunner }): FleetOverview`

- [ ] **Step 1: Write failing tests in `test/fleet.test.ts`**

Cover Review Focus item 5 (claim token redaction) and fleet aggregation:

- Empty repo (zero registered workspaces): returns `workspaces: []`, `activeDeliveries: 0`, `maxConcurrent: 3`, `availableSlots: 3`, empty `leases`, and clean `failover`.
- Multi-worktree repo with 2 registered workspaces (`wtA` active delivery with claim + `port_blocks` + `benchmark` lease + `**Lands after:**`, `wtB` planning-only with `phase` claim + active Orca worker from mock `orcaRunner`), plus a 3rd lease from an unrelated repo and an active `claude` failover cooldown:
  - Reports `activeDeliveries: 1`, `availableSlots: 2`, exact `nextStep`, `landsAfter`, matched `portBlock`, `leases`, `activeWorkers` on each workspace, `sameRepo: false` on the unrelated repo's lease, and active `failover`.
  - **Token redaction check:** `JSON.stringify(overview)` must NOT contain either worktree's `claim.token` string!
  - Works offline with `noGithub: true` without invoking `gh`.
  - When Orca is unreachable, includes a non-fatal warning in `warnings[]` without throwing.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/fleet.test.ts`
Expected: FAIL (`src/core/fleet.ts` not found).

- [ ] **Step 3: Implement `src/core/fleet.ts`**

- Implement `gatherFleet()` matching the interface above; catch per-worktree git/status errors into `entry.error` rather than failing the whole snapshot; read `landsAfter` from active `run` or committed workspace spec/plan; explicitly construct `FleetClaimSummary` with `{ owner, activity, session }` only.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/fleet.test.ts && bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/fleet.ts test/fleet.test.ts
git commit -m "feat: add read-only servo fleet portfolio overview"
```

---

### Task 6: Declarative CLI Schema (`src/core/cli-schema.ts`) & CLI Wiring (`bin/servo.ts`)

**Files:**

- Create: `src/core/cli-schema.ts`
- Modify: `bin/servo.ts`
- Test: `test/cli-schema.test.ts`, `test/cli-e2e.test.ts`

**Interfaces:**

- Consumes: `acquireLease`, `releaseLease`, `listLeases`, `recoverStaleLeases` from `src/core/resources.ts`; `setFailover`, `clearFailover`, `failoverStatus` from `src/core/failover.ts`; `gatherFleet` from `src/core/fleet.ts`.
- Produces:
  - `src/core/cli-schema.ts`:
    - `export interface CliSubcommandSchema { name: string; usage: string; summary: string; flags: readonly string[] }`
    - `export interface CliCommandSchema { name: string; usage: string; summary: string; requiresClaim: boolean; requiresGitRepo: boolean; mutatesState: boolean; subcommands?: readonly CliSubcommandSchema[]; notes?: readonly string[] }`
    - `export interface AgentContextPayload { schemaVersion: 1; cliContract: { stdout: string; stderr: string; exitCodes: Record<string, string> }; trustBoundaries: readonly string[]; commands: readonly CliCommandSchema[] }`
    - `export const CLI_COMMANDS: readonly CliCommandSchema[]`
    - `export function getAgentContext(): AgentContextPayload`
    - `export function getHelpPayload(command?: string): { command?: CliCommandSchema; commands?: readonly { name: string; usage: string; summary: string }[]; usage: string }` (throws single-line refusal when `command` is unknown)
  - `bin/servo.ts`:
    - Repo-independent commands handled _before_ `git rev-parse --show-toplevel`:
      - `setup`, `agent-context`, `help [cmd]`, `--help` / `-h`, `<cmd> --help` / `-h`
      - `failover set|clear|status` (optionally detects repo root + config when inside a git repo without failing outside one)
      - `lease list --all` and `lease recover [<target>] [--force]` when outside a git repo (inside a git repo, resolves `root` normally)
    - Repo-scoped commands:
      - `lease acquire <resource> [--ttl <seconds>] [--no-probe]`
      - `lease release <resource|all>`
      - `lease list [--all]`
      - `lease recover [<resource|all>] [--force]`
      - `fleet [--no-github]`

- [ ] **Step 1: Write failing tests in `test/cli-schema.test.ts` and extend `test/cli-e2e.test.ts`**

In `test/cli-schema.test.ts`:

- `getAgentContext()` returns `schemaVersion: 1`, `cliContract`, `trustBoundaries`, and non-empty `commands`.
- **1:1 Parity check (Review Focus #5):** Read `bin/servo.ts`, extract all top-level command names handled (pre-git + `switch (command)` cases), and assert exact set equality with `CLI_COMMANDS.map((c) => c.name)`.
- Spawn `bin/servo.ts` from a **non-git** temp directory (`/tmp/...` with isolated `SERVO_STATE_HOME`):
  - `servo agent-context` exits `0` with valid JSON containing every command.
  - `servo --help` and `servo help` exit `0` with valid JSON overview.
  - `servo help lease` and `servo lease --help` exit `0` with valid JSON for `lease`.
  - `servo help nonexistent` exits `1` with single-line stderr refusal.
  - `servo failover set claude --until 2099-01-01T00:00:00Z`, `servo failover status`, `servo failover clear claude`, and `servo lease list --all` all exit `0` outside a git repo.

In `test/cli-e2e.test.ts`:

- Add end-to-end CLI tests spawning `bin/servo.ts` inside a temp git repo with isolated `SERVO_STATE_HOME`:
  - `servo lease acquire ports --no-probe`, `servo lease acquire benchmark`, `servo lease list`, `servo lease release all`.
  - `servo failover set claude --until 2099-01-01T00:00:00Z --reason "quota"`, `servo failover status`, `servo failover clear --all`.
  - `servo fleet --no-github` returns valid JSON with `maxConcurrent`, `activeDeliveries`, `availableSlots`, `workspaces`, `leases`, `failover`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/cli-schema.test.ts test/cli-e2e.test.ts`
Expected: FAIL (`src/core/cli-schema.ts` not found; unknown commands in `bin/servo.ts`).

- [ ] **Step 3: Implement `src/core/cli-schema.ts` and wire `bin/servo.ts`**

- Author `src/core/cli-schema.ts` documenting every `servo` command, subcommand, flag, claim requirement, git-repo requirement, and trust boundary cleanly.
- Update `bin/servo.ts` to:
  - Handle `--help` / `-h` / `help [cmd]` / `<cmd> --help` / `agent-context` before `git rev-parse`.
  - Add safe optional git-root probe helper (`tryGitRoot(cwd)`) for `failover` and `lease list`/`recover` so they work both inside and outside git repositories.
  - Add strict argument parsers (`parseLeaseAcquireArgs`, `parseLeaseRecoverArgs`, `parseFailoverSetArgs`, `parseFleetArgs`) and dispatch `lease`, `failover`, and `fleet`.

- [ ] **Step 4: Run tests and checks to verify they pass**

Run: `bun test test/cli-schema.test.ts test/cli-e2e.test.ts && bun run check`
Expected: PASS.

- [ ] **Step 5: Commit**

```bash
git add src/core/cli-schema.ts bin/servo.ts test/cli-schema.test.ts test/cli-e2e.test.ts
git commit -m "feat: add declarative CLI schema (agent-context/help) and wire lease, failover, and fleet"
```

---

### Task 7: `skills/servo-cli/SKILL.md`, 3-Tier `bot/SOUL.md`, `skills/servo-deliver/SKILL.md` & Full Verification

**Files:**

- Create: `skills/servo-cli/SKILL.md`
- Modify: `bot/SOUL.md`
- Modify: `skills/servo-deliver/SKILL.md`
- Modify: `README.md`
- Test: `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: `runSetup` in `src/core/setup.ts` (auto-symlinks every `skills/<name>/SKILL.md`); exact CLI commands from `src/core/cli-schema.ts`.
- Produces:
  - `skills/servo-cli/SKILL.md`: general discovery skill pointing agents to `servo agent-context` / `servo help <cmd>`, `servo fleet` / `status` / `context` / `lease` / `failover`, routing table to workflow skills, and trust boundaries.
  - `bot/SOUL.md`: 3-tier **Project Head (Home Chat)** + **Per-Phase Delivery (dedicated Bot chat)** playbook with `servo fleet`, Worktree Chat spawning for spikes/spec, `--runs-in new` per-phase delivery chats, `--runs-in chat` wakes, lease acquire/release/backoff (`+5m`), and quota failover (`servo failover set` → re-`prepare` → sleep-on-`wakeAt`).
  - `skills/servo-deliver/SKILL.md`: updated delivery loop documenting `servo lease`, `servo land` (`land:<repoRoot>` + `**Lands after:**` backoff), stale `servo lease recover`, and `servo failover`.
  - `README.md`: update CLI summary table and mark M4 **Implemented**.

- [ ] **Step 1: Write failing tests in `test/prompts-skills.test.ts`**

Add tests asserting:

- `skills/servo-cli/SKILL.md` exists with valid frontmatter (`name: servo-cli`), mentions `servo agent-context`, `servo fleet`, `servo lease`, `servo failover`, and trust boundaries, and is automatically symlinked by `runSetup()`.
- `bot/SOUL.md` documents Tier 1 Project Head (Home Chat, `servo fleet`, spawning interactive Worktree Chats) and Tier 2 Per-Phase Delivery (dedicated Bot chat, `--runs-in new`, `--runs-in chat`, `servo lease`, `servo failover`, `wakeAt`).
- `skills/servo-deliver/SKILL.md` documents `servo lease`, `servo failover`, and `**Lands after:**` / `land` backoff.
- Zero target-repo hardcoding across `skills/servo-cli/SKILL.md`, `bot/SOUL.md`, and `skills/servo-deliver/SKILL.md`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/prompts-skills.test.ts`
Expected: FAIL (`skills/servo-cli/SKILL.md` missing; new M4 playbook assertions fail).

- [ ] **Step 3: Author `skills/servo-cli/SKILL.md` and update `bot/SOUL.md`, `skills/servo-deliver/SKILL.md`, and `README.md`**

- Write concise, unambiguous `skills/servo-cli/SKILL.md` modeled on `orca-cli` ergonomics.
- Upgrade `bot/SOUL.md` cleanly to Tier 1 Project Head (Home Chat) + Tier 2 Per-Phase Delivery Bot chats without duplicating `servo-deliver`'s full state-machine table.
- Update `skills/servo-deliver/SKILL.md` with lease, failover, and landing backoff rules.
- Update `README.md` CLI reference table and M4 roadmap status (linking both M4 design and M4 plan).

- [ ] **Step 4: Run full project verification gate**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test`
Expected: ALL checks and tests pass with exit code `0`.

- [ ] **Step 5: Commit**

```bash
git add skills/servo-cli/SKILL.md bot/SOUL.md skills/servo-deliver/SKILL.md README.md test/prompts-skills.test.ts
git commit -m "feat: add servo-cli skill and upgrade Bot playbook to 3-tier parallel delivery"
```
