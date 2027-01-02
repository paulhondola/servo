import { lstatSync, readFileSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, resolve } from "node:path";

import { git, requireCondition } from "../adapters/git.ts";

export const CORE_REVIEWERS: readonly string[] = Object.freeze([
  "correctness",
  "requirements",
  "security",
  "testing",
]);

export const FULL_REVIEWERS: readonly string[] = Object.freeze([
  "correctness",
  "architecture",
  "security",
  "simplicity",
  "testing",
  "reliability",
  "performance",
  "requirements",
]);

export type ReviewerPreset = "core" | "full";

export interface ServoPathsConfig {
  specsDir: string;
  plansDir: string;
  retrosDir: string;
  protectedRules: readonly string[];
  forbiddenDelivery: readonly string[];
}

export interface ServoCiConfig {
  workflow: string;
  fastWorkflow: string;
  slowJobs: readonly string[];
  earlyReviewOnShortJobs: boolean;
  /** Globs of files that no CI job reads. */
  untestedPaths: readonly string[];
}

export interface ServoReviewersConfig {
  preset: ReviewerPreset;
  activeCore: readonly string[];
  extra: readonly string[];
  promptsDir: string;
  followUpWholePr: readonly string[];
  holdRoles: readonly string[];
  /** Roles of one group share a worker if they also review the same scope with the same agent. */
  groups: readonly (readonly string[])[];
  maxParallel: number;
}

export interface ServoAgentsConfig {
  default: string;
  failover: string;
  planCheckers: readonly string[];
  /** Claude workers start without the user's plugins and the tools that they never need. */
  leanWorkers: boolean;
  roles: Readonly<Record<string, string>>;
}

export interface ServoVerificationConfig {
  surfaces: readonly string[];
  allowedAppBundleIds: readonly string[];
  emulators: readonly string[];
  portsPerWorktree: number;
  portRangeStart: number;
  portRangeEnd: number;
}

export interface ServoConcurrencyConfig {
  maxDeliveries: number;
}

/** Small bugs that Servo fixes and merges without an approval of each. Read only from the repository. */
export interface ServoFixesConfig {
  /** Bugs in one PR. `0` turns fixes off. */
  maxIssues: number;
  /** A larger change waits for the owner. */
  maxLines: number;
}

export interface ServoHooksConfig {
  prePlanCheck: readonly string[];
  preReady: readonly string[];
  preLand: readonly string[];
}

export interface ServoSkillsConfig {
  uiGlobs: readonly string[];
  required: Readonly<Record<string, readonly string[]>>;
  recommended: Readonly<Record<string, readonly string[]>>;
}

export type BoardOwnerType = "user" | "org";

export type BoardStatusKey = "backlog" | "ready" | "inProgress" | "inReview" | "done";

export interface ServoGithubBoardStatuses {
  backlog: string;
  ready: string;
  inProgress: string;
  inReview: string;
  done: string;
}

export interface ServoGithubBoardConfig {
  enabled: boolean;
  projectNumber: number | null;
  owner: string;
  ownerType: BoardOwnerType;
  componentLabel: string;
  exclusiveLabels: readonly string[];
  statusField: string;
  statuses: ServoGithubBoardStatuses;
}

export interface ServoGithubConfig {
  publicRepo: boolean;
  laterLabel: string;
  bugLabel: string;
  upgradeLabel: string;
  board: ServoGithubBoardConfig;
}

export interface ServoConfig {
  schemaVersion: 1;
  name: string;
  defaultBranch: string;
  branchKinds: readonly string[];
  invariants: readonly string[];
  paths: ServoPathsConfig;
  ci: ServoCiConfig;
  reviewers: ServoReviewersConfig;
  agents: ServoAgentsConfig;
  verification: ServoVerificationConfig;
  concurrency: ServoConcurrencyConfig;
  fixes: ServoFixesConfig;
  hooks: ServoHooksConfig;
  skills: ServoSkillsConfig;
  github: ServoGithubConfig;
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === "object") {
    Object.freeze(value);
    for (const entry of Object.values(value as Record<string, unknown>)) {
      deepFreeze(entry);
    }
  }
  return value;
}

