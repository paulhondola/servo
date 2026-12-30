import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, relative } from "node:path";

import { requireCondition } from "../adapters/git.ts";
import { stateHome } from "./config.ts";

export interface WatchEntry {
  id: string;
  lesson: string;
  repo?: string;
  area?: string;
  count: number;
  addedAt: string;
  updatedAt?: string;
}

export interface WatchReadResult {
  entries: WatchEntry[];
  warnings: string[];
}

export interface WatchMutationResult {
  entry: WatchEntry;
  created: boolean;
  graduationEligible: boolean;
}

interface WatchPaths {
  baseState: string;
  lessonsDir: string;
  watchPath: string;
  exists: boolean;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && err.code === code);
}

function isStrictlyInside(candidateReal: string, baseReal: string): boolean {
  const rel = relative(baseReal, candidateReal);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

function normalizeLesson(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function normalizeOptionalToken(raw: string | undefined): string | undefined {
  if (raw === undefined) {
    return undefined;
  }
  const trimmed = raw.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function requirePositiveInteger(value: number, label: string): number {
  requireCondition(
    typeof value === "number" && Number.isInteger(value) && value >= 1,
    `${label} must be a positive integer.`,
  );
  return value;
}

function normalizeAreaTokens(area?: string, areas?: readonly string[]): string[] {
  const seen = new Set<string>();
  const tokens: string[] = [];
  const rawList = [...(area !== undefined ? [area] : []), ...(areas ?? [])];
  for (const raw of rawList) {
    const token = raw.trim().toLowerCase();
    if (token.length === 0 || seen.has(token)) {
      continue;
    }
    seen.add(token);
    tokens.push(token);
  }
  return tokens;
}

function matchesAnyToken(haystacks: readonly string[], tokens: readonly string[]): boolean {
  if (tokens.length === 0) {
    return true;
  }
  const lowered = haystacks.map((text) => text.toLowerCase());
  return tokens.some((token) => lowered.some((text) => text.includes(token)));
}

function computeWatchId(lesson: string, repo?: string, area?: string): string {
  const key = JSON.stringify([
    normalizeLesson(lesson).toLowerCase(),
    (repo ?? "").toLowerCase(),
    (area ?? "").toLowerCase(),
  ]);
  const digest = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 8);
  return `w-${digest}`;
}

function lstatSafe(path: string): Stats | null | "error" {
  try {
    return lstatSync(path);
  } catch (err: unknown) {
    return isErrnoCode(err, "ENOENT") ? null : "error";
  }
}

function validateWatchPathsForRead(warnings: string[]): WatchPaths | null {
  const baseState = stateHome();
  const baseStat = lstatSafe(baseState);
  if (baseStat === null) {
    return null;
  }
  if (baseStat === "error") {
    warnings.push("Skipping SERVO_STATE_HOME: could not inspect path.");
    return null;
  }
  if (baseStat.isSymbolicLink()) {
    warnings.push("Skipping symlinked global state directory: SERVO_STATE_HOME.");
    return null;
  }
  if (!baseStat.isDirectory()) {
    warnings.push("Skipping global watch lessons: SERVO_STATE_HOME is not a regular directory.");
    return null;
  }

  let baseReal: string;
  try {
    baseReal = realpathSync(baseState);
  } catch {
    warnings.push("Skipping global watch lessons: could not resolve SERVO_STATE_HOME.");
    return null;
  }

  const lessonsDir = join(baseState, "lessons");
  const lessonsStat = lstatSafe(lessonsDir);
  if (lessonsStat === null) {
    return null;
  }
  if (lessonsStat === "error") {
    warnings.push("Skipping lessons: could not inspect path.");
    return null;
  }
  if (lessonsStat.isSymbolicLink()) {
    warnings.push("Skipping symlinked global lessons directory: lessons.");
    return null;
  }
  if (!lessonsStat.isDirectory()) {
    warnings.push("Skipping global lessons directory: lessons is not a regular directory.");
    return null;
  }

  let lessonsReal: string;
  try {
    lessonsReal = realpathSync(lessonsDir);
  } catch {
    warnings.push("Skipping global lessons directory: could not resolve real path.");
    return null;
  }
  if (!isStrictlyInside(lessonsReal, baseReal)) {
    warnings.push("Skipping global lessons directory outside SERVO_STATE_HOME: lessons.");
    return null;
  }

  const watchPath = join(lessonsDir, "watch.jsonl");
  const watchStat = lstatSafe(watchPath);
  if (watchStat === null) {
    return null;
  }
  if (watchStat === "error") {
    warnings.push("Skipping lessons/watch.jsonl: could not inspect path.");
    return null;
  }
  if (watchStat.isSymbolicLink()) {
    warnings.push("Skipping symlinked global watch file: lessons/watch.jsonl.");
    return null;
  }
  if (!watchStat.isFile()) {
    warnings.push("Skipping global watch file: lessons/watch.jsonl is not a regular file.");
    return null;
  }

  let watchReal: string;
  try {
    watchReal = realpathSync(watchPath);
  } catch {
    warnings.push("Skipping global watch file: could not resolve lessons/watch.jsonl.");
    return null;
  }
  if (!isStrictlyInside(watchReal, lessonsReal)) {
    warnings.push("Skipping global watch file outside lessons directory: lessons/watch.jsonl.");
    return null;
  }

  return { baseState, lessonsDir, watchPath, exists: true };
}

function ensureWatchPathsForWrite(options?: { requireExisting?: boolean }): WatchPaths {
  const requireExisting = options?.requireExisting === true;
  const baseState = stateHome();
  const baseStat = lstatSafe(baseState);
  requireCondition(baseStat !== "error", "Refusing watch write: could not inspect state home.");
  if (baseStat !== null) {
    requireCondition(
      !baseStat.isSymbolicLink(),
      "Refusing watch write: SERVO_STATE_HOME must not be a symlink.",
    );
    requireCondition(
      baseStat.isDirectory(),
      "Refusing watch write: SERVO_STATE_HOME is not a regular directory.",
    );
  } else if (!requireExisting) {
    mkdirSync(baseState, { recursive: true, mode: 0o700 });
  } else {
    return {
      baseState,
      lessonsDir: join(baseState, "lessons"),
      watchPath: join(baseState, "lessons", "watch.jsonl"),
      exists: false,
    };
  }
  const baseReal = realpathSync(baseState);

  const lessonsDir = join(baseState, "lessons");
  const lessonsStat = lstatSafe(lessonsDir);
  requireCondition(
    lessonsStat !== "error",
    "Refusing watch write: could not inspect lessons directory.",
  );
  if (lessonsStat !== null) {
    requireCondition(
      !lessonsStat.isSymbolicLink(),
      "Refusing watch write: lessons directory must not be a symlink.",
    );
    requireCondition(
      lessonsStat.isDirectory(),
      "Refusing watch write: lessons path is not a regular directory.",
    );
  } else if (!requireExisting) {
    mkdirSync(lessonsDir, { recursive: true, mode: 0o700 });
  } else {
    return {
      baseState,
      lessonsDir,
      watchPath: join(lessonsDir, "watch.jsonl"),
      exists: false,
    };
  }
  if (!requireExisting) {
    chmodSync(lessonsDir, 0o700);
  }
  const lessonsReal = realpathSync(lessonsDir);
  requireCondition(
    isStrictlyInside(lessonsReal, baseReal),
    "Refusing watch write: lessons directory escapes SERVO_STATE_HOME.",
  );

  const watchPath = join(lessonsDir, "watch.jsonl");
  const watchStat = lstatSafe(watchPath);
  requireCondition(watchStat !== "error", "Refusing watch write: could not inspect watch.jsonl.");
  if (watchStat !== null) {
    requireCondition(
      !watchStat.isSymbolicLink(),
      "Refusing watch write: lessons/watch.jsonl must not be a symlink.",
    );
    requireCondition(
      watchStat.isFile(),
      "Refusing watch write: lessons/watch.jsonl is not a regular file.",
    );
    const watchReal = realpathSync(watchPath);
    requireCondition(
      isStrictlyInside(watchReal, lessonsReal),
      "Refusing watch write: lessons/watch.jsonl escapes lessons directory.",
    );
  }

  return { baseState, lessonsDir, watchPath, exists: watchStat !== null };
}

function parseWatchContent(content: string, warnings: string[]): WatchEntry[] {
  const entries: WatchEntry[] = [];
  const lines = content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      warnings.push(`Skipping malformed JSON line in watch.jsonl:${i + 1}.`);
      continue;
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      warnings.push(`Skipping invalid entry in watch.jsonl:${i + 1}: expected JSON object.`);
      continue;
    }
    const obj = parsed as Record<string, unknown>;
    if (typeof obj.lesson !== "string" || normalizeLesson(obj.lesson).length === 0) {
      warnings.push(
        `Skipping invalid entry in watch.jsonl:${i + 1}: missing non-empty "lesson" string.`,
      );
      continue;
    }

    const lesson = normalizeLesson(obj.lesson);
    const repo = typeof obj.repo === "string" ? normalizeOptionalToken(obj.repo) : undefined;
    const area = typeof obj.area === "string" ? normalizeOptionalToken(obj.area) : undefined;
    const id =
      typeof obj.id === "string" && obj.id.trim().length > 0
        ? obj.id.trim()
        : computeWatchId(lesson, repo, area);
    const count =
      typeof obj.count === "number" && Number.isInteger(obj.count) && obj.count >= 1
        ? obj.count
        : 1;
    const addedAt =
      typeof obj.addedAt === "string" && obj.addedAt.trim().length > 0 ? obj.addedAt.trim() : "";
    const updatedAt =
      typeof obj.updatedAt === "string" && obj.updatedAt.trim().length > 0
        ? obj.updatedAt.trim()
        : undefined;

    const entry: WatchEntry = { id, lesson, count, addedAt };
    if (repo !== undefined) {
      entry.repo = repo;
    }
    if (area !== undefined) {
      entry.area = area;
    }
    if (updatedAt !== undefined) {
      entry.updatedAt = updatedAt;
    }
    entries.push(entry);
  }
  return entries;
}

