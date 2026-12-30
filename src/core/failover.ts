import { existsSync } from "node:fs";

import { requireCondition } from "../adapters/git.ts";
import { withClaim } from "./claim.ts";
import { loadConfig, type ServoConfig } from "./config.ts";
import { resourcesDbPath, withReadableResourcesDb, withWritableResourcesDb } from "./resources.ts";
import { load, remember } from "./run.ts";
import { recordFailoverEvent } from "./telemetry.ts";
import { phaseWorkspace } from "./workspace.ts";

const PROVIDER_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const ISO_WITH_TZ_PATTERN = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

export interface AgentSpec {
  agent: string;
  model: string | null;
  effort: string | null;
}

export interface ProviderCooldown {
  provider: string;
  until: string;
  reason: string;
  setAt: string;
  setBy: string;
}

export interface FailoverStatus {
  active: ProviderCooldown[];
  exhausted: boolean;
  wakeAt: string | null;
}

export interface FailoverResolution {
  spec: AgentSpec;
  failover: { from: string; to: string; until: string; reason: string } | null;
}

interface RawCooldownRow {
  provider: string;
  until: string;
  reason: string;
  set_at: string;
  set_by: string;
}

/** Parse `<agent>`, `<agent>:<model>`, or `<agent>:<model>:<effort>` into a validated `AgentSpec`. */
export function parseAgentSpec(raw: string): AgentSpec {
  requireCondition(typeof raw === "string", "Agent spec must be a string.");
  const trimmed = raw.trim();
  requireCondition(trimmed.length > 0, "Agent spec must not be empty.");

  const parts = trimmed.split(":");
  requireCondition(
    parts.length >= 1 && parts.length <= 3,
    `Invalid agent spec "${raw}"; expected <agent>, <agent>:<model>, or <agent>:<model>:<effort>.`,
  );

  const normalized = parts.map((part) => part.trim());
  for (const part of normalized) {
    requireCondition(
      part.length > 0 && !/\s/.test(part),
      `Invalid agent spec "${raw}"; each segment must be non-empty without whitespace.`,
    );
  }

  return {
    agent: normalized[0]!,
    model: normalized[1] ?? null,
    effort: normalized[2] ?? null,
  };
}

function resolveNow(now?: Date): Date {
  const resolved = now ?? new Date();
  requireCondition(!Number.isNaN(resolved.getTime()), "Provided timestamp is invalid.");
  return resolved;
}

function validateProvider(provider: string): string {
  requireCondition(typeof provider === "string", "Provider name must be a string.");
  const trimmed = provider.trim();
  requireCondition(
    PROVIDER_PATTERN.test(trimmed),
    `Invalid provider name "${provider}"; expected lowercase alphanumeric characters, dots, underscores, or hyphens.`,
  );
  return trimmed;
}

function parseUntilIso(raw: string, now: Date): string {
  requireCondition(typeof raw === "string", "Cooldown until timestamp must be a string.");
  const trimmed = raw.trim();
  requireCondition(
    ISO_WITH_TZ_PATTERN.test(trimmed),
    `Invalid cooldown timestamp "${raw}"; expected ISO-8601 with explicit timezone (e.g. "2026-12-30T05:00:00Z").`,
  );
  const untilMs = Date.parse(trimmed);
  requireCondition(
    Number.isFinite(untilMs),
    `Invalid cooldown timestamp "${raw}"; could not parse date.`,
  );
  requireCondition(
    untilMs > now.getTime(),
    `Cooldown timestamp "${trimmed}" must be in the future (after ${now.toISOString()}).`,
  );
  return new Date(untilMs).toISOString();
}

function resolveSetBy(): string {
  const candidate = process.env.SERVO_OWNER?.trim() || process.env.USER?.trim();
  return candidate && candidate.length > 0 ? candidate : "servo";
}

function toCooldown(row: RawCooldownRow): ProviderCooldown {
  return {
    provider: row.provider,
    until: row.until,
    reason: row.reason,
    setAt: row.set_at,
    setBy: row.set_by,
  };
}

