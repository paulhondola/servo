import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { branch, requireCondition } from "../adapters/git.ts";
import {
  listOrcaPorts,
  listOrcaWorkers,
  type OrcaRunner,
  type OrcaWorkerSummary,
  type OrcaWorkersResult,
} from "../adapters/orca.ts";
import { repoKey } from "./approvals.ts";
import { loadBaseConfig, stateHome, type ServoConfig } from "./config.ts";

const DEFAULT_PORT_TTL_SECONDS = 14_400;
const DEFAULT_EXCLUSIVE_TTL_SECONDS = 7_200;
const MAX_TTL_SECONDS = 365 * 24 * 3600;
const STATIC_SURFACES = new Set(["ios-simulator", "android-emulator", "benchmark", "heavy-test"]);
const BUNDLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;

const SCHEMA_SQL = `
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

  CREATE TABLE IF NOT EXISTS waiting_cards (
    worktree_path TEXT PRIMARY KEY,
    repo_root TEXT NOT NULL,
    item TEXT NOT NULL,
    why TEXT NOT NULL,
    parked_at TEXT NOT NULL,
    answered_at TEXT,
    rests INTEGER NOT NULL DEFAULT 0
  );

  CREATE TABLE IF NOT EXISTS next_actions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    repo_root TEXT NOT NULL,
    job TEXT NOT NULL,
    key TEXT NOT NULL,
    kind TEXT NOT NULL,
    mark TEXT NOT NULL,
    card INTEGER,
    worktree_path TEXT,
    reserved_at TEXT NOT NULL,
    settled_at TEXT,
    item TEXT
  );

  CREATE TABLE IF NOT EXISTS next_checks (
    id INTEGER PRIMARY KEY,
    repo_root TEXT NOT NULL,
    job TEXT NOT NULL,
    started_at TEXT NOT NULL,
    finished_at TEXT,
    result TEXT,
    error TEXT,
    exhausted INTEGER NOT NULL DEFAULT 0
  );
`;

const EXPECTED_TABLES = ["port_blocks", "provider_cooldowns", "resource_leases"] as const;

export type SurfaceResource =
  "ios-simulator" | "android-emulator" | "benchmark" | "heavy-test" | `gui:${string}`;

export interface PortBlockLease {
  resource: "ports";
  acquired: true;
  reused: boolean;
  worktreePath: string;
  repoRoot: string;
  branch: string;
  owner: string;
  basePort: number;
  portCount: number;
  ports: number[];
  env: Record<string, string>;
  acquiredAt: string;
  expiresAt: string;
  warnings: string[];
}

export interface ExclusiveLease {
  resource: string;
  kind: "surface" | "land";
  acquired: true;
  reused: boolean;
  worktreePath: string;
  repoRoot: string;
  branch: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
  warnings: string[];
}

export interface PortBlockRow {
  worktreePath: string;
  repoRoot: string;
  branch: string;
  owner: string;
  basePort: number;
  portCount: number;
  ports: number[];
  env: Record<string, string>;
  acquiredAt: string;
  expiresAt: string;
  expired: boolean;
  sameRepo: boolean;
}

export interface ExclusiveLeaseRow {
  resourceKey: string;
  kind: "surface" | "land";
  worktreePath: string;
  repoRoot: string;
  branch: string;
  owner: string;
  acquiredAt: string;
  expiresAt: string;
  expired: boolean;
  sameRepo: boolean;
}

export interface LeaseListResult {
  portBlocks: PortBlockRow[];
  exclusive: ExclusiveLeaseRow[];
}

export interface LeaseReleaseResult {
  released: boolean;
  count: number;
  target: string;
}

export interface LeaseRecoverResult {
  recovered: {
    type: "ports" | "surface" | "land";
    key: string;
    worktreePath: string;
    branch: string;
  }[];
  warnings: string[];
}

export interface ResourceOptions {
  ttlSeconds?: number;
  owner?: string;
  branch?: string;
  probe?: boolean;
  now?: Date;
  config?: ServoConfig;
  orcaRunner?: OrcaRunner;
}

interface RawPortBlockRow {
  worktree_path: string;
  repo_root: string;
  branch: string;
  base_port: number;
  port_count: number;
  owner: string;
  acquired_at: string;
  expires_at: string;
}

