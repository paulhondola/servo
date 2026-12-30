import { realpathSync } from "node:fs";

const DEFAULT_TIMEOUT_MS = 5_000;
const TERMINAL_WORKER_STATES = new Set([
  "succeeded",
  "failed",
  "stopped",
  "cancelled",
  "abandoned",
]);

export interface OrcaCommandResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  error?: string;
}

export type OrcaRunner = (
  args: readonly string[],
  options?: { timeoutMs?: number },
) => OrcaCommandResult;

export interface OrcaPortsResult {
  available: boolean;
  ports: number[];
  warning?: string;
}

export interface OrcaWorkerSummary {
  dispatchId: string;
  taskId: string | null;
  state: string;
  liveness: string | null;
  workspacePath: string | null;
  host: string | null;
  active: boolean;
}

export interface OrcaWorkersResult {
  available: boolean;
  workers: OrcaWorkerSummary[];
  warning?: string;
}

/** Return the Orca CLI executable name or path, honoring `ORCA_CLI_COMMAND`. */
export function resolveOrcaCommand(): string {
  const override = process.env.ORCA_CLI_COMMAND?.trim();
  return override && override.length > 0 ? override : "orca";
}

function defaultOrcaRunner(
  args: readonly string[],
  options?: { timeoutMs?: number },
): OrcaCommandResult {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const command = resolveOrcaCommand();
  try {
    const result = Bun.spawnSync([command, ...args], {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: timeoutMs,
    });
    const stdout = result.stdout.toString("utf8");
    const stderr = result.stderr.toString("utf8");
    if (result.exitCode === null) {
      const detail = result.signalCode
        ? `terminated by signal ${result.signalCode}`
        : `timed out after ${timeoutMs}ms`;
      return { ok: false, stdout, stderr, error: detail };
    }
    if (result.exitCode !== 0) {
      return {
        ok: false,
        stdout,
        stderr,
        error: stderr.trim() || `exit code ${result.exitCode}`,
      };
    }
    return { ok: true, stdout, stderr };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, stdout: "", stderr: "", error: message };
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | null {
  if (typeof value !== "string") {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function parseOrcaEnvelope(
  outcome: OrcaCommandResult,
  label: string,
): { ok: true; result: Record<string, unknown> } | { ok: false; warning: string } {
  if (!outcome.ok) {
    const detail = outcome.error?.trim() || outcome.stderr.trim() || "command failed";
    return { ok: false, warning: `Orca ${label} unavailable: ${detail}` };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout);
  } catch {
    return { ok: false, warning: `Orca ${label} returned invalid JSON.` };
  }

  if (!isRecord(parsed)) {
    return { ok: false, warning: `Orca ${label} returned unexpected JSON envelope.` };
  }

  if (parsed.ok !== true) {
    const detail =
      nonEmptyString(parsed.error) ??
      (parsed.ok === false ? "reported ok: false" : "missing ok: true");
    return { ok: false, warning: `Orca ${label} unavailable: ${detail}` };
  }

  if (!isRecord(parsed.result)) {
    return { ok: false, warning: `Orca ${label} returned missing result object.` };
  }

  return { ok: true, result: parsed.result };
}

function normalizeWorkspacePath(raw: unknown): string | null {
  const value = nonEmptyString(raw);
  if (value === null) {
    return null;
  }
  const sepIndex = value.indexOf("::");
  const stripped = sepIndex >= 0 ? value.slice(sepIndex + 2).trim() : value;
  if (stripped.length === 0) {
    return null;
  }
  try {
    return realpathSync(stripped);
  } catch {
    return stripped;
  }
}

/** Query Orca's read-only port inventory (`orca ports --all --json`). */
export function listOrcaPorts(options?: {
  runner?: OrcaRunner;
  timeoutMs?: number;
}): OrcaPortsResult {
  const runner = options?.runner ?? defaultOrcaRunner;
  const outcome = runner(["ports", "--all", "--json"], { timeoutMs: options?.timeoutMs });
  const envelope = parseOrcaEnvelope(outcome, "ports");
  if (!envelope.ok) {
    return { available: false, ports: [], warning: envelope.warning };
  }

  const unavailableReason = nonEmptyString(envelope.result.unavailableReason);
  if (unavailableReason !== null) {
    return {
      available: false,
      ports: [],
      warning: `Orca ports unavailable: ${unavailableReason}`,
    };
  }

  const rawPorts = Array.isArray(envelope.result.ports) ? envelope.result.ports : [];
  const validPorts = new Set<number>();
  for (const entry of rawPorts) {
    const candidate = isRecord(entry) ? entry.port : entry;
    if (
      typeof candidate === "number" &&
      Number.isInteger(candidate) &&
      candidate >= 1 &&
      candidate <= 65535
    ) {
      validPorts.add(candidate);
    }
  }

  return {
    available: true,
    ports: [...validPorts].sort((a, b) => a - b),
  };
}

/** Query Orca's read-only worker inventory (`orca orchestration worker-list --json`). */
export function listOrcaWorkers(options?: {
  runner?: OrcaRunner;
  timeoutMs?: number;
}): OrcaWorkersResult {
  const runner = options?.runner ?? defaultOrcaRunner;
  const outcome = runner(["orchestration", "worker-list", "--json"], {
    timeoutMs: options?.timeoutMs,
  });
  const envelope = parseOrcaEnvelope(outcome, "workers");
  if (!envelope.ok) {
    return { available: false, workers: [], warning: envelope.warning };
  }

  const rawWorkers = Array.isArray(envelope.result.workers) ? envelope.result.workers : [];
  const workers: OrcaWorkerSummary[] = [];
  for (const entry of rawWorkers) {
    if (!isRecord(entry)) {
      continue;
    }
    const dispatchId = nonEmptyString(entry.dispatchId);
    if (dispatchId === null) {
      continue;
    }
    const state = nonEmptyString(entry.state) ?? "";
    const liveness = nonEmptyString(entry.liveness);
    const active =
      liveness?.toLowerCase() === "running" || !TERMINAL_WORKER_STATES.has(state.toLowerCase());

    workers.push({
      dispatchId,
      taskId: nonEmptyString(entry.taskId),
      state,
      liveness,
      workspacePath: normalizeWorkspacePath(entry.workspace),
      host: nonEmptyString(entry.host),
      active,
    });
  }

  return {
    available: true,
    workers,
  };
}