function earliestUntil(cooldowns: readonly ProviderCooldown[]): string | null {
  if (cooldowns.length === 0) {
    return null;
  }
  let earliest = cooldowns[0]!;
  let earliestMs = Date.parse(earliest.until);
  for (let i = 1; i < cooldowns.length; i++) {
    const candidate = cooldowns[i]!;
    const candidateMs = Date.parse(candidate.until);
    if (candidateMs < earliestMs) {
      earliest = candidate;
      earliestMs = candidateMs;
    }
  }
  return earliest.until;
}

/** Record or update a shared provider quota cooldown in `resources.sqlite`. */
export function setFailover(
  provider: string,
  options: { until: string; reason?: string; root?: string; claimToken?: string; now?: Date },
): ProviderCooldown {
  const normalizedProvider = validateProvider(provider);
  const now = resolveNow(options.now);
  const untilIso = parseUntilIso(options.until, now);
  const reason = options.reason?.trim() || "rate limit";
  const setAt = now.toISOString();
  const setBy = resolveSetBy();

  const cooldown = withWritableResourcesDb((db) => {
    db.prepare(
      `INSERT INTO provider_cooldowns (provider, until, reason, set_at, set_by)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(provider) DO UPDATE SET
         until = excluded.until,
         reason = excluded.reason,
         set_at = excluded.set_at,
         set_by = excluded.set_by`,
    ).run(normalizedProvider, untilIso, reason, setAt, setBy);

    return {
      provider: normalizedProvider,
      until: untilIso,
      reason,
      setAt,
      setBy,
    };
  });

  if (options.root) {
    const root = options.root;
    try {
      const run = load(root);
      if (run && !run.done) {
        withClaim(root, options.claimToken ?? "", () => {
          remember(root, ["failover", "set", normalizedProvider], {
            outcome: { provider: normalizedProvider, until: untilIso, reason },
          });
        });
      }
    } catch {
      // Best-effort audit logging must never block global cooldown writes.
    }
  }

  try {
    let repo: string | null = null;
    let phase: string | null = null;
    let toProvider: string | null = null;
    if (options.root) {
      try {
        const config = loadConfig(options.root);
        repo = config.name;
        const defaultProvider = parseAgentSpec(config.agents.default).agent;
        const failoverProvider = parseAgentSpec(config.agents.failover).agent;
        const candidate =
          normalizedProvider === failoverProvider ? defaultProvider : failoverProvider;
        toProvider = candidate !== normalizedProvider ? candidate : null;
      } catch {
        // Leave repo/toProvider unset if checkout config cannot be loaded.
      }
      try {
        phase = phaseWorkspace(options.root)?.phase ?? null;
      } catch {
        // Leave phase unset when checkout is not a phase workspace.
      }
    }
    recordFailoverEvent({
      occurredAt: setAt,
      repo,
      phase,
      fromProvider: normalizedProvider,
      toProvider,
      until: untilIso,
      reason,
    });
  } catch {
    // Best-effort telemetry logging must never block global cooldown writes.
  }

  return cooldown;
}

/** Clear one provider cooldown, or all cooldowns when `provider` is omitted. */
export function clearFailover(provider?: string): { cleared: number; provider: string | null } {
  const normalizedProvider = provider === undefined ? null : validateProvider(provider);
  if (!existsSync(resourcesDbPath())) {
    return { cleared: 0, provider: normalizedProvider };
  }

  return withWritableResourcesDb((db) => {
    if (normalizedProvider === null) {
      const result = db.prepare("DELETE FROM provider_cooldowns").run();
      return { cleared: result.changes, provider: null };
    }
    const result = db
      .prepare("DELETE FROM provider_cooldowns WHERE provider = ?")
      .run(normalizedProvider);
    return { cleared: result.changes, provider: normalizedProvider };
  });
}