interface RawExclusiveLeaseRow {
  resource_key: string;
  kind: string;
  worktree_path: string;
  repo_root: string;
  branch: string;
  owner: string;
  acquired_at: string;
  expires_at: string;
}

/** Return the path to the global coordination database (`resources.sqlite`). */
export function resourcesDbPath(): string {
  return join(stateHome(), "resources.sqlite");
}

/** Create all global coordination tables. */
export function ensureResourcesSchema(db: Database): void {
  db.exec(SCHEMA_SQL);
}

/** Run `operation` inside a `BEGIN IMMEDIATE` transaction on `resources.sqlite`. */
export function withWritableResourcesDb<T>(operation: (db: Database) => T): T {
  const home = stateHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new Database(join(home, "resources.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
    ensureResourcesSchema(db);
    const result = operation(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors when no transaction is active.
    }
    throw error;
  } finally {
    db.close();
  }
}

/** Run a read-only query against `resources.sqlite`, returning `fallback` when missing or uninitialized. */
export function withReadableResourcesDb<T>(operation: (db: Database) => T, fallback: T): T {
  const path = resourcesDbPath();
  if (!existsSync(path)) {
    return fallback;
  }
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const row = db
      .prepare(
        `SELECT COUNT(*) AS count FROM sqlite_master
         WHERE type = 'table' AND name IN ('port_blocks', 'resource_leases', 'provider_cooldowns')`,
      )
      .get() as { count: number } | null;
    if (!row || row.count < EXPECTED_TABLES.length) {
      return fallback;
    }
    return operation(db);
  } finally {
    db.close();
  }
}

/** Build deterministic environment variables for a contiguous leased port block. */
export function buildPortEnv(basePort: number, portCount: number): Record<string, string> {
  const ports = Array.from({ length: portCount }, (_, index) => basePort + index);
  const env: Record<string, string> = {
    SERVO_PORT_BASE: String(basePort),
    SERVO_PORT_COUNT: String(portCount),
    SERVO_PORTS: ports.join(","),
  };
  for (let i = 0; i < portCount; i++) {
    env[`SERVO_PORT_${i}`] = String(basePort + i);
  }
  return env;
}

function unknownResourceError(resource: string): Error {
  return new Error(
    `Unknown resource "${resource}"; expected "ports", "land", "ios-simulator", "android-emulator", "benchmark", "heavy-test", or "gui:<bundleId>".`,
  );
}

function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  requireCondition(!Number.isNaN(resolved.getTime()), "Provided timestamp is invalid.");
  return resolved;
}

function resolveTtlSeconds(ttlSeconds: number | undefined, fallback: number): number {
  const resolved = ttlSeconds ?? fallback;
  requireCondition(
    typeof resolved === "number" &&
      Number.isInteger(resolved) &&
      resolved > 0 &&
      resolved <= MAX_TTL_SECONDS,
    `TTL must be a positive integer up to ${MAX_TTL_SECONDS} seconds (1 year); received "${String(resolved)}".`,
  );
  return resolved;
}

function resolveExpiresAt(nowMs: number, ttlSeconds: number): string {
  const expiresDate = new Date(nowMs + ttlSeconds * 1000);
  requireCondition(
    !Number.isNaN(expiresDate.getTime()),
    `TTL of ${ttlSeconds} seconds overflows a valid timestamp.`,
  );
  return expiresDate.toISOString();
}

function resolveOwner(owner?: string): string {
  const candidate = owner?.trim() || process.env.SERVO_OWNER?.trim() || process.env.USER?.trim();
  return candidate && candidate.length > 0 ? candidate : "servo";
}

function resolveBranch(root: string, explicit?: string): string {
  const resolved = explicit?.trim() || branch(root);
  requireCondition(resolved.length > 0, "Could not determine branch name for lease.");
  return resolved;
}

function isExpired(expiresAt: string, nowMs: number): boolean {
  const parsed = Date.parse(expiresAt);
  return Number.isNaN(parsed) || parsed <= nowMs;
}

function buildPortList(basePort: number, portCount: number): number[] {
  return Array.from({ length: portCount }, (_, index) => basePort + index);
}

