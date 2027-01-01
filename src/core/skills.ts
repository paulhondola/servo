import {
  type Dirent,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, resolve, sep } from "node:path";

import { git, requireCondition } from "../adapters/git.ts";
import type { ServoConfig } from "./config.ts";

export type SkillSource = "global" | "repo";

export interface ResolvedSkill {
  name: string;
  path: string;
  source: SkillSource;
  repoPath?: string;
  uiTriggered: boolean;
}

export interface MissingSkill {
  name: string;
  source: SkillSource;
  reason: string;
}

export interface RoleSkillsResolution {
  role: string;
  isUi: boolean;
  required: ResolvedSkill[];
  recommended: ResolvedSkill[];
  missingRequired: MissingSkill[];
  missingRecommended: MissingSkill[];
}

export interface SkillsCheckReport {
  ok: boolean;
  required: ResolvedSkill[];
  recommended: ResolvedSkill[];
  missingRequired: MissingSkill[];
  missingRecommended: MissingSkill[];
}

export interface SkillEvidenceEntry {
  name: string;
  status: "applied" | "not_applicable";
  evidence: string;
}

export interface RepoSkillReadOptions {
  baseRev?: string;
  allowedRuleFiles?: readonly string[];
  materializeDir?: string;
  useCheckoutFallback?: boolean;
}

const EXCLUDED_DIR_NAMES = new Set([".trash", ".openclaw", "benchmarks", ".git", "node_modules"]);
const REPO_SKILL_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^v?(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+[0-9A-Za-z.-]+)?$/;
const REPO_SKILL_SEARCH_DIRS = [".servo/skills", ".claude/skills", ".agents/skills"] as const;
const SKILL_TRAILER_RE = /^\s*skill-applied:\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(.+?)\s*$/i;
const PLACEHOLDER_EVIDENCE =
  /^(?:done|ok|okay|yes|y|applied|checked|n\/a|na|none|not applicable|followed|passed|verified|complete|completed)\.?$/i;
const MIN_EVIDENCE_CHARS = 12;
const MIN_UI_NOT_APPLICABLE_CHARS = 20;

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

interface VersionedCandidate {
  path: string;
  version: string;
}

interface SkillRequest {
  name: string;
  uiTriggered: boolean;
}

function isEnoent(err: unknown): boolean {
  if (!err || typeof err !== "object" || !("code" in err)) {
    return false;
  }
  return err.code === "ENOENT" || err.code === "ENOTDIR";
}

function safeLstat(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return null;
    }
    throw err;
  }
}

function safeReaddir(dirPath: string): Dirent[] {
  try {
    return readdirSync(dirPath, { withFileTypes: true });
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return [];
    }
    throw err;
  }
}

function normalizePosixPath(rawPath: string): string {
  return posix.normalize(rawPath.replaceAll("\\", "/")).replace(/\/+$/, "");
}

function validateSafeRelativeRepoPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  requireCondition(trimmed.length > 0, "Repository path must not be empty.");
  requireCondition(!trimmed.includes("\0"), `Repository path "${trimmed}" contains a null byte.`);
  requireCondition(
    !isAbsolute(trimmed) && !trimmed.startsWith("/") && !trimmed.startsWith("\\"),
    `Repository path "${trimmed}" must be a relative path.`,
  );
  const slashNormalized = trimmed.replaceAll("\\", "/");
  const segments = slashNormalized.split("/");
  requireCondition(
    !segments.includes(".."),
    `Repository path "${trimmed}" must not contain ".." path traversal segments.`,
  );
  const normalized = normalizePosixPath(slashNormalized);
  requireCondition(
    normalized.length > 0 && normalized !== "." && !normalized.startsWith(".."),
    `Repository path "${trimmed}" must be a valid relative path inside the repository.`,
  );
  return normalized;
}

