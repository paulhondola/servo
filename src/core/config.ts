import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join, posix, resolve } from "node:path";

import { requireCondition } from "../adapters/git.ts";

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
}

export interface ServoReviewersConfig {
  preset: ReviewerPreset;
  activeCore: readonly string[];
  extra: readonly string[];
  promptsDir: string;
  followUpWholePr: readonly string[];
  holdRoles: readonly string[];
  maxParallel: number;
}

export interface ServoAgentsConfig {
  default: string;
  failover: string;
  planCheckers: readonly string[];
  roles: Readonly<Record<string, string>>;
}

export interface ServoVerificationConfig {
  surfaces: readonly string[];
  allowedAppBundleIds: readonly string[];
  emulators: readonly string[];
  portsPerWorktree: number;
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

export interface ServoGithubBoardConfig {
  enabled: boolean;
  projectNumber: number | null;
  owner: string;
  componentLabel: string;
  exclusiveLabels: readonly string[];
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
    protectedRules: ["AGENTS.md", "CLAUDE.md", ".github", ".servo/config.toml"],
    forbiddenDelivery: [".servo/hooks", ".mcp.json"],
  },
  ci: {
    workflow: "ci.yml",
    fastWorkflow: "",
    slowJobs: [],
    earlyReviewOnShortJobs: true,
  },
  reviewers: {
    preset: "core",
    activeCore: [...CORE_REVIEWERS],
    extra: [],
    promptsDir: ".servo/reviewers",
    followUpWholePr: ["requirements", "security"],
    holdRoles: ["correctness", "requirements", "testing"],
    maxParallel: 4,
  },
  agents: {
    default: "claude",
    failover: "antigravity",
    planCheckers: [],
    roles: {},
  },
  verification: {
    surfaces: [],
    allowedAppBundleIds: [],
    emulators: [],
    portsPerWorktree: 10,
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
      fixer: [
        "superpowers:systematic-debugging",
        "superpowers:verification-before-completion",
      ],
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
      componentLabel: "component",
      exclusiveLabels: [],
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

function readOptionalTable(parent: Record<string, unknown>, key: string, prefix = ""): Record<string, unknown> {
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
  requireCondition(Array.isArray(raw), `Config field "${label}" must be an array of relative paths.`);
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
  requireCondition(kinds.length > 0, `Config field "branch_kinds" must contain at least one branch kind.`);
  requireCondition(
    new Set(kinds).size === kinds.length,
    `Config field "branch_kinds" must not contain duplicate entries.`,
  );
  return kinds;
}

function readReviewerPreset(obj: Record<string, unknown>, fallback: ReviewerPreset): ReviewerPreset {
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

function readOptionalTomlFile(filePath: string, displayName: string): Record<string, unknown> | null {
  let stat;
  try {
    stat = lstatSync(filePath);
  } catch (err: unknown) {
    if (err && typeof err === "object" && "code" in err && err.code === "ENOENT") {
      return null;
    }
    throw new Error(`Could not inspect ${displayName}.`);
  }

  requireCondition(
    !stat.isSymbolicLink() && stat.isFile(),
    `Refusing to load ${displayName} because it is not a regular file.`,
  );

  let parsed: unknown;
  try {
    parsed = Bun.TOML.parse(readFileSync(filePath, "utf8"));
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

function applyLayer(base: ServoConfig, raw: Record<string, unknown>): ServoConfig {
  const rawPaths = readOptionalTable(raw, "paths");
  const rawCi = readOptionalTable(raw, "ci");
  const rawReviewers = readOptionalTable(raw, "reviewers");
  const rawAgents = readOptionalTable(raw, "agents");
  const rawVerification = readOptionalTable(raw, "verification");
  const rawHooks = readOptionalTable(raw, "hooks");
  const rawSkills = readOptionalTable(raw, "skills");
  const rawGithub = readOptionalTable(raw, "github");
  const rawBoard = readOptionalTable(rawGithub, "board", "github");

  const preset = readReviewerPreset(rawReviewers, base.reviewers.preset);
  const activeCore = preset === "full" ? [...FULL_REVIEWERS] : [...CORE_REVIEWERS];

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
      protectedRules: readRelativePathArray(
        rawPaths,
        "protected_rules",
        base.paths.protectedRules,
        "paths.protected_rules",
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
      fastWorkflow: readString(rawCi, "fast_workflow", base.ci.fastWorkflow, "ci.fast_workflow", true),
      slowJobs: readStringArray(rawCi, "slow_jobs", base.ci.slowJobs, "ci.slow_jobs"),
      earlyReviewOnShortJobs: readBoolean(
        rawCi,
        "early_review_on_short_jobs",
        base.ci.earlyReviewOnShortJobs,
        "ci.early_review_on_short_jobs",
      ),
    },
    reviewers: {
      preset,
      activeCore,
      extra: readStringArray(rawReviewers, "extra", base.reviewers.extra, "reviewers.extra"),
      promptsDir: readRelativePath(
        rawReviewers,
        "prompts_dir",
        base.reviewers.promptsDir,
        "reviewers.prompts_dir",
      ),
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
      roles: readStringMap(rawAgents, "roles", base.agents.roles, "agents.roles"),
    },
    verification: {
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
      portsPerWorktree: readPositiveInt(
        rawVerification,
        "ports_per_worktree",
        base.verification.portsPerWorktree,
        "verification.ports_per_worktree",
      ),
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
      publicRepo: readBoolean(rawGithub, "public_repo", base.github.publicRepo, "github.public_repo"),
      laterLabel: readString(rawGithub, "later_label", base.github.laterLabel, "github.later_label"),
      bugLabel: readString(rawGithub, "bug_label", base.github.bugLabel, "github.bug_label"),
      upgradeLabel: readString(
        rawGithub,
        "upgrade_label",
        base.github.upgradeLabel,
        "github.upgrade_label",
      ),
      board: {
        enabled: readBoolean(rawBoard, "enabled", base.github.board.enabled, "github.board.enabled"),
        projectNumber: readOptionalPositiveInt(
          rawBoard,
          "project_number",
          base.github.board.projectNumber,
          "github.board.project_number",
        ),
        owner: readString(rawBoard, "owner", base.github.board.owner, "github.board.owner", true),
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
      },
    },
  };
}

/** Load, merge defaults with optional user defaults.toml and repo .servo/config.toml, validate, and freeze. */
export function loadConfig(root: string): ServoConfig {
  const resolvedRoot = resolve(root);
  const derivedName = basename(resolvedRoot);
  requireCondition(derivedName.length > 0, "Repository root must have a non-empty directory name.");

  let config: ServoConfig = {
    ...structuredClone(DEFAULT_CONFIG),
    name: derivedName,
  };

  const defaultsPath = join(stateHome(), "defaults.toml");
  const defaultsLayer = readOptionalTomlFile(defaultsPath, "defaults.toml");
  if (defaultsLayer !== null) {
    config = applyLayer(config, defaultsLayer);
  }

  const repoConfigPath = join(resolvedRoot, ".servo", "config.toml");
  const repoLayer = readOptionalTomlFile(repoConfigPath, ".servo/config.toml");
  if (repoLayer !== null) {
    config = applyLayer(config, repoLayer);
  }

  return deepFreeze(config);
}