function toPortBlockRow(
  row: RawPortBlockRow,
  nowMs: number,
  currentRepo: string | null,
): PortBlockRow {
  return {
    worktreePath: row.worktree_path,
    repoRoot: row.repo_root,
    branch: row.branch,
    owner: row.owner,
    basePort: row.base_port,
    portCount: row.port_count,
    ports: buildPortList(row.base_port, row.port_count),
    env: buildPortEnv(row.base_port, row.port_count),
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
    expired: isExpired(row.expires_at, nowMs),
    sameRepo: currentRepo !== null && row.repo_root === currentRepo,
  };
}

function toExclusiveLeaseRow(
  row: RawExclusiveLeaseRow,
  nowMs: number,
  currentRepo: string | null,
): ExclusiveLeaseRow {
  const kind = row.kind;
  requireCondition(
    kind === "surface" || kind === "land",
    `Stored resource lease kind "${String(kind)}" is invalid.`,
  );
  return {
    resourceKey: row.resource_key,
    kind,
    worktreePath: row.worktree_path,
    repoRoot: row.repo_root,
    branch: row.branch,
    owner: row.owner,
    acquiredAt: row.acquired_at,
    expiresAt: row.expires_at,
    expired: isExpired(row.expires_at, nowMs),
    sameRepo: currentRepo !== null && row.repo_root === currentRepo,
  };
}

function buildActiveWorkersByWorkspace(
  workersResult: OrcaWorkersResult | null,
): Map<string, OrcaWorkerSummary[]> {
  const map = new Map<string, OrcaWorkerSummary[]>();
  if (!workersResult?.available) {
    return map;
  }
  for (const worker of workersResult.workers) {
    if (!worker.active || worker.workspacePath === null) {
      continue;
    }
    const existing = map.get(worker.workspacePath);
    if (existing) {
      existing.push(worker);
    } else {
      map.set(worker.workspacePath, [worker]);
    }
  }
  return map;
}

function canAutoReclaimExpired(
  holderWorktreePath: string,
  workersResult: OrcaWorkersResult | null,
  activeWorkers: Map<string, OrcaWorkerSummary[]>,
): boolean {
  if (!existsSync(holderWorktreePath)) {
    return true;
  }
  if (!workersResult?.available) {
    return false;
  }
  return (activeWorkers.get(holderWorktreePath)?.length ?? 0) === 0;
}

function probePortBlock(basePort: number, portCount: number): boolean {
  const listeners: Array<{ stop: (closeActiveConnections?: boolean) => void }> = [];
  try {
    for (let offset = 0; offset < portCount; offset++) {
      const listener = Bun.listen({
        hostname: "127.0.0.1",
        port: basePort + offset,
        socket: {
          data() {},
        },
      });
      listeners.push(listener);
    }
    return true;
  } catch {
    return false;
  } finally {
    for (const listener of listeners) {
      try {
        listener.stop(true);
      } catch {
        // Ignore errors while closing probe sockets.
      }
    }
  }
}

function validateGuiBundleId(resource: string, allowedAppBundleIds?: readonly string[]): string {
  const bundleId = resource.slice("gui:".length);
  requireCondition(
    BUNDLE_ID_PATTERN.test(bundleId),
    `Invalid GUI bundle ID "${bundleId}"; expected alphanumeric characters, dots, underscores, or hyphens.`,
  );
  if (allowedAppBundleIds !== undefined) {
    requireCondition(
      allowedAppBundleIds.length > 0,
      `GUI app "${bundleId}" is blocked because verification.allowed_app_bundle_ids is empty.`,
    );
    requireCondition(
      allowedAppBundleIds.includes(bundleId),
      `GUI app "${bundleId}" is not listed in verification.allowed_app_bundle_ids.`,
    );
  }
  return bundleId;
}