/** Return active provider cooldowns after pruning expired entries from `resources.sqlite`. */
export function failoverStatus(options?: { config?: ServoConfig; now?: Date }): FailoverStatus {
  const nowMs = resolveNow(options?.now).getTime();
  if (!existsSync(resourcesDbPath())) {
    return { active: [], exhausted: false, wakeAt: null };
  }

  const active = withWritableResourcesDb((db) => {
    const rows = db
      .prepare(
        "SELECT provider, until, reason, set_at, set_by FROM provider_cooldowns ORDER BY until ASC, provider ASC",
      )
      .all() as RawCooldownRow[];

    const live: ProviderCooldown[] = [];
    for (const row of rows) {
      const untilMs = Date.parse(row.until);
      if (!Number.isFinite(untilMs) || untilMs <= nowMs) {
        db.prepare("DELETE FROM provider_cooldowns WHERE provider = ?").run(row.provider);
        continue;
      }
      live.push(toCooldown(row));
    }
    return live;
  });

  if (options?.config) {
    const primary = parseAgentSpec(options.config.agents.default).agent;
    const backup = parseAgentSpec(options.config.agents.failover).agent;
    const byProvider = new Map(active.map((entry) => [entry.provider, entry]));
    const primaryCooldown = byProvider.get(primary);
    const backupCooldown = byProvider.get(backup);
    const relevant: ProviderCooldown[] = [];
    if (primaryCooldown) {
      relevant.push(primaryCooldown);
    }
    if (backupCooldown && backup !== primary) {
      relevant.push(backupCooldown);
    }
    return {
      active,
      exhausted: primaryCooldown !== undefined && backupCooldown !== undefined,
      wakeAt: earliestUntil(relevant),
    };
  }

  return {
    active,
    exhausted: false,
    wakeAt: earliestUntil(active),
  };
}

function readActiveCooldownMap(nowMs: number): Map<string, ProviderCooldown> {
  return withReadableResourcesDb((db) => {
    const rows = db
      .prepare("SELECT provider, until, reason, set_at, set_by FROM provider_cooldowns")
      .all() as RawCooldownRow[];
    const map = new Map<string, ProviderCooldown>();
    for (const row of rows) {
      const untilMs = Date.parse(row.until);
      if (Number.isFinite(untilMs) && untilMs > nowMs) {
        map.set(row.provider, toCooldown(row));
      }
    }
    return map;
  }, new Map<string, ProviderCooldown>());
}

/** Route `requestedSpec` around active provider cooldowns, failing closed when all configured providers are exhausted. */
export function resolveFailoverAgent(
  _role: string,
  requestedSpec: AgentSpec,
  config: ServoConfig,
  options?: { now?: Date },
): FailoverResolution {
  const nowMs = resolveNow(options?.now).getTime();
  const activeByProvider = readActiveCooldownMap(nowMs);
  const requestedCooldown = activeByProvider.get(requestedSpec.agent);
  if (!requestedCooldown) {
    return { spec: requestedSpec, failover: null };
  }

  const defaultSpec = parseAgentSpec(config.agents.default);
  const failoverSpec = parseAgentSpec(config.agents.failover);
  const candidateSpec = requestedSpec.agent === failoverSpec.agent ? defaultSpec : failoverSpec;

  if (candidateSpec.agent !== requestedSpec.agent) {
    const candidateCooldown = activeByProvider.get(candidateSpec.agent);
    if (!candidateCooldown) {
      return {
        spec: candidateSpec,
        failover: {
          from: requestedSpec.agent,
          to: candidateSpec.agent,
          until: requestedCooldown.until,
          reason: requestedCooldown.reason,
        },
      };
    }

    const wakeAt = earliestUntil([requestedCooldown, candidateCooldown])!;
    throw new Error(
      `All configured providers (${requestedSpec.agent}, ${candidateSpec.agent}) are in cooldown until ${wakeAt}; run servo failover status and wait until reset.`,
    );
  }

  throw new Error(
    `All configured providers (${requestedSpec.agent}) are in cooldown until ${requestedCooldown.until}; run servo failover status and wait until reset.`,
  );
}