export const DEFAULT_CONFIG: Omit<ServoConfig, "name"> = deepFreeze({
  schemaVersion: 1,
  defaultBranch: "main",
  branchKinds: ["feat", "fix", "bug", "docs", "design", "web", "ci", "test", "chore"],
  invariants: ["main path", "data integrity", "privacy", "security"],
  paths: {
    specsDir: "docs/specs",
    plansDir: "docs/plans",
    retrosDir: "docs/retros",
    protectedRules: [
      "AGENTS.md",
      "CLAUDE.md",
      ".github",
      ".servo/config.toml",
      ".servo/skills",
      ".servo/reviewers",
    ],
    forbiddenDelivery: [".servo/hooks", ".mcp.json"],
  },
  ci: {
    workflow: "ci.yml",
    fastWorkflow: "",
    slowJobs: [],
    earlyReviewOnShortJobs: true,
    untestedPaths: [],
  },
  reviewers: {
    preset: "core",
    activeCore: [...CORE_REVIEWERS],
    extra: [],
    promptsDir: ".servo/reviewers",
    followUpWholePr: ["requirements", "security"],
    holdRoles: ["correctness", "requirements", "testing"],
    groups: [
      ["requirements", "testing"],
      ["correctness", "reliability"],
      ["simplicity", "architecture"],
      ["security", "performance"],
    ],
    maxParallel: 4,
  },
  agents: {
    default: "claude",
    failover: "antigravity",
    planCheckers: [],
    leanWorkers: true,
    roles: {},
  },
  verification: {
    surfaces: [],
    allowedAppBundleIds: [],
    emulators: [],
    portsPerWorktree: 10,
    portRangeStart: 18000,
    portRangeEnd: 29999,
  },
  concurrency: {
    maxDeliveries: 3,
  },
  fixes: {
    maxIssues: 0,
    maxLines: 300,
  },
  hooks: {
    prePlanCheck: [],
    preReady: [],
    preLand: [],
  },
  skills: {
    uiGlobs: ["**/*.svelte", "**/*.tsx", "**/*.jsx", "**/*.css"],
    required: {},
    recommended: {
      phase_grill: ["mattpocock:grilling"],
      planner: ["superpowers:writing-plans"],
      implementer: [
        "superpowers:test-driven-development",
        "ponytail",
        "superpowers:verification-before-completion",
      ],
      implementer_ui: ["impeccable", "modern-web-guidance"],
      fixer: ["superpowers:systematic-debugging", "superpowers:verification-before-completion"],
      reviewer_simplicity: ["ponytail-review"],
      reviewer_testing: ["mattpocock:tdd", "superpowers:test-driven-development"],
      reviewer_architecture: ["mattpocock:codebase-design", "mattpocock:domain-modeling"],
      reviewer_correctness: ["ponytail-review", "superpowers:systematic-debugging"],
      reviewer_requirements: ["mattpocock:code-review"],
      reviewer_usability_ui: ["impeccable", "break-ui", "review-animations"],
    },
  },
  github: {
    publicRepo: true,
    laterLabel: "later",
    bugLabel: "bug",
    upgradeLabel: "enhancement",
    board: {
      enabled: false,
      projectNumber: null,
      owner: "",
      ownerType: "user",
      componentLabel: "component",
      exclusiveLabels: [],
      statusField: "Status",
      statuses: {
        backlog: "Backlog",
        ready: "Ready",
        inProgress: "In progress",
        inReview: "In review",
        done: "Done",
      },
    },
  },
});

/** Return the global servo state directory, honoring `SERVO_STATE_HOME` when set. */
export function stateHome(): string {
  const override = process.env.SERVO_STATE_HOME?.trim();
  return override && override.length > 0 ? override : join(homedir(), ".local", "state", "servo");
}

function asTable(value: unknown, label: string): Record<string, unknown> {
  requireCondition(
    typeof value === "object" && value !== null && !Array.isArray(value),
    `Config field "${label}" must be a TOML table.`,
  );
  return value as Record<string, unknown>;
}

function readOptionalTable(
  parent: Record<string, unknown>,
  key: string,
  prefix = "",
): Record<string, unknown> {
  const raw = parent[key];
  if (raw === undefined) {
    return {};
  }
  return asTable(raw, prefix ? `${prefix}.${key}` : key);
}