function resolveExclusiveResourceKey(
  root: string,
  resource: string,
  options: { checkGuiAllowlist: boolean; config?: ServoConfig },
): { resourceKey: string; kind: "surface" | "land" } {
  const trimmed = resource.trim();
  requireCondition(trimmed.length > 0, "Resource name must be a non-empty string.");

  if (trimmed === "land") {
    return { resourceKey: `land:${repoKey(root)}`, kind: "land" };
  }
  if (STATIC_SURFACES.has(trimmed)) {
    return { resourceKey: trimmed, kind: "surface" };
  }
  if (trimmed.startsWith("gui:")) {
    const allowlist = options.checkGuiAllowlist
      ? (options.config ?? loadBaseConfig(root)).verification.allowedAppBundleIds
      : undefined;
    validateGuiBundleId(trimmed, allowlist);
    return { resourceKey: trimmed, kind: "surface" };
  }

  throw unknownResourceError(trimmed);
}

/** Acquire or idempotently renew a contiguous, non-overlapping localhost port block for `root`. */
export function acquirePorts(root: string, options?: ResourceOptions): PortBlockLease {
  const worktreePath = realpathSync(root);
  const repoRoot = repoKey(root);
  const currentBranch = resolveBranch(root, options?.branch);
  const owner = resolveOwner(options?.owner);
  const now = resolveNow(options?.now);
  const nowMs = now.getTime();
  const ttlSeconds = resolveTtlSeconds(options?.ttlSeconds, DEFAULT_PORT_TTL_SECONDS);
  const acquiredAt = now.toISOString();
  const expiresAt = resolveExpiresAt(nowMs, ttlSeconds);
  const config = options?.config ?? loadBaseConfig(root);

  const portCount = config.verification.portsPerWorktree;
  const rangeStart = config.verification.portRangeStart;
  const rangeEnd = config.verification.portRangeEnd;
  requireCondition(
    Number.isInteger(portCount) && portCount > 0,
    `Invalid verification.ports_per_worktree value "${String(portCount)}".`,
  );
  requireCondition(
    rangeEnd - rangeStart + 1 >= portCount,
    `Port range ${rangeStart}..${rangeEnd} cannot fit ${portCount} contiguous ports.`,
  );

  const warnings: string[] = [];
  // Keep external Orca CLI queries outside BEGIN IMMEDIATE so write locks stay sub-millisecond.
  const orcaPorts = listOrcaPorts({ runner: options?.orcaRunner });
  if (orcaPorts.warning) {
    warnings.push(orcaPorts.warning);
  }

  const needsWorkerCheck = withReadableResourcesDb((db) => {
    const rows = db
      .prepare("SELECT worktree_path, expires_at FROM port_blocks WHERE worktree_path != ?")
      .all(worktreePath) as Array<{ worktree_path: string; expires_at: string }>;
    return rows.some((row) => isExpired(row.expires_at, nowMs) && existsSync(row.worktree_path));
  }, false);

  const workersResult = needsWorkerCheck ? listOrcaWorkers({ runner: options?.orcaRunner }) : null;
  if (workersResult?.warning) {
    warnings.push(workersResult.warning);
  }
  const activeWorkers = buildActiveWorkersByWorkspace(workersResult);
  const shouldProbe = options?.probe !== false;

  return withWritableResourcesDb((db) => {
    const rows = db
      .prepare(
        `SELECT worktree_path, repo_root, branch, base_port, port_count, owner, acquired_at, expires_at
         FROM port_blocks`,
      )
      .all() as RawPortBlockRow[];

    const existing = rows.find((row) => row.worktree_path === worktreePath);
    if (
      existing &&
      existing.port_count >= portCount &&
      existing.base_port >= rangeStart &&
      existing.base_port + existing.port_count - 1 <= rangeEnd
    ) {
      db.prepare(
        "UPDATE port_blocks SET repo_root = ?, branch = ?, owner = ?, expires_at = ? WHERE worktree_path = ?",
      ).run(repoRoot, currentBranch, owner, expiresAt, worktreePath);
      const ports = buildPortList(existing.base_port, existing.port_count);
      return {
        resource: "ports",
        acquired: true,
        reused: true,
        worktreePath,
        repoRoot,
        branch: currentBranch,
        owner,
        basePort: existing.base_port,
        portCount: existing.port_count,
        ports,
        env: buildPortEnv(existing.base_port, existing.port_count),
        acquiredAt: existing.acquired_at,
        expiresAt,
        warnings,
      };
    }

    const occupied = new Set<number>(orcaPorts.ports);
    for (const row of rows) {
      if (row.worktree_path === worktreePath) {
        continue;
      }
      if (
        isExpired(row.expires_at, nowMs) &&
        canAutoReclaimExpired(row.worktree_path, workersResult, activeWorkers)
      ) {
        db.prepare("DELETE FROM port_blocks WHERE worktree_path = ?").run(row.worktree_path);
        continue;
      }
      for (let p = row.base_port; p < row.base_port + row.port_count; p++) {
        occupied.add(p);
      }
    }

    let chosenBase: number | null = null;
    for (
      let candidate = rangeStart;
      candidate + portCount - 1 <= rangeEnd;
      candidate += portCount
    ) {
      let overlaps = false;
      for (let offset = 0; offset < portCount; offset++) {
        if (occupied.has(candidate + offset)) {
          overlaps = true;
          break;
        }
      }
      if (overlaps) {
        continue;
      }
      if (shouldProbe && !probePortBlock(candidate, portCount)) {
        continue;
      }
      chosenBase = candidate;
      break;
    }

    requireCondition(
      chosenBase !== null,
      `No free contiguous block of ${portCount} ports available in range ${rangeStart}..${rangeEnd}.`,
    );

    db.prepare(
      `INSERT INTO port_blocks (
         worktree_path, repo_root, branch, base_port, port_count, owner, acquired_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(worktree_path) DO UPDATE SET
         repo_root = excluded.repo_root,
         branch = excluded.branch,
         base_port = excluded.base_port,
         port_count = excluded.port_count,
         owner = excluded.owner,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at`,
    ).run(
      worktreePath,
      repoRoot,
      currentBranch,
      chosenBase,
      portCount,
      owner,
      acquiredAt,
      expiresAt,
    );

    const ports = buildPortList(chosenBase, portCount);
    return {
      resource: "ports",
      acquired: true,
      reused: false,
      worktreePath,
      repoRoot,
      branch: currentBranch,
      owner,
      basePort: chosenBase,
      portCount,
      ports,
      env: buildPortEnv(chosenBase, portCount),
      acquiredAt,
      expiresAt,
      warnings,
    };
  });
}