function refExists(root: string, ref: string): boolean {
  try {
    git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function parseSemver(label: string): ParsedSemver | null {
  const match = SEMVER_RE.exec(label);
  if (!match) {
    return null;
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const pre = match[4];
  return {
    major,
    minor,
    patch,
    prerelease: pre ? pre.split(".") : [],
  };
}

function comparePrerelease(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) {
    return 0;
  }
  // Release version ranks higher than any prerelease of the same core version.
  if (a.length === 0) {
    return -1;
  }
  if (b.length === 0) {
    return 1;
  }
  const len = Math.max(a.length, b.length);
  for (let i = 0; i < len; i++) {
    const idA = a[i];
    const idB = b[i];
    if (idA === undefined) {
      return 1;
    }
    if (idB === undefined) {
      return -1;
    }
    if (idA === idB) {
      continue;
    }
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      return Number(idB) - Number(idA);
    }
    if (numA !== numB) {
      return numA ? 1 : -1;
    }
    return idB.localeCompare(idA);
  }
  return 0;
}

function compareVersionsDesc(a: string, b: string): number {
  const semA = parseSemver(a);
  const semB = parseSemver(b);
  if (semA && semB) {
    if (semA.major !== semB.major) {
      return semB.major - semA.major;
    }
    if (semA.minor !== semB.minor) {
      return semB.minor - semA.minor;
    }
    if (semA.patch !== semB.patch) {
      return semB.patch - semA.patch;
    }
    return comparePrerelease(semA.prerelease, semB.prerelease);
  }
  if (semA && !semB) {
    return -1;
  }
  if (!semA && semB) {
    return 1;
  }
  if (a === b) {
    return 0;
  }
  return a < b ? 1 : -1;
}

function resolveExistingRoots(roots: readonly string[]): string[] {
  const resolved: string[] = [];
  for (const root of roots) {
    try {
      const real = realpathSync(root);
      if (!resolved.includes(real)) {
        resolved.push(real);
      }
    } catch (err: unknown) {
      if (!isEnoent(err)) {
        throw err;
      }
    }
  }
  return resolved;
}

function isInsideAnyRoot(realPath: string, resolvedRoots: readonly string[]): boolean {
  return resolvedRoots.some((root) =>
    root === sep
      ? realPath.startsWith(sep)
      : realPath === root || realPath.startsWith(`${root}${sep}`),
  );
}

function assertContainedRealpath(
  skillName: string,
  candidatePath: string,
  resolvedRoots: readonly string[],
): string | null {
  const stat = safeLstat(candidatePath);
  if (!stat) {
    return null;
  }
  let real: string;
  try {
    real = realpathSync(candidatePath);
  } catch (err: unknown) {
    if (isEnoent(err)) {
      if (stat.isSymbolicLink()) {
        throw new Error(
          `Refusing skill "${skillName}" because symlink "${candidatePath}" is broken or escapes trusted skill roots.`,
          { cause: err },
        );
      }
      return null;
    }
    throw err;
  }
  if (!isInsideAnyRoot(real, resolvedRoots)) {
    throw new Error(
      `Refusing skill "${skillName}" because symlink "${candidatePath}" resolves outside trusted skill roots ("${real}").`,
    );
  }
  return real;
}

function verifySkillFile(
  skillName: string,
  filePath: string,
  resolvedRoots: readonly string[],
): string | null {
  const real = assertContainedRealpath(skillName, filePath, resolvedRoots);
  if (!real) {
    return null;
  }
  const realStat = safeLstat(real);
  return realStat?.isFile() ? real : null;
}

function defaultInstalledPluginsPath(): string {
  return join(homedir(), ".claude", "plugins", "installed_plugins.json");
}

function hasEnvSkillRootsOverride(): boolean {
  const override = process.env.SERVO_SKILL_ROOTS?.trim();
  return override !== undefined && override.length > 0;
}

/** Return trusted global skill roots, honoring `SERVO_SKILL_ROOTS` (colon-separated absolute paths). */
export function trustedSkillRoots(): string[] {
  const override = process.env.SERVO_SKILL_ROOTS?.trim();
  if (override && override.length > 0) {
    const roots = override
      .split(":")
      .map((part) => part.trim())
      .filter((part) => part.length > 0);
    for (const root of roots) {
      requireCondition(
        isAbsolute(root),
        `SERVO_SKILL_ROOTS entry "${root}" must be an absolute path.`,
      );
    }
    return roots;
  }
  return [
    join(homedir(), ".agents", "skills"),
    join(homedir(), ".claude", "skills"),
    join(homedir(), ".claude", "plugins", "cache"),
    join(homedir(), ".gemini", "config", "plugins"),
  ];
}

/** Parse Claude's `installed_plugins.json` into a map from plugin name to active install paths. */
export function readInstalledPluginPaths(registryPath?: string): Map<string, string[]> {
  const filePath = registryPath ?? defaultInstalledPluginsPath();
  const result = new Map<string, string[]>();
  const stat = safeLstat(filePath);
  if (!stat?.isFile()) {
    return result;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(filePath, "utf8"));
  } catch {
    return result;
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return result;
  }
  const plugins = (parsed as Record<string, unknown>).plugins;
  if (!plugins || typeof plugins !== "object" || Array.isArray(plugins)) {
    return result;
  }

  const pushPath = (pluginName: string, rawPath: unknown): void => {
    if (typeof rawPath !== "string") {
      return;
    }
    const trimmed = rawPath.trim();
    if (!isAbsolute(trimmed)) {
      return;
    }
    const existing = result.get(pluginName) ?? [];
    if (!existing.includes(trimmed)) {
      existing.push(trimmed);
      result.set(pluginName, existing);
    }
  };

  for (const [key, value] of Object.entries(plugins as Record<string, unknown>)) {
    const pluginName = key.split("@", 1)[0]?.trim() ?? "";
    if (pluginName.length === 0) {
      continue;
    }
    if (typeof value === "string") {
      pushPath(pluginName, value);
    } else if (Array.isArray(value)) {
      for (const entry of value) {
        if (entry && typeof entry === "object" && !Array.isArray(entry)) {
          pushPath(pluginName, (entry as Record<string, unknown>).installPath);
        }
      }
    } else if (value && typeof value === "object") {
      pushPath(pluginName, (value as Record<string, unknown>).installPath);
    }
  }

  return result;
}

