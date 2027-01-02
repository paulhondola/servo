import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import {
  branch,
  fetchMain,
  git,
  head,
  isAncestor,
  isClean,
  mergeConflicts,
  ownMerge,
  requireCondition,
} from "../adapters/git.ts";
import { parseCardKey, sameCard } from "../adapters/board.ts";
import { runHooks } from "../adapters/hooks.ts";
import { findApproval, repoKey, requireApproval } from "./approvals.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import { deliveries, keptSlots, usedSlots } from "./deliveries.ts";
import {
  endWaiting,
  isFix,
  readQueue,
  reservedFix,
  reservedStart,
  settleStart,
  waitingCard,
} from "./queue.ts";
import { withWritableResourcesDb } from "./resources.ts";
import {
  cardKeys,
  extractTaskSection,
  parsePlan,
  parseSpec,
  type DocumentHeaders,
  type Plan,
} from "./plan.ts";
import {
  matchesUiGlobs,
  parseSkillTrailers,
  resolveSkillsForRole,
  validateSkillEvidence,
  type SkillEvidenceEntry,
} from "./skills.ts";
import {
  bindWorkspacePlan,
  phaseWorkspace,
  stateDirectory,
  workspaceRoots,
  worktreesByBranch,
  type DeliveryMode,
} from "./workspace.ts";

export interface CiRecord {
  head: string;
  result: "passed" | "failed";
  runId: number;
  attempt: number;
}

export interface Finding {
  severity: "blocker" | "advice";
  role: string;
  where: string;
  problem: string;
  waived?: string;
  breaks?: string[];
  /** The change adds or worsens this bug, so it must be fixed before merging. */
  addedBug?: boolean;
  deferred?: string;
}

export interface Review {
  head: string;
  mergeBase: string;
  /** The spec version that the reviewers read. */
  specBlob?: string;
  coverage: {
    role: string;
    head: string;
    status: string;
    evidence: string;
    skills_applied?: SkillEvidenceEntry[];
  }[];
  findings: Finding[];
}

export type RoundKind = "plan" | "ci" | "review";

/** A merge of the default branch that an agent has to finish. */
export interface Resolving {
  target: string;
  conflicts: string[];
}

export interface Landing {
  reviewed: string;
  laps: number;
  fixed: ("ci" | "review")[];
  hold?: string;
  /** The hold reviewers read every conflict that an agent resolved, and left no blocker open. */
  checked?: true;
  resolving?: Resolving;
  /** The owner agreed to merge the held PR at `head`. */
  ok?: { head: string; item: string; questionEvent: string; answerEvent: string };
}

export interface RecordedDispatch {
  dispatchId: string;
  step: string;
  role: string;
  agent?: string;
  model?: string;
  specFile?: string;
  /** The run's head when the worker started. */
  head?: string;
  recordedAt: string;
}

/** A pull request that was merged into the default branch. */
export interface MergedPr {
  number: number;
  branch: string;
  mergedAt: string;
  commit: string;
}

/** A dependency from "Lands after" that merged after the plan was bound. */
export type Landed = Pick<MergedPr, "number" | "commit">;

export interface HistoryEvent {
  at: string;
  head: string;
  command: string[];
  refused?: string;
  outcome?: unknown;
  ci?: unknown;
  review?: unknown;
}

export interface Run {
  mode: DeliveryMode;
  spec?: string;
  specBlob?: string;
  plan?: string;
  planBlob?: string;
  /** When the plan passed its full check. Dependencies that merge later need another look at it. */
  planBoundAt?: string;
  /** The PRs of dependencies that merged later, and that the plan was already checked against. */
  checkedPrs?: number[];
  /** The open check of a bound plan against `landed`, with the plan and the head it started from. */
  recheck?: { planBlob: string; head: string; landed: Landed[] };
  itemId?: string;
  /** Started from a `servo next` reservation, so Servo may resume it before its item is bound. */
  queued?: true;
  /** The one card this run builds, as registered or as named by its spec or plan. */
  card?: string;
  allowedRuleFiles: string[];
  reviewPlan: boolean;
  planReviewed: boolean;
  autoMerge: boolean;
  branch: string;
  base: string;
  start: string;
  /** Where the run took a newer version of its spec, if it did. */
  specFrom?: string;
  head: string;
  rounds: Record<RoundKind, { heads: string[]; limit: number }>;
  notes: string[];
  ci: CiRecord | null;
  review: Review | null;
  done: boolean;
  pr?: { url: string; number: number };
  readyPending?: boolean;
  landing?: Landing;
  update?: Resolving;
  resolved?: string[];
  /** The small bugs that this run fixes with the permission of `[fixes]` instead of an approval. */
  fixes?: number[];
  /** The flaky test whose fix this run waits for. Counts only while the card waits: `park` sets or clears it. */
  flaky?: number;
  /** Why only the owner can clear a conflict of this run, whether or not it is resolved yet. */
  ownerConflict?: string;
  dispatches?: RecordedDispatch[];
  historyFile?: string;
}

export type Next =
  | { step: "plan" }
  | { step: "check-plan"; plan: string; landed?: Landed[] }
  | { step: "review-plan"; plan: string }
  | { step: "task" | "check-task"; task: number; title: string }
  | { step: "fix-ci"; runId: number; attempt: number; blockers?: Finding[] }
  | { step: "fix-review"; blockers: Finding[] }
  | { step: "ask"; reason: string }
  | { step: "resolve"; target: string; conflicts: string[] }
  | { step: "held"; reason: string; blockers: Finding[] }
  | { step: "review"; since?: string }
  | { step: "check-fix" | "update" | "publish" | "ci" | "ready" | "land" | "done" };

export interface PullRequestLike {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  baseRefName: string;
  headRefOid: string;
}

export interface Status {
  mode: DeliveryMode;
  spec?: string;
  plan?: string;
  itemId?: string;
  branch: string;
  head: string;
  dirty: boolean;
  next: Next;
  rounds: Run["rounds"];
  notes: string[];
  /** Notes that wait for the owner's decision, each with its number. */
  undecided?: string[];
  pr: PullRequestLike | null;
  landing?: Landing;
  resolved?: string[];
  fixes?: number[];
  deferred?: Finding[];
  /** What went wrong without stopping the work. */
  warnings?: string[];
}

const KNOWN_GAP = /\bKnown gap:/;
const SPEC_DIFFERENCE = /\bDiffers from the spec:/;
const NEEDS_DECISION = /\b(?:Differs from the spec|Known gap):/;
const DECIDED = /^Decided (\d+):/;
const KNOWN_GAP_PARTS = /^(.*?)\bToday:(.*?)\bAfter this change:(.*)$/s;
const RULE_FILES_LINE = /^\*\*Rule files changed(?::\*\*|\*\*:)/;

export const BASE_LIMITS: Record<RoundKind, number> = { plan: 3, ci: 3, review: 2 };

function recordPath(root: string): string {
  return join(stateDirectory(root), "run.json");
}

function planAt(root: string, revision: string, path: string): Plan {
  return parsePlan(git(root, "show", `${revision}:${path}`));
}

function changedPaths(root: string, base: string, paths: readonly string[]): string[] {
  if (paths.length === 0) {
    return [];
  }
  return git(root, "diff", "--name-only", "--no-renames", "-z", base, "HEAD", "--", ...paths)
    .split("\0")
    .filter(Boolean);
}

/** Whether a reviewer covered its scope. A `partial` or `failed` one didn't. */
export function hasRead(entry: Review["coverage"][number]): boolean {
  return ["reviewed", "no applicable change"].includes(entry.status.trim().toLowerCase());
}

export const CONFLICT_HOLD = "conflict resolved by an agent";
export const BLOCKER_HOLD = "open review blockers remain";
const FIX_HOLD = "fixed after merging";
/** Servo didn't see such a conflict, so it can't tell what it touched. */
const OUTSIDE = "a conflict was resolved outside Servo's steps";

/** What an agent changed while landing needs the hold reviewers. Every other reason needs the owner. */
export function reviewersCanClear(run: Run, config: ServoConfig): boolean {
  const hold = run.landing?.hold;
  return (
    !run.ownerConflict &&
    config.reviewers.holdRoles.length > 0 &&
    (hold === CONFLICT_HOLD || hold === BLOCKER_HOLD || Boolean(hold?.startsWith(FIX_HOLD)))
  );
}

/** Why the conflicts of this run hold the PR, or `null` if they don't. */
export function conflictHold(run: Run): string | null {
  return (
    run.ownerConflict ?? (run.resolved?.length && !run.landing?.checked ? CONFLICT_HOLD : null)
  );
}

/**
 * Why only the owner can clear a conflict of `ours` with `target`, or `undefined`. `reported` is what
 * the pre-land hooks said, and `merge` is the commit that resolved it, once there is one.
 */
export function ownerOnly(
  root: string,
  config: ServoConfig,
  ours: string,
  target: string,
  reported: readonly string[],
  merge?: string,
): string | undefined {
  if (reported.length > 0) {
    return `an agent resolved a conflict that a pre-land hook reported: ${[...new Set(reported)].join(", ")}`;
  }
  const guarded = ["--", ...protectedPaths(config), ...config.paths.forbiddenDelivery];
  const list = (...args: string[]): string[] =>
    git(root, ...args, "--name-only", "--no-renames", "-z", ...guarded)
      .split("\0")
      .filter(Boolean);
  const differs = new Set(list("diff", ours, target));
  const files = new Set([
    ...mergeConflicts(root, ours, target).filter((file) => differs.has(file)),
    // A resolution may also change a protected file that had no conflict.
    ...(merge ? list("show", "--remerge-diff", "--format=", merge) : []),
  ]);
  return files.size > 0
    ? `an agent resolved a conflict in a protected file: ${[...files].join(", ")}`
    : undefined;
}

function protectedPaths(config: ServoConfig): string[] {
  const { protectedRules } = config.paths;
  return protectedRules.some(
    (entry) => posix.normalize(entry.replaceAll("\\", "/")) === ".servo/config.toml",
  )
    ? [...protectedRules]
    : [...protectedRules, ".servo/config.toml"];
}

function normalizeDir(dir: string): string {
  return posix.normalize(dir).replace(/\/+$/, "");
}