/** Return the active (non-expired) leased port block for `root`, or `null` if none exists. */
export function getActivePortBlock(root: string, options?: { now?: Date }): PortBlockRow | null {
  const worktreePath = realpathSync(root);
  const currentRepo = repoKey(root);
  const nowMs = resolveNow(options?.now).getTime();

  return withReadableResourcesDb((db) => {
    const row = db
      .prepare(
        `SELECT worktree_path, repo_root, branch, base_port, port_count, owner, acquired_at, expires_at
         FROM port_blocks
         WHERE worktree_path = ?`,
      )
      .get(worktreePath) as RawPortBlockRow | null;
    if (!row || isExpired(row.expires_at, nowMs)) {
      return null;
    }
    return toPortBlockRow(row, nowMs, currentRepo);
  }, null);
}

/** Acquire or idempotently renew a port block (`"ports"`), surface mutex, or per-repo `"land"` mutex. */
export function acquireLease(
  root: string,
  resource: string,
  options?: ResourceOptions,
): PortBlockLease | ExclusiveLease {
  const trimmed = resource.trim();
  if (trimmed === "ports") {
    return acquirePorts(root, options);
  }

  const { resourceKey, kind } = resolveExclusiveResourceKey(root, trimmed, {
    checkGuiAllowlist: true,
    config: options?.config,
  });
  const worktreePath = realpathSync(root);
  const repoRoot = repoKey(root);
  const currentBranch = resolveBranch(root, options?.branch);
  const owner = resolveOwner(options?.owner);
  const now = resolveNow(options?.now);
  const nowMs = now.getTime();
  const ttlSeconds = resolveTtlSeconds(options?.ttlSeconds, DEFAULT_EXCLUSIVE_TTL_SECONDS);
  const acquiredAt = now.toISOString();
  const expiresAt = resolveExpiresAt(nowMs, ttlSeconds);

  const warnings: string[] = [];
  const needsWorkerCheck = withReadableResourcesDb((db) => {
    const existing = db
      .prepare("SELECT worktree_path, expires_at FROM resource_leases WHERE resource_key = ?")
      .get(resourceKey) as { worktree_path: string; expires_at: string } | null;
    return (
      existing !== null &&
      existing.worktree_path !== worktreePath &&
      isExpired(existing.expires_at, nowMs) &&
      existsSync(existing.worktree_path)
    );
  }, false);

  const workersResult = needsWorkerCheck ? listOrcaWorkers({ runner: options?.orcaRunner }) : null;
  if (workersResult?.warning) {
    warnings.push(workersResult.warning);
  }
  const activeWorkers = buildActiveWorkersByWorkspace(workersResult);

  return withWritableResourcesDb((db) => {
    const existing = db
      .prepare(
        `SELECT resource_key, kind, worktree_path, repo_root, branch, owner, acquired_at, expires_at
         FROM resource_leases
         WHERE resource_key = ?`,
      )
      .get(resourceKey) as RawExclusiveLeaseRow | null;

    if (existing && existing.worktree_path === worktreePath) {
      db.prepare(
        "UPDATE resource_leases SET repo_root = ?, branch = ?, owner = ?, expires_at = ? WHERE resource_key = ?",
      ).run(repoRoot, currentBranch, owner, expiresAt, resourceKey);
      return {
        resource: resourceKey,
        kind,
        acquired: true,
        reused: true,
        worktreePath,
        repoRoot,
        branch: currentBranch,
        owner,
        acquiredAt: existing.acquired_at,
        expiresAt,
        warnings,
      };
    }

    if (existing) {
      const canReclaim =
        isExpired(existing.expires_at, nowMs) &&
        canAutoReclaimExpired(existing.worktree_path, workersResult, activeWorkers);
      requireCondition(
        canReclaim,
        `Resource "${resourceKey}" is currently leased by branch "${existing.branch}" (${existing.worktree_path}) until ${existing.expires_at}.`,
      );
    }

    db.prepare(
      `INSERT INTO resource_leases (
         resource_key, kind, worktree_path, repo_root, branch, owner, acquired_at, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(resource_key) DO UPDATE SET
         kind = excluded.kind,
         worktree_path = excluded.worktree_path,
         repo_root = excluded.repo_root,
         branch = excluded.branch,
         owner = excluded.owner,
         acquired_at = excluded.acquired_at,
         expires_at = excluded.expires_at`,
    ).run(resourceKey, kind, worktreePath, repoRoot, currentBranch, owner, acquiredAt, expiresAt);

    return {
      resource: resourceKey,
      kind,
      acquired: true,
      reused: false,
      worktreePath,
      repoRoot,
      branch: currentBranch,
      owner,
      acquiredAt,
      expiresAt,
      warnings,
    };
  });
}

