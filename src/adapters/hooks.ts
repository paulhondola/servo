import { spawnSync } from "node:child_process";

import { requireCondition } from "./git.ts";

const DEFAULT_TIMEOUT_MS = 30_000;

export interface HookContext {
  root: string;
  branch: string;
  head: string;
  ours?: string;
  target?: string;
  base?: string;
  openBranches?: string[];
  resolving?: boolean;
}

export interface HookResult {
  ok: boolean;
  warnings?: string[];
  conflicts?: string[];
  reason?: string;
}

export interface HookRunSummary {
  warnings: string[];
  conflicts: string[];
  failures: { command: string; reason: string }[];
}

function isStringArray(value: unknown): value is string[] {
  return Array.isArray(value) && value.every((item) => typeof item === "string");
}

function parseHookResult(
  stdout: string,
  status: number,
  stderr: string,
): { result: HookResult } | { error: string } {
  const trimmed = stdout.trim();
  if (trimmed.length === 0) {
    const stderrDetail = stderr.trim().replace(/\s+/g, " ");
    if (status !== 0) {
      return {
        error:
          stderrDetail.length > 0
            ? `Hook exited with status ${status}: ${stderrDetail}`
            : `Hook exited with status ${status} with empty output.`,
      };
    }
    return { error: "Hook exited 0 with empty output instead of JSON." };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    const statusPrefix = status !== 0 ? `exited with status ${status} and ` : "";
    return { error: `Hook ${statusPrefix}emitted invalid JSON.` };
  }

  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return { error: "Hook emitted JSON that is not an object." };
  }

  const record = parsed as Record<string, unknown>;
  if (typeof record.ok !== "boolean") {
    return { error: "Hook emitted JSON without a boolean ok field." };
  }
  if (record.warnings !== undefined && !isStringArray(record.warnings)) {
    return { error: "Hook emitted JSON with an invalid warnings array." };
  }
  if (
    record.conflicts !== undefined &&
    (!isStringArray(record.conflicts) || record.conflicts.some((item) => item.trim().length === 0))
  ) {
    return { error: "Hook emitted JSON with an invalid conflicts array." };
  }
  if (record.reason !== undefined && typeof record.reason !== "string") {
    return { error: "Hook emitted JSON with a non-string reason field." };
  }

  return {
    result: {
      ok: record.ok,
      warnings: record.warnings,
      conflicts: record.conflicts,
      reason: record.reason,
    },
  };
}

/**
 * Execute shell hook commands sequentially with HookContext JSON on stdin and fail-closed parsing.
 * Structured `{ ok: false, conflicts: [...] }` reports populate `conflicts`; all crashes, timeouts,
 * malformed outputs, and non-conflict failures populate `failures`.
 */
export function runHooks(
  root: string,
  commands: readonly string[],
  context: HookContext,
  options?: { timeoutMs?: number },
): HookRunSummary {
  requireCondition(
    typeof root === "string" && root.length > 0,
    "Hook runner requires a repository root path.",
  );
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  requireCondition(
    Number.isFinite(timeoutMs) && timeoutMs > 0,
    "Hook timeout must be a positive number of milliseconds.",
  );

  const warnings: string[] = [];
  const conflicts: string[] = [];
  const failures: { command: string; reason: string }[] = [];
  const payload = JSON.stringify(context);

  for (const command of commands) {
    const execResult = spawnSync("/bin/sh", ["-c", command], {
      cwd: root,
      input: payload,
      encoding: "utf8",
      timeout: timeoutMs,
    });

    if (execResult.error) {
      const err = execResult.error as NodeJS.ErrnoException;
      const reason =
        err.code === "ETIMEDOUT"
          ? `Hook timed out after ${timeoutMs}ms.`
          : `Hook execution failed: ${err.message}`;
      failures.push({ command, reason });
      continue;
    }

    if (execResult.status === null) {
      failures.push({
        command,
        reason: `Hook terminated by signal ${execResult.signal ?? "unknown"}.`,
      });
      continue;
    }

    const parsedOutcome = parseHookResult(
      execResult.stdout ?? "",
      execResult.status,
      execResult.stderr ?? "",
    );
    if ("error" in parsedOutcome) {
      failures.push({ command, reason: parsedOutcome.error });
      continue;
    }

    const { result } = parsedOutcome;
    if (result.ok) {
      if (execResult.status !== 0) {
        failures.push({
          command,
          reason: `Hook exited with status ${execResult.status} despite reporting ok: true.`,
        });
        continue;
      }
      if (result.conflicts && result.conflicts.length > 0) {
        failures.push({
          command,
          reason: "Hook reported ok: true alongside non-empty conflicts.",
        });
        continue;
      }
      if (result.warnings) {
        warnings.push(...result.warnings);
      }
      continue;
    }

    if (result.conflicts && result.conflicts.length > 0) {
      if (result.warnings) {
        warnings.push(...result.warnings);
      }
      conflicts.push(...result.conflicts);
      continue;
    }

    const reasonDetail = result.reason?.trim();
    const reason =
      reasonDetail && reasonDetail.length > 0
        ? reasonDetail
        : execResult.status !== 0
          ? `Hook exited with status ${execResult.status}.`
          : "Hook reported ok: false.";
    failures.push({ command, reason });
  }

  return { warnings, conflicts, failures };
}