function checkArtifactPath(path: string, kind: "spec" | "plan", config: ServoConfig): void {
  const dir = normalizeDir(kind === "spec" ? config.paths.specsDir : config.paths.plansDir);
  requireCondition(
    typeof path === "string" && path.length > 0 && !path.includes("\0") && !path.includes("\\"),
    `Invalid ${kind} path: ${path}.`,
  );
  requireCondition(
    !isAbsolute(path) && !path.startsWith("/"),
    `Invalid ${kind} path: ${path} must be relative.`,
  );
  const segments = path.split("/");
  requireCondition(
    !segments.includes("..") &&
      !segments.includes(".") &&
      segments.every((segment) => segment.length > 0),
    `Invalid ${kind} path: ${path} contains invalid path segments.`,
  );
  requireCondition(
    path.startsWith(`${dir}/`) && path.endsWith(".md") && basename(path).length > 3,
    `Invalid ${kind} path: ${path} must be a .md file under ${dir}.`,
  );
}

/** Infer delivery mode (`"full"` or `"fast"`) from an artifact path, matching the more specific prefix first and consulting `workspaceMode` when `specsDir === plansDir`. */
export function inferArtifactMode(
  path: string,
  config: ServoConfig,
  workspaceMode?: DeliveryMode,
): DeliveryMode | null {
  const normalized = path.replace(/\\/g, "/");
  const specsDir = normalizeDir(config.paths.specsDir);
  const plansDir = normalizeDir(config.paths.plansDir);
  const inSpecs = normalized.startsWith(`${specsDir}/`);
  const inPlans = normalized.startsWith(`${plansDir}/`);
  if (inSpecs && inPlans) {
    if (specsDir.length > plansDir.length) {
      return "full";
    }
    if (plansDir.length > specsDir.length) {
      return "fast";
    }
    return workspaceMode ?? null;
  }
  if (inSpecs) {
    return "full";
  }
  if (inPlans) {
    return "fast";
  }
  return null;
}

/** Infer artifact kind (`"spec"` or `"plan"`) from an artifact path using `inferArtifactMode`. */
export function inferArtifactKind(
  path: string,
  config: ServoConfig,
  workspaceMode?: DeliveryMode,
): "spec" | "plan" {
  const mode = inferArtifactMode(path, config, workspaceMode) ?? workspaceMode;
  return mode === "fast" ? "plan" : "spec";
}

function assertRegularFile(
  root: string,
  path: string,
  kind: "spec" | "plan",
  allowMissing = false,
): void {
  const segments = path.split("/");
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    const segment = segments[i]!;
    current = join(current, segment);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(current);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        if (allowMissing) {
          return;
        }
        throw new Error(`There is no ${kind} at ${path}.`, { cause: error });
      }
      throw error;
    }
    const isLeaf = i === segments.length - 1;
    const label = isLeaf ? path : segments.slice(0, i + 1).join("/");
    requireCondition(!stat.isSymbolicLink(), `Invalid ${kind} path: ${label} is a symlink.`);
    if (isLeaf) {
      requireCondition(stat.isFile(), `Invalid ${kind} path: ${path} is not a regular file.`);
    } else {
      requireCondition(stat.isDirectory(), `Invalid ${kind} path: ${label} is not a directory.`);
    }
  }
}

function checkPlan({ tasks, stray }: Plan): void {
  requireCondition(
    tasks.length > 0 && stray === 0 && tasks.every((item) => item.marks.length > 0),
    "Every box must sit under a numbered task, and every task needs a box.",
  );
  const duplicate = tasks.find(
    (item, index) => tasks.findIndex((other) => other.number === item.number) !== index,
  );
  requireCondition(!duplicate, `Task ${duplicate?.number} appears twice.`);
}

function readCommittedFile(root: string, path: string, kind: "spec" | "plan"): string {
  const segments = path.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i + 1).join("/");
    const isLeaf = i === segments.length - 1;
    let entry: string;
    try {
      entry = git(root, "ls-tree", "HEAD", "--", prefix).trim();
    } catch {
      throw new Error(`The ${kind} isn't committed on this branch: ${path}.`);
    }
    requireCondition(entry.length > 0, `The ${kind} isn't committed on this branch: ${path}.`);
    const mode = entry.split(/\s+/, 1)[0];
    requireCondition(mode !== "120000", `Invalid ${kind} path: ${prefix} is a symlink.`);
    if (isLeaf) {
      requireCondition(
        mode === "100644" || mode === "100755",
        `Invalid ${kind} path: ${path} is not a regular file.`,
      );
    } else {
      requireCondition(mode === "040000", `Invalid ${kind} path: ${prefix} is not a directory.`);
    }
  }
  return git(root, "show", `HEAD:${path}`);
}

function readCommittedPlan(root: string, path: string): Plan {
  return parsePlan(readCommittedFile(root, path, "plan"));
}

/** Return the blob of `filePath` at `rev`, or `null` if it has none. */
export function blobAt(root: string, rev: string, filePath: string): string | null {
  try {
    return git(root, "rev-parse", `${rev}:${filePath}`).trim();
  } catch {
    return null;
  }
}

/**
 * The card's own commits left its spec alone. A card that inherited its spec from the default branch
 * follows that branch's newer versions, and may not put an older one back over them.
 */
export function specStands(root: string, run: Run, defaultBranch: string): boolean {
  if (!run.spec || !run.specBlob) {
    return false;
  }
  const blobAtBase = (rev: string): string | null => {
    try {
      const base = git(root, "merge-base", `origin/${defaultBranch}`, rev).trim();
      return blobAt(root, base, run.spec!);
    } catch {
      return null;
    }
  };
  const current = blobAt(root, "HEAD", run.spec);
  const inherited = blobAtBase(run.specFrom ?? run.start) === run.specBlob;
  return current !== null && current === (inherited ? blobAtBase("HEAD") : run.specBlob);
}

function checkSpecUnchanged(root: string, run: Run): void {
  if (run.mode !== "full") {
    return;
  }
  requireCondition(
    Boolean(run.spec && run.specBlob),
    "Full-mode run is missing its approved spec binding.",
  );
  readCommittedFile(root, run.spec!, "spec");
  const { defaultBranch } = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  requireCondition(specStands(root, run, defaultBranch), "The spec changed since it was approved.");
}

function checkPlanRuleSubset(plan: Plan, allowedRuleFiles: readonly string[]): void {
  const allowed = new Set(allowedRuleFiles);
  const undeclared = plan.headers.ruleFiles.find((filePath) => !allowed.has(filePath));
  requireCondition(
    !undeclared,
    `The plan declares a protected rule file absent from the approved spec: ${undeclared}.`,
  );
}

/** Require an approval of the exact artifact. A component's covers only the default branch's own version. */
function requireStartApproval(
  root: string,
  path: string,
  blob: string,
  mode: DeliveryMode,
  card: string | undefined,
  defaultBranch: string,
): ReturnType<typeof requireApproval> {
  const approval = requireApproval(root, branch(root), path, blob, mode, card);
  if ("component" in approval) {
    const base = git(root, "merge-base", `origin/${defaultBranch}`, "HEAD").trim();
    requireCondition(
      blobAt(root, "HEAD", path) === blobAt(root, base, path),
      `The approval of component #${approval.component} covers ${path} from the default branch, and this branch's version differs from origin/${defaultBranch}.`,
    );
  }
  return approval;
}

/** Whether `text` contains `path` as a whole path, and not as the end of a longer one. */
function namesPath(text: string, path: string): boolean {
  for (let at = text.indexOf(path); at >= 0; at = text.indexOf(path, at + 1)) {
    const before = text.slice(0, at).replace(/(?<![\w./-])\.\/$/, "");
    const after = text.slice(at + path.length);
    if (!/[\w./-]$/.test(before) && !/^(?:[\w/-]|\.\w)/.test(after)) {
      return true;
    }
  }
  return false;
}

/** Refuse a plan that names a file which another worktree of the repository is changing. */
function requireFreeFiles(root: string, text: string, defaultBranch: string): void {
  const own = realpathSync(root);
  for (const [name, worktree] of worktreesByBranch(root)) {
    if (!existsSync(worktree) || realpathSync(worktree) === own) {
      continue;
    }
    const changed = [
      git(worktree, "diff", "--name-only", "--no-renames", "-z", `origin/${defaultBranch}...HEAD`),
      git(worktree, "diff", "--name-only", "--no-renames", "-z", "HEAD"),
      git(worktree, "ls-files", "--others", "--exclude-standard", "-z"),
    ].flatMap((list) => list.split("\0").filter(Boolean));
    const file = changed.find((path) => namesPath(text, path));
    requireCondition(
      file === undefined,
      `The plan names ${file}, which the worktree of ${name} is changing.`,
    );
  }
}

/** The bugs that a plan may fix without an approval, because the default branch allows it and Servo reserved them. */
function permittedFixes(root: string, path: string, card: string, defaultBranch: string): number[] {
  const text = readCommittedFile(root, path, "plan");
  const { headers, tasks } = parsePlan(text);
  const { ruleFiles, approvedRuns } = headers;
  const fixes = [...new Set(headers.fixes)];
  requireCondition(
    loadBaseConfig(root).fixes.maxIssues > 0,
    `Servo may not start fixes by itself: [fixes].max_issues is 0 on origin/${defaultBranch}.`,
  );
  const reserved = reservedFix(root, card);
  requireCondition(reserved.length > 0, `There is no reserved fix for "${card}".`);
  requireCondition(fixes.length > 0, "The plan names no bugs; add **Fixes:** #<number>.");
  const other = fixes.find((number) => !reserved.includes(number));
  requireCondition(other === undefined, `Bug #${other} isn't in the reserved fix.`);
  requireCondition(
    ruleFiles.length === 0,
    `A fix may not change a rule file: ${ruleFiles.join(", ")}.`,
  );
  requireCondition(
    approvedRuns.length === 0,
    "A fix may not declare approved runs, because only the owner approves their cost.",
  );
  requireCondition(
    tasks.length >= fixes.length,
    `The plan has ${tasks.length} tasks for ${fixes.length} bugs; take the bugs without a task out of **Fixes:**.`,
  );
  const range = `origin/${defaultBranch}...HEAD`;
  const more = git(root, "diff", "--name-only", "--no-renames", "-z", range)
    .split("\0")
    .find((file) => file.length > 0 && file !== path);
  requireCondition(
    more === undefined,
    `A fix starts with nothing but its plan, and this branch also changes ${more}.`,
  );
  requireFreeFiles(root, text, defaultBranch);
  return fixes;
}