/** Release one lease (or `"ports"` / `"all"`) owned by `root`; refuses if held by another worktree. */
export function releaseLease(root: string, resourceOrAll: string): LeaseReleaseResult {
  const trimmed = resourceOrAll.trim();
  requireCondition(trimmed.length > 0, "Resource name must be a non-empty string.");
  const worktreePath = realpathSync(root);

  if (trimmed === "ports") {
    if (!existsSync(resourcesDbPath())) {
      return { released: false, count: 0, target: "ports" };
    }
    return withWritableResourcesDb((db) => {
      const result = db
        .prepare("DELETE FROM port_blocks WHERE worktree_path = ?")
        .run(worktreePath);
      return { released: result.changes > 0, count: result.changes, target: "ports" };
    });
  }

  if (trimmed === "all") {
    if (!existsSync(resourcesDbPath())) {
      return { released: false, count: 0, target: "all" };
    }
    return withWritableResourcesDb((db) => {
      const portResult = db
        .prepare("DELETE FROM port_blocks WHERE worktree_path = ?")
        .run(worktreePath);
      const leaseResult = db
        .prepare("DELETE FROM resource_leases WHERE worktree_path = ?")
        .run(worktreePath);
      const count = portResult.changes + leaseResult.changes;
      return { released: count > 0, count, target: "all" };
    });
  }

  const { resourceKey } = resolveExclusiveResourceKey(root, trimmed, {
    checkGuiAllowlist: false,
  });

  if (!existsSync(resourcesDbPath())) {
    return { released: false, count: 0, target: resourceKey };
  }

  return withWritableResourcesDb((db) => {
    const existing = db
      .prepare("SELECT worktree_path, branch FROM resource_leases WHERE resource_key = ?")
      .get(resourceKey) as { worktree_path: string; branch: string } | null;
    if (!existing) {
      return { released: false, count: 0, target: resourceKey };
    }
    requireCondition(
      existing.worktree_path === worktreePath,
      `Cannot release resource "${resourceKey}": it is leased by branch "${existing.branch}" (${existing.worktree_path}), not "${worktreePath}".`,
    );
    const result = db
      .prepare("DELETE FROM resource_leases WHERE resource_key = ? AND worktree_path = ?")
      .run(resourceKey, worktreePath);
    return { released: result.changes > 0, count: result.changes, target: resourceKey };
  });
}

