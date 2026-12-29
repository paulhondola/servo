import { lstatSync, readdirSync, readFileSync, realpathSync, type Stats } from "node:fs";
import { isAbsolute, join, posix, relative, resolve } from "node:path";

import { gh } from "../adapters/git.ts";
import { loadBaseConfig, loadConfig, stateHome, type ServoConfig } from "./config.ts";
import { load } from "./run.ts";

const ISSUE_EXCERPT_LIMIT = 240;
const ISSUE_LIST_LIMIT = 30;
const MAX_RETRO_FILES = 10;
const WATCH_HEADING_PATTERN = /^(?:watch|check next time)\b/i;
const HEADING_PATTERN = /^ {0,3}(#{1,6})\s+(.*?)\s*$/;
const BULLET_PATTERN = /^\s*[-*]\s+(.*\S)\s*$/;
const FENCE_OPEN_PATTERN = /^ {0,3}(`{3,}|~{3,})/;

export interface ContextOptions {
  areas?: readonly string[];
  noGithub?: boolean;
}

export interface ContextIssue {
  untrusted: true;
  number: number;
  title: string;
  url: string;
  labels: string[];
  excerpt: string;
}

export interface GlobalWatchEntry {
  lesson: string;
  repo?: string;
  area?: string;
  count?: number;
  addedAt?: string;
}

export interface RepoWatchSection {
  file: string;
  heading: string;
  items: string[];
}

export interface ContextResult {
  repo: string;
  defaultBranch: string;
  rules: string[];
  issues: ContextIssue[];
  globalWatch: GlobalWatchEntry[];
  repoWatch: RepoWatchSection[];
  warnings: string[];
}

interface RawGhIssue {
  number?: unknown;
  title?: unknown;
  url?: unknown;
  labels?: unknown;
  body?: unknown;
}

function compareAsc(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function compareDesc(a: string, b: string): number {
  return a < b ? 1 : a > b ? -1 : 0;
}

function isErrnoCode(err: unknown, code: string): boolean {
  return Boolean(err && typeof err === "object" && "code" in err && err.code === code);
}

function lstatOrNull(path: string, label: string, warnings: string[]): Stats | null {
  try {
    return lstatSync(path);
  } catch (err: unknown) {
    if (isErrnoCode(err, "ENOENT")) {
      return null;
    }
    warnings.push(`Skipping ${label}: could not inspect path.`);
    return null;
  }
}

function isStrictlyInside(candidateReal: string, baseReal: string): boolean {
  const rel = relative(baseReal, candidateReal);
  return rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel);
}

/** Split a repo-relative POSIX path into safe segments, rejecting absolute, backslash, or `..` segments before normalization. */
export function splitSafeRelativeSegments(rawPath: string): string[] | null {
  const trimmed = rawPath.trim();
  if (trimmed.length === 0 || trimmed.includes("\0") || trimmed.includes("\\")) {
    return null;
  }
  if (isAbsolute(trimmed) || trimmed.startsWith("/")) {
    return null;
  }
  const rawSegments = trimmed.replace(/\/+$/, "").split("/");
  if (rawSegments.length === 0 || rawSegments.some((seg) => seg === "..")) {
    return null;
  }
  const normalized = posix.normalize(trimmed).replace(/\/+$/, "");
  if (normalized.length === 0 || normalized === ".") {
    return null;
  }
  const segments = normalized.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  return segments;
}

function resolveContainedPath(
  root: string,
  rootReal: string,
  segments: readonly string[],
  warnings: string[],
): { absPath: string; relPosix: string; stat: Stats } | null {
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    current = join(current, segment);
    const label = segments.slice(0, i + 1).join("/");
    const stat = lstatOrNull(current, label, warnings);
    if (stat === null) {
      return null;
    }
    if (stat.isSymbolicLink()) {
      warnings.push(`Skipping symlinked path: ${label}.`);
      return null;
    }
    let currentReal: string;
    try {
      currentReal = realpathSync(current);
    } catch {
      warnings.push(`Skipping ${label}: could not resolve real path.`);
      return null;
    }
    if (!isStrictlyInside(currentReal, rootReal)) {
      warnings.push(`Skipping path outside repository root: ${label}.`);
      return null;
    }
    const isLeaf = i === segments.length - 1;
    if (!isLeaf && !stat.isDirectory()) {
      return null;
    }
    if (isLeaf) {
      return { absPath: current, relPosix: segments.join("/"), stat };
    }
  }
  return null;
}

function walkRegularFiles(
  absDir: string,
  relPrefix: string,
  rootReal: string,
  out: Set<string>,
  warnings: string[],
): void {
  let entries: string[];
  try {
    entries = readdirSync(absDir).sort(compareAsc);
  } catch {
    warnings.push(`Skipping directory ${relPrefix}: could not read entries.`);
    return;
  }
  for (const entry of entries) {
    const childAbs = join(absDir, entry);
    const childRel = `${relPrefix}/${entry}`;
    const stat = lstatOrNull(childAbs, childRel, warnings);
    if (stat === null) {
      continue;
    }
    if (stat.isSymbolicLink()) {
      warnings.push(`Skipping symlinked path: ${childRel}.`);
      continue;
    }
    let childReal: string;
    try {
      childReal = realpathSync(childAbs);
    } catch {
      warnings.push(`Skipping ${childRel}: could not resolve real path.`);
      continue;
    }
    if (!isStrictlyInside(childReal, rootReal)) {
      warnings.push(`Skipping path outside repository root: ${childRel}.`);
      continue;
    }
    if (stat.isFile()) {
      out.add(childRel);
    } else if (stat.isDirectory()) {
      walkRegularFiles(childAbs, childRel, rootReal, out, warnings);
    }
  }
}

function collectRules(
  root: string,
  rootReal: string,
  protectedRules: readonly string[],
  warnings: string[],
): string[] {
  const found = new Set<string>();
  for (const rulePath of protectedRules) {
    const segments = splitSafeRelativeSegments(rulePath);
    if (segments === null) {
      warnings.push(`Skipping unsafe protected rule path: ${rulePath}.`);
      continue;
    }
    const resolved = resolveContainedPath(root, rootReal, segments, warnings);
    if (resolved === null) {
      continue;
    }
    if (resolved.stat.isFile()) {
      found.add(resolved.relPosix);
    } else if (resolved.stat.isDirectory()) {
      walkRegularFiles(resolved.absPath, resolved.relPosix, rootReal, found, warnings);
    }
  }
  return [...found].sort(compareAsc);
}

function normalizeAreas(areas: readonly string[] | undefined): string[] {
  if (!areas) {
    return [];
  }
  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of areas) {
    const token = raw.trim().toLowerCase();
    if (token.length === 0 || seen.has(token)) {
      continue;
    }
    seen.add(token);
    result.push(token);
  }
  return result;
}

function matchesAnyArea(haystacks: readonly string[], areas: readonly string[]): boolean {
  if (areas.length === 0) {
    return true;
  }
  const lowered = haystacks.map((text) => text.toLowerCase());
  return areas.some((token) => lowered.some((text) => text.includes(token)));
}

function extractLabels(rawLabels: unknown): string[] {
  if (!Array.isArray(rawLabels)) {
    return [];
  }
  const labels = new Set<string>();
  for (const item of rawLabels) {
    if (typeof item === "string" && item.trim().length > 0) {
      labels.add(item.trim());
    } else if (
      item !== null &&
      typeof item === "object" &&
      "name" in item &&
      typeof item.name === "string" &&
      item.name.trim().length > 0
    ) {
      labels.add(item.name.trim());
    }
  }
  return [...labels].sort(compareAsc);
}

function formatExcerpt(body: string): string {
  const collapsed = body.replace(/\s+/g, " ").trim();
  if (collapsed.length <= ISSUE_EXCERPT_LIMIT) {
    return collapsed;
  }
  return `${collapsed.slice(0, ISSUE_EXCERPT_LIMIT - 1).trimEnd()}…`;
}

function collectIssues(
  root: string,
  config: ServoConfig,
  areas: readonly string[],
  noGithub: boolean,
  warnings: string[],
): ContextIssue[] {
  if (noGithub) {
    return [];
  }
  const queryLabels = [...new Set([config.github.laterLabel, config.github.bugLabel])];
  const byNumber = new Map<number, { issue: ContextIssue; body: string }>();

  try {
    for (const label of queryLabels) {
      const stdout = gh(
        root,
        "issue",
        "list",
        "--state",
        "open",
        "--label",
        label,
        "--limit",
        String(ISSUE_LIST_LIMIT),
        "--json",
        "number,title,url,labels,body",
      );
      const parsed: unknown = JSON.parse(stdout);
      if (!Array.isArray(parsed)) {
        throw new Error(`Unexpected gh issue list response for label "${label}".`);
      }
      for (const entry of parsed as RawGhIssue[]) {
        if (
          entry === null ||
          typeof entry !== "object" ||
          typeof entry.number !== "number" ||
          !Number.isInteger(entry.number) ||
          typeof entry.title !== "string" ||
          typeof entry.url !== "string"
        ) {
          continue;
        }
        const body = typeof entry.body === "string" ? entry.body : "";
        const labels = extractLabels(entry.labels);
        const existing = byNumber.get(entry.number);
        if (existing) {
          existing.issue.labels = [...new Set([...existing.issue.labels, ...labels])].sort(
            compareAsc,
          );
          if (existing.body.length === 0 && body.length > 0) {
            existing.body = body;
            existing.issue.excerpt = formatExcerpt(body);
          }
          continue;
        }
        byNumber.set(entry.number, {
          issue: {
            untrusted: true,
            number: entry.number,
            title: entry.title,
            url: entry.url,
            labels,
            excerpt: formatExcerpt(body),
          },
          body,
        });
      }
    }
  } catch (err: unknown) {
    const detail = err instanceof Error ? err.message : String(err);
    warnings.push(`GitHub issue hydration failed (continuing offline): ${detail}`);
    return [];
  }

  return [...byNumber.values()]
    .filter(({ issue, body }) => matchesAnyArea([issue.title, body, ...issue.labels], areas))
    .map(({ issue }) => issue)
    .sort((a, b) => a.number - b.number);
}

function collectGlobalWatch(
  repoName: string,
  areas: readonly string[],
  warnings: string[],
): GlobalWatchEntry[] {
  const baseState = stateHome();
  const baseStat = lstatOrNull(baseState, "SERVO_STATE_HOME", warnings);
  if (baseStat === null || !baseStat.isDirectory()) {
    return [];
  }
  let baseReal: string;
  try {
    baseReal = realpathSync(baseState);
  } catch {
    warnings.push("Skipping global watch lessons: could not resolve SERVO_STATE_HOME.");
    return [];
  }

  const lessonsDir = join(baseState, "lessons");
  const lessonsStat = lstatOrNull(lessonsDir, "lessons", warnings);
  if (lessonsStat === null) {
    return [];
  }
  if (lessonsStat.isSymbolicLink()) {
    warnings.push("Skipping symlinked global lessons directory: lessons.");
    return [];
  }
  if (!lessonsStat.isDirectory()) {
    warnings.push("Skipping global lessons directory: lessons is not a regular directory.");
    return [];
  }
  let lessonsReal: string;
  try {
    lessonsReal = realpathSync(lessonsDir);
  } catch {
    warnings.push("Skipping global lessons directory: could not resolve real path.");
    return [];
  }
  if (!isStrictlyInside(lessonsReal, baseReal)) {
    warnings.push("Skipping global lessons directory outside SERVO_STATE_HOME: lessons.");
    return [];
  }

  const watchPath = join(lessonsDir, "watch.jsonl");
  const watchStat = lstatOrNull(watchPath, "lessons/watch.jsonl", warnings);
  if (watchStat === null) {
    return [];
  }
  if (watchStat.isSymbolicLink()) {
    warnings.push("Skipping symlinked global watch file: lessons/watch.jsonl.");
    return [];
  }
  if (!watchStat.isFile()) {
    warnings.push("Skipping global watch file: lessons/watch.jsonl is not a regular file.");
    return [];
  }
  let watchReal: string;
  try {
    watchReal = realpathSync(watchPath);
  } catch {
    warnings.push("Skipping global watch file: could not resolve lessons/watch.jsonl.");
    return [];
  }
  if (!isStrictlyInside(watchReal, lessonsReal)) {
    warnings.push("Skipping global watch file outside lessons directory: lessons/watch.jsonl.");
    return [];
  }

  let content: string;
  try {
    content = readFileSync(watchPath, "utf8");
  } catch {
    warnings.push("Skipping global watch file: could not read lessons/watch.jsonl.");
    return [];
  }

  const repoLower = repoName.toLowerCase();
  const entries: GlobalWatchEntry[] = [];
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
    if (typeof obj.lesson !== "string" || obj.lesson.trim().length === 0) {
      warnings.push(
        `Skipping invalid entry in watch.jsonl:${i + 1}: missing non-empty "lesson" string.`,
      );
      continue;
    }
    const entry: GlobalWatchEntry = { lesson: obj.lesson.trim() };
    if (typeof obj.repo === "string" && obj.repo.trim().length > 0) {
      entry.repo = obj.repo.trim();
    }
    if (typeof obj.area === "string" && obj.area.trim().length > 0) {
      entry.area = obj.area.trim();
    }
    if (typeof obj.count === "number" && Number.isFinite(obj.count)) {
      entry.count = obj.count;
    }
    if (typeof obj.addedAt === "string" && obj.addedAt.trim().length > 0) {
      entry.addedAt = obj.addedAt.trim();
    }

    if (entry.repo !== undefined && entry.repo.toLowerCase() !== repoLower) {
      continue;
    }
    if (!matchesAnyArea([entry.area ?? "", entry.lesson], areas)) {
      continue;
    }
    entries.push(entry);
  }
  return entries;
}

function parseWatchSections(relPath: string, markdown: string): RepoWatchSection[] {
  const sections: RepoWatchSection[] = [];
  let fence: { char: "`" | "~"; length: number } | null = null;
  let current: RepoWatchSection | null = null;

  const flush = () => {
    if (current && current.items.length > 0) {
      sections.push(current);
    }
    current = null;
  };

  for (const line of markdown.split(/\r?\n/)) {
    if (fence !== null) {
      const closePattern = new RegExp(`^ {0,3}${fence.char}{${fence.length},}[ \\t]*$`);
      if (closePattern.test(line)) {
        fence = null;
      }
      continue;
    }

    const fenceMatch = FENCE_OPEN_PATTERN.exec(line);
    if (fenceMatch?.[1]) {
      const marker = fenceMatch[1];
      fence = { char: marker[0] as "`" | "~", length: marker.length };
      continue;
    }

    const headingMatch = HEADING_PATTERN.exec(line);
    if (headingMatch?.[1] && headingMatch[2] !== undefined) {
      flush();
      const level = headingMatch[1].length;
      const heading = headingMatch[2].replace(/\s+#+\s*$/, "").trim();
      if ((level === 2 || level === 3) && WATCH_HEADING_PATTERN.test(heading)) {
        current = { file: relPath, heading, items: [] };
      }
      continue;
    }

    if (current !== null) {
      const bulletMatch = BULLET_PATTERN.exec(line);
      if (bulletMatch?.[1]) {
        current.items.push(bulletMatch[1].trim());
      }
    }
  }

  flush();
  return sections;
}

function collectRepoWatch(
  root: string,
  rootReal: string,
  retrosDir: string,
  warnings: string[],
): RepoWatchSection[] {
  const segments = splitSafeRelativeSegments(retrosDir);
  if (segments === null) {
    warnings.push(`Skipping unsafe retros directory path: ${retrosDir}.`);
    return [];
  }
  const resolved = resolveContainedPath(root, rootReal, segments, warnings);
  if (resolved === null) {
    return [];
  }
  if (!resolved.stat.isDirectory()) {
    warnings.push(`Skipping retros path: ${resolved.relPosix} is not a regular directory.`);
    return [];
  }

  let fileNames: string[];
  try {
    fileNames = readdirSync(resolved.absPath)
      .filter((name) => name.endsWith(".md"))
      .sort(compareDesc)
      .slice(0, MAX_RETRO_FILES);
  } catch {
    warnings.push(`Skipping retros directory ${resolved.relPosix}: could not read entries.`);
    return [];
  }

  const sections: RepoWatchSection[] = [];
  for (const name of fileNames) {
    const fileAbs = join(resolved.absPath, name);
    const fileRel = `${resolved.relPosix}/${name}`;
    const stat = lstatOrNull(fileAbs, fileRel, warnings);
    if (stat === null) {
      continue;
    }
    if (stat.isSymbolicLink()) {
      warnings.push(`Skipping symlinked retro file: ${fileRel}.`);
      continue;
    }
    if (!stat.isFile()) {
      continue;
    }
    let fileReal: string;
    try {
      fileReal = realpathSync(fileAbs);
    } catch {
      warnings.push(`Skipping retro file ${fileRel}: could not resolve real path.`);
      continue;
    }
    if (!isStrictlyInside(fileReal, rootReal)) {
      warnings.push(`Skipping retro file outside repository root: ${fileRel}.`);
      continue;
    }
    let content: string;
    try {
      content = readFileSync(fileAbs, "utf8");
    } catch {
      warnings.push(`Skipping retro file ${fileRel}: could not read file.`);
      continue;
    }
    sections.push(...parseWatchSections(fileRel, content));
  }

  return sections;
}

/**
 * Hydrate read-only planning context: protected repo rule paths, open `later`/bug issues
 * tagged `untrusted: true`, global `watch.jsonl` lessons, and newest 10 repo retro
 * `Watch` / `Check next time` sections.
 */
export function gatherContext(root: string, options?: ContextOptions): ContextResult {
  const resolvedRoot = resolve(root);
  const rootReal = realpathSync(resolvedRoot);
  const activeRun = load(resolvedRoot);
  const config =
    activeRun && !activeRun.done
      ? loadBaseConfig(resolvedRoot, activeRun.base, activeRun.allowedRuleFiles)
      : loadConfig(resolvedRoot);
  const areas = normalizeAreas(options?.areas);
  const warnings: string[] = [];

  const rules = collectRules(resolvedRoot, rootReal, config.paths.protectedRules, warnings);
  const issues = collectIssues(resolvedRoot, config, areas, options?.noGithub === true, warnings);
  const globalWatch = collectGlobalWatch(config.name, areas, warnings);
  const repoWatch = collectRepoWatch(resolvedRoot, rootReal, config.paths.retrosDir, warnings);

  return {
    repo: config.name,
    defaultBranch: config.defaultBranch,
    rules,
    issues,
    globalWatch,
    repoWatch,
    warnings,
  };
}