function needsAcceptance(root: string, run: Run, defaultBranch: string): string | null {
  if (run.mode === "full" && run.spec && run.specBlob) {
    try {
      readCommittedFile(root, run.spec, "spec");
    } catch (error) {
      return (error as Error).message;
    }
    if (!specStands(root, run, defaultBranch)) {
      return (
        "The spec changed since it was approved:\n" +
        git(root, "diff", run.specBlob, `HEAD:${run.spec}`)
      );
    }
  }
  if (run.plan && run.planBlob) {
    try {
      readCommittedFile(root, run.plan, "plan");
    } catch (error) {
      return (error as Error).message;
    }
    if (planAt(root, "HEAD", run.plan).body !== approvedPlan(root, run).body) {
      return (
        "The plan changed since it was approved:\n" +
        git(root, "diff", run.planBlob, `HEAD:${run.plan}`)
      );
    }
  }
  if (
    git(root, "rev-list", "--merges", `${run.head}..HEAD`) &&
    !mergedMain(root, run, defaultBranch)
  ) {
    return "The branch has a merge commit this run hasn't accepted.";
  }
  return null;
}

function onlyDeclaresRules(root: string, since: string, planPath: string): boolean {
  if (git(root, "rev-list", "--merges", `${since}..HEAD`)) {
    return false;
  }
  if (git(root, "diff", "--name-only", "--no-renames", since, "HEAD") !== planPath) {
    return false;
  }
  const rest = (revision: string) =>
    git(root, "show", `${revision}:${planPath}`)
      .split("\n")
      .filter((line) => line.trim().length > 0 && !RULE_FILES_LINE.test(line))
      .join("\n");
  return rest(since) === rest("HEAD");
}

function resolvedMerges(root: string, from: string, defaultBranch: string): string[] {
  return git(root, "rev-list", "--merges", `${from}..HEAD`, `^origin/${defaultBranch}`)
    .split("\n")
    .filter(Boolean)
    .filter(
      (merge) =>
        ownMerge(root, `${merge}^1`, `${merge}^2`) !== git(root, "rev-parse", `${merge}^{tree}`),
    );
}

function draftedPlanPath(root: string, run: Run, config: ServoConfig): string | null {
  const workspace = phaseWorkspace(root);
  const plansDir = normalizeDir(config.paths.plansDir);
  if (workspace?.plan?.startsWith(`${plansDir}/`)) {
    return workspace.plan;
  }
  let diffBase = run.base;
  try {
    diffBase = git(root, "merge-base", `origin/${config.defaultBranch}`, "HEAD").trim();
  } catch {
    // Fall back to run.base when origin/<defaultBranch> is unavailable.
  }
  const committed = git(
    root,
    "diff",
    "--diff-filter=AM",
    "--name-only",
    "--no-renames",
    "-z",
    diffBase,
    "HEAD",
    "--",
    plansDir,
  )
    .split("\0")
    .filter((entry) => entry.startsWith(`${plansDir}/`) && entry.endsWith(".md"));
  return committed[0] ?? null;
}

/** Load the persisted delivery run for `root`, or `null` when no run file exists. */
export function load(root: string): Run | null {
  try {
    return JSON.parse(readFileSync(recordPath(root), "utf8")) as Run;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

/** Atomically persist `run` to `<gitDir>/servo-delivery/run.json` and return it. */
export function save(root: string, run: Run): Run {
  const path = recordPath(root);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(`${path}.tmp`, `${JSON.stringify(run, null, 2)}\n`, { flush: true });
  renameSync(`${path}.tmp`, path);
  return run;
}

/** Load the active unfinished delivery run for `root` on its matching branch. */
export function loadActive(root: string): Run {
  const run = load(root);
  requireCondition(run !== null && !run.done, "No delivery run is in progress.");
  requireCondition(branch(root) === run.branch, `The run belongs to branch ${run.branch}.`);
  return run;
}

/** Bind an Orca Bot Item locator to the active delivery run. */
export function bindItem(root: string, itemId: string): Run {
  const run = loadActive(root);
  const trimmed = itemId.trim();
  requireCondition(
    trimmed.length > 0 && !/\s/.test(trimmed),
    `Invalid item ID "${itemId}": must be non-empty with no whitespace.`,
  );
  return save(root, { ...run, itemId: trimmed });
}

const DISPATCH_TOKEN_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,63}$/;
const MAX_DISPATCH_ID_LENGTH = 128;

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

function safeLstat(filePath: string): Stats | null {
  try {
    return lstatSync(filePath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return null;
    }
    throw error;
  }
}

function isSafeHistoryFileName(name: string): boolean {
  return (
    name.length > 6 &&
    name.endsWith(".jsonl") &&
    basename(name) === name &&
    !name.includes("/") &&
    !name.includes("\\") &&
    !name.includes("..") &&
    !hasControlChar(name)
  );
}

function historyFileName(root: string, spec?: string, plan?: string): string {
  const artifact = spec ?? plan;
  const slug = artifact ? basename(artifact, ".md") : (phaseWorkspace(root)?.phase ?? "run");
  return `${slug}.jsonl`;
}

function legacyHistoryFileName(root: string, run: Run): string {
  const slug = run.plan
    ? basename(run.plan, ".md")
    : run.spec
      ? basename(run.spec, ".md")
      : (phaseWorkspace(root)?.phase ?? "run");
  return `${slug}.jsonl`;
}

function validateOptionalDispatchField(
  label: string,
  value: string | undefined,
): string | undefined {
  if (value === undefined) {
    return undefined;
  }
  const trimmed = value.trim();
  requireCondition(
    trimmed.length > 0 && !hasControlChar(trimmed),
    `Invalid ${label}: must be non-empty without control characters.`,
  );
  return trimmed;
}

function validateDispatchSpecFile(root: string, rawSpecFile: string): string {
  requireCondition(
    typeof rawSpecFile === "string" &&
      rawSpecFile.length > 0 &&
      !hasControlChar(rawSpecFile) &&
      rawSpecFile.trim() === rawSpecFile,
    `Invalid spec-file: ${rawSpecFile}.`,
  );
  const stateDir = stateDirectory(root);
  const specsDir = join(stateDir, "specs");
  const specsStat = safeLstat(specsDir);
  requireCondition(
    specsStat !== null && !specsStat.isSymbolicLink() && specsStat.isDirectory(),
    `Invalid spec-file: specs directory ${specsDir} does not exist or is a symlink.`,
  );
  const realSpecsDir = realpathSync(specsDir);
  const candidate = resolve(root, rawSpecFile);
  const candidateStat = safeLstat(candidate);
  requireCondition(candidateStat !== null, `Invalid spec-file: ${rawSpecFile} does not exist.`);
  requireCondition(
    !candidateStat.isSymbolicLink(),
    `Invalid spec-file: ${rawSpecFile} must not be a symlink.`,
  );
  requireCondition(
    candidateStat.isFile(),
    `Invalid spec-file: ${rawSpecFile} must be a regular file.`,
  );
  const realCandidate = realpathSync(candidate);
  const rel = relative(realSpecsDir, realCandidate);
  requireCondition(
    rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel),
    `Invalid spec-file: ${rawSpecFile} must be inside ${specsDir}.`,
  );
  let cursor = dirname(candidate);
  let reachedSpecsDir = false;
  while (cursor !== dirname(cursor)) {
    const stat = safeLstat(cursor);
    requireCondition(
      stat !== null && !stat.isSymbolicLink(),
      `Invalid spec-file: ${cursor} must not be a symlink.`,
    );
    if (cursor === specsDir || cursor === realSpecsDir || realpathSync(cursor) === realSpecsDir) {
      reachedSpecsDir = true;
      break;
    }
    cursor = dirname(cursor);
  }
  requireCondition(
    reachedSpecsDir,
    `Invalid spec-file: ${rawSpecFile} must be inside ${specsDir}.`,
  );
  return realCandidate;
}

/** Record or idempotently upsert a worker dispatch on the active run and append a history event. */
export function recordDispatch(
  root: string,
  input: {
    dispatchId: string;
    step: string;
    role: string;
    agent?: string;
    model?: string;
    specFile?: string;
    now?: Date;
  },
): RecordedDispatch {
  const run = loadActive(root);
  requireCondition(
    typeof input.dispatchId === "string" &&
      input.dispatchId.length >= 1 &&
      input.dispatchId.length <= MAX_DISPATCH_ID_LENGTH &&
      !/\s/.test(input.dispatchId) &&
      !hasControlChar(input.dispatchId),
    "Invalid dispatchId: must be 1-128 non-whitespace characters without control characters.",
  );
  requireCondition(
    typeof input.step === "string" && DISPATCH_TOKEN_RE.test(input.step),
    "Invalid step: must be a safe non-empty token.",
  );
  requireCondition(
    typeof input.role === "string" && DISPATCH_TOKEN_RE.test(input.role),
    "Invalid role: must be a safe non-empty token.",
  );
  const agent = validateOptionalDispatchField("agent", input.agent);
  const model = validateOptionalDispatchField("model", input.model);
  const specFile =
    input.specFile !== undefined ? validateDispatchSpecFile(root, input.specFile) : undefined;
  const recorded: RecordedDispatch = {
    dispatchId: input.dispatchId,
    step: input.step,
    role: input.role,
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(specFile !== undefined ? { specFile } : {}),
    head: run.head,
    recordedAt: (input.now ?? new Date()).toISOString(),
  };
  const existing = run.dispatches ?? [];
  const nextDispatches = existing.some((entry) => entry.dispatchId === input.dispatchId)
    ? existing.map((entry) => (entry.dispatchId === input.dispatchId ? recorded : entry))
    : [...existing, recorded];
  save(root, { ...run, dispatches: nextDispatches });
  remember(root, ["dispatch", "record", input.dispatchId], { outcome: recorded });
  return recorded;
}

/** Return deduplicated existing regular `.jsonl` history files for `run` under `stateDirectory(root)`. */
export function collectRunHistoryPaths(root: string, run: Run): string[] {
  const stateDir = stateDirectory(root);
  const stateStat = safeLstat(stateDir);
  if (stateStat === null || stateStat.isSymbolicLink() || !stateStat.isDirectory()) {
    return [];
  }
  const realStateDir = realpathSync(stateDir);
  const phase = phaseWorkspace(root)?.phase;
  const rawCandidates: (string | undefined)[] = [
    run.historyFile,
    run.spec ? `${basename(run.spec, ".md")}.jsonl` : undefined,
    run.plan ? `${basename(run.plan, ".md")}.jsonl` : undefined,
    phase ? `${phase}.jsonl` : undefined,
  ];
  const candidates = rawCandidates.filter((name): name is string => name !== undefined);
  if (candidates.length === 0) {
    candidates.push("run.jsonl");
  }
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const name of candidates) {
    if (!name || !isSafeHistoryFileName(name)) {
      continue;
    }
    const fullPath = join(stateDir, name);
    const stat = safeLstat(fullPath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    const realPath = realpathSync(fullPath);
    const rel = relative(realStateDir, realPath);
    if (rel.length === 0 || rel.startsWith("..") || isAbsolute(rel) || seen.has(realPath)) {
      continue;
    }
    seen.add(realPath);
    paths.push(fullPath);
  }
  return paths;
}