function writeWatchAtomic(paths: WatchPaths, entries: readonly WatchEntry[]): void {
  const payload =
    entries.length > 0 ? `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n` : "";
  const tempPath = join(paths.lessonsDir, `.watch.jsonl.${process.pid}.${randomUUID()}.tmp`);
  try {
    writeFileSync(tempPath, payload, { encoding: "utf8", mode: 0o600, flush: true });
    chmodSync(tempPath, 0o600);
    renameSync(tempPath, paths.watchPath);
  } catch (err: unknown) {
    rmSync(tempPath, { force: true });
    throw err;
  }
}

function loadEntriesForWrite(paths: WatchPaths): WatchEntry[] {
  if (!paths.exists) {
    return [];
  }
  const content = readFileSync(paths.watchPath, "utf8");
  const warnings: string[] = [];
  const entries = parseWatchContent(content, warnings);
  requireCondition(
    warnings.length === 0,
    `Refusing watch write because watch.jsonl has malformed entries: ${warnings[0]}`,
  );
  return entries;
}

/** Return the path to the global `watch.jsonl` ledger under `stateHome()`. */
export function watchFilePath(): string {
  return join(stateHome(), "lessons", "watch.jsonl");
}

/** Read and filter global watch entries without creating files or directories. */
export function readWatchEntries(options?: {
  repo?: string;
  area?: string;
  areas?: readonly string[];
  readyOnly?: boolean;
}): WatchReadResult {
  const warnings: string[] = [];
  const paths = validateWatchPathsForRead(warnings);
  if (paths === null) {
    return { entries: [], warnings };
  }

  let content: string;
  try {
    content = readFileSync(paths.watchPath, "utf8");
  } catch {
    warnings.push("Skipping global watch file: could not read lessons/watch.jsonl.");
    return { entries: [], warnings };
  }

  const repoFilter = normalizeOptionalToken(options?.repo)?.toLowerCase();
  const areaTokens = normalizeAreaTokens(options?.area, options?.areas);
  const readyOnly = options?.readyOnly === true;

  const entries = parseWatchContent(content, warnings).filter((entry) => {
    if (repoFilter !== undefined && entry.repo !== undefined) {
      if (entry.repo.toLowerCase() !== repoFilter) {
        return false;
      }
    }
    if (!matchesAnyToken([entry.area ?? "", entry.lesson], areaTokens)) {
      return false;
    }
    if (readyOnly && entry.count < 2) {
      return false;
    }
    return true;
  });

  return { entries, warnings };
}