/** Atomically release an exclusive lease owned by `root`; silently no-ops if absent or held elsewhere. */
export function releaseOwnLease(root: string, resource: string): LeaseReleaseResult {
  const trimmed = resource.trim();
  requireCondition(trimmed.length > 0, "Resource name must be a non-empty string.");
  const { resourceKey } = resolveExclusiveResourceKey(root, trimmed, {
    checkGuiAllowlist: false,
  });

  if (!existsSync(resourcesDbPath())) {
    return { released: false, count: 0, target: resource };
  }

  const worktreePath = realpathSync(root);
  return withWritableResourcesDb((db) => {
    const result = db
      .prepare("DELETE FROM resource_leases WHERE resource_key = ? AND worktree_path = ?")
      .run(resourceKey, worktreePath);
    return { released: result.changes > 0, count: result.changes, target: resource };
  });
}

/** List port blocks and exclusive leases from `resources.sqlite`. */
export function listLeases(
  root: string | null,
  options?: { all?: boolean; now?: Date },
): LeaseListResult {
  const nowMs = resolveNow(options?.now).getTime();
  const currentRepo = root !== null ? repoKey(root) : null;
  const showAll = options?.all === true || currentRepo === null;

  return withReadableResourcesDb(
    (db) => {
      const portRows = db
        .prepare(
          `SELECT worktree_path, repo_root, branch, base_port, port_count, owner, acquired_at, expires_at
           FROM port_blocks
           ORDER BY base_port ASC`,
        )
        .all() as RawPortBlockRow[];
      const leaseRows = db
        .prepare(
          `SELECT resource_key, kind, worktree_path, repo_root, branch, owner, acquired_at, expires_at
           FROM resource_leases
           ORDER BY resource_key ASC`,
        )
        .all() as RawExclusiveLeaseRow[];

      const portBlocks = portRows
        .map((row) => toPortBlockRow(row, nowMs, currentRepo))
        .filter((row) => showAll || row.sameRepo);
      const exclusive = leaseRows
        .map((row) => toExclusiveLeaseRow(row, nowMs, currentRepo))
        .filter((row) => showAll || row.sameRepo || row.kind === "surface");

      return { portBlocks, exclusive };
    },
    { portBlocks: [], exclusive: [] },
  );
}