/** Merge JSONL run history logs chronologically with stable tie-breaking and malformed-line warnings. */
export function readMergedRunHistory(paths: readonly string[]): {
  entries: HistoryEvent[];
  rawJsonl: string;
  warnings: string[];
} {
  const warnings: string[] = [];
  const items: {
    entry: HistoryEvent;
    line: string;
    timeMs: number;
    fileIndex: number;
    lineIndex: number;
  }[] = [];

  for (let fileIndex = 0; fileIndex < paths.length; fileIndex += 1) {
    const filePath = paths[fileIndex]!;
    let stat: Stats | null;
    try {
      stat = safeLstat(filePath);
    } catch {
      warnings.push(`Could not inspect history log ${filePath}.`);
      continue;
    }
    if (stat === null) {
      warnings.push(`History log ${filePath} does not exist.`);
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      warnings.push(`Skipped non-regular history log ${filePath}.`);
      continue;
    }
    let content: string;
    try {
      content = readFileSync(filePath, "utf8");
    } catch {
      warnings.push(`Could not read history log ${filePath}.`);
      continue;
    }
    const lines = content.split(/\r?\n/);
    for (let lineIndex = 0; lineIndex < lines.length; lineIndex += 1) {
      const line = lines[lineIndex]!.trim();
      if (line.length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        warnings.push(`Malformed JSONL line in ${filePath}:${lineIndex + 1}.`);
        continue;
      }
      if (
        typeof parsed !== "object" ||
        parsed === null ||
        Array.isArray(parsed) ||
        typeof (parsed as Record<string, unknown>).at !== "string" ||
        typeof (parsed as Record<string, unknown>).head !== "string" ||
        !Array.isArray((parsed as Record<string, unknown>).command) ||
        !(parsed as { command: unknown[] }).command.every((part) => typeof part === "string")
      ) {
        warnings.push(`Invalid history event in ${filePath}:${lineIndex + 1}.`);
        continue;
      }
      const entry = parsed as HistoryEvent;
      const timeMs = Date.parse(entry.at);
      if (Number.isNaN(timeMs)) {
        warnings.push(`Invalid timestamp in ${filePath}:${lineIndex + 1}.`);
      }
      items.push({ entry, line, timeMs, fileIndex, lineIndex });
    }
  }

  items.sort((a, b) => {
    const aValid = Number.isFinite(a.timeMs);
    const bValid = Number.isFinite(b.timeMs);
    if (aValid && bValid && a.timeMs !== b.timeMs) {
      return a.timeMs - b.timeMs;
    }
    if (aValid !== bValid) {
      return aValid ? -1 : 1;
    }
    if (a.fileIndex !== b.fileIndex) {
      return a.fileIndex - b.fileIndex;
    }
    return a.lineIndex - b.lineIndex;
  });

  return {
    entries: items.map((item) => item.entry),
    rawJsonl: items.length > 0 ? `${items.map((item) => item.line).join("\n")}\n` : "",
    warnings,
  };
}

/** Append a structured command entry to `<gitDir>/servo-delivery/<slug>.jsonl`. */
export function remember(
  root: string,
  command: string[],
  meta?: { refused?: string; outcome?: unknown },
): void {
  const run = load(root);
  if (!run) {
    return;
  }
  const [name = ""] = command;
  const refused = meta?.refused;
  const outcome = meta?.outcome;
  const result =
    outcome !== undefined
      ? { outcome }
      : !refused && (name === "ci" || name === "review")
        ? { [name]: run[name] }
        : {};
  const entry = {
    at: new Date().toISOString(),
    head: run.head,
    command,
    ...(refused !== undefined ? { refused } : {}),
    ...result,
  };
  const fileName =
    run.historyFile !== undefined ? run.historyFile : legacyHistoryFileName(root, run);
  requireCondition(isSafeHistoryFileName(fileName), `Invalid history file name: ${fileName}.`);
  const logPath = join(dirname(recordPath(root)), fileName);
  mkdirSync(dirname(logPath), { recursive: true });
  appendFileSync(logPath, `${JSON.stringify(entry)}\n`);
}

/** Parse and return the immutable approved plan blob recorded on `run`. */
export function approvedPlan(root: string, run: Run): Plan {
  requireCondition(Boolean(run.planBlob), "No plan blob has been bound to this run yet.");
  return parsePlan(git(root, "cat-file", "blob", run.planBlob!));
}

function readHeadersAt(
  root: string,
  object: string,
  kind: "spec" | "plan",
): DocumentHeaders | null {
  try {
    const content = git(root, "show", object);
    return kind === "spec" ? parseSpec(content).headers : parsePlan(content).headers;
  } catch {
    return null;
  }
}

/** The issues that `run` works on: the bugs of a fix, or else its card. */
export function runCards(root: string, run: Run): number[] {
  const card = runCardNumber(root, run);
  return run.fixes ?? (card === null ? [] : [card]);
}

/** Extract the first `#<number>` from the card in `run`'s pinned spec or its plan at `run.head`, else from `run.card`. */
export function runCardNumber(root: string, run: Run): number | null {
  const candidates: { object: string; kind: "spec" | "plan" }[] = [];
  if (run.mode === "full" && run.spec) {
    candidates.push({ object: run.specBlob ?? `${run.head}:${run.spec}`, kind: "spec" });
  }
  if (run.plan) {
    candidates.push({ object: `${run.head}:${run.plan}`, kind: "plan" });
  }
  const cards = candidates.map(({ object, kind }) => readHeadersAt(root, object, kind)?.card);
  for (const card of [...cards, run.card]) {
    if (!card) {
      continue;
    }
    const match = /#(\d+)\b/.exec(card);
    if (!match?.[1]) {
      continue;
    }
    const num = Number.parseInt(match[1], 10);
    if (Number.isInteger(num) && num >= 1) {
      return num;
    }
  }
  return null;
}

const LANDS_AFTER_SENTINELS = new Set(["none", "n/a"]);

function readHeadersFromBlob(root: string, blob: string, kind: "spec" | "plan"): DocumentHeaders {
  const content = git(root, "cat-file", "blob", blob);
  return kind === "spec" ? parseSpec(content).headers : parsePlan(content).headers;
}

/** Collect deduplicated `headers.landsAfter` dependencies from immutable `specBlob` / `planBlob` (falling back to `run.head` when unbound). */
export function runLandsAfter(root: string, run: Run): string[] {
  const sources: { blob?: string; path?: string; kind: "spec" | "plan" }[] = [];
  if (run.mode === "full" && (run.specBlob || run.spec)) {
    sources.push({ blob: run.specBlob, path: run.spec, kind: "spec" });
  }
  if (run.planBlob || run.plan) {
    sources.push({ blob: run.planBlob, path: run.plan, kind: "plan" });
  }
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const source of sources) {
    const headers = source.blob
      ? readHeadersFromBlob(root, source.blob, source.kind)
      : source.path
        ? readHeadersAt(root, `${run.head}:${source.path}`, source.kind)
        : null;
    for (const raw of headers?.landsAfter ?? []) {
      const cleaned = raw.trim();
      if (
        cleaned.length === 0 ||
        LANDS_AFTER_SENTINELS.has(cleaned.toLowerCase()) ||
        seen.has(cleaned)
      ) {
        continue;
      }
      seen.add(cleaned);
      entries.push(cleaned);
    }
  }
  return entries;
}

/** Collect deduplicated `headers.takesOver` entries from `run`'s pinned spec and its plan at `run.head`. */
export function runTakesOver(root: string, run: Run): string[] {
  const candidates: { object: string; kind: "spec" | "plan" }[] = [];
  if (run.mode === "full" && run.spec) {
    candidates.push({ object: run.specBlob ?? `${run.head}:${run.spec}`, kind: "spec" });
  }
  if (run.plan) {
    candidates.push({ object: `${run.head}:${run.plan}`, kind: "plan" });
  }
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const candidate of candidates) {
    const list = readHeadersAt(root, candidate.object, candidate.kind)?.takesOver ?? [];
    for (const raw of list) {
      const cleaned = raw
        .trim()
        .replace(/^[-*+]\s+/, "")
        .trim();
      if (cleaned.length === 0 || seen.has(cleaned)) {
        continue;
      }
      seen.add(cleaned);
      entries.push(cleaned);
    }
  }
  return entries;
}

/** Verify no forbidden delivery files or undeclared protected rule files changed between `base` and `HEAD`. */
export function checkFiles(
  root: string,
  base: string,
  allowedRuleFiles: readonly string[],
  config: ServoConfig,
): void {
  const [delivery] = changedPaths(root, base, config.paths.forbiddenDelivery);
  requireCondition(!delivery, `The branch changes a forbidden delivery file: ${delivery}.`);
  const declared = new Set(allowedRuleFiles);
  const rule = changedPaths(root, base, protectedPaths(config)).find(
    (filePath) => !declared.has(filePath),
  );
  requireCondition(
    !rule,
    `The branch changes a protected rule file that is not declared: ${rule}.`,
  );
}

/** Validate a draft plan in the checkout and execute configured `prePlanCheck` hooks. */
export function draftPlan(
  root: string,
  path: string,
): {
  tasks: { number: number; title: string; boxes: number }[];
  headers: DocumentHeaders;
  warnings: string[];
} {
  const current = load(root);
  const config = loadBaseConfig(root, current?.base, current?.allowedRuleFiles);
  checkArtifactPath(path, "plan", config);
  assertRegularFile(root, path, "plan");
  const plan = parsePlan(readFileSync(join(root, path), "utf8"));
  checkPlan(plan);
  const started = plan.tasks.find((item) => item.marks.includes(true));
  const checkedAgain = current?.plan === path && !current.done && !current.planBlob;
  requireCondition(!started || checkedAgain, `Task ${started?.number} has boxes already ticked.`);

  const warnings: string[] = [];
  if (config.hooks.prePlanCheck.length > 0) {
    const summary = runHooks(root, config.hooks.prePlanCheck, {
      root,
      branch: branch(root),
      head: head(root),
      target: path,
    });
    if (summary.failures.length > 0 || summary.conflicts.length > 0) {
      const details = [
        ...summary.conflicts.map((item) => `conflict: ${item}`),
        ...summary.failures.map((item) => item.reason),
      ]
        .join("; ")
        .replace(/\s+/g, " ")
        .trim()
        .replace(/\.+$/, "");
      throw new Error(`Pre-plan check hook failed: ${details}.`);
    }
    warnings.push(...summary.warnings);
  }

  return {
    tasks: plan.tasks.map(({ number, title, marks }) => ({
      number,
      title,
      boxes: marks.length,
    })),
    headers: plan.headers,
    warnings,
  };
}

