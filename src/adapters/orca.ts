import { lstatSync, readFileSync, realpathSync } from "node:fs";

const DEFAULT_TIMEOUT_MS = 5_000;
const DEFAULT_QUERY_TIMEOUT_MS = 10_000;
const DEFAULT_TRANSCRIPT_LIMIT = 1_000;
const DEFAULT_TRANSCRIPT_MAX_PAGES = 10;
const MAX_ITEM_PAGES = 100;
const MAX_WORKER_PAGES = 100;
const DEFAULT_SEARCH_LIMIT = 20;
const MAX_LOCAL_TRANSCRIPT_BYTES = 32 * 1024 * 1024;
const USER_PROMPT_ROLES = new Set(["user", "human", "system", "developer"]);
const KNOWN_UNAVAILABLE_REASONS = ["transcript_required", "source_changed", "not_found"] as const;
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

/** One entry of a bot item. A field that Orca didn't send in the expected form is `null` or empty. */
export interface OrcaItemEvent {
  id: string;
  /** Milliseconds since 1970. */
  at: number | null;
  actor: string | null;
  text: string | null;
  answers: string | null;
  questions: { prompt: string; labels: string[] }[];
}

export type OrcaItemResult =
  { available: true; events: OrcaItemEvent[] } | { available: false; warning: string };

export interface OrcaTranscriptEntry {
  untrusted: true;
  role: string | null;
  kind: string | null;
  text: string;
  raw: string;
}

export interface OrcaWorkerTranscriptResult {
  available: boolean;
  dispatchId: string;
  source: string;
  reason?: string;
  entries: OrcaTranscriptEntry[];
  truncated: boolean;
  warning?: string;
}

export interface OrcaSearchStatusResult {
  available: boolean;
  enabled: boolean;
  phase: string | null;
  filesIndexed: number | null;
  sessionsByAgent: Record<string, number>;
  warning?: string;
}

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

export interface OrcaSearchResult {
  available: boolean;
  hits: OrcaSearchHit[];
  truncated: boolean;
  warning?: string;
}

/** Return the Orca CLI executable name or path, honoring `ORCA_CLI_COMMAND`. */
export function resolveOrcaCommand(): string {
  const override = process.env.ORCA_CLI_COMMAND?.trim();
  return override && override.length > 0 ? override : "orca";
}

/** The variables that tell Orca which chat or terminal calls it. */
const ORCA_CALLER = ["ORCA_AGENT_SESSION_ID", "ORCA_TERMINAL_HANDLE", "ORCA_PANE_KEY"];

/** Orca lists only the caller's own run to a caller it knows, so the worker list is asked for without one. */
function envFor(args: readonly string[]): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (args[1] === "worker-list") {
    for (const name of ORCA_CALLER) {
      delete env[name];
    }
  }
  return env;
}