/** Safely recover stale port blocks or exclusive leases after checking Orca worker liveness. */
export function recoverStaleLeases(
  root: string | null,
  target = "all",
  options?: { force?: boolean; expiredOnly?: boolean; now?: Date; orcaRunner?: OrcaRunner },
): LeaseRecoverResult {
  const trimmed = target.trim();
  requireCondition(trimmed.length > 0, "Recovery target must be a non-empty string.");
  const force = options?.force === true;
  const expiredOnly = options?.expiredOnly === true;
  const nowMs = resolveNow(options?.now).getTime();

  let mode: "all" | "ports" | "land-all" | "key";
  let targetKey: string | null = null;
  if (trimmed === "all") {
    mode = "all";
  } else if (trimmed === "ports") {
    mode = "ports";
  } else if (trimmed === "land") {
    if (root !== null) {
      mode = "key";
      targetKey = `land:${repoKey(root)}`;
    } else {
      mode = "land-all";
    }
  } else if (trimmed.startsWith("land:") && trimmed.length > "land:".length) {
    mode = "key";
    targetKey = trimmed;
  } else if (STATIC_SURFACES.has(trimmed)) {
    mode = "key";
    targetKey = trimmed;
  } else if (trimmed.startsWith("gui:")) {
    validateGuiBundleId(trimmed);
    mode = "key";
    targetKey = trimmed;
  } else {
    throw unknownResourceError(trimmed);
  }

  if (!existsSync(resourcesDbPath())) {
    return { recovered: [], warnings: [] };
  }

  const warnings: string[] = [];
  const workersResult = listOrcaWorkers({ runner: options?.orcaRunner });
  if (workersResult.warning) {
    warnings.push(workersResult.warning);
  }
  const activeWorkers = buildActiveWorkersByWorkspace(workersResult);

  const verifySafeToRecover = (label: string, worktreePath: string): void => {
    if (!existsSync(worktreePath)) {
      return;
    }
    if (workersResult.available) {
      const live = activeWorkers.get(worktreePath);
      if (live && live.length > 0) {
        const dispatchIds = live.map((w) => w.dispatchId).join(", ");
        throw new Error(
          `Cannot recover ${label} for "${worktreePath}": active Orca worker (${dispatchIds}) is running.`,
        );
      }
      return;
    }
    requireCondition(
      force,
      `Cannot verify Orca worker liveness for ${label} at "${worktreePath}"; re-run with --force to override.`,
    );
  };

  const isRecoverableCandidate = (expiresAt: string, worktreePath: string): boolean =>
    !expiredOnly || isExpired(expiresAt, nowMs) || !existsSync(worktreePath);

  return withWritableResourcesDb((db) => {
    const portCandidates: RawPortBlockRow[] =
      mode === "all" || mode === "ports"
        ? (
            db
              .prepare(
                `SELECT worktree_path, repo_root, branch, base_port, port_count, owner, acquired_at, expires_at
                 FROM port_blocks`,
              )
              .all() as RawPortBlockRow[]
          ).filter((row) => isRecoverableCandidate(row.expires_at, row.worktree_path))
        : [];

    const leaseCandidates: RawExclusiveLeaseRow[] = (
      mode === "all"
        ? (db
            .prepare(
              `SELECT resource_key, kind, worktree_path, repo_root, branch, owner, acquired_at, expires_at
               FROM resource_leases`,
            )
            .all() as RawExclusiveLeaseRow[])
        : mode === "land-all"
          ? (db
              .prepare(
                `SELECT resource_key, kind, worktree_path, repo_root, branch, owner, acquired_at, expires_at
                 FROM resource_leases
                 WHERE kind = 'land'`,
              )
              .all() as RawExclusiveLeaseRow[])
          : mode === "key" && targetKey !== null
            ? (db
                .prepare(
                  `SELECT resource_key, kind, worktree_path, repo_root, branch, owner, acquired_at, expires_at
                   FROM resource_leases
                   WHERE resource_key = ?`,
                )
                .all(targetKey) as RawExclusiveLeaseRow[])
            : []
    ).filter((row) => isRecoverableCandidate(row.expires_at, row.worktree_path));

    // Validate liveness across every candidate before deleting any row.
    for (const row of portCandidates) {
      verifySafeToRecover(`port block (${row.base_port})`, row.worktree_path);
    }
    for (const row of leaseCandidates) {
      verifySafeToRecover(`lease "${row.resource_key}"`, row.worktree_path);
    }

    const recovered: LeaseRecoverResult["recovered"] = [];
    for (const row of portCandidates) {
      db.prepare("DELETE FROM port_blocks WHERE worktree_path = ?").run(row.worktree_path);
      recovered.push({
        type: "ports",
        key: `${row.base_port}..${row.base_port + row.port_count - 1}`,
        worktreePath: row.worktree_path,
        branch: row.branch,
      });
    }
    for (const row of leaseCandidates) {
      db.prepare("DELETE FROM resource_leases WHERE resource_key = ?").run(row.resource_key);
      recovered.push({
        type: row.kind === "land" ? "land" : "surface",
        key: row.resource_key,
        worktreePath: row.worktree_path,
        branch: row.branch,
      });
    }

    return { recovered, warnings };
  });
}