/** Prefer the first card, unless only the second text for the same card has the issue number. */
function numberedCard(first?: string, second?: string): string | undefined {
  if (first === undefined || second === undefined) {
    return first ?? second;
  }
  return !/#\d/.test(first) && /#\d/.test(second) && sameCard(first, second) ? second : first;
}

/** Resolve the card a document is for, refusing another card's document or a shared spec without its card. */
function cardFor(
  kind: "spec" | "plan",
  path: string,
  content: string,
  registered: string | undefined,
): string | undefined {
  const header = (kind === "spec" ? parseSpec(content) : parsePlan(content)).headers.card;
  requireCondition(
    registered === undefined || header === undefined || sameCard(registered, header),
    `${path} names card "${header}", but this workspace is registered for "${registered}".`,
  );
  const card = numberedCard(registered, header);
  if (kind === "spec") {
    const keys = cardKeys(content);
    const key = card === undefined ? null : parseCardKey(card);
    requireCondition(
      keys.length <= 1 || (key !== null && keys.includes(key)),
      `${path} has items for ${keys.length} cards (${keys.join(", ")}); run servo workspace register --spec ${path} --card "<key>, #<number>" first.`,
    );
  }
  return card;
}

/** Refuse ticked boxes, except in tasks that the run accepted before its plan was checked again. */
function checkTicks(root: string, run: Run, path: string, plan: Plan): void {
  if (!run.plan) {
    const started = plan.tasks.find((item) => item.marks.includes(true));
    requireCondition(!started, `Task ${started?.number} has boxes already ticked.`);
    return;
  }
  const accepted = planAt(root, run.head, path);
  const section = (rev: string, number: number): string | undefined =>
    extractTaskSection(git(root, "show", `${rev}:${path}`), number)?.markdown.trim();
  const ticked = [...accepted.tasks, ...plan.tasks].filter((item) => item.marks.includes(true));
  const changed = ticked.find(
    ({ number }) => section(run.head, number) !== section("HEAD", number),
  );
  requireCondition(
    !changed,
    `Task ${changed?.number} is ticked, and it isn't as this run accepted it.`,
  );
}

/** Bind a committed plan to the active phase workspace and/or active full-mode run after verification. */
export function registerPhasePlan(root: string, path: string, checkedCommit: string): Run | null {
  const current = load(root);
  const activeRun = current && !current.done ? current : null;
  const config = loadBaseConfig(root, activeRun?.base, activeRun?.allowedRuleFiles);
  checkArtifactPath(path, "plan", config);
  assertRegularFile(root, path, "plan", true);
  const trimmedChecked = typeof checkedCommit === "string" ? checkedCommit.trim() : "";
  requireCondition(
    trimmedChecked.length > 0 && !trimmedChecked.startsWith("-"),
    "A valid checked commit SHA is required.",
  );
  let verifiedCommit: string;
  try {
    verifiedCommit = git(
      root,
      "rev-parse",
      "--verify",
      "--end-of-options",
      `${trimmedChecked}^{commit}`,
    ).trim();
  } catch {
    throw new Error(`Invalid checked commit: ${trimmedChecked}.`);
  }
  requireCondition(
    isAncestor(root, verifiedCommit, "HEAD"),
    `Checked commit ${verifiedCommit} is not an ancestor of HEAD.`,
  );

  const workspace = phaseWorkspace(root);
  requireCondition(
    workspace !== null || activeRun !== null,
    "Open a registered phase workspace before binding a plan.",
  );
  if (activeRun) {
    requireCondition(
      branch(root) === activeRun.branch,
      `The run belongs to branch ${activeRun.branch}.`,
    );
    requireCondition(
      activeRun.mode === "full",
      "Cannot rebind a plan during a fast-track delivery run.",
    );
    requireCondition(
      activeRun.planBlob === undefined || !activeRun.planReviewed,
      "The plan is already bound and reviewed for this delivery run.",
    );
    requireCondition(
      !activeRun.plan || activeRun.plan === path,
      "The delivery already belongs to another plan.",
    );
    requireCondition(isClean(root), "The checkout has uncommitted changes.");
    requireCondition(
      isAncestor(root, activeRun.head, "HEAD"),
      "The branch history was rewritten during the run.",
    );
    requireCondition(
      !git(root, "rev-list", "--merges", `${activeRun.head}..HEAD`),
      "The new commits include a merge.",
    );
    checkSpecUnchanged(root, activeRun);
  } else if (current) {
    requireCondition(
      !current.plan || current.plan === path,
      "The delivery already belongs to another plan.",
    );
  }

  const plan = readCommittedPlan(root, path);
  checkPlan(plan);
  const card = cardFor("plan", path, plan.body, numberedCard(activeRun?.card, workspace?.card));
  if (activeRun) {
    checkTicks(root, activeRun, path, plan);
    if (activeRun.mode === "full") {
      checkPlanRuleSubset(plan, activeRun.allowedRuleFiles);
    }
    checkFiles(root, activeRun.base, activeRun.allowedRuleFiles, config);
  }

  const base = git(root, "merge-base", `origin/${config.defaultBranch}`, "HEAD");
  requireCondition(
    current?.plan === path ||
      Boolean(git(root, "diff", "--diff-filter=AM", "--name-only", base, "HEAD", "--", path)),
    "The plan must be added or edited on this phase branch.",
  );

  const watched = [path, config.paths.specsDir, ...config.paths.protectedRules];
  const [edited] = git(
    root,
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    verifiedCommit,
    "HEAD",
    "--",
    ...watched,
  )
    .split("\0")
    .filter(Boolean);
  requireCondition(
    !edited,
    `${edited} changed after the plan check at ${verifiedCommit}; run a plan check on the current commit first.`,
  );

  if (workspace !== null) {
    bindWorkspacePlan(root, path);
  }

  if (activeRun) {
    const planBlob = git(root, "rev-parse", `HEAD:${path}`).trim();
    const { recheck, ...bound } = activeRun;
    // Accepted tasks tick boxes, so a plan that was bound before is compared without them.
    const planChanged = recheck
      ? plan.body !== approvedPlan(root, { ...activeRun, planBlob: recheck.planBlob }).body
      : activeRun.planBlob !== planBlob;
    return save(root, {
      ...bound,
      // A recheck covers only the PRs in its brief, so one that merged meanwhile still counts.
      ...(recheck
        ? {
            checkedPrs: [
              ...(activeRun.checkedPrs ?? []),
              ...recheck.landed.map(({ number }) => number),
            ],
          }
        : { planBoundAt: new Date().toISOString(), checkedPrs: undefined }),
      ...(card !== undefined ? { card } : {}),
      plan: path,
      planBlob,
      planReviewed: activeRun.reviewPlan ? (planChanged ? false : activeRun.planReviewed) : true,
      head: head(root),
    });
  }

  return null;
}

/** Confirm a spec or plan artifact is valid, non-symlinked, committed, and owned by the current workspace. */
export function validateWorkspaceArtifact(root: string, path: string, kind: "spec" | "plan"): void {
  const run = load(root);
  const config = loadBaseConfig(root, run?.base, run?.allowedRuleFiles);
  checkArtifactPath(path, kind, config);
  assertRegularFile(root, path, kind, true);
  const local = phaseWorkspace(root);
  if (local) {
    requireCondition(
      branch(root) === local.branch,
      `The phase's delivery branch is ${local.branch}.`,
    );
  }
  const localBound = kind === "spec" ? local?.spec : local?.plan;
  const runBound = kind === "spec" ? run?.spec : run?.plan;
  if (localBound === path || (local && !localBound && runBound === path)) {
    readCommittedFile(root, path, kind);
    return;
  }
  const resolvedRoot = realpathSync(root);
  const owners = workspaceRoots(root).filter((other) => {
    if (!existsSync(other) || realpathSync(other) === resolvedRoot) {
      return false;
    }
    const candidate = phaseWorkspace(other);
    if (!candidate || branch(other) !== candidate.branch) {
      return false;
    }
    const candidateBound = kind === "spec" ? candidate.spec : candidate.plan;
    if (candidateBound) {
      return candidateBound === path;
    }
    const otherRun = load(other);
    const otherRunBound = kind === "spec" ? otherRun?.spec : otherRun?.plan;
    if (otherRunBound === path) {
      return true;
    }
    if (!existsSync(join(other, path))) {
      return false;
    }
    const base = git(other, "merge-base", `origin/${config.defaultBranch}`, "HEAD");
    return Boolean(git(other, "diff", "--diff-filter=A", "--name-only", base, "HEAD", "--", path));
  });
  requireCondition(
    owners.length === 0,
    `Open this ${kind} in its phase workspace: ${owners.join(", ")}.`,
  );
  if (local) {
    throw new Error(
      `This workspace is registered for ${localBound ?? `no ${kind} yet`}; finish the ${kind} handoff first.`,
    );
  }
  readCommittedFile(root, path, kind);
}

/**
 * Start or resume a delivery run in `full` (spec-bound) or `fast` (plan-bound) mode. With `newSpec`,
 * the run follows the default branch's approved version of its spec from here on, and its plan is
 * checked again.
 */