function readString(
  obj: Record<string, unknown>,
  key: string,
  fallback: string,
  label: string,
  allowEmpty = false,
): string {
  const raw = obj[key];
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    typeof raw === "string" && (allowEmpty || raw.trim().length > 0),
    allowEmpty
      ? `Config field "${label}" must be a string.`
      : `Config field "${label}" must be a non-empty string.`,
  );
  return raw.trim();
}

function readStringArray(
  obj: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
  label: string,
): string[] {
  const raw = obj[key];
  if (raw === undefined) {
    return [...fallback];
  }
  requireCondition(Array.isArray(raw), `Config field "${label}" must be an array of strings.`);
  return raw.map((item, idx) => {
    requireCondition(
      typeof item === "string" && item.trim().length > 0,
      `Config field "${label}[${idx}]" must be a non-empty string.`,
    );
    return item.trim();
  });
}

/** Groups may name roles that this repo doesn't have, so that the default fits every preset. */
function readReviewerGroups(
  rawReviewers: Record<string, unknown>,
  fallback: readonly (readonly string[])[],
): readonly (readonly string[])[] {
  const raw = rawReviewers.groups;
  if (raw === undefined) {
    return fallback;
  }
  const label = "reviewers.groups";
  requireCondition(Array.isArray(raw), `Config field "${label}" must be an array of role lists.`);
  const groups = raw.map((_, i) =>
    readStringArray({ group: raw[i] }, "group", [], `${label}[${i}]`),
  );
  const seen = new Set<string>();
  for (const role of groups.flat()) {
    requireCondition(!seen.has(role), `Config field "${label}" lists "${role}" twice.`);
    seen.add(role);
  }
  for (const [i, group] of groups.entries()) {
    // The joined names are the worker's role, which `servo dispatch record` limits.
    requireCondition(
      group.join(":").length <= 64,
      `Config field "${label}[${i}]" is longer than 64 characters when its roles are joined.`,
    );
  }
  return groups;
}

/** A glob that starts with "!" matches everything else, so it would let untested code count as tested. */
function readUntestedPaths(rawCi: Record<string, unknown>, fallback: readonly string[]): string[] {
  const globs = readStringArray(rawCi, "untested_paths", fallback, "ci.untested_paths");
  const excluding = globs.find((glob) => glob.startsWith("!"));
  requireCondition(
    excluding === undefined,
    `Config field "ci.untested_paths" can't exclude files: "${excluding}". List only the files that no CI job reads.`,
  );
  return globs;
}

function readBoolean(
  obj: Record<string, unknown>,
  key: string,
  fallback: boolean,
  label: string,
): boolean {
  const raw = obj[key];
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(typeof raw === "boolean", `Config field "${label}" must be a boolean.`);
  return raw;
}

function readPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  fallback: number,
  label: string,
): number {
  const raw = obj[key];
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    typeof raw === "number" && Number.isInteger(raw) && raw >= 1,
    `Config field "${label}" must be a positive integer.`,
  );
  return raw;
}

function readOptionalPositiveInt(
  obj: Record<string, unknown>,
  key: string,
  fallback: number | null,
  label: string,
): number | null {
  const raw = obj[key];
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    typeof raw === "number" && Number.isInteger(raw) && raw >= 1,
    `Config field "${label}" must be a positive integer.`,
  );
  return raw;
}

function readPortInt(
  obj: Record<string, unknown>,
  key: string,
  fallback: number,
  label: string,
): number {
  const raw = obj[key];
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    typeof raw === "number" && Number.isInteger(raw) && raw >= 1024 && raw <= 65535,
    `Config field "${label}" must be an integer between 1024 and 65535.`,
  );
  return raw;
}

function assertSafeRelativePath(value: string, label: string): string {
  const trimmed = value.trim();
  requireCondition(trimmed.length > 0, `Config path "${label}" must not be empty.`);
  requireCondition(
    !isAbsolute(trimmed) && !trimmed.startsWith("/") && !trimmed.startsWith("\\"),
    `Config path "${label}" must be a relative path.`,
  );
  const segments = trimmed.split(/[/\\]/);
  requireCondition(
    !segments.includes("..") && !posix.normalize(trimmed.replaceAll("\\", "/")).startsWith(".."),
    `Config path "${label}" must not contain ".." path traversal segments.`,
  );
  return trimmed;
}