function defaultOrcaRunner(
  args: readonly string[],
  options?: { timeoutMs?: number },
): OrcaCommandResult {
  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const command = resolveOrcaCommand();
  try {
    const result = Bun.spawnSync([command, ...args], {
      env: envFor(args),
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

/**
 * Query Orca's read-only worker inventory (`orca orchestration worker-list --json`). A partial list
 * is unavailable, because a missing worker looks like a dead one.
 */
export function listOrcaWorkers(options?: {
  runner?: OrcaRunner;
  timeoutMs?: number;
}): OrcaWorkersResult {
  const runner = options?.runner ?? defaultOrcaRunner;
  const unavailable = (warning: string): OrcaWorkersResult => ({
    available: false,
    workers: [],
    warning,
  });
  const rawWorkers: unknown[] = [];
  const seen = new Set<string>();
  let after: string[] = [];
  for (;;) {
    const envelope = parseOrcaEnvelope(
      runner(["orchestration", "worker-list", ...after, "--json"], {
        timeoutMs: options?.timeoutMs,
      }),
      "workers",
    );
    if (!envelope.ok) {
      return unavailable(envelope.warning);
    }
    const { workers: page, nextCursor, scope } = envelope.result;
    if (!Array.isArray(page)) {
      return unavailable("Orca workers unavailable: the answer has no worker list.");
    }
    if (isRecord(scope) && scope.source === "bound") {
      return unavailable("Orca workers unavailable: Orca listed the workers of only one Orca run.");
    }
    rawWorkers.push(...page);
    if (nextCursor === undefined || nextCursor === null) {
      break;
    }
    if (
      typeof nextCursor !== "string" ||
      !/^\w[\w+/=-]*$/.test(nextCursor) ||
      seen.has(nextCursor) ||
      seen.size >= MAX_WORKER_PAGES
    ) {
      return unavailable("Orca workers unavailable: the list has an unusable page cursor.");
    }
    seen.add(nextCursor);
    after = ["--cursor", nextCursor];
  }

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

function parseItemEvent(raw: unknown): OrcaItemEvent {
  const entry = isRecord(raw) ? raw : {};
  const actor = isRecord(entry.actor) ? entry.actor : {};
  const data = isRecord(entry.data) ? entry.data : {};
  const ask = isRecord(data.ask) ? data.ask : {};
  const questions = Array.isArray(ask.questions) ? ask.questions : [];
  return {
    id: typeof entry.id === "string" ? entry.id : "",
    at: typeof entry.at === "number" ? entry.at : null,
    actor: typeof actor.kind === "string" ? actor.kind : null,
    text: typeof data.text === "string" ? data.text : null,
    answers: typeof data.answers === "string" ? data.answers : null,
    questions: questions.map((question: unknown) => {
      const { prompt, options } = isRecord(question) ? question : {};
      return {
        prompt: typeof prompt === "string" ? prompt : "",
        labels: (Array.isArray(options) ? options : []).map((option: unknown) =>
          isRecord(option) && typeof option.label === "string" ? option.label : "",
        ),
      };
    }),
  };
}

/** Read every event of a bot item (`orca bot item show <id> --json`). A partial history is unavailable. */
export function readOrcaItem(itemId: string, options?: { runner?: OrcaRunner }): OrcaItemResult {
  if (!/^\d+$/.test(itemId)) {
    return { available: false, warning: `Invalid Orca item id "${itemId}"; expected a number.` };
  }
  const runner = options?.runner ?? defaultOrcaRunner;
  const events: OrcaItemEvent[] = [];
  const seen = new Set<string>();
  let after: string[] = [];
  for (let page = 0; page < MAX_ITEM_PAGES; page += 1) {
    const envelope = parseOrcaEnvelope(
      runner(["bot", "item", "show", itemId, ...after, "--json"]),
      `item ${itemId}`,
    );
    if (!envelope.ok) {
      return { available: false, warning: envelope.warning };
    }
    const { events: rawEvents, nextCursor } = envelope.result;
    if (!Array.isArray(rawEvents)) {
      return { available: false, warning: `Orca item ${itemId} returned no event list.` };
    }
    events.push(...rawEvents.map(parseItemEvent));
    // Orca leaves the cursor out on the last page.
    if (nextCursor === undefined || nextCursor === null) {
      return { available: true, events };
    }
    if (typeof nextCursor !== "string" || !/^\w+$/.test(nextCursor) || seen.has(nextCursor)) {
      return { available: false, warning: `Orca item ${itemId} returned an unusable page cursor.` };
    }
    seen.add(nextCursor);
    after = ["--after", nextCursor];
  }
  return { available: false, warning: `Orca item ${itemId} has more pages than Servo reads.` };
}

function positiveInt(value: number | undefined, fallback: number): number {
  if (typeof value === "number" && Number.isFinite(value) && value >= 1) {
    return Math.floor(value);
  }
  return fallback;
}

function extractKnownReason(text: string): string | undefined {
  const lowered = text.toLowerCase();
  for (const code of KNOWN_UNAVAILABLE_REASONS) {
    if (lowered.includes(code)) {
      return code;
    }
  }
  return undefined;
}

function parseTranscriptEnvelope(
  outcome: OrcaCommandResult,
): { ok: true; result: Record<string, unknown> } | { ok: false; reason?: string; warning: string } {
  if (!outcome.ok) {
    const detail = outcome.error?.trim() || outcome.stderr.trim() || "command failed";
    const reason = extractKnownReason(detail) ?? extractKnownReason(outcome.stderr);
    return {
      ok: false,
      ...(reason !== undefined ? { reason } : {}),
      warning: `Orca transcript unavailable: ${detail}`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(outcome.stdout);
  } catch {
    return { ok: false, warning: "Orca transcript returned invalid JSON." };
  }

  if (!isRecord(parsed)) {
    return { ok: false, warning: "Orca transcript returned unexpected JSON envelope." };
  }

  if (parsed.ok !== true) {
    const errorObj = isRecord(parsed.error) ? parsed.error : null;
    const errorCode =
      errorObj !== null ? (nonEmptyString(errorObj.code) ?? nonEmptyString(errorObj.reason)) : null;
    const detail =
      nonEmptyString(parsed.error) ??
      (errorObj !== null ? (nonEmptyString(errorObj.message) ?? errorCode) : null) ??
      (parsed.ok === false ? "reported ok: false" : "missing ok: true");
    const reason =
      nonEmptyString(parsed.reason) ??
      nonEmptyString(parsed.code) ??
      errorCode ??
      extractKnownReason(detail);
    return {
      ok: false,
      ...(reason !== null && reason !== undefined ? { reason } : {}),
      warning: `Orca transcript unavailable: ${detail}`,
    };
  }

  if (!isRecord(parsed.result)) {
    return { ok: false, warning: "Orca transcript returned missing result object." };
  }

  const unavailableReason = nonEmptyString(parsed.result.unavailableReason);
  if (parsed.result.available === false || unavailableReason !== null) {
    const reason = nonEmptyString(parsed.result.reason) ?? unavailableReason ?? undefined;
    return {
      ok: false,
      ...(reason !== undefined ? { reason } : {}),
      warning: `Orca transcript unavailable: ${reason ?? "unavailable"}`,
    };
  }

  return { ok: true, result: parsed.result };
}

function contentToText(value: unknown): string | null {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    const parts: string[] = [];
    for (const part of value) {
      if (typeof part === "string") {
        parts.push(part);
      } else if (isRecord(part)) {
        if (typeof part.text === "string") {
          parts.push(part.text);
        } else if (typeof part.output === "string") {
          parts.push(part.output);
        } else {
          const nested = contentToText(part.content);
          parts.push(nested ?? JSON.stringify(part));
        }
      } else if (part !== null && part !== undefined) {
        parts.push(String(part));
      }
    }
    return parts.join("\n");
  }
  if (isRecord(value)) {
    if (typeof value.text === "string") {
      return value.text;
    }
    if (typeof value.content === "string") {
      return value.content;
    }
    return JSON.stringify(value);
  }
  return null;
}

function extractTranscriptText(item: Record<string, unknown>, raw: string): string {
  for (const field of [
    item.blocks,
    item.text,
    item.content,
    item.message,
    item.body,
    item.summary,
  ]) {
    const extracted = contentToText(field);
    if (extracted !== null && extracted.trim().length > 0) {
      return extracted;
    }
  }
  return raw;
}

function selectRawTranscriptItems(container: Record<string, unknown>): unknown[] | null {
  if (Array.isArray(container.rows)) {
    return container.rows;
  }
  if (Array.isArray(container.messages)) {
    return container.messages;
  }
  if (Array.isArray(container.entries)) {
    return container.entries;
  }
  if (Array.isArray(container.items)) {
    return container.items;
  }
  return null;
}

function extractTranscriptEntries(result: Record<string, unknown>): OrcaTranscriptEntry[] {
  const topLevel = selectRawTranscriptItems(result);
  const rawItems =
    topLevel ??
    (isRecord(result.transcript) ? (selectRawTranscriptItems(result.transcript) ?? []) : []);

  const entries: OrcaTranscriptEntry[] = [];
  for (const item of rawItems) {
    if (typeof item === "string") {
      entries.push({ untrusted: true, role: null, kind: null, text: item, raw: item });
      continue;
    }
    if (!isRecord(item)) {
      continue;
    }
    const raw = JSON.stringify(item);
    entries.push({
      untrusted: true,
      role: nonEmptyString(item.role) ?? nonEmptyString(item.sender) ?? nonEmptyString(item.author),
      kind: nonEmptyString(item.kind) ?? nonEmptyString(item.type) ?? nonEmptyString(item.event),
      text: extractTranscriptText(item, raw),
      raw,
    });
  }
  return entries;
}

function extractTranscriptNextCursor(result: Record<string, unknown>): string | null {
  return (
    nonEmptyString(result.nextCursor) ??
    (isRecord(result.transcript) ? nonEmptyString(result.transcript.nextCursor) : null)
  );
}

function decodeOrcaCursorPosition(cursor: string | null): number | null {
  if (cursor === null || !cursor.startsWith("owr1_")) {
    return null;
  }
  try {
    const decoded = JSON.parse(Buffer.from(cursor.slice(5), "base64url").toString("utf8"));
    if (isRecord(decoded) && typeof decoded.p === "number" && Number.isInteger(decoded.p)) {
      return decoded.p;
    }
  } catch {
    return null;
  }
  return null;
}

/** Orca's own notice that a page left out messages or cut their text, if it gave one. */
function incompletePageWarning(result: Record<string, unknown>): string | null {
  const warnings = Array.isArray(result.warnings) ? result.warnings : [];
  const notices = warnings.filter(
    (item): item is string => typeof item === "string" && /\b(?:omitted|clipped)\b/i.test(item),
  );
  return notices.length > 0 ? `Orca transcript is incomplete: ${notices.join(" ")}` : null;
}

function detectTailWindowTruncation(
  transcriptObj: Record<string, unknown>,
  pageEntries: readonly OrcaTranscriptEntry[],
  limit: number,
  nextCursor: string | null,
): string | null {
  const returnedCount =
    typeof transcriptObj.returnedMessageCount === "number" &&
    Number.isFinite(transcriptObj.returnedMessageCount)
      ? transcriptObj.returnedMessageCount
      : pageEntries.length;

  const cursorTotal = decodeOrcaCursorPosition(nextCursor);
  if (cursorTotal !== null && returnedCount > 0 && cursorTotal > returnedCount) {
    return `Orca transcript returned only the last ${returnedCount} of ${cursorTotal} messages; earlier messages were truncated.`;
  }

  if (returnedCount >= limit) {
    return `Orca transcript hit limit=${limit}; earlier messages may have been truncated.`;
  }

  const firstRole = pageEntries[0]?.role?.trim().toLowerCase() ?? null;
  if (
    transcriptObj.limited === true &&
    pageEntries.length > 0 &&
    firstRole !== null &&
    !USER_PROMPT_ROLES.has(firstRole)
  ) {
    return `Orca transcript tail window omitted the opening prompt (${returnedCount} messages returned); earlier messages were truncated.`;
  }

  return null;
}

function normalizeLocalJsonlRole(obj: Record<string, unknown>): string | null {
  const type = nonEmptyString(obj.type);
  const source = nonEmptyString(obj.source);
  if (type === "USER_INPUT" || source === "USER_EXPLICIT") {
    return "user";
  }
  if (type === "PLANNER_RESPONSE" || source === "MODEL" || Array.isArray(obj.tool_calls)) {
    return "assistant";
  }
  if (type === "user" || type === "queue-operation") {
    return "user";
  }
  if (type === "assistant") {
    return "assistant";
  }
  // Hook output and skill listings the harness adds; the worker did not write or read them.
  if (type === "attachment") {
    return "system";
  }
  if (isRecord(obj.message)) {
    const msgRole = nonEmptyString(obj.message.role);
    if (msgRole !== null) {
      return msgRole;
    }
  }
  return nonEmptyString(obj.role);
}

function extractLocalJsonlText(obj: Record<string, unknown>, raw: string): string {
  const parts: string[] = [];
  if (Array.isArray(obj.tool_calls) && obj.tool_calls.length > 0) {
    parts.push(JSON.stringify(obj.tool_calls));
  }
  if (isRecord(obj.message)) {
    const msgText = contentToText(obj.message.content ?? obj.message.blocks ?? obj.message.text);
    if (msgText !== null && msgText.trim().length > 0) {
      parts.push(msgText);
    }
  }
  if (parts.length > 0) {
    const body = contentToText(obj.content ?? obj.text);
    if (body !== null && body.trim().length > 0) {
      parts.push(body);
    }
    return parts.join("\n");
  }
  return extractTranscriptText(obj, raw);
}

/**
 * True when this line is a prompt that dispatched `dispatchId` to the session. Orca's worker
 * preamble carries `--dispatch-id <id>`; other sessions only mention the id or quote it in tool
 * results.
 */
function isDispatchPrompt(obj: Record<string, unknown>, dispatchId: string): boolean {
  if (normalizeLocalJsonlRole(obj) !== "user") {
    return false;
  }
  const id = dispatchId.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const owner = new RegExp(`--dispatch-id\\s+${id}(?![\\w-])`);
  const content = isRecord(obj.message) ? obj.message.content : obj.content;
  const blocks = Array.isArray(content) ? content : [content];
  return blocks.some((block) => {
    const text = isRecord(block) && block.type === "text" ? block.text : block;
    return typeof text === "string" && owner.test(text);
  });
}

/**
 * Read a local session JSONL transcript file discovered via `orca search`, verifying symlink
 * safety, size bounds, and ownership of `dispatchId`.
 */
export function readLocalSessionTranscript(
  sourcePath: string,
  dispatchId: string,
): { available: boolean; entries: OrcaTranscriptEntry[]; warning?: string } {
  const trimmedPath = sourcePath.trim();
  const trimmedId = dispatchId.trim();
  if (trimmedPath.length === 0 || trimmedId.length === 0) {
    return {
      available: false,
      entries: [],
      warning: "Invalid local transcript path or dispatchId.",
    };
  }

  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(trimmedPath);
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { available: false, entries: [], warning: `Local transcript unreadable: ${message}` };
  }
  if (stat.isSymbolicLink() || !stat.isFile()) {
    return {
      available: false,
      entries: [],
      warning: `Refusing non-regular or symlinked local transcript "${trimmedPath}".`,
    };
  }
  if (stat.size > MAX_LOCAL_TRANSCRIPT_BYTES) {
    return {
      available: false,
      entries: [],
      warning: `Local transcript "${trimmedPath}" exceeds ${MAX_LOCAL_TRANSCRIPT_BYTES} byte safety cap.`,
    };
  }

  let rawText: string;
  try {
    rawText = readFileSync(trimmedPath, "utf8");
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { available: false, entries: [], warning: `Local transcript read failed: ${message}` };
  }

  const entries: OrcaTranscriptEntry[] = [];
  let owned = false;
  for (const rawLine of rawText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isRecord(parsed)) {
      continue;
    }
    owned ||= isDispatchPrompt(parsed, trimmedId);
    entries.push({
      untrusted: true,
      role: normalizeLocalJsonlRole(parsed),
      kind: nonEmptyString(parsed.type) ?? nonEmptyString(parsed.kind),
      text: extractLocalJsonlText(parsed, line),
      raw: line,
    });
  }

  if (!owned) {
    return {
      available: false,
      entries: [],
      warning: `Local transcript "${trimmedPath}" did not match dispatchId "${trimmedId}".`,
    };
  }
  return { available: true, entries };
}

/** Query a worker's read-only transcript pages (`orca orchestration worker-read`). */
export function readOrcaWorkerTranscript(
  dispatchId: string,
  options?: {
    source?: "transcript" | "auto";
    limit?: number;
    maxPages?: number;
    runner?: OrcaRunner;
    timeoutMs?: number;
  },
): OrcaWorkerTranscriptResult {
  const source = options?.source ?? "transcript";
  const trimmedId = dispatchId.trim();
  if (trimmedId.length === 0) {
    return {
      available: false,
      dispatchId,
      source,
      reason: "invalid_dispatch_id",
      entries: [],
      truncated: false,
      warning: "Orca transcript dispatchId must be non-empty.",
    };
  }

  const limit = positiveInt(options?.limit, DEFAULT_TRANSCRIPT_LIMIT);
  const maxPages = positiveInt(options?.maxPages, DEFAULT_TRANSCRIPT_MAX_PAGES);
  const timeoutMs = options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const runner = options?.runner ?? defaultOrcaRunner;

  const entries: OrcaTranscriptEntry[] = [];
  const seenCursors = new Set<string>();
  let cursor: string | null = null;
  let truncationWarning: string | null = null;

  for (let page = 0; page < maxPages; page += 1) {
    const args = [
      "orchestration",
      "worker-read",
      "--dispatch",
      trimmedId,
      "--source",
      source,
      "--limit",
      String(limit),
      "--json",
      ...(cursor !== null ? ["--cursor", cursor] : []),
    ];

    const outcome = runner(args, { timeoutMs });
    const envelope = parseTranscriptEnvelope(outcome);
    if (!envelope.ok) {
      return {
        available: false,
        dispatchId: trimmedId,
        source,
        ...(envelope.reason !== undefined ? { reason: envelope.reason } : {}),
        entries: [],
        truncated: false,
        warning: envelope.warning,
      };
    }

    const pageEntries = extractTranscriptEntries(envelope.result);
    entries.push(...pageEntries);

    const nextCursor = extractTranscriptNextCursor(envelope.result);
    const transcriptObj = isRecord(envelope.result.transcript) ? envelope.result.transcript : null;
    if (page === 0 && transcriptObj !== null) {
      truncationWarning = detectTailWindowTruncation(transcriptObj, pageEntries, limit, nextCursor);
    }
    truncationWarning ??= incompletePageWarning(envelope.result);

    if (nextCursor === null || (page > 0 && pageEntries.length === 0)) {
      return {
        available: true,
        dispatchId: trimmedId,
        source,
        entries,
        truncated: truncationWarning !== null,
        ...(truncationWarning !== null ? { warning: truncationWarning } : {}),
      };
    }
    if (seenCursors.has(nextCursor)) {
      return {
        available: true,
        dispatchId: trimmedId,
        source,
        entries,
        truncated: true,
        warning: `Orca transcript pagination stopped due to repeated cursor: ${nextCursor}`,
      };
    }
    if (page + 1 >= maxPages) {
      return {
        available: true,
        dispatchId: trimmedId,
        source,
        entries,
        truncated: true,
        warning: `Orca transcript truncated at maxPages=${maxPages}.`,
      };
    }
    seenCursors.add(nextCursor);
    cursor = nextCursor;
  }

  return {
    available: true,
    dispatchId: trimmedId,
    source,
    entries,
    truncated: true,
    warning: `Orca transcript truncated at maxPages=${maxPages}.`,
  };
}

/** Query Orca's read-only search index status (`orca search --index-status --json`). */
export function getOrcaSearchStatus(options?: {
  runner?: OrcaRunner;
  timeoutMs?: number;
}): OrcaSearchStatusResult {
  const runner = options?.runner ?? defaultOrcaRunner;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const outcome = runner(["search", "--index-status", "--json"], { timeoutMs });
  const envelope = parseOrcaEnvelope(outcome, "search status");
  if (!envelope.ok) {
    return {
      available: false,
      enabled: false,
      phase: null,
      filesIndexed: null,
      sessionsByAgent: {},
      warning: envelope.warning,
    };
  }

  const sessionsByAgent: Record<string, number> = {};
  if (isRecord(envelope.result.sessionsByAgent)) {
    for (const [agent, count] of Object.entries(envelope.result.sessionsByAgent)) {
      if (typeof count === "number" && Number.isFinite(count)) {
        sessionsByAgent[agent] = count;
      }
    }
  }

  return {
    available: true,
    enabled: envelope.result.enabled === true,
    phase: nonEmptyString(envelope.result.phase),
    filesIndexed:
      typeof envelope.result.filesIndexed === "number" &&
      Number.isFinite(envelope.result.filesIndexed)
        ? envelope.result.filesIndexed
        : null,
    sessionsByAgent,
  };
}

/** Search Orca session history read-only (`orca search <query> --json`). */
export function searchOrcaSessions(
  query: string,
  options?: {
    path?: string;
    since?: string;
    agent?: string;
    limit?: number;
    sort?: "newest" | "relevance";
    runner?: OrcaRunner;
    timeoutMs?: number;
  },
): OrcaSearchResult {
  const trimmedQuery = query.trim();
  if (trimmedQuery.length === 0) {
    return {
      available: false,
      hits: [],
      truncated: false,
      warning: "Orca search query must be non-empty.",
    };
  }

  const limit = positiveInt(options?.limit, DEFAULT_SEARCH_LIMIT);
  const sort = options?.sort ?? "newest";
  const timeoutMs = options?.timeoutMs ?? DEFAULT_QUERY_TIMEOUT_MS;
  const runner = options?.runner ?? defaultOrcaRunner;

  const pathFilter = nonEmptyString(options?.path);
  const sinceFilter = nonEmptyString(options?.since);
  const agentFilter = nonEmptyString(options?.agent);
  const args = [
    "search",
    trimmedQuery,
    ...(pathFilter !== null ? ["--path", pathFilter] : []),
    ...(sinceFilter !== null ? ["--since", sinceFilter] : []),
    ...(agentFilter !== null ? ["--agent", agentFilter] : []),
    "--limit",
    String(limit),
    "--sort",
    sort,
    "--json",
  ];

  const outcome = runner(args, { timeoutMs });
  const envelope = parseOrcaEnvelope(outcome, "search");
  if (!envelope.ok) {
    return {
      available: false,
      hits: [],
      truncated: false,
      warning: envelope.warning,
    };
  }

  const rawHits = Array.isArray(envelope.result.hits) ? envelope.result.hits : [];
  const hits: OrcaSearchHit[] = [];
  for (const entry of rawHits) {
    if (!isRecord(entry)) {
      continue;
    }
    const sessionId = nonEmptyString(entry.sessionId);
    if (sessionId === null) {
      continue;
    }
    const evidence = isRecord(entry.evidence) ? entry.evidence : null;
    const source = isRecord(entry.source) ? entry.source : null;
    hits.push({
      untrusted: true,
      agent: nonEmptyString(entry.agent) ?? "",
      sessionId,
      title: nonEmptyString(entry.title),
      cwd: nonEmptyString(entry.cwd),
      branch: nonEmptyString(entry.branch),
      updatedAt: nonEmptyString(entry.updatedAt),
      messageCount:
        typeof entry.messageCount === "number" && Number.isFinite(entry.messageCount)
          ? entry.messageCount
          : null,
      snippet:
        (evidence !== null ? nonEmptyString(evidence.snippet) : null) ??
        nonEmptyString(entry.snippet),
      sourcePath:
        (source !== null ? nonEmptyString(source.filePath) : null) ??
        nonEmptyString(entry.sourcePath),
    });
  }

  const truncated =
    (isRecord(envelope.result.truncated) && envelope.result.truncated.candidates === true) ||
    (isRecord(envelope.result.page) && envelope.result.page.hasMore === true);

  return {
    available: true,
    hits,
    truncated,
  };
}