export function start(
  root: string,
  artifactPath?: string,
  options?: { accept?: boolean; newSpec?: boolean; skipQueue?: boolean },
): Run {
  const accept = options?.accept ?? false;
  const newSpec = options?.newSpec ?? false;
  const skipQueue = options?.skipQueue ?? false;
  const current = load(root);
  if (skipQueue && current && !current.done) {
    const waiting = waitingCard(root);
    requireCondition(
      !waiting || (waiting.answeredAt && !waiting.rests),
      "This card waits for its owner, not for a slot.",
    );
  }
  requireCondition(
    !newSpec || (accept && current?.mode === "full" && !current.done),
    "Only an unfinished run with a spec can take a newer version, with start --accept --new-spec.",
  );
  const config = loadBaseConfig(root, current?.base, current?.allowedRuleFiles);
  const defaultBranch = config.defaultBranch;
  const defaultRef = `origin/${defaultBranch}`;
  const workBranch = branch(root);
  const workspace = phaseWorkspace(root);
  if (artifactPath !== undefined) {
    const kind = inferArtifactKind(artifactPath, config, workspace?.mode);
    checkArtifactPath(artifactPath, kind, config);
    assertRegularFile(root, artifactPath, kind, true);
  }

  const effectivePath =
    artifactPath ??
    (current
      ? current.mode === "full"
        ? current.spec
        : current.plan
      : workspace
        ? workspace.mode === "full"
          ? (workspace.spec ?? workspace.plan)
          : (workspace.plan ?? workspace.spec)
        : undefined);

  if (
    current?.done &&
    current.branch === workBranch &&
    (artifactPath === undefined || current.plan === artifactPath || current.spec === artifactPath)
  ) {
    if (current.mode === "full" && current.spec && current.specBlob) {
      checkSpecUnchanged(root, current);
    }
    if (current.plan && current.planBlob) {
      requireCondition(
        planAt(root, "HEAD", current.plan).body === approvedPlan(root, current).body,
        "The completed delivery's approved plan has changed.",
      );
    }
    return current;
  }

  if (current && !current.done) {
    const matchesArtifact =
      artifactPath === undefined || artifactPath === current.spec || artifactPath === current.plan;
    requireCondition(
      current.branch === workBranch && matchesArtifact,
      `A run is unfinished for ${current.spec ?? current.plan ?? "this branch"} on branch ${current.branch}.`,
    );
    requireCondition(
      !current.card || !workspace?.card || sameCard(current.card, workspace.card),
      `This run builds card "${current.card}", but the workspace is registered for "${workspace?.card}".`,
    );
    if (!accept) {
      const reason = needsAcceptance(root, current, defaultBranch);
      if (reason) {
        throw new Error(reason);
      }
      if (!mergedMain(root, current, defaultBranch)) {
        checkFiles(root, current.base, current.allowedRuleFiles, config);
      }
      if (skipQueue) {
        endWaiting(root);
      }
      const card = current.card && numberedCard(current.card, workspace?.card);
      if (card !== current.card) {
        return save(root, { ...current, card });
      }
      return current;
    }
  }

  requireCondition(
    workBranch.length > 0 && workBranch !== "HEAD" && workBranch !== defaultBranch,
    "Switch to the delivery branch first.",
  );
  requireCondition(
    typeof effectivePath === "string" && effectivePath.length > 0,
    "Specify a spec or plan path to start a delivery run.",
  );
  requireCondition(isClean(root), "The checkout has uncommitted changes.");

  if (current && !current.done) {
    const targetPath = current.mode === "full" ? current.spec! : current.plan!;
    const kind = current.mode === "full" ? "spec" : "plan";
    checkArtifactPath(targetPath, kind, config);
    assertRegularFile(root, targetPath, kind, true);
    if (current.mode === "full" && current.plan) {
      checkArtifactPath(current.plan, "plan", config);
      assertRegularFile(root, current.plan, "plan", true);
    }
    fetchMain(root, defaultBranch);
    const base = git(root, "merge-base", defaultRef, "HEAD");
    const committed = readCommittedFile(root, targetPath, kind);
    assertRegularFile(root, targetPath, kind);
    const stands = specStands(root, current, defaultBranch);
    if (newSpec) {
      requireCondition(!current.landing, "The PR is already landing, so the run keeps its spec.");
      requireCondition(head(root) === current.head, "HEAD has commits this run hasn't accepted.");
      requireCondition(stands, "The card's own commits changed the spec.");
      requireCondition(
        blobAt(root, "HEAD", targetPath) !== current.specBlob,
        `This branch has no newer version of ${targetPath}. Run servo update once it is on ${defaultBranch}.`,
      );
    }
    const pinned = stands && !newSpec ? current.specBlob : undefined;
    const content = pinned ? git(root, "cat-file", "blob", pinned) : committed;
    const card = cardFor(kind, targetPath, content, numberedCard(current.card, workspace?.card));

    const targetBlob = pinned ?? git(root, "rev-parse", `HEAD:${targetPath}`).trim();
    let approvalBlob = targetBlob;
    let nextPlan = current.plan;
    let nextPlanBlob = current.planBlob;
    let nextPlanReviewed = current.planReviewed;

    let fastPlan: Plan | null;
    if (current.mode === "fast") {
      fastPlan = parsePlan(readCommittedFile(root, current.plan!, "plan"));
      checkPlan(fastPlan);
      const planUnchanged = Boolean(
        current.planBlob && fastPlan.body === approvedPlan(root, current).body,
      );
      approvalBlob = planUnchanged ? current.planBlob! : targetBlob;
      nextPlan = current.plan;
      nextPlanBlob = approvalBlob;
      nextPlanReviewed = true;
    }

    const approval = requireStartApproval(
      root,
      targetPath,
      approvalBlob,
      current.mode,
      card,
      defaultBranch,
    );

    if (newSpec) {
      nextPlanBlob = undefined;
      nextPlanReviewed = false;
    } else if (current.mode === "full" && current.plan && current.planBlob) {
      const plan = readCommittedPlan(root, current.plan);
      assertRegularFile(root, current.plan, "plan");
      checkPlan(plan);
      checkPlanRuleSubset(plan, approval.allowedRuleFiles);
      const planUnchanged = plan.body === approvedPlan(root, current).body;
      nextPlan = current.plan;
      nextPlanBlob = planUnchanged
        ? current.planBlob
        : git(root, "rev-parse", `HEAD:${current.plan}`).trim();
      if (current.reviewPlan || approval.reviewPlan) {
        nextPlanReviewed = true;
      }
    }

    if (current.mode === "full" && current.plan && !nextPlanBlob) {
      checkTicks(root, current, current.plan, readCommittedPlan(root, current.plan));
    }

    const acceptConfig = loadBaseConfig(root, base, approval.allowedRuleFiles);
    checkFiles(root, base, approval.allowedRuleFiles, acceptConfig);

    const unchangedHead = head(root) === current.head;
    const review =
      !newSpec &&
      (current.landing ||
        unchangedHead ||
        (current.plan && onlyDeclaresRules(root, current.head, current.plan)))
        ? current.review
        : current.review
          ? { ...current.review, head: "" }
          : null;

    const { update: _update, landing: before, planBlob: _planBlob, ...rest } = current;
    const settled = resolvedMerges(root, current.head, defaultBranch);
    const ownerConflict = current.ownerConflict ?? (settled.length > 0 ? OUTSIDE : undefined);
    const landing =
      before && settled.length > 0
        ? { ...before, resolving: undefined, hold: ownerConflict }
        : before;

    return save(root, {
      ...rest,
      // From here on the owner's approval counts, and no longer `[fixes]`.
      fixes: undefined,
      ...(card !== undefined ? { card } : {}),
      base,
      ...(current.mode === "full" ? { specBlob: targetBlob } : {}),
      ...(newSpec
        ? {
            specFrom: head(root),
            recheck: undefined,
            rounds: { ...current.rounds, plan: { heads: [], limit: BASE_LIMITS.plan } },
          }
        : {}),
      ...(nextPlan ? { plan: nextPlan } : {}),
      ...(nextPlanBlob ? { planBlob: nextPlanBlob } : {}),
      allowedRuleFiles: [...approval.allowedRuleFiles],
      reviewPlan: approval.reviewPlan,
      planReviewed: nextPlanReviewed,
      autoMerge: approval.autoMerge,
      head: head(root),
      review,
      historyFile: current.historyFile ?? historyFileName(root, current.spec, nextPlan),
      ...(landing ? { landing } : {}),
      ...(settled.length > 0 ? { resolved: [...(current.resolved ?? []), ...settled] } : {}),
      ...(ownerConflict ? { ownerConflict } : {}),
    });
  }

  const inferredMode = inferArtifactMode(effectivePath, config, workspace?.mode);
  if (inferredMode === null) {
    const fallbackKind = workspace?.mode === "fast" ? "plan" : "spec";
    checkArtifactPath(effectivePath, fallbackKind, config);
    throw new Error(
      `Invalid artifact path: ${effectivePath} must be under ${normalizeDir(config.paths.specsDir)} or ${normalizeDir(config.paths.plansDir)}.`,
    );
  }
  if (workspace) {
    requireCondition(
      workspace.mode === inferredMode,
      `This workspace is registered for "${workspace.mode}" mode, not "${inferredMode}" mode.`,
    );
  }

  const kind = inferredMode === "full" ? "spec" : "plan";
  checkArtifactPath(effectivePath, kind, config);
  assertRegularFile(root, effectivePath, kind, true);
  const content = readCommittedFile(root, effectivePath, kind);
  assertRegularFile(root, effectivePath, kind);

  const card = cardFor(kind, effectivePath, content, workspace?.card);
  if (inferredMode === "fast") {
    const plan = parsePlan(content);
    checkPlan(plan);
    requireCondition(
      plan.tasks.some((item) => item.marks.includes(false)),
      "The plan has nothing left to do.",
    );
  }

  fetchMain(root, defaultBranch);
  const artifactBlob = git(root, "rev-parse", `HEAD:${effectivePath}`).trim();
  const fixes =
    inferredMode === "fast" &&
    card !== undefined &&
    isFix(card) &&
    findApproval(root, workBranch, effectivePath, artifactBlob, "fast") === null
      ? permittedFixes(root, effectivePath, card, defaultBranch)
      : undefined;
  const approval = fixes
    ? { allowedRuleFiles: [], autoMerge: true, reviewPlan: false }
    : requireStartApproval(root, effectivePath, artifactBlob, inferredMode, card, defaultBranch);
  const base = git(root, "rev-parse", defaultRef);
  requireCondition(
    isAncestor(root, base, "HEAD"),
    `The branch doesn't contain the current origin/${defaultBranch}.`,
  );
  const resolved = resolvedMerges(root, base, defaultBranch);
  requireCondition(
    accept || resolved.length === 0,
    `Someone resolved a conflict with ${defaultBranch} before this run; inspect ${resolved.map((merge) => `git show --remerge-diff ${merge}`).join(", ")} first.`,
  );
  const startConfig = loadBaseConfig(root, base, approval.allowedRuleFiles);
  checkFiles(root, base, approval.allowedRuleFiles, startConfig);

  const rounds: Run["rounds"] = {
    plan: { heads: [], limit: BASE_LIMITS.plan },
    ci: { heads: [], limit: BASE_LIMITS.ci },
    review: { heads: [], limit: BASE_LIMITS.review },
  };

  // An earlier run in this worktree may still be listed as waiting.
  endWaiting(root);
  const reserved = reservedStart(root, card);
  const origin = {
    ...(resolved.length > 0 ? { resolved, ownerConflict: OUTSIDE } : {}),
    ...(card !== undefined ? { card } : {}),
    ...(fixes ? { fixes } : {}),
    ...(reserved ? { queued: true as const } : {}),
  };
  const begin = (run: Run): Run => {
    if (!reserved && !skipQueue) {
      return saveInSlot(root, run, startConfig.concurrency.maxDeliveries);
    }
    // The reservation holds the slot until the run exists.
    const saved = save(root, run);
    settleStart(root, card);
    return saved;
  };
  if (inferredMode === "full") {
    return begin({
      mode: "full",
      ...origin,
      spec: effectivePath,
      specBlob: artifactBlob,
      allowedRuleFiles: [...approval.allowedRuleFiles],
      reviewPlan: approval.reviewPlan,
      planReviewed: false,
      autoMerge: approval.autoMerge,
      branch: workBranch,
      base,
      start: head(root),
      head: head(root),
      rounds,
      notes: [],
      ci: null,
      review: null,
      done: false,
      historyFile: historyFileName(root, effectivePath),
    });
  }

  return begin({
    mode: "fast",
    ...origin,
    plan: effectivePath,
    planBlob: artifactBlob,
    allowedRuleFiles: [...approval.allowedRuleFiles],
    reviewPlan: false,
    planReviewed: true,
    autoMerge: approval.autoMerge,
    branch: workBranch,
    base,
    start: head(root),
    head: head(root),
    rounds,
    notes: [],
    ci: null,
    review: null,
    done: false,
    historyFile: historyFileName(root, undefined, effectivePath),
  });
}