function readRelativePath(
  obj: Record<string, unknown>,
  key: string,
  fallback: string,
  label: string,
): string {
  const raw = obj[key];
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    typeof raw === "string",
    `Config path "${label}" must be a non-empty relative path.`,
  );
  return assertSafeRelativePath(raw, label);
}

function readRelativePathArray(
  obj: Record<string, unknown>,
  key: string,
  fallback: readonly string[],
  label: string,
): string[] {
  const raw = obj[key];
  if (raw === undefined) {
    return [...fallback];
  }
  requireCondition(
    Array.isArray(raw),
    `Config field "${label}" must be an array of relative paths.`,
  );
  return raw.map((item, idx) => {
    requireCondition(
      typeof item === "string",
      `Config path "${label}[${idx}]" must be a non-empty relative path.`,
    );
    return assertSafeRelativePath(item, `${label}[${idx}]`);
  });
}

function readBranchKinds(obj: Record<string, unknown>, fallback: readonly string[]): string[] {
  const kinds = readStringArray(obj, "branch_kinds", fallback, "branch_kinds");
  requireCondition(
    kinds.length > 0,
    `Config field "branch_kinds" must contain at least one branch kind.`,
  );
  requireCondition(
    new Set(kinds).size === kinds.length,
    `Config field "branch_kinds" must not contain duplicate entries.`,
  );
  return kinds;
}

function readReviewerPreset(
  obj: Record<string, unknown>,
  fallback: ReviewerPreset,
): ReviewerPreset {
  const raw = obj.preset;
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    raw === "core" || raw === "full",
    `Config field "reviewers.preset" must be "core" or "full".`,
  );
  return raw;
}

function readBoardOwnerType(
  obj: Record<string, unknown>,
  fallback: BoardOwnerType,
): BoardOwnerType {
  const raw = obj.owner_type;
  if (raw === undefined) {
    return fallback;
  }
  requireCondition(
    raw === "user" || raw === "org",
    `Config field "github.board.owner_type" must be "user" or "org".`,
  );
  return raw;
}

function readStringMap(
  obj: Record<string, unknown>,
  key: string,
  base: Readonly<Record<string, string>>,
  label: string,
): Record<string, string> {
  const merged: Record<string, string> = { ...base };
  const raw = obj[key];
  if (raw === undefined) {
    return merged;
  }
  const table = asTable(raw, label);
  for (const [entryKey, entryVal] of Object.entries(table)) {
    requireCondition(
      typeof entryVal === "string" && entryVal.trim().length > 0,
      `Config field "${label}.${entryKey}" must be a non-empty string.`,
    );
    merged[entryKey] = entryVal.trim();
  }
  return merged;
}

function readStringArrayMap(
  obj: Record<string, unknown>,
  key: string,
  base: Readonly<Record<string, readonly string[]>>,
  label: string,
): Record<string, string[]> {
  const merged: Record<string, string[]> = {};
  for (const [k, v] of Object.entries(base)) {
    merged[k] = [...v];
  }
  const raw = obj[key];
  if (raw === undefined) {
    return merged;
  }
  const table = asTable(raw, label);
  for (const [entryKey, entryVal] of Object.entries(table)) {
    requireCondition(
      Array.isArray(entryVal),
      `Config field "${label}.${entryKey}" must be an array of strings.`,
    );
    merged[entryKey] = entryVal.map((item, idx) => {
      requireCondition(
        typeof item === "string" && item.trim().length > 0,
        `Config field "${label}.${entryKey}[${idx}]" must be a non-empty string.`,
      );
      return item.trim();
    });
  }
  return merged;
}

function normalizeProtectedPath(entry: string): string {
  return posix.normalize(entry.replaceAll("\\", "/")).replace(/\/+$/, "");
}

function ensureMandatoryProtected(rules: readonly string[], promptsDir: string): string[] {
  const result = [...rules];
  const normalized = new Set(result.map(normalizeProtectedPath));
  const mandatory = [".servo/config.toml", ".servo/skills", normalizeProtectedPath(promptsDir)];
  for (const entry of mandatory) {
    if (entry.length > 0 && !normalized.has(entry)) {
      result.push(entry);
      normalized.add(entry);
    }
  }
  return result;
}

function uniqueStrings(items: readonly string[]): string[] {
  return [...new Set(items)];
}