/** List global watch entries matching optional `repo`, `area`, and `readyOnly` filters. */
export function listWatch(options?: {
  repo?: string;
  area?: string;
  readyOnly?: boolean;
}): WatchReadResult {
  return readWatchEntries(options);
}

/** Add a lesson to `watch.jsonl`, or increment `count` when normalized `(lesson, repo, area)` already exists. */
export function addWatch(
  lesson: string,
  options?: { repo?: string; area?: string; count?: number; now?: Date },
): WatchMutationResult {
  requireCondition(typeof lesson === "string", "Watch lesson must be a non-empty string.");
  const normalizedLesson = normalizeLesson(lesson);
  requireCondition(normalizedLesson.length > 0, "Watch lesson must be a non-empty string.");
  const count = requirePositiveInteger(options?.count ?? 1, "Watch count");
  const repo = normalizeOptionalToken(options?.repo);
  const area = normalizeOptionalToken(options?.area);
  const nowIso = (options?.now ?? new Date()).toISOString();
  const id = computeWatchId(normalizedLesson, repo, area);

  const paths = ensureWatchPathsForWrite();
  const entries = loadEntriesForWrite(paths);
  const existing = entries.find((entry) => entry.id === id);

  if (existing !== undefined) {
    existing.count += count;
    existing.updatedAt = nowIso;
    writeWatchAtomic(paths, entries);
    return {
      entry: existing,
      created: false,
      graduationEligible: existing.count >= 2,
    };
  }

  const entry: WatchEntry = {
    id,
    lesson: normalizedLesson,
    count,
    addedAt: nowIso,
  };
  if (repo !== undefined) {
    entry.repo = repo;
  }
  if (area !== undefined) {
    entry.area = area;
  }
  entries.push(entry);
  writeWatchAtomic(paths, entries);
  return {
    entry,
    created: true,
    graduationEligible: entry.count >= 2,
  };
}