/** Save a new run, and queue it if no slot is free. Two starts at once never take the same slot. */
function saveInSlot(root: string, run: Run, maxDeliveries: number): Run {
  const repoRoot = repoKey(root);
  return withWritableResourcesDb((db) => {
    const queue = readQueue(db, repoRoot);
    const now = new Date();
    const runs = deliveries(root, queue);
    if (usedSlots(runs, queue, { now }) + keptSlots(runs) >= maxDeliveries) {
      const full = `None of the ${maxDeliveries} slots is free`;
      requireCondition(
        phaseWorkspace(root),
        `${full}, and servo next can't continue a run in a worktree that isn't registered. Run servo workspace register, then start again.`,
      );
      // It asked nothing, so it has no item and counts as answered.
      db.prepare("INSERT INTO waiting_cards VALUES (?, ?, '', ?, ?, ?, 0)").run(
        realpathSync(root),
        repoRoot,
        `${full}. servo next continues this run. Without a scheduled job, run servo unpark once a slot is free.`,
        now.toISOString(),
        now.toISOString(),
      );
    }
    return save(root, run);
  });
}

function acceptCommits(root: string, run: Run, number: number | null): Run {
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  requireCondition(isClean(root), "The checkout has uncommitted changes.");
  requireCondition(
    isAncestor(root, run.head, "HEAD"),
    "The branch history was rewritten during the run.",
  );
  requireCondition(head(root) !== run.head, "There are no new commits.");
  requireCondition(
    !git(root, "rev-list", "--merges", `${run.head}..HEAD`),
    "The new commits include a merge.",
  );
  checkSpecUnchanged(root, run);
  requireCondition(Boolean(run.plan && run.planBlob), "No plan has been bound to this run yet.");
  requireCondition(
    !(run.reviewPlan && !run.planReviewed),
    "The bound plan is waiting for human review; run start --accept after reviewing it.",
  );

  const before = planAt(root, run.head, run.plan!);
  const after = readCommittedPlan(root, run.plan!);
  requireCondition(
    after.body === approvedPlan(root, run).body,
    "The plan changed since it was approved.",
  );
  checkFiles(root, run.base, run.allowedRuleFiles, config);
  after.tasks.forEach((taskItem, i) => {
    if (taskItem.number === number) {
      requireCondition(taskItem.marks.every(Boolean), `Task ${number} has unticked boxes.`);
    } else {
      requireCondition(
        taskItem.marks.every((mark, j) => mark === before.tasks[i]?.marks[j]),
        `The commits changed other boxes, in Task ${taskItem.number}.`,
      );
    }
  });
  if (Object.keys(config.skills.required).length > 0) {
    const changed = git(root, "diff", "--name-only", "--no-renames", "-z", run.head, "HEAD")
      .split("\0")
      .filter(Boolean);
    const role = number !== null ? "implementer" : "fixer";
    const isUi = matchesUiGlobs(changed, config.skills.uiGlobs);
    const resolved = resolveSkillsForRole(root, config, role, {
      isUi,
      strictRequired: true,
      repo: { baseRev: run.base, allowedRuleFiles: run.allowedRuleFiles },
    });
    if (resolved.required.length > 0) {
      const commitMessages = git(root, "log", "--reverse", "--format=%B", `${run.head}..HEAD`);
      const trailers = parseSkillTrailers(commitMessages);
      validateSkillEvidence(
        resolved.required,
        trailers,
        number !== null ? `Task ${number}` : "Fix",
      );
    }
  }
  return save(root, { ...run, head: head(root) });
}

/** Accept linear commits completing `number`, verifying all of its boxes and no others changed. */
export function task(root: string, number: number): Run {
  const run = loadActive(root);
  checkSpecUnchanged(root, run);
  requireCondition(Boolean(run.plan && run.planBlob), "No plan has been bound to this run yet.");
  requireCondition(
    !(run.reviewPlan && !run.planReviewed),
    "The bound plan is waiting for human review; run start --accept after reviewing it.",
  );
  const next = pendingTask(root, run);
  requireCondition(next !== null, "Every task is already finished.");
  requireCondition(next.number === number, `Task ${next.number} is next.`);
  return acceptCommits(root, run, number);
}

/** Accept linear fix commits after all tasks are complete. One made while landing holds the PR until a review clears it. */
export function fix(root: string): Run {
  const run = loadActive(root);
  checkSpecUnchanged(root, run);
  requireCondition(Boolean(run.plan && run.planBlob), "No plan has been bound to this run yet.");
  requireCondition(
    !(run.reviewPlan && !run.planReviewed),
    "The bound plan is waiting for human review; run start --accept after reviewing it.",
  );
  const next = pendingTask(root, run);
  requireCondition(next === null, `Task ${next?.number} is next.`);
  const accepted = acceptCommits(root, run, null);
  const { landing } = run;
  if (!landing) {
    return accepted;
  }
  const kind = run.ci?.head === run.head && run.ci.result === "failed" ? "ci" : "review";
  const { defaultBranch, reviewers } = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  return save(root, {
    ...accepted,
    landing: {
      ...landing,
      // Without hold reviewers only the owner can read it.
      ...(reviewers.holdRoles.length === 0 ? { reviewed: accepted.head } : {}),
      checked: undefined,
      hold: landing.hold ?? `${FIX_HOLD} ${defaultBranch}`,
      fixed: [...landing.fixed, kind],
    },
  });
}

/** Whether every known gap in `text` names the problem, what happens today, and what the change makes of it. */
function gapsAreComplete(text: string): boolean {
  return text
    .split(KNOWN_GAP)
    .slice(1)
    .every((gap) => {
      const parts = KNOWN_GAP_PARTS.exec(gap)?.slice(1);
      return parts !== undefined && parts.every((part) => /[\p{L}\p{N}]/u.test(part));
    });
}

/** Record a delivery note. A known gap must let its owner compare today with the change. A decision must match an open entry, and only a spec difference with `Breaks: none` may be deferred without its owner. */
export function note(root: string, text: string): Run {
  const trimmed = text.trim();
  requireCondition(trimmed.length > 0, "The note is empty.");
  requireCondition(
    !trimmed.startsWith("--"),
    `A note can't be an option: ${trimmed} starts with --.`,
  );
  const run = loadActive(root);
  const decided = DECIDED.exec(trimmed)?.[1];
  requireCondition(
    !decided || openDifferences(run).includes(Number(decided)),
    `Note ${decided} has no open difference from the spec or known gap.`,
  );
  // An answer may quote a gap, also one that was saved without this form.
  requireCondition(
    Boolean(decided) || gapsAreComplete(trimmed),
    'A known gap must say what happens today and what will happen: "Known gap: <problem>. Today: <what happens now>. After this change: <what will happen, with any measured figure>."',
  );
  const target = run.notes[Number(decided) - 1] ?? "";
  const defers = /^Decided \d+:\s*deferred\b/i.test(trimmed);
  requireCondition(
    !defers || !KNOWN_GAP.test(target),
    `Note ${decided} is a known gap, so its owner decides it. Record the answer as "Decided ${decided}: owner: <answer>".`,
  );
  requireCondition(
    !defers || /\bBreaks: none\.?$/.test(target),
    `Note ${decided} doesn't end with "Breaks: none", so a human decides it.`,
  );
  return save(root, { ...run, notes: [...run.notes, trimmed] });
}

/**
 * Consume a bounded plan (3), CI (3), or review (2 + single extra) round for the current `HEAD` commit.
 * The owner allows the extra one with `extra`, unless the change added every blocker that is still open.
 */
export function round(root: string, kind: RoundKind, options?: { extra?: boolean }): Run {
  const extra = options?.extra ?? false;
  requireCondition(
    kind === "plan" || kind === "ci" || kind === "review",
    "A round must be plan, ci, or review.",
  );
  const run = loadActive(root);
  const { heads, limit } = run.rounds[kind];
  const currentHead = head(root);
  if (heads.includes(currentHead)) {
    return run;
  }
  let allowed = limit;
  if (extra) {
    requireCondition(kind === "review", "Extra rounds are only allowed for review.");
    requireCondition(limit === BASE_LIMITS.review, "The extra review round has already been used.");
    requireCondition(
      heads.length >= limit,
      "Base review rounds must be exhausted before granting an extra round.",
    );
    allowed = BASE_LIMITS.review + 1;
  } else if (kind === "review" && limit === BASE_LIMITS.review && heads.length >= limit) {
    const blockers = knownBlockers(run);
    requireCondition(
      blockers.length > 0 && blockers.every((finding) => finding.addedBug === true),
      `No review rounds left (${limit} used). Only when every open blocker is a bug that the change adds is one more allowed, so the owner decides.`,
    );
    allowed = BASE_LIMITS.review + 1;
  }
  requireCondition(heads.length < allowed, `No ${kind} rounds left (${limit} used).`);
  const rounds = { ...run.rounds, [kind]: { heads: [...heads, currentHead], limit: allowed } };
  return save(root, { ...run, rounds });
}

/** Return 1-based note numbers naming undecided `Differs from the spec:` and `Known gap:` entries. */
export function openDifferences(run: Run): number[] {
  const decided = run.notes.map((entry) => Number(DECIDED.exec(entry)?.[1]));
  return run.notes.flatMap((entry, index) =>
    NEEDS_DECISION.test(entry) && !DECIDED.test(entry) && !decided.includes(index + 1)
      ? [index + 1]
      : [],
  );
}