function parseTomlLayer(content: string, displayName: string): Record<string, unknown> {
  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(content);
  } catch {
    throw new Error(`Could not parse ${displayName} as valid TOML.`);
  }

  const raw = asTable(parsed, displayName);
  if (raw.schema_version !== undefined) {
    requireCondition(
      raw.schema_version === 1,
      `Unsupported ${displayName} schema_version; expected 1.`,
    );
  }
  return raw;
}

function inspectDirSafe(dirPath: string, displayName: string): boolean {
  let stat: Stats;
  try {
    stat = lstatSync(dirPath);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return false;
    }
    throw new Error(`Could not inspect ${displayName}.`, { cause: err });
  }
  requireCondition(
    !stat.isSymbolicLink() && stat.isDirectory(),
    `Refusing to load ${displayName} because its directory is not a regular directory.`,
  );
  return true;
}

function readOptionalTomlFile(
  parentDir: string,
  fileName: string,
  displayName: string,
): Record<string, unknown> | null {
  if (!inspectDirSafe(parentDir, displayName)) {
    return null;
  }

  const filePath = join(parentDir, fileName);
  let stat: Stats;
  try {
    stat = lstatSync(filePath);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw new Error(`Could not inspect ${displayName}.`, { cause: err });
  }

  requireCondition(
    !stat.isSymbolicLink() && stat.isFile(),
    `Refusing to load ${displayName} because it is not a regular file.`,
  );

  return parseTomlLayer(readFileSync(filePath, "utf8"), displayName);
}

function readRevisionTomlFile(root: string, revision: string): Record<string, unknown> | null {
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
    throw new Error(`Could not resolve config revision "${revision}".`);
  }

  const dirEntry = git(root, "ls-tree", resolvedRevision, "--", ".servo").trim();
  if (dirEntry.length === 0) {
    return null;
  }
  const dirMode = dirEntry.split(/\s+/, 1)[0];
  requireCondition(
    dirMode !== "120000" && dirMode === "040000",
    "Refusing to load .servo/config.toml because .servo is not a regular directory.",
  );

  const fileEntry = git(root, "ls-tree", resolvedRevision, "--", ".servo/config.toml").trim();
  if (fileEntry.length === 0) {
    return null;
  }
  const fileMode = fileEntry.split(/\s+/, 1)[0];
  requireCondition(
    fileMode !== "120000" && (fileMode === "100644" || fileMode === "100755"),
    "Refusing to load .servo/config.toml because it is not a regular file.",
  );

  const content = git(root, "show", `${resolvedRevision}:.servo/config.toml`);
  return parseTomlLayer(content, ".servo/config.toml");
}

function refExists(root: string, ref: string): boolean {
  try {
    git(root, "rev-parse", "--verify", "--end-of-options", `${ref}^{commit}`);
    return true;
  } catch {
    return false;
  }
}

function deriveDefaultRepoName(resolvedRoot: string): string {
  try {
    const commonDir = git(
      resolvedRoot,
      "rev-parse",
      "--path-format=absolute",
      "--git-common-dir",
    ).trim();
    if (commonDir.length > 0) {
      const candidate =
        basename(commonDir) === ".git" ? basename(dirname(commonDir)) : basename(commonDir, ".git");
      if (candidate.length > 0) {
        return candidate;
      }
    }
  } catch {
    // Fall back to the directory basename when outside a git repo or git fails.
  }
  return basename(resolvedRoot);
}

function initBaseWithDefaults(resolvedRoot: string): ServoConfig {
  const derivedName = deriveDefaultRepoName(resolvedRoot);
  requireCondition(derivedName.length > 0, "Repository root must have a non-empty directory name.");

  let config: ServoConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    name: derivedName,
  };

  const defaultsLayer = readOptionalTomlFile(stateHome(), "defaults.toml", "defaults.toml");
  if (defaultsLayer !== null) {
    // Only the repository itself can let Servo merge fixes without an approval.
    config = { ...applyLayer(config, defaultsLayer), fixes: config.fixes };
  }
  return config;
}

function isConfigDeclared(allowedRuleFiles: readonly string[] | undefined): boolean {
  if (!allowedRuleFiles) {
    return false;
  }
  return allowedRuleFiles.some(
    (entry) => posix.normalize(entry.replaceAll("\\", "/")) === ".servo/config.toml",
  );
}