function validateSafeGlobalSegment(segment: string, fullName: string): void {
  requireCondition(
    segment.length > 0 &&
      !segment.includes("\0") &&
      !segment.includes("/") &&
      !segment.includes("\\") &&
      segment !== "." &&
      segment !== ".." &&
      !/\s/.test(segment),
    `Invalid global skill name "${fullName}".`,
  );
}

function parseGlobalSkillName(name: string): { namespace: string | null; skill: string } {
  requireCondition(name.trim().length > 0, "Skill name must not be empty.");
  if (!name.includes(":")) {
    validateSafeGlobalSegment(name, name);
    return { namespace: null, skill: name };
  }
  const parts = name.split(":");
  requireCondition(parts.length === 2, `Invalid namespaced skill name "${name}".`);
  const namespace = parts[0] ?? "";
  const skill = parts[1] ?? "";
  validateSafeGlobalSegment(namespace, name);
  validateSafeGlobalSegment(skill, name);
  return { namespace, skill };
}

function findSkillUnderDir(
  skillName: string,
  targetSkill: string,
  baseDir: string,
  resolvedRoots: readonly string[],
  visited: Set<string>,
): string | null {
  const realBase = assertContainedRealpath(skillName, baseDir, resolvedRoots);
  if (!realBase || !safeLstat(realBase)?.isDirectory()) {
    return null;
  }
  if (visited.has(realBase)) {
    return null;
  }
  visited.add(realBase);

  const directFile = verifySkillFile(
    skillName,
    join(realBase, targetSkill, "SKILL.md"),
    resolvedRoots,
  );
  if (directFile) {
    return directFile;
  }

  const entries = safeReaddir(realBase).sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    if (EXCLUDED_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const childPath = join(realBase, entry.name);
    const childStat = safeLstat(childPath);
    if (!childStat || (!childStat.isDirectory() && !childStat.isSymbolicLink())) {
      continue;
    }
    if (entry.name === targetSkill) {
      const candidate = verifySkillFile(skillName, join(childPath, "SKILL.md"), resolvedRoots);
      if (candidate) {
        return candidate;
      }
      continue;
    }
    if (childStat.isDirectory()) {
      const nested = findSkillUnderDir(skillName, targetSkill, childPath, resolvedRoots, visited);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function findSkillInPluginRoot(
  skillName: string,
  targetSkill: string,
  pluginDir: string,
  resolvedRoots: readonly string[],
): string | null {
  const realPlugin = assertContainedRealpath(skillName, pluginDir, resolvedRoots);
  if (!realPlugin || !safeLstat(realPlugin)?.isDirectory()) {
    return null;
  }
  const skillsDir = join(realPlugin, "skills");
  const fromSkillsDir = findSkillUnderDir(
    skillName,
    targetSkill,
    skillsDir,
    resolvedRoots,
    new Set(),
  );
  if (fromSkillsDir) {
    return fromSkillsDir;
  }
  return verifySkillFile(skillName, join(realPlugin, targetSkill, "SKILL.md"), resolvedRoots);
}

function collectPluginCandidatesInDir(
  skillName: string,
  targetSkill: string,
  pluginDir: string,
  resolvedRoots: readonly string[],
  out: VersionedCandidate[],
): void {
  const realPlugin = assertContainedRealpath(skillName, pluginDir, resolvedRoots);
  if (!realPlugin || !safeLstat(realPlugin)?.isDirectory()) {
    return;
  }
  const entries = safeReaddir(realPlugin);
  const versionDirs = entries
    .filter((entry) => !EXCLUDED_DIR_NAMES.has(entry.name) && entry.name !== "skills")
    .sort((a, b) => compareVersionsDesc(a.name, b.name));

  for (const versionEntry of versionDirs) {
    const versionPath = join(realPlugin, versionEntry.name);
    const stat = safeLstat(versionPath);
    if (!stat || (!stat.isDirectory() && !stat.isSymbolicLink())) {
      continue;
    }
    const found = findSkillInPluginRoot(skillName, targetSkill, versionPath, resolvedRoots);
    if (found) {
      out.push({ path: found, version: versionEntry.name });
    }
  }
}

function resolveTrustedRegistryInstallPath(
  installPath: string,
  resolvedRoots: readonly string[],
): string | null {
  const stat = safeLstat(installPath);
  if (!stat) {
    return null;
  }
  try {
    const real = realpathSync(installPath);
    if (!isInsideAnyRoot(real, resolvedRoots)) {
      return null;
    }
    return safeLstat(real)?.isDirectory() ? real : null;
  } catch (err: unknown) {
    if (isEnoent(err)) {
      return null;
    }
    throw err;
  }
}

function resolveNamespacedGlobalSkill(
  skillName: string,
  namespace: string,
  targetSkill: string,
  roots: readonly string[],
  resolvedRoots: readonly string[],
  installedPluginsPath: string | null,
): string | null {
  const pluginNames = [namespace, `${namespace}-skills`];

  // 1. Active installed_plugins.json entry takes precedence over cached versions.
  if (installedPluginsPath !== null) {
    const registry = readInstalledPluginPaths(installedPluginsPath);
    for (const pluginName of pluginNames) {
      const installPaths = registry.get(pluginName) ?? [];
      for (const installPath of installPaths) {
        const trustedInstallPath = resolveTrustedRegistryInstallPath(installPath, resolvedRoots);
        if (!trustedInstallPath) {
          continue;
        }
        const found = findSkillInPluginRoot(
          skillName,
          targetSkill,
          trustedInstallPath,
          resolvedRoots,
        );
        if (found) {
          return found;
        }
      }
    }
  }

  // 2. Direct plugin directory under trusted roots (e.g. ~/.gemini/config/plugins/<namespace>).
  for (const root of roots) {
    for (const pluginName of pluginNames) {
      const directPluginDir = join(root, pluginName);
      if (!safeLstat(directPluginDir)) {
        continue;
      }
      const found = findSkillInPluginRoot(skillName, targetSkill, directPluginDir, resolvedRoots);
      if (found) {
        return found;
      }
    }
  }

  // 3. Versioned plugin cache directories (<root>/<plugin>/<version>/... or <root>/<marketplace>/<plugin>/<version>/...).
  const versioned: VersionedCandidate[] = [];
  for (const root of roots) {
    for (const pluginName of pluginNames) {
      const directPluginDir = join(root, pluginName);
      if (safeLstat(directPluginDir)) {
        collectPluginCandidatesInDir(
          skillName,
          targetSkill,
          directPluginDir,
          resolvedRoots,
          versioned,
        );
      }
    }
    for (const entry of safeReaddir(root).sort((a, b) => a.name.localeCompare(b.name))) {
      if (EXCLUDED_DIR_NAMES.has(entry.name)) {
        continue;
      }
      const marketDir = join(root, entry.name);
      const stat = safeLstat(marketDir);
      if (!stat?.isDirectory()) {
        continue;
      }
      for (const pluginName of pluginNames) {
        const pluginDir = join(marketDir, pluginName);
        if (!safeLstat(pluginDir)) {
          continue;
        }
        const directMatch = findSkillInPluginRoot(skillName, targetSkill, pluginDir, resolvedRoots);
        if (directMatch) {
          versioned.push({ path: directMatch, version: "" });
        }
        collectPluginCandidatesInDir(skillName, targetSkill, pluginDir, resolvedRoots, versioned);
      }
    }
  }

  if (versioned.length === 0) {
    return null;
  }
  versioned.sort((a, b) => compareVersionsDesc(a.version, b.version));
  return versioned[0]?.path ?? null;
}

function collectBareNestedCandidates(
  skillName: string,
  targetSkill: string,
  dir: string,
  resolvedRoots: readonly string[],
  versionHint: string,
  insideSkillsDir: boolean,
  visited: Set<string>,
  out: VersionedCandidate[],
): void {
  const realDir = assertContainedRealpath(skillName, dir, resolvedRoots);
  if (!realDir || !safeLstat(realDir)?.isDirectory() || visited.has(realDir)) {
    return;
  }
  visited.add(realDir);

  for (const entry of safeReaddir(realDir).sort((a, b) => a.name.localeCompare(b.name))) {
    if (EXCLUDED_DIR_NAMES.has(entry.name)) {
      continue;
    }
    const childPath = join(realDir, entry.name);
    const stat = safeLstat(childPath);
    if (!stat) {
      continue;
    }
    if (
      insideSkillsDir &&
      entry.name === targetSkill &&
      (stat.isDirectory() || stat.isSymbolicLink())
    ) {
      const candidate = verifySkillFile(skillName, join(childPath, "SKILL.md"), resolvedRoots);
      if (candidate) {
        out.push({ path: candidate, version: versionHint });
      }
      continue;
    }
    if (stat.isDirectory()) {
      const nextVersion = parseSemver(entry.name) ? entry.name : versionHint;
      collectBareNestedCandidates(
        skillName,
        targetSkill,
        childPath,
        resolvedRoots,
        nextVersion,
        insideSkillsDir || entry.name === "skills",
        visited,
        out,
      );
    }
  }
}

function resolveBareGlobalSkill(
  skillName: string,
  roots: readonly string[],
  resolvedRoots: readonly string[],
  installedPluginsPath: string | null,
): string | null {
  // 1. Direct <root>/<name>/SKILL.md match across trusted roots.
  for (const root of roots) {
    const skillDir = join(root, skillName);
    const realSkillDir = assertContainedRealpath(skillName, skillDir, resolvedRoots);
    if (!realSkillDir) {
      continue;
    }
    const candidate = verifySkillFile(skillName, join(skillDir, "SKILL.md"), resolvedRoots);
    if (candidate) {
      return candidate;
    }
  }

  // 2. Active installed_plugins.json entries when default roots are active.
  if (installedPluginsPath !== null) {
    const registry = readInstalledPluginPaths(installedPluginsPath);
    for (const installPaths of registry.values()) {
      for (const installPath of installPaths) {
        const trustedInstallPath = resolveTrustedRegistryInstallPath(installPath, resolvedRoots);
        if (!trustedInstallPath) {
          continue;
        }
        const found = findSkillInPluginRoot(
          skillName,
          skillName,
          trustedInstallPath,
          resolvedRoots,
        );
        if (found) {
          return found;
        }
      }
    }
  }

  // 3. Nested plugin/skill directories inside trusted roots (under a `skills/` subtree only).
  const nested: VersionedCandidate[] = [];
  const visited = new Set<string>();
  for (const root of roots) {
    collectBareNestedCandidates(
      skillName,
      skillName,
      root,
      resolvedRoots,
      "",
      false,
      visited,
      nested,
    );
  }
  if (nested.length === 0) {
    return null;
  }
  nested.sort((a, b) => compareVersionsDesc(a.version, b.version));
  return nested[0]?.path ?? null;
}

/** Resolve a single global skill name from trusted roots and optional plugin registry. */
export function resolveGlobalSkill(
  name: string,
  options?: { roots?: readonly string[]; installedPluginsPath?: string | null },
): { path: string; searchedRoots: string[] } | null {
  const { namespace, skill } = parseGlobalSkillName(name);
  const roots = options?.roots ? [...options.roots] : trustedSkillRoots();
  const resolvedRoots = resolveExistingRoots(roots);
  const installedPluginsPath =
    options?.installedPluginsPath !== undefined
      ? options.installedPluginsPath
      : options?.roots === undefined && !hasEnvSkillRootsOverride()
        ? defaultInstalledPluginsPath()
        : null;

  if (resolvedRoots.length === 0) {
    return null;
  }

  const found =
    namespace !== null
      ? resolveNamespacedGlobalSkill(
          name,
          namespace,
          skill,
          roots,
          resolvedRoots,
          installedPluginsPath,
        )
      : resolveBareGlobalSkill(name, roots, resolvedRoots, installedPluginsPath);

  return found ? { path: found, searchedRoots: roots } : null;
}

/** Return true when any repo-relative path matches any glob pattern in `uiGlobs`. */
export function matchesUiGlobs(paths: readonly string[], uiGlobs: readonly string[]): boolean {
  if (paths.length === 0 || uiGlobs.length === 0) {
    return false;
  }
  const normalizedPaths = paths.map((entry) => entry.replaceAll("\\", "/").replace(/^\.\//, ""));
  for (const pattern of uiGlobs) {
    const matcher = new Bun.Glob(pattern);
    if (normalizedPaths.some((filePath) => matcher.match(filePath))) {
      return true;
    }
  }
  return false;
}

function readCheckoutRegularFile(
  root: string,
  normalizedPath: string,
): { content: string; revision: "checkout" } | null {
  const resolvedRoot = resolve(root);
  const segments = normalizedPath.split("/");
  let current = resolvedRoot;

  for (let i = 0; i < segments.length; i++) {
    const segment = segments[i];
    if (!segment) {
      return null;
    }
    current = join(current, segment);
    const stat = safeLstat(current);
    if (!stat) {
      return null;
    }
    const prefix = segments.slice(0, i + 1).join("/");
    requireCondition(
      !stat.isSymbolicLink(),
      `Refusing to read "${normalizedPath}" because "${prefix}" is a symlink.`,
    );
    if (i < segments.length - 1) {
      requireCondition(
        stat.isDirectory(),
        `Refusing to read "${normalizedPath}" because "${prefix}" is not a regular directory.`,
      );
    } else {
      requireCondition(
        stat.isFile(),
        `Refusing to read "${normalizedPath}" because "${normalizedPath}" is not a regular file.`,
      );
    }
  }

  return { content: readFileSync(current, "utf8"), revision: "checkout" };
}

function readGitRegularFile(
  root: string,
  revision: string,
  normalizedPath: string,
): { content: string; revision: string } | null {
  let resolvedRevision: string;
  try {
    resolvedRevision = git(
      root,
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${revision}^{commit}`,
    ).trim();
  } catch {
    throw new Error(`Could not resolve revision "${revision}" while reading "${normalizedPath}".`);
  }

  const segments = normalizedPath.split("/");
  for (let i = 0; i < segments.length; i++) {
    const prefix = segments.slice(0, i + 1).join("/");
    const output = git(
      root,
      "-c",
      "core.quotepath=false",
      "--literal-pathspecs",
      "ls-tree",
      resolvedRevision,
      "--",
      prefix,
    ).trim();
    if (output.length === 0) {
      return null;
    }
    const lines = output.split(/\r?\n/);
    const matchingLine = lines.find((line) => {
      const tab = line.indexOf("\t");
      return tab >= 0 && line.slice(tab + 1) === prefix;
    });
    if (!matchingLine) {
      return null;
    }
    const mode = matchingLine.split(/\s+/, 1)[0];
    requireCondition(
      mode !== "120000",
      `Refusing to read "${normalizedPath}" because "${prefix}" is a symlink at revision "${revision}".`,
    );
    if (i < segments.length - 1) {
      requireCondition(
        mode === "040000",
        `Refusing to read "${normalizedPath}" because "${prefix}" is not a regular directory at revision "${revision}".`,
      );
    } else {
      requireCondition(
        mode === "100644" || mode === "100755",
        `Refusing to read "${normalizedPath}" because "${normalizedPath}" is not a regular file at revision "${revision}".`,
      );
    }
  }

  return {
    content: git(root, "show", `${resolvedRevision}:${normalizedPath}`),
    revision: resolvedRevision,
  };
}

/**
 * Read a repo-scoped trusted file from `HEAD` (only if declared in `allowedRuleFiles`),
 * `baseRev`, `origin/<defaultBranch>`, or regular checkout files when fallback is allowed.
 * Rejects path traversal, leading slashes, and symlinks (git mode `120000` or filesystem symlinks).
 */
export function readTrustedRepoFile(
  root: string,
  repoPath: string,
  options: {
    baseRev?: string;
    allowedRuleFiles?: readonly string[];
    defaultBranch: string;
    allowCheckoutFallback?: boolean;
  },
): { content: string; revision: string | "checkout" } | null {
  const normalizedPath = validateSafeRelativeRepoPath(repoPath);
  const declared =
    options.allowedRuleFiles?.some(
      (entry) => normalizePosixPath(entry.trim()) === normalizedPath,
    ) ?? false;

  if (declared) {
    return readGitRegularFile(root, "HEAD", normalizedPath);
  }
  if (options.baseRev && options.baseRev.trim().length > 0) {
    return readGitRegularFile(root, options.baseRev.trim(), normalizedPath);
  }

  const remoteRef = `refs/remotes/origin/${options.defaultBranch}`;
  if (refExists(root, remoteRef)) {
    return readGitRegularFile(root, remoteRef, normalizedPath);
  }
  if (options.allowCheckoutFallback) {
    return readCheckoutRegularFile(root, normalizedPath);
  }
  return null;
}

function materializeSkillSnapshot(materializeDir: string, slug: string, content: string): string {
  mkdirSync(materializeDir, { recursive: true, mode: 0o700 });
  const destination = join(materializeDir, `${slug}.md`);
  const tempPath = `${destination}.${process.pid}.tmp`;
  writeFileSync(tempPath, content, { encoding: "utf8", mode: 0o600 });
  renameSync(tempPath, destination);
  return destination;
}

function matchesLocalCheckoutFile(root: string, repoPath: string, gitContent: string): boolean {
  try {
    const local = readCheckoutRegularFile(root, repoPath);
    return local !== null && local.content.trimEnd() === gitContent.trimEnd();
  } catch {
    return false;
  }
}

function resolveRepoSkill(
  root: string,
  config: ServoConfig,
  skillName: string,
  uiTriggered: boolean,
  repoOpts?: RepoSkillReadOptions,
): ResolvedSkill | MissingSkill {
  const slug = skillName.slice("repo:".length);
  requireCondition(
    REPO_SKILL_SLUG_RE.test(slug),
    `Invalid repo skill identifier "${skillName}"; expected "repo:<lowercase-hyphen-slug>".`,
  );

  const isActiveRun = repoOpts?.baseRev !== undefined && repoOpts.baseRev.trim().length > 0;
  const allowCheckoutFallback = repoOpts?.useCheckoutFallback ?? !isActiveRun;
  const searched: string[] = [];

  for (const dir of REPO_SKILL_SEARCH_DIRS) {
    const repoPath = `${dir}/${slug}/SKILL.md`;
    searched.push(repoPath);
    const loaded = readTrustedRepoFile(root, repoPath, {
      baseRev: repoOpts?.baseRev,
      allowedRuleFiles: repoOpts?.allowedRuleFiles,
      defaultBranch: config.defaultBranch,
      allowCheckoutFallback,
    });
    if (!loaded) {
      continue;
    }

    const checkoutPath = join(resolve(root), repoPath);
    if (loaded.revision === "checkout") {
      return { name: skillName, path: checkoutPath, source: "repo", repoPath, uiTriggered };
    }

    if (
      repoOpts?.materializeDir &&
      (isActiveRun || !matchesLocalCheckoutFile(root, repoPath, loaded.content))
    ) {
      const snapshotPath = materializeSkillSnapshot(repoOpts.materializeDir, slug, loaded.content);
      return { name: skillName, path: snapshotPath, source: "repo", repoPath, uiTriggered };
    }

    return { name: skillName, path: checkoutPath, source: "repo", repoPath, uiTriggered };
  }

  return {
    name: skillName,
    source: "repo",
    reason: `Repo skill "${skillName}" was not found in: ${searched.join(", ")}.`,
  };
}

function resolveSingleSkill(
  root: string,
  config: ServoConfig,
  request: SkillRequest,
  repoOpts?: RepoSkillReadOptions,
): ResolvedSkill | MissingSkill {
  if (request.name.startsWith("repo:")) {
    return resolveRepoSkill(root, config, request.name, request.uiTriggered, repoOpts);
  }
  const roots = trustedSkillRoots();
  const found = resolveGlobalSkill(request.name);
  if (!found) {
    return {
      name: request.name,
      source: "global",
      reason: `Skill "${request.name}" was not found in trusted roots: ${roots.join(", ")}.`,
    };
  }
  return {
    name: request.name,
    path: found.path,
    source: "global",
    uiTriggered: request.uiTriggered,
  };
}

function isResolvedSkill(entry: ResolvedSkill | MissingSkill): entry is ResolvedSkill {
  return "path" in entry;
}

function roleSkillKeys(role: string): { always: string[]; ui: string[] } {
  switch (role) {
    case "phase":
      return { always: ["phase_grill"], ui: ["phase_ui_direction"] };
    case "planner":
      return { always: ["planner"], ui: [] };
    case "implementer":
      return { always: ["implementer"], ui: ["implementer_ui"] };
    case "fixer":
    case "ci-fixer":
    case "review-fixer":
      return { always: ["fixer"], ui: ["implementer_ui"] };
    case "plan-checker":
      return { always: ["plan_checker"], ui: [] };
    case "merge-resolver":
      return { always: ["merge_resolver"], ui: [] };
    case "retro":
      return { always: ["retro"], ui: [] };
    default:
      if (role.startsWith("reviewer:")) {
        const reviewerRole = role.slice("reviewer:".length).trim();
        requireCondition(reviewerRole.length > 0, `Invalid reviewer role "${role}".`);
        return {
          always: [`reviewer_${reviewerRole}`],
          ui: [`reviewer_${reviewerRole}_ui`, "reviewer_ui"],
        };
      }
      throw new Error(`Unknown skill role "${role}".`);
  }
}

function collectRequestsForKeys(
  table: Readonly<Record<string, readonly string[]>>,
  alwaysKeys: readonly string[],
  uiKeys: readonly string[],
  isUi: boolean,
  seen: Set<string>,
  out: SkillRequest[],
): void {
  for (const key of alwaysKeys) {
    for (const name of table[key] ?? []) {
      if (!seen.has(name)) {
        seen.add(name);
        out.push({ name, uiTriggered: false });
      }
    }
  }
  if (isUi) {
    for (const key of uiKeys) {
      for (const name of table[key] ?? []) {
        if (!seen.has(name)) {
          seen.add(name);
          out.push({ name, uiTriggered: true });
        }
      }
    }
  }
}

function isUiSkillKey(key: string): boolean {
  return key.endsWith("_ui") || key === "phase_ui_direction";
}

function resolveRequestLists(
  root: string,
  config: ServoConfig,
  requiredRequests: readonly SkillRequest[],
  recommendedRequests: readonly SkillRequest[],
  strictRequired: boolean,
  repoOpts?: RepoSkillReadOptions,
): {
  required: ResolvedSkill[];
  recommended: ResolvedSkill[];
  missingRequired: MissingSkill[];
  missingRecommended: MissingSkill[];
} {
  const required: ResolvedSkill[] = [];
  const recommended: ResolvedSkill[] = [];
  const missingRequired: MissingSkill[] = [];
  const missingRecommended: MissingSkill[] = [];

  for (const req of requiredRequests) {
    const resolved = resolveSingleSkill(root, config, req, repoOpts);
    if (isResolvedSkill(resolved)) {
      required.push(resolved);
    } else {
      missingRequired.push(resolved);
    }
  }

  for (const req of recommendedRequests) {
    const resolved = resolveSingleSkill(root, config, req, repoOpts);
    if (isResolvedSkill(resolved)) {
      recommended.push(resolved);
    } else {
      missingRecommended.push(resolved);
    }
  }

  if (strictRequired && missingRequired.length > 0) {
    const details = missingRequired.map((item) => item.reason).join(" ");
    throw new Error(`Missing required skill(s): ${details}`);
  }

  return { required, recommended, missingRequired, missingRecommended };
}

/** Resolve required and recommended skills for a delivery role and UI flag. */
export function resolveSkillsForRole(
  root: string,
  config: ServoConfig,
  role: string,
  options?: { isUi?: boolean; strictRequired?: boolean; repo?: RepoSkillReadOptions },
): RoleSkillsResolution {
  const isUi = options?.isUi ?? false;
  const strictRequired = options?.strictRequired ?? true;
  const { always, ui } = roleSkillKeys(role);

  const requiredSeen = new Set<string>();
  const requiredRequests: SkillRequest[] = [];
  collectRequestsForKeys(config.skills.required, always, ui, isUi, requiredSeen, requiredRequests);

  // Required wins over recommended without duplicates.
  const recommendedSeen = new Set<string>(requiredSeen);
  const recommendedRequests: SkillRequest[] = [];
  collectRequestsForKeys(
    config.skills.recommended,
    always,
    ui,
    isUi,
    recommendedSeen,
    recommendedRequests,
  );

  const outcome = resolveRequestLists(
    root,
    config,
    requiredRequests,
    recommendedRequests,
    strictRequired,
    options?.repo,
  );

  return {
    role,
    isUi,
    ...outcome,
  };
}

/** Check all configured skills (or a single role when `options.role` is given) without throwing on missing skills. */
export function checkAllSkills(
  root: string,
  config: ServoConfig,
  options?: { role?: string; isUi?: boolean; repo?: RepoSkillReadOptions },
): SkillsCheckReport {
  if (options?.role !== undefined) {
    const res = resolveSkillsForRole(root, config, options.role, {
      isUi: options.isUi,
      strictRequired: false,
      repo: options.repo,
    });
    return {
      ok: res.missingRequired.length === 0,
      required: res.required,
      recommended: res.recommended,
      missingRequired: res.missingRequired,
      missingRecommended: res.missingRecommended,
    };
  }

  const requiredSeen = new Set<string>();
  const requiredRequests: SkillRequest[] = [];
  for (const [key, names] of Object.entries(config.skills.required)) {
    const uiTriggered = isUiSkillKey(key);
    for (const name of names) {
      if (!requiredSeen.has(name)) {
        requiredSeen.add(name);
        requiredRequests.push({ name, uiTriggered });
      }
    }
  }

  const recommendedSeen = new Set<string>(requiredSeen);
  const recommendedRequests: SkillRequest[] = [];
  for (const [key, names] of Object.entries(config.skills.recommended)) {
    const uiTriggered = isUiSkillKey(key);
    for (const name of names) {
      if (!recommendedSeen.has(name)) {
        recommendedSeen.add(name);
        recommendedRequests.push({ name, uiTriggered });
      }
    }
  }

  const outcome = resolveRequestLists(
    root,
    config,
    requiredRequests,
    recommendedRequests,
    false,
    options?.repo,
  );
  return {
    ok: outcome.missingRequired.length === 0,
    ...outcome,
  };
}

/**
 * Parse `Skill-Applied: <name> | <status> | <evidence>` commit trailers across commits.
 * Processes lines in order so oldest-to-newest input (e.g. `git log --reverse --format=%B`)
 * lets later commits overwrite earlier entries for the same skill name. Only a `not_applicable`
 * doesn't overwrite an `applied`: the skill was used for an earlier part of the same work. An
 * `applied` whose evidence the gate refuses gives way, because a worker can't amend its commit.
 */
export function parseSkillTrailers(commitMessages: string): SkillEvidenceEntry[] {
  const bySkill = new Map<string, SkillEvidenceEntry>();
  for (const line of commitMessages.split(/\r?\n|\0/)) {
    const match = SKILL_TRAILER_RE.exec(line);
    if (!match) {
      continue;
    }
    const name = match[1]?.trim() ?? "";
    const status = (match[2]?.trim() ?? "").toLowerCase();
    const evidence = match[3]?.trim() ?? "";
    if (name.length === 0) {
      continue;
    }
    const earlier = bySkill.get(name);
    if (
      status === "not_applicable" &&
      earlier?.status === "applied" &&
      !PLACEHOLDER_EVIDENCE.test(earlier.evidence) &&
      earlier.evidence.replace(/\s+/g, "").length >= MIN_EVIDENCE_CHARS
    ) {
      continue;
    }
    bySkill.set(name, {
      name,
      status: status as SkillEvidenceEntry["status"],
      evidence,
    });
  }
  return [...bySkill.values()];
}

/**
 * Validate structured skill evidence entries against every active required skill.
 * Refuses missing skills, invalid statuses, bare placeholder text, short evidence,
 * and unjustified `not_applicable` claims on UI-diff-triggered skills.
 */
export function validateSkillEvidence(
  required: readonly ResolvedSkill[],
  entries: readonly SkillEvidenceEntry[],
  contextLabel: string,
): SkillEvidenceEntry[] {
  if (required.length === 0) {
    return [];
  }
  const byName = new Map<string, SkillEvidenceEntry>();
  for (const entry of entries) {
    const name = typeof entry.name === "string" ? entry.name.trim() : "";
    if (name.length > 0) {
      byName.set(name, entry);
    }
  }

  const errors: string[] = [];
  const validated: SkillEvidenceEntry[] = [];
  for (const skill of required) {
    const label = `"${skill.name}" (${skill.path})`;
    const entry = byName.get(skill.name);
    if (!entry) {
      errors.push(`missing required skill evidence for ${label}`);
      continue;
    }
    if (entry.status !== "applied" && entry.status !== "not_applicable") {
      errors.push(
        `invalid status "${String(entry.status)}" for ${label}; expected "applied" or "not_applicable"`,
      );
      continue;
    }
    const evidence = typeof entry.evidence === "string" ? entry.evidence.trim() : "";
    if (evidence.length === 0 || PLACEHOLDER_EVIDENCE.test(evidence)) {
      errors.push(`placeholder or empty evidence "${evidence}" for ${label}`);
      continue;
    }
    const compactLength = evidence.replace(/\s+/g, "").length;
    const minLength =
      skill.uiTriggered && entry.status === "not_applicable"
        ? MIN_UI_NOT_APPLICABLE_CHARS
        : MIN_EVIDENCE_CHARS;
    if (compactLength < minLength) {
      errors.push(
        skill.uiTriggered && entry.status === "not_applicable"
          ? `not_applicable evidence for UI-triggered skill ${label} must contain at least ${minLength} non-whitespace characters (got ${compactLength})`
          : `evidence for ${label} must contain at least ${minLength} non-whitespace characters (got ${compactLength})`,
      );
      continue;
    }
    validated.push({ name: skill.name, status: entry.status, evidence });
  }

  requireCondition(errors.length === 0, `${contextLabel}: ${errors.join("; ")}.`);
  return validated;
}