/** The open notes that hold back CI and review: what the change should do isn't settled. A known gap only holds back `ready`. */
export function openSpecDifferences(run: Run): number[] {
  return openDifferences(run).filter((num) => SPEC_DIFFERENCE.test(run.notes[num - 1]!));
}

const numbered = (run: Run, open: readonly number[]): string[] =>
  open.map((num) => `${num}: ${run.notes[num - 1]}`);

/** Return unwaived, undeferred blocker findings from `review`. */
export function openBlockers(review: Review): Finding[] {
  return review.findings.filter(
    (finding) => finding.severity === "blocker" && !finding.waived && !finding.deferred,
  );
}

/** Return open blockers when `run.review` matches `run.head`, otherwise an empty array. */
export function knownBlockers(run: Run): Finding[] {
  return run.review?.head === run.head ? openBlockers(run.review) : [];
}

/** Return the first task with unticked boxes at `run.head`, or `null` when all tasks are done or no plan is bound. */
export function pendingTask(root: string, run: Run): { number: number; title: string } | null {
  if (!run.plan) {
    return null;
  }
  const next = planAt(root, run.head, run.plan).tasks.find(({ marks }) => marks.includes(false));
  return next ? { number: next.number, title: next.title } : null;
}

/** Return the `origin/<defaultBranch>` commit merged onto `run.head` by `HEAD`, or `null`. */
export function mergedMain(root: string, run: Run, defaultBranch?: string): string | null {
  const targetBranch =
    defaultBranch ?? loadBaseConfig(root, run.base, run.allowedRuleFiles).defaultBranch;
  const [ours, theirs, ...more] = git(root, "rev-list", "--parents", "-1", "HEAD")
    .split(" ")
    .slice(1);
  return ours === run.head &&
    theirs &&
    more.length === 0 &&
    isAncestor(root, theirs, `origin/${targetBranch}`)
    ? theirs
    : null;
}

/** The owner's OK covers `revision`, and no blocker is open. */
export function ownerOk(run: Run, revision: string): boolean {
  return (
    run.landing?.ok?.head === revision && (!run.review || openBlockers(run.review).length === 0)
  );
}

function nextAfterTasks(
  root: string,
  run: Run,
  pr: PullRequestLike | null,
  revision: string,
  defaultBranch: string,
): Next {
  if (!pr && run.pr) {
    return { step: "ask", reason: `The delivery's PR could not be found: ${run.pr.url}.` };
  }
  if (pr && pr.baseRefName !== defaultBranch) {
    return { step: "ask", reason: `PR ${pr.url} doesn't target ${defaultBranch}.` };
  }
  if (pr?.state === "MERGED" && run.landing) {
    return { step: "land" };
  }
  if (pr && pr.state !== "OPEN") {
    return { step: "ask", reason: `PR ${pr.url} was ${pr.state.toLowerCase()} during the run.` };
  }
  if (pr && !run.pr && !isAncestor(root, run.start, pr.headRefOid)) {
    return {
      step: "ask",
      reason: `The open PR does not contain this delivery's starting commit: ${pr.url}.`,
    };
  }
  const { landing } = run;
  if (landing?.resolving) {
    const { target, conflicts } = landing.resolving;
    return { step: "resolve", target, conflicts };
  }
  if (pr?.headRefOid !== revision) {
    return { step: "publish" };
  }
  const open = openDifferences(run);
  const undecided: Next | null =
    open.length > 0
      ? {
          step: "ask",
          reason:
            "These differences from the spec and known gaps still need a decision:\n" +
            numbered(run, open).join("\n"),
        }
      : null;
  if (undecided && !landing && openSpecDifferences(run).length > 0) {
    return undecided;
  }
  if (run.ci?.head !== revision) {
    // The fix gets a CI run of its own, so it doesn't wait for this one.
    const blockers = knownBlockers(run);
    const fixable =
      !landing ||
      (!undecided &&
        landing.hold !== undefined &&
        landing.reviewed === revision &&
        !landing.fixed.includes("review"));
    return blockers.length > 0 && fixable ? { step: "fix-review", blockers } : { step: "ci" };
  }
  if (run.ci.result === "failed") {
    if (landing?.fixed.includes("ci")) {
      return { step: "ask", reason: "CI failed again after a fix made while landing." };
    }
    const blockers = landing ? [] : knownBlockers(run);
    return {
      step: "fix-ci",
      runId: run.ci.runId,
      attempt: run.ci.attempt,
      ...(blockers.length > 0 ? { blockers } : {}),
    };
  }
  if (landing) {
    if (undecided) {
      return undecided;
    }
    if (landing.reviewed === revision && ownerOk(run, revision)) {
      return { step: "land" };
    }
    if (!landing.hold) {
      if (!run.autoMerge && landing.reviewed === revision) {
        return { step: "held", reason: "approval did not grant auto-merge", blockers: [] };
      }
      return landing.reviewed === revision
        ? { step: "land" }
        : { step: "ask", reason: "The branch has changes no reviewer has read." };
    }
    if (landing.reviewed !== revision) {
      return { step: "review" };
    }
    const blockers = run.review ? openBlockers(run.review) : [];
    if (blockers.length > 0 && !landing.fixed.includes("review")) {
      return { step: "fix-review", blockers };
    }
    return { step: "held", reason: landing.hold, blockers };
  }
  if (run.review?.head !== revision) {
    return { step: "review", ...(run.review?.head ? { since: run.review.head } : {}) };
  }
  const blockers = openBlockers(run.review);
  return blockers.length > 0 ? { step: "fix-review", blockers } : (undecided ?? { step: "ready" });
}

/** The dependencies in "Lands after" that merged after the plan was bound, and that it wasn't checked against. */
function landedSince(
  root: string,
  run: Run,
  defaultBranch: string,
  mergedPrsFn: (root: string, defaultBranch: string) => MergedPr[],
): Landed[] {
  const boundAt = Date.parse(run.planBoundAt ?? "");
  const deps = runLandsAfter(root, run);
  if (Number.isNaN(boundAt) || deps.length === 0) {
    return [];
  }
  const landed = mergedPrsFn(root, defaultBranch)
    .filter(
      (pr) =>
        Date.parse(pr.mergedAt) > boundAt &&
        !run.checkedPrs?.includes(pr.number) &&
        deps.some(
          (dep) =>
            dep === `#${pr.number}` ||
            dep === pr.branch ||
            (!dep.includes("/") && pr.branch.endsWith(`/${dep}`)),
        ),
    )
    .map(({ number, commit }) => ({ number, commit }));
  if (landed.length > 0) {
    // The checker reads the merged diffs from this repository.
    fetchMain(root, defaultBranch);
  }
  return landed;
}

/**
 * Open the check of a bound plan against `landed`. The plan can be corrected until it is bound again,
 * with as many new rounds as a first check has.
 */
export function openRecheck(root: string, run: Run, landed: Landed[]): Run {
  const { planBlob, ...rest } = run;
  const { heads } = run.rounds.plan;
  return save(root, {
    ...rest,
    recheck: { planBlob: planBlob!, head: run.head, landed },
    rounds: { ...run.rounds, plan: { heads, limit: heads.length + BASE_LIMITS.plan } },
  });
}

/**
 * Compute the deterministic next delivery step for `root`, using `findPrFn` for PR state and
 * `mergedPrsFn` for merged dependencies when provided.
 */
export function status(
  root: string,
  findPrFn?: (root: string, run: Run) => PullRequestLike | null,
  mergedPrsFn?: (root: string, defaultBranch: string) => MergedPr[],
): Status | null {
  const run = load(root);
  if (!run) {
    return null;
  }
  const lookupPr = findPrFn ?? (() => null);
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  const deferred = run.review?.findings.filter((finding) => finding.deferred) ?? [];
  const undecided = numbered(run, openDifferences(run));
  const warnings: string[] = [];
  const report = (next: Next, pr: PullRequestLike | null = null): Status => ({
    mode: run.mode,
    ...(run.spec ? { spec: run.spec } : {}),
    ...(run.plan ? { plan: run.plan } : {}),
    ...(run.itemId ? { itemId: run.itemId } : {}),
    branch: run.branch,
    head: run.head,
    dirty: !isClean(root),
    next,
    rounds: run.rounds,
    notes: run.notes,
    ...(undecided.length > 0 ? { undecided } : {}),
    pr,
    ...(run.landing ? { landing: run.landing } : {}),
    ...(run.resolved ? { resolved: run.resolved } : {}),
    ...(run.fixes ? { fixes: run.fixes } : {}),
    ...(deferred.length > 0 ? { deferred } : {}),
    ...(warnings.length > 0 ? { warnings } : {}),
  });
  if (run.done) {
    return report({ step: "done" }, run.pr ? lookupPr(root, run) : null);
  }
  loadActive(root);
  const reason = needsAcceptance(root, run, config.defaultBranch);
  if (reason) {
    return report({ step: "ask", reason });
  }
  if (!run.landing && mergedMain(root, run, config.defaultBranch)) {
    return report({ step: "update" });
  }
  const revision = head(root);
  if (!run.landing && run.update && revision === run.head) {
    const { target, conflicts } = run.update;
    return report({ step: "resolve", target, conflicts });
  }
  if (run.mode === "full" && !run.planBlob) {
    const drafted = run.plan ?? draftedPlanPath(root, run, config);
    const landed = run.recheck?.landed;
    return report(
      drafted
        ? { step: "check-plan", plan: drafted, ...(landed ? { landed } : {}) }
        : { step: "plan" },
    );
  }
  if (run.reviewPlan && !run.planReviewed) {
    return report({ step: "review-plan", plan: run.plan! });
  }
  const pending = pendingTask(root, run);
  if (revision !== run.head) {
    if (run.landing && mergedMain(root, run, config.defaultBranch)) {
      return report({ step: "land" });
    }
    return report(
      pending
        ? { step: "check-task", task: pending.number, title: pending.title }
        : { step: "check-fix" },
    );
  }
  if (pending) {
    // A worker that has started this task finishes it first.
    const started = run.dispatches?.some((d) => d.step === "task" && d.head === run.head);
    if (run.mode === "full" && !started && mergedPrsFn) {
      try {
        const landed = landedSince(root, run, config.defaultBranch, mergedPrsFn);
        if (landed.length > 0) {
          return report({ step: "check-plan", plan: run.plan!, landed });
        }
      } catch (error) {
        warnings.push(
          `Couldn't tell whether a dependency in "Lands after" has merged, so the plan wasn't checked against it: ${(error as Error).message}`,
        );
      }
    }
    return report({ step: "task", task: pending.number, title: pending.title });
  }
  const pr = lookupPr(root, run);
  return report(nextAfterTasks(root, run, pr, revision, config.defaultBranch), pr);
}