function applyLayer(base: ServoConfig, raw: Record<string, unknown>): ServoConfig {
  const rawPaths = readOptionalTable(raw, "paths");
  const rawCi = readOptionalTable(raw, "ci");
  const rawReviewers = readOptionalTable(raw, "reviewers");
  const rawAgents = readOptionalTable(raw, "agents");
  const rawVerification = readOptionalTable(raw, "verification");
  const rawConcurrency = readOptionalTable(raw, "concurrency");
  const rawFixes = readOptionalTable(raw, "fixes");
  const rawHooks = readOptionalTable(raw, "hooks");
  const rawSkills = readOptionalTable(raw, "skills");
  const rawGithub = readOptionalTable(raw, "github");
  const rawBoard = readOptionalTable(rawGithub, "board", "github");
  const rawBoardStatuses = readOptionalTable(rawBoard, "statuses", "github.board");

  const preset = readReviewerPreset(rawReviewers, base.reviewers.preset);
  const activeCore = preset === "full" ? [...FULL_REVIEWERS] : [...CORE_REVIEWERS];
  const promptsDir = readRelativePath(
    rawReviewers,
    "prompts_dir",
    base.reviewers.promptsDir,
    "reviewers.prompts_dir",
  );

  return {
    schemaVersion: 1,
    name: readString(raw, "name", base.name, "name"),
    defaultBranch: readString(raw, "default_branch", base.defaultBranch, "default_branch"),
    branchKinds: readBranchKinds(raw, base.branchKinds),
    invariants: readStringArray(raw, "invariants", base.invariants, "invariants"),
    paths: {
      specsDir: readRelativePath(rawPaths, "specs_dir", base.paths.specsDir, "paths.specs_dir"),
      plansDir: readRelativePath(rawPaths, "plans_dir", base.paths.plansDir, "paths.plans_dir"),
      retrosDir: readRelativePath(rawPaths, "retros_dir", base.paths.retrosDir, "paths.retros_dir"),
      protectedRules: ensureMandatoryProtected(
        readRelativePathArray(
          rawPaths,
          "protected_rules",
          base.paths.protectedRules,
          "paths.protected_rules",
        ),
        promptsDir,
      ),
      forbiddenDelivery: readRelativePathArray(
        rawPaths,
        "forbidden_delivery",
        base.paths.forbiddenDelivery,
        "paths.forbidden_delivery",
      ),
    },
    ci: {
      workflow: readString(rawCi, "workflow", base.ci.workflow, "ci.workflow"),
      fastWorkflow: readString(
        rawCi,
        "fast_workflow",
        base.ci.fastWorkflow,
        "ci.fast_workflow",
        true,
      ),
      slowJobs: readStringArray(rawCi, "slow_jobs", base.ci.slowJobs, "ci.slow_jobs"),
      earlyReviewOnShortJobs: readBoolean(
        rawCi,
        "early_review_on_short_jobs",
        base.ci.earlyReviewOnShortJobs,
        "ci.early_review_on_short_jobs",
      ),
      untestedPaths: readUntestedPaths(rawCi, base.ci.untestedPaths),
    },
    reviewers: {
      preset,
      activeCore,
      extra: readStringArray(rawReviewers, "extra", base.reviewers.extra, "reviewers.extra"),
      promptsDir,
      followUpWholePr: readStringArray(
        rawReviewers,
        "follow_up_whole_pr",
        base.reviewers.followUpWholePr,
        "reviewers.follow_up_whole_pr",
      ),
      holdRoles: readStringArray(
        rawReviewers,
        "hold_roles",
        base.reviewers.holdRoles,
        "reviewers.hold_roles",
      ),
      groups: readReviewerGroups(rawReviewers, base.reviewers.groups),
      maxParallel: readPositiveInt(
        rawReviewers,
        "max_parallel",
        base.reviewers.maxParallel,
        "reviewers.max_parallel",
      ),
    },
    agents: {
      default: readString(rawAgents, "default", base.agents.default, "agents.default"),
      failover: readString(rawAgents, "failover", base.agents.failover, "agents.failover"),
      planCheckers: readStringArray(
        rawAgents,
        "plan_checkers",
        base.agents.planCheckers,
        "agents.plan_checkers",
      ),
      leanWorkers: readBoolean(
        rawAgents,
        "lean_workers",
        base.agents.leanWorkers,
        "agents.lean_workers",
      ),
      roles: readStringMap(rawAgents, "roles", base.agents.roles, "agents.roles"),
    },
    verification: (() => {
      const portsPerWorktree = readPositiveInt(
        rawVerification,
        "ports_per_worktree",
        base.verification.portsPerWorktree,
        "verification.ports_per_worktree",
      );
      const portRangeStart = readPortInt(
        rawVerification,
        "port_range_start",
        base.verification.portRangeStart,
        "verification.port_range_start",
      );
      const portRangeEnd = readPortInt(
        rawVerification,
        "port_range_end",
        base.verification.portRangeEnd,
        "verification.port_range_end",
      );
      requireCondition(
        portRangeEnd - portRangeStart + 1 >= portsPerWorktree,
        `Config field "verification.port_range_end" (${portRangeEnd}) minus "verification.port_range_start" (${portRangeStart}) plus 1 must be at least "verification.ports_per_worktree" (${portsPerWorktree}).`,
      );
      return {
        surfaces: readStringArray(
          rawVerification,
          "surfaces",
          base.verification.surfaces,
          "verification.surfaces",
        ),
        allowedAppBundleIds: readStringArray(
          rawVerification,
          "allowed_app_bundle_ids",
          base.verification.allowedAppBundleIds,
          "verification.allowed_app_bundle_ids",
        ),
        emulators: readStringArray(
          rawVerification,
          "emulators",
          base.verification.emulators,
          "verification.emulators",
        ),
        portsPerWorktree,
        portRangeStart,
        portRangeEnd,
      };
    })(),
    concurrency: {
      maxDeliveries: readPositiveInt(
        rawConcurrency,
        "max_deliveries",
        base.concurrency.maxDeliveries,
        "concurrency.max_deliveries",
      ),
    },
    fixes: {
      maxIssues:
        rawFixes.max_issues === 0
          ? 0
          : readPositiveInt(rawFixes, "max_issues", base.fixes.maxIssues, "fixes.max_issues"),
      maxLines: readPositiveInt(rawFixes, "max_lines", base.fixes.maxLines, "fixes.max_lines"),
    },
    hooks: {
      prePlanCheck: readStringArray(
        rawHooks,
        "pre_plan_check",
        base.hooks.prePlanCheck,
        "hooks.pre_plan_check",
      ),
      preReady: readStringArray(rawHooks, "pre_ready", base.hooks.preReady, "hooks.pre_ready"),
      preLand: readStringArray(rawHooks, "pre_land", base.hooks.preLand, "hooks.pre_land"),
    },
    skills: {
      uiGlobs: readStringArray(rawSkills, "ui_globs", base.skills.uiGlobs, "skills.ui_globs"),
      required: readStringArrayMap(rawSkills, "required", base.skills.required, "skills.required"),
      recommended: readStringArrayMap(
        rawSkills,
        "recommended",
        base.skills.recommended,
        "skills.recommended",
      ),
    },
    github: {
      publicRepo: readBoolean(
        rawGithub,
        "public_repo",
        base.github.publicRepo,
        "github.public_repo",
      ),
      laterLabel: readString(
        rawGithub,
        "later_label",
        base.github.laterLabel,
        "github.later_label",
      ),
      bugLabel: readString(rawGithub, "bug_label", base.github.bugLabel, "github.bug_label"),
      upgradeLabel: readString(
        rawGithub,
        "upgrade_label",
        base.github.upgradeLabel,
        "github.upgrade_label",
      ),
      board: {
        enabled: readBoolean(
          rawBoard,
          "enabled",
          base.github.board.enabled,
          "github.board.enabled",
        ),
        projectNumber: readOptionalPositiveInt(
          rawBoard,
          "project_number",
          base.github.board.projectNumber,
          "github.board.project_number",
        ),
        owner: readString(rawBoard, "owner", base.github.board.owner, "github.board.owner", true),
        ownerType: readBoardOwnerType(rawBoard, base.github.board.ownerType),
        componentLabel: readString(
          rawBoard,
          "component_label",
          base.github.board.componentLabel,
          "github.board.component_label",
        ),
        exclusiveLabels: readStringArray(
          rawBoard,
          "exclusive_labels",
          base.github.board.exclusiveLabels,
          "github.board.exclusive_labels",
        ),
        statusField: readString(
          rawBoard,
          "status_field",
          base.github.board.statusField,
          "github.board.status_field",
        ),
        statuses: {
          backlog: readString(
            rawBoardStatuses,
            "backlog",
            base.github.board.statuses.backlog,
            "github.board.statuses.backlog",
          ),
          ready: readString(
            rawBoardStatuses,
            "ready",
            base.github.board.statuses.ready,
            "github.board.statuses.ready",
          ),
          inProgress: readString(
            rawBoardStatuses,
            "in_progress",
            base.github.board.statuses.inProgress,
            "github.board.statuses.in_progress",
          ),
          inReview: readString(
            rawBoardStatuses,
            "in_review",
            base.github.board.statuses.inReview,
            "github.board.statuses.in_review",
          ),
          done: readString(
            rawBoardStatuses,
            "done",
            base.github.board.statuses.done,
            "github.board.statuses.done",
          ),
        },
      },
    },
  };
}