/** Increment the occurrence count for an existing watch entry by `id`. */
export function bumpWatch(
  id: string,
  options?: { by?: number; now?: Date },
): { entry: WatchEntry; graduationEligible: boolean } {
  const trimmedId = typeof id === "string" ? id.trim() : "";
  requireCondition(trimmedId.length > 0, "Watch entry id must be a non-empty string.");
  const by = requirePositiveInteger(options?.by ?? 1, "Watch bump amount");
  const nowIso = (options?.now ?? new Date()).toISOString();

  const paths = ensureWatchPathsForWrite({ requireExisting: true });
  requireCondition(paths.exists, `Watch entry "${trimmedId}" not found.`);
  const entries = loadEntriesForWrite(paths);
  const existing = entries.find((entry) => entry.id === trimmedId);
  requireCondition(existing !== undefined, `Watch entry "${trimmedId}" not found.`);

  existing.count += by;
  existing.updatedAt = nowIso;
  writeWatchAtomic(paths, entries);
  return {
    entry: existing,
    graduationEligible: existing.count >= 2,
  };
}

/** Remove an existing watch entry by `id` atomically. */
export function removeWatch(id: string): { removed: WatchEntry } {
  const trimmedId = typeof id === "string" ? id.trim() : "";
  requireCondition(trimmedId.length > 0, "Watch entry id must be a non-empty string.");

  const paths = ensureWatchPathsForWrite({ requireExisting: true });
  requireCondition(paths.exists, `Watch entry "${trimmedId}" not found.`);
  const entries = loadEntriesForWrite(paths);
  const index = entries.findIndex((entry) => entry.id === trimmedId);
  requireCondition(index >= 0, `Watch entry "${trimmedId}" not found.`);

  const [removed] = entries.splice(index, 1);
  writeWatchAtomic(paths, entries);
  return { removed: removed! };
}