/** Load, merge defaults with optional user defaults.toml and repo .servo/config.toml, validate, and freeze. */
export function loadConfig(root: string): ServoConfig {
  const resolvedRoot = resolve(root);
  let config = initBaseWithDefaults(resolvedRoot);

  const repoLayer = readOptionalTomlFile(
    join(resolvedRoot, ".servo"),
    "config.toml",
    ".servo/config.toml",
  );
  if (repoLayer !== null) {
    config = applyLayer(config, repoLayer);
  }

  return deepFreeze(config);
}

/** Load repo config at a trusted git revision, validating both `.servo` and `.servo/config.toml` are not symlinks. */
export function loadConfigAt(root: string, revision: string): ServoConfig {
  const resolvedRoot = resolve(root);
  let config = initBaseWithDefaults(resolvedRoot);

  const repoLayer = readRevisionTomlFile(resolvedRoot, revision);
  if (repoLayer !== null) {
    config = applyLayer(config, repoLayer);
  }

  return deepFreeze(config);
}

/**
 * Load trusted delivery config from `baseRevision` (or `origin/<defaultBranch>` / `<defaultBranch>` when no run exists yet).
 * When `.servo/config.toml` is explicitly declared in `allowedRuleFiles`, branch hooks/reviewers/invariants are layered on,
 * while base `protectedRules` (including `.servo/config.toml`) and base `forbiddenDelivery` can never be weakened.
 */
export function loadBaseConfig(
  root: string,
  baseRevision?: string,
  allowedRuleFiles?: readonly string[],
): ServoConfig {
  const resolvedRoot = resolve(root);
  let baseConfig: ServoConfig;

  if (baseRevision && baseRevision.trim().length > 0) {
    baseConfig = loadConfigAt(resolvedRoot, baseRevision);
  } else {
    const defaultsConfig = initBaseWithDefaults(resolvedRoot);
    const defaultBranch = defaultsConfig.defaultBranch;
    const remoteRef = `refs/remotes/origin/${defaultBranch}`;
    const localRef = `refs/heads/${defaultBranch}`;
    if (refExists(resolvedRoot, remoteRef)) {
      baseConfig = loadConfigAt(resolvedRoot, remoteRef);
    } else if (refExists(resolvedRoot, localRef)) {
      baseConfig = loadConfigAt(resolvedRoot, localRef);
    } else {
      baseConfig = deepFreeze(defaultsConfig);
    }
  }

  if (!isConfigDeclared(allowedRuleFiles)) {
    return baseConfig;
  }

  const branchConfig = loadConfig(resolvedRoot);
  return deepFreeze({
    ...structuredClone(branchConfig),
    paths: {
      ...structuredClone(branchConfig.paths),
      protectedRules: ensureMandatoryProtected(
        ensureMandatoryProtected(
          uniqueStrings([...baseConfig.paths.protectedRules, ...branchConfig.paths.protectedRules]),
          baseConfig.reviewers.promptsDir,
        ),
        branchConfig.reviewers.promptsDir,
      ),
      forbiddenDelivery: uniqueStrings([
        ...baseConfig.paths.forbiddenDelivery,
        ...branchConfig.paths.forbiddenDelivery,
      ]),
    },
  });
}
