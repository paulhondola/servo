import { Database } from "bun:sqlite";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";

import { usesCodegraph } from "../adapters/codegraph.ts";
import { branch, fetchMain, git, head, isClean, requireCondition } from "../adapters/git.ts";
import { loadConfig, stateHome } from "./config.ts";
import { isLeanSettings, LEAN_SETTINGS_PATH } from "./lean.ts";
import { listLeases } from "./resources.ts";

export type DeliveryMode = "full" | "fast";

export interface PhaseWorkspace {
  phase: string;
  branch: string;
  root: string;
  gitDir: string;
  mode: DeliveryMode;
  spec?: string;
  plan?: string;
  card?: string;
  createdAt: string;
}

const STATE_DIR_NAME = "servo-delivery";
const PHASE_SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_PHASE_LENGTH = 64;
/** Only names that an install, a build or a test run makes again, because their contents may be lost. */
const REMADE = new Set([
  ".venv",
  "node_modules",
  "__pycache__",
  ".pytest_cache",
  ".ruff_cache",
  ".import_linter_cache",
  ".svelte-kit",
  ".DS_Store",
]);

function validatePhaseSlug(phase: string): void {
  requireCondition(
    PHASE_SLUG_RE.test(phase) && phase.length <= MAX_PHASE_LENGTH,
    "Invalid phase name; use 1-64 lowercase alphanumeric characters and single hyphens.",
  );
}

function validateMode(mode: DeliveryMode): DeliveryMode {
  requireCondition(
    mode === "full" || mode === "fast",
    `Invalid delivery mode "${String(mode)}"; expected "full" or "fast".`,
  );
  return mode;
}

function validateNonEmptyField(label: string, value: string): string {
  const trimmed = value.trim();
  requireCondition(trimmed.length > 0, `Workspace ${label} must be a non-empty string.`);
  return trimmed;
}

function isPhaseBranch(branchName: string, phase: string, branchKinds: readonly string[]): boolean {
  return branchKinds.some((kind) => branchName === `${kind}/${phase}`);
}

function metadataPath(root: string): string {
  return join(stateDirectory(root), "phase.json");
}

function requireSameBranch(
  workspace: Pick<PhaseWorkspace, "phase" | "branch">,
  wanted?: string,
): void {
  requireCondition(
    !wanted || workspace.branch === wanted,
    `Phase "${workspace.phase}" is already on branch "${workspace.branch}".`,
  );
}

function registerWorkspace(workspace: PhaseWorkspace): PhaseWorkspace {
  const filePath = metadataPath(workspace.root);
  mkdirSync(dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.tmp`;
  const payload = {
    phase: workspace.phase,
    branch: workspace.branch,
    mode: workspace.mode,
    ...(workspace.spec ? { spec: workspace.spec } : {}),
    ...(workspace.plan ? { plan: workspace.plan } : {}),
    ...(workspace.card ? { card: workspace.card } : {}),
    createdAt: workspace.createdAt,
  };
  writeFileSync(tempPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  renameSync(tempPath, filePath);
  return workspace;
}

function withPhaseLock<T>(root: string, phase: string, operation: () => T): T {
  const lockDir = join(commonGitDir(root), STATE_DIR_NAME, "phase-locks");
  mkdirSync(lockDir, { recursive: true, mode: 0o700 });
  const db = new Database(join(lockDir, `${phase}.sqlite`));
  try {
    db.exec(
      "PRAGMA busy_timeout = 15000; BEGIN IMMEDIATE; CREATE TABLE IF NOT EXISTS inventory_lock (id INTEGER)",
    );
    const result = operation();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors when no transaction is active.
    }
    throw error;
  } finally {
    db.close();
  }
}

export interface CleanupCheckResult {
  ok: true;
  phase: string;
  worktreePath: string;
  branch: string;
  archivePath: string | null;
  nextAction: string;
}

interface ArchiveEntryMatch {
  path: string;
  detail: string;
  runStart?: string;
  runBranch?: string;
  reportCommit?: string;
}

function realpathSafe(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function readArchiveMatches(
  root: string,
  phase: string,
  branchKinds: readonly string[],
): ArchiveEntryMatch[] {
  const directory = archiveDirectory(root);
  const servoDeliveryDir = dirname(directory);
  for (const targetDir of [servoDeliveryDir, directory]) {
    let dirStat: ReturnType<typeof lstatSync>;
    try {
      dirStat = lstatSync(targetDir);
    } catch {
      return [];
    }
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [];
    }
  }
  const matches: ArchiveEntryMatch[] = [];
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith(".json"))) {
    const filePath = join(directory, name);
    let stat: ReturnType<typeof lstatSync>;
    try {
      stat = lstatSync(filePath);
    } catch {
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    let archived: {
      phase?: unknown;
      branch?: unknown;
      run?: { branch?: unknown; start?: unknown };
      pr?: { url?: unknown };
      report?: { commit?: unknown };
    };
    try {
      archived = JSON.parse(readFileSync(filePath, "utf8")) as typeof archived;
    } catch {
      continue;
    }
    const archivedBranch =
      typeof archived.run?.branch === "string"
        ? archived.run.branch
        : typeof archived.branch === "string"
          ? archived.branch
          : undefined;
    if (
      archived.phase === phase ||
      (archivedBranch !== undefined && isPhaseBranch(archivedBranch, phase, branchKinds))
    ) {
      matches.push({
        path: filePath,
        detail: typeof archived.pr?.url === "string" ? ` (${archived.pr.url})` : "",
        ...(typeof archived.run?.start === "string" && archived.run.start.length > 0
          ? { runStart: archived.run.start }
          : {}),
        ...(archivedBranch !== undefined && archivedBranch.length > 0
          ? { runBranch: archivedBranch }
          : {}),
        ...(typeof archived.report?.commit === "string" && archived.report.commit.length > 0
          ? { reportCommit: archived.report.commit }
          : {}),
      });
    }
  }
  return matches;
}

function findArchiveEntry(
  root: string,
  phase: string,
  branchKinds: readonly string[],
): { detail: string } | null {
  const match = readArchiveMatches(root, phase, branchKinds)[0];
  return match ? { detail: match.detail } : null;
}

/** Whether a local branch is called `name`, or its phase is archived and so can't be registered. */
export function isBranchTaken(root: string, name: string, branchKinds: readonly string[]): boolean {
  return (
    git(root, "for-each-ref", `refs/heads/${name}`).length > 0 ||
    findArchiveEntry(root, parsePhaseName(name, branchKinds).phase, branchKinds) !== null
  );
}

/**
 * Return true when `sha` outlives the worktree: on a local branch or tag, or on the fetched default
 * branch. Other remote-tracking branches do not count, since the remote may already have deleted them.
 */
function hasSurvivingRef(root: string, sha: string, defaultBranch: string): boolean {
  try {
    return (
      git(
        root,
        "for-each-ref",
        "--contains",
        sha,
        "refs/heads",
        "refs/tags",
        `refs/remotes/origin/${defaultBranch}`,
      ).trim().length > 0
    );
  } catch {
    return false;
  }
}

function refuseArchivedPhase(root: string, phase: string, branchKinds: readonly string[]): void {
  const archived = findArchiveEntry(root, phase, branchKinds);
  if (archived !== null) {
    throw new Error(
      `Phase "${phase}" is already archived and cannot be reopened${archived.detail}.`,
    );
  }
}

function readActiveClaim(
  root: string,
): { owner: string; activity: string; session: string } | undefined {
  const dbPath = join(stateDirectory(root), "writer.sqlite");
  if (!existsSync(dbPath)) {
    return undefined;
  }
  const db = new Database(dbPath, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 15000");
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'writer'")
      .get();
    if (!table) {
      return undefined;
    }
    return (
      (db.prepare("SELECT owner, activity, session FROM writer WHERE slot = 1").get() as {
        owner: string;
        activity: string;
        session: string;
      } | null) ?? undefined
    );
  } finally {
    db.close();
  }
}

function followBranchRename(
  workspace: PhaseWorkspace,
  branchKinds: readonly string[],
): PhaseWorkspace {
  const actual = branch(workspace.root);
  const renamed =
    actual !== workspace.branch &&
    isPhaseBranch(actual, workspace.phase, branchKinds) &&
    !existsSync(join(stateDirectory(workspace.root), "run.json"));
  return renamed ? registerWorkspace({ ...workspace, branch: actual }) : workspace;
}

function findWorkspace(
  root: string,
  phase: string,
  branchKinds: readonly string[],
): PhaseWorkspace | null {
  validatePhaseSlug(phase);
  const common = commonGitDir(root);
  const roots = workspaceRoots(root);
  const registered = roots
    .flatMap((wtRoot) => phaseWorkspace(wtRoot) ?? [])
    .filter((item) => item.phase === phase);

  const matches =
    registered.length > 0
      ? registered
      : roots
          .filter((wtRoot) => !phaseWorkspace(wtRoot) && gitDir(wtRoot) !== common)
          .flatMap((wtRoot) => {
            const currentBranch = branch(wtRoot);
            return isPhaseBranch(currentBranch, phase, branchKinds)
              ? [
                  {
                    phase,
                    branch: currentBranch,
                    root: realpathSync(wtRoot),
                    gitDir: gitDir(wtRoot),
                    mode: "full" as const,
                    createdAt: new Date().toISOString(),
                  },
                ]
              : [];
          });

  requireCondition(
    matches.length < 2,
    `Phase "${phase}" matches multiple worktrees: ${matches.map((item) => item.root).join(", ")}.`,
  );
  return matches[0] ?? null;
}

function chooseBranch(
  root: string,
  phase: string,
  branchKinds: readonly string[],
  wanted?: string,
): { name: string; exists: boolean } {
  const existing = git(root, "for-each-ref", "--format=%(refname:lstrip=2)", "refs/heads")
    .split("\n")
    .filter((other) => other.length > 0 && isPhaseBranch(other, phase, branchKinds));

  if (wanted && existing.includes(wanted)) {
    return { name: wanted, exists: true };
  }
  requireCondition(
    existing.length < 2,
    `Phase "${phase}" has multiple branches (${existing.join(", ")}); specify one explicitly.`,
  );
  if (existing[0]) {
    requireSameBranch({ phase, branch: existing[0] }, wanted);
    return { name: existing[0], exists: true };
  }
  requireCondition(
    wanted,
    `Phase "${phase}" does not exist; pass "<kind>/${phase}" using one of: ${branchKinds.join(", ")}.`,
  );
  return { name: wanted, exists: false };
}

/** Return the resolved `.git` directory (or linked worktree gitdir) for `root`. */
export function gitDir(root: string): string {
  return realpathSync(git(root, "rev-parse", "--absolute-git-dir").trim());
}

/** Return the resolved shared `.git` directory across all worktrees of `root`. */
export function commonGitDir(root: string): string {
  return realpathSync(git(root, "rev-parse", "--path-format=absolute", "--git-common-dir").trim());
}

/** Return the per-worktree servo delivery state directory (`<gitDir>/servo-delivery`). */
export function stateDirectory(root: string): string {
  return join(gitDir(root), STATE_DIR_NAME);
}

/** Return the repository-wide servo archive directory (`<commonGitDir>/servo-delivery/archive`). */
export function archiveDirectory(root: string): string {
  return join(commonGitDir(root), STATE_DIR_NAME, "archive");
}

/** Return the default worktree parent directory under `stateHome()`, avoiding target repo edits. */
export function defaultWorkspaceHome(root: string): string {
  return join(stateHome(), "worktrees", loadConfig(root).name);
}

/** List verified worktree root directories belonging to the same Git repository as `root`. */
export function workspaceRoots(root: string): string[] {
  const common = commonGitDir(root);
  const registered = git(root, "worktree", "list", "--porcelain", "-z")
    .split("\0")
    .filter((entry) => entry.startsWith("worktree "))
    .map((entry) => entry.slice(9));

  return registered.filter(existsSync).map((wtPath) => {
    let candidate: string;
    try {
      candidate = git(wtPath, "rev-parse", "--show-toplevel").trim();
      requireCondition(
        realpathSync(candidate) === realpathSync(wtPath) && commonGitDir(candidate) === common,
        "Worktree belongs to a different repository.",
      );
      const directory = gitDir(candidate);
      if (directory !== common) {
        const backlink = readFileSync(join(directory, "gitdir"), "utf8").replace(/\r?\n$/, "");
        requireCondition(
          realpathSync(backlink) === realpathSync(join(candidate, ".git")),
          "Worktree gitdir backlink does not match worktree root.",
        );
      }
    } catch {
      throw new Error(`Registered worktree does not belong to this repository: ${wtPath}.`);
    }
    return candidate;
  });
}

/** List the repository's worktrees by the branch that each has checked out. */
export function worktreesByBranch(root: string): Map<string, string> {
  const found = new Map<string, string>();
  for (const entry of git(root, "worktree", "list", "--porcelain", "-z").split("\0\0")) {
    const field = (name: string): string | undefined =>
      entry
        .split("\0")
        .find((line) => line.startsWith(`${name} `))
        ?.slice(name.length + 1);
    const path = field("worktree");
    const ref = field("branch");
    if (path && ref && existsSync(path)) {
      found.set(ref.replace(/^refs\/heads\//, ""), realpathSync(path));
    }
  }
  return found;
}

/** Read and return the registered phase workspace metadata for `root`, or `null` if unregistered. */
export function phaseWorkspace(root: string): PhaseWorkspace | null {
  const filePath = metadataPath(root);
  if (!existsSync(filePath)) {
    return null;
  }
  const parsed = JSON.parse(readFileSync(filePath, "utf8")) as {
    phase?: unknown;
    branch?: unknown;
    mode?: unknown;
    spec?: unknown;
    plan?: unknown;
    card?: unknown;
    createdAt?: unknown;
  };
  requireCondition(
    typeof parsed.phase === "string" &&
      parsed.phase.length > 0 &&
      typeof parsed.branch === "string" &&
      parsed.branch.length > 0,
    "Workspace metadata phase.json is missing required phase or branch fields.",
  );
  const mode: DeliveryMode =
    parsed.mode === undefined
      ? "full"
      : parsed.mode === "full" || parsed.mode === "fast"
        ? parsed.mode
        : (() => {
            throw new Error(
              'Workspace metadata phase.json has an invalid mode; expected "full" or "fast".',
            );
          })();
  const resolvedRoot = realpathSync(root);
  return {
    phase: parsed.phase,
    branch: parsed.branch,
    root: resolvedRoot,
    gitDir: gitDir(resolvedRoot),
    mode,
    ...(typeof parsed.spec === "string" && parsed.spec.length > 0 ? { spec: parsed.spec } : {}),
    ...(typeof parsed.plan === "string" && parsed.plan.length > 0 ? { plan: parsed.plan } : {}),
    ...(typeof parsed.card === "string" && parsed.card.length > 0 ? { card: parsed.card } : {}),
    createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : "",
  };
}

/** Parse `<kind>/<phase>` or `<phase>` against allowed `branchKinds`, validating the phase slug. */
export function parsePhaseName(
  value: string,
  branchKinds: readonly string[],
): { phase: string; name?: string } {
  const slash = value.indexOf("/");
  const phase = value.slice(slash + 1);
  validatePhaseSlug(phase);
  if (slash < 0) {
    return { phase };
  }
  const kind = value.slice(0, slash);
  requireCondition(
    branchKinds.includes(kind),
    `Unknown branch kind "${kind}"; expected one of: ${branchKinds.join(", ")}.`,
  );
  return { phase, name: value };
}

/** Register an existing linked worktree on a valid `<kind>/<slug>` branch without moving it. */
export function registerCurrentWorkspace(
  root: string,
  options?: { target?: string; mode?: DeliveryMode; spec?: string; card?: string },
): PhaseWorkspace {
  const resolvedRoot = realpathSync(git(root, "rev-parse", "--show-toplevel").trim());
  const resolvedGitDir = gitDir(resolvedRoot);
  requireCondition(
    resolvedGitDir !== commonGitDir(resolvedRoot),
    "Open a linked worktree before registering a phase workspace.",
  );
  const config = loadConfig(resolvedRoot);
  const currentBranch = branch(resolvedRoot);
  requireCondition(
    currentBranch !== "HEAD" && currentBranch.includes("/"),
    `Current checkout must be on a "<kind>/<slug>" branch, found "${currentBranch}".`,
  );
  const { phase } = parsePhaseName(currentBranch, config.branchKinds);
  if (options?.target !== undefined) {
    const parsedTarget = parsePhaseName(options.target, config.branchKinds);
    requireCondition(
      parsedTarget.phase === phase && (!parsedTarget.name || parsedTarget.name === currentBranch),
      `Current branch "${currentBranch}" does not match target "${options.target}".`,
    );
  }
  const requestedMode = options?.mode !== undefined ? validateMode(options.mode) : undefined;
  const requestedSpec =
    options?.spec !== undefined ? validateNonEmptyField("spec", options.spec) : undefined;
  const requestedCard =
    options?.card !== undefined ? validateNonEmptyField("card", options.card) : undefined;
  requireCondition(
    requestedCard === undefined || !/[\r\n]/.test(requestedCard),
    "Workspace card must be a single line.",
  );

  return withPhaseLock(resolvedRoot, phase, () => {
    refuseArchivedPhase(resolvedRoot, phase, config.branchKinds);
    const existing = phaseWorkspace(resolvedRoot);
    let base: PhaseWorkspace;
    if (existing) {
      requireCondition(
        existing.phase === phase,
        `Workspace is already registered as phase "${existing.phase}"; reopen it by that name.`,
      );
      base = followBranchRename(existing, config.branchKinds);
      requireSameBranch(base, currentBranch);
    } else {
      base = {
        phase,
        branch: currentBranch,
        root: resolvedRoot,
        gitDir: resolvedGitDir,
        mode: requestedMode ?? "full",
        createdAt: new Date().toISOString(),
      };
    }

    const other = findWorkspace(resolvedRoot, phase, config.branchKinds);
    requireCondition(
      other === null || realpathSync(other.root) === resolvedRoot,
      `Phase "${phase}" already has a registered workspace at "${other?.root ?? ""}".`,
    );

    if (requestedMode !== undefined && requestedMode !== base.mode) {
      requireCondition(
        !existsSync(join(stateDirectory(resolvedRoot), "run.json")),
        `Phase "${phase}" already started in "${base.mode}" mode and cannot switch to "${requestedMode}".`,
      );
    }

    const spec = requestedSpec ?? base.spec;
    const card = requestedCard ?? base.card;
    return registerWorkspace({
      ...base,
      mode: requestedMode ?? base.mode,
      ...(spec !== undefined ? { spec } : {}),
      ...(card !== undefined ? { card } : {}),
      createdAt: base.createdAt || new Date().toISOString(),
    });
  });
}

/** Reuse an existing phase worktree or create a new isolated worktree from `origin/<defaultBranch>`. */
export function ensureWorkspace(
  root: string,
  value: string,
  workspaceHome?: string,
  mode?: DeliveryMode,
): PhaseWorkspace {
  const config = loadConfig(root);
  const home = resolve(workspaceHome ?? defaultWorkspaceHome(root));
  requireCondition(isAbsolute(home), "Workspace home must be an absolute path.");
  const { phase, name: wanted } = parsePhaseName(value, config.branchKinds);
  const requestedMode = mode !== undefined ? validateMode(mode) : undefined;

  const reuseExisting = (): PhaseWorkspace | null => {
    refuseArchivedPhase(root, phase, config.branchKinds);
    const existing = findWorkspace(root, phase, config.branchKinds);
    if (!existing) {
      return null;
    }
    const current = phaseWorkspace(existing.root);
    if (!current) {
      requireSameBranch(existing, wanted);
      return registerWorkspace({ ...existing, mode: requestedMode ?? existing.mode });
    }
    requireCondition(
      current.phase === phase,
      `Workspace now belongs to phase "${current.phase}"; reopen it by that name.`,
    );
    const followed = followBranchRename(current, config.branchKinds);
    requireSameBranch(followed, wanted);
    if (requestedMode !== undefined && requestedMode !== followed.mode) {
      requireCondition(
        !existsSync(join(stateDirectory(followed.root), "run.json")),
        `Phase "${phase}" already started in "${followed.mode}" mode and cannot switch to "${requestedMode}".`,
      );
      return registerWorkspace({ ...followed, mode: requestedMode });
    }
    return followed;
  };

  const existing = withPhaseLock(root, phase, reuseExisting);
  if (existing) {
    return existing;
  }

  // Only validate branch selection before fetching if caller omitted <kind>/ and branch doesn't exist.
  chooseBranch(root, phase, config.branchKinds, wanted);
  fetchMain(root, config.defaultBranch);

  return withPhaseLock(root, phase, () => {
    const raceExisting = reuseExisting();
    if (raceExisting) {
      return raceExisting;
    }
    const target = join(home, phase);
    const { name, exists } = chooseBranch(root, phase, config.branchKinds, wanted);
    mkdirSync(dirname(target), { recursive: true });
    requireCondition(!existsSync(target), `Workspace destination already exists at "${target}".`);
    if (exists) {
      git(root, "worktree", "add", target, name);
    } else {
      git(
        root,
        "worktree",
        "add",
        "--no-track",
        "-b",
        name,
        target,
        `origin/${config.defaultBranch}`,
      );
    }
    const resolved = realpathSync(target);
    return registerWorkspace({
      phase,
      branch: branch(resolved),
      root: resolved,
      gitDir: gitDir(resolved),
      mode: requestedMode ?? "full",
      createdAt: new Date().toISOString(),
    });
  });
}

/** Rename the phase identity of a registered workspace before delivery starts. */
export function renameWorkspace(root: string, phase: string): PhaseWorkspace {
  validatePhaseSlug(phase);
  const config = loadConfig(root);
  const initial = phaseWorkspace(root);
  requireCondition(initial !== null, "Current directory is not a registered phase workspace.");
  validatePhaseSlug(initial.phase);
  if (initial.phase === phase) {
    return initial;
  }
  const [firstLock, secondLock] =
    initial.phase < phase ? [initial.phase, phase] : [phase, initial.phase];
  return withPhaseLock(root, firstLock, () =>
    withPhaseLock(root, secondLock, () => {
      const current = phaseWorkspace(root);
      requireCondition(current !== null, "Current directory is not a registered phase workspace.");
      if (current.phase === phase) {
        return current;
      }
      requireCondition(
        !existsSync(join(stateDirectory(root), "run.json")),
        "Cannot rename a phase workspace after a delivery run has started.",
      );
      refuseArchivedPhase(root, phase, config.branchKinds);
      requireCondition(
        findWorkspace(root, phase, config.branchKinds) === null,
        `Phase "${phase}" already has a registered workspace.`,
      );
      return registerWorkspace({ ...current, phase });
    }),
  );
}

/** Record the committed spec path on the registered phase workspace for `root`. */
export function bindWorkspaceSpec(root: string, spec: string): PhaseWorkspace {
  const validated = validateNonEmptyField("spec", spec);
  const workspace = phaseWorkspace(root);
  requireCondition(
    workspace !== null && branch(root) === workspace.branch,
    "Open the phase branch before binding its spec.",
  );
  return registerWorkspace({ ...workspace, spec: validated });
}

/** Record the committed plan path on the registered phase workspace for `root`. */
export function bindWorkspacePlan(root: string, plan: string): PhaseWorkspace {
  const validated = validateNonEmptyField("plan", plan);
  const workspace = phaseWorkspace(root);
  requireCondition(
    workspace !== null && branch(root) === workspace.branch,
    "Open the phase branch before binding its plan.",
  );
  return registerWorkspace({ ...workspace, plan: validated });
}

/** List all registered phase workspaces across `workspaceRoots(root)`. */
export function listWorkspaces(root: string): PhaseWorkspace[] {
  return workspaceRoots(root).flatMap((wtRoot) => phaseWorkspace(wtRoot) ?? []);
}

/** Read-only 7-point teardown gate verifying a phase worktree is safe to remove. */
export function validateWorkspaceRemoval(fromRoot: string, phase: string): CleanupCheckResult {
  // 1. Valid phase slug with a registered workspace.
  validatePhaseSlug(phase);
  const config = loadConfig(fromRoot);
  const workspace = findWorkspace(fromRoot, phase, config.branchKinds);
  requireCondition(workspace !== null, `Phase "${phase}" does not have a registered workspace.`);

  // 2. Not the primary checkout and invoked from outside the target worktree.
  requireCondition(
    workspace.gitDir !== commonGitDir(fromRoot),
    "Cannot remove the main repository worktree.",
  );
  requireCondition(
    gitDir(fromRoot) !== workspace.gitDir,
    "Run cleanup check or removal from outside the worktree being removed.",
  );

  const resolvedTarget = realpathSync(workspace.root);

  // 3. Clean working tree.
  requireCondition(
    isClean(resolvedTarget),
    `Phase "${phase}" has uncommitted changes and cannot be removed.`,
  );

  // 4. Zero ignored untracked files, apart from what Servo put there and what comes back by itself.
  // They are listed one by one, because git names a folder of nothing but caches by its parent.
  const indexed = usesCodegraph(resolvedTarget);
  const lean = isLeanSettings(resolvedTarget, stateDirectory(resolvedTarget));
  const ignored = git(resolvedTarget, "ls-files", "--others", "--ignored", "--exclude-standard")
    .split("\n")
    .map((entry) => entry.trim())
    .filter(
      (entry) =>
        entry &&
        !(indexed && entry.startsWith(".codegraph/")) &&
        !(entry === LEAN_SETTINGS_PATH && lean) &&
        !entry.split("/").some((part) => REMADE.has(part)),
    );
  requireCondition(
    ignored.length === 0,
    `Phase "${phase}" has ignored untracked files (${ignored.slice(0, 5).join(", ")}) and cannot be removed.`,
  );

  // 5. Zero active writer claims or resources.sqlite leases.
  const activeClaim = readActiveClaim(resolvedTarget);
  requireCondition(
    activeClaim === undefined,
    `Phase "${phase}" has an active writer claim by "${activeClaim?.owner ?? ""}" (${activeClaim?.activity ?? ""}, session "${activeClaim?.session ?? ""}").`,
  );
  const leases = listLeases(null, { all: true });
  const activePortBlock = leases.portBlocks.find(
    (row) => !row.expired && realpathSafe(row.worktreePath) === resolvedTarget,
  );
  requireCondition(
    activePortBlock === undefined,
    `Phase "${phase}" has an active port block lease (${activePortBlock?.basePort ?? 0}..${(activePortBlock?.basePort ?? 0) + (activePortBlock?.portCount ?? 0) - 1}) and cannot be removed.`,
  );
  const activeResource = leases.exclusive.find(
    (row) => !row.expired && realpathSafe(row.worktreePath) === resolvedTarget,
  );
  requireCondition(
    activeResource === undefined,
    `Phase "${phase}" has an active resource lease ("${activeResource?.resourceKey ?? ""}") and cannot be removed.`,
  );

  // 6. Matching archive when run.json exists (matching run.start and run.branch when present).
  let matchedArchive: ArchiveEntryMatch | null = null;
  const runPath = join(stateDirectory(resolvedTarget), "run.json");
  if (existsSync(runPath)) {
    const rawRun = JSON.parse(readFileSync(runPath, "utf8")) as {
      start?: unknown;
      branch?: unknown;
    };
    requireCondition(
      typeof rawRun === "object" && rawRun !== null && !Array.isArray(rawRun),
      `Phase "${phase}" has an invalid run.json and cannot be removed.`,
    );
    const runStart =
      typeof rawRun.start === "string" && rawRun.start.length > 0 ? rawRun.start : undefined;
    const runBranch =
      typeof rawRun.branch === "string" && rawRun.branch.length > 0 ? rawRun.branch : undefined;
    const candidates = readArchiveMatches(fromRoot, phase, config.branchKinds);
    matchedArchive =
      candidates.find((candidate) => {
        if (runStart !== undefined && candidate.runStart !== runStart) {
          return false;
        }
        if (runBranch !== undefined && candidate.runBranch !== runBranch) {
          return false;
        }
        return true;
      }) ?? null;
    if (matchedArchive === null) {
      if (candidates.length > 0 && runStart !== undefined) {
        throw new Error(
          `Phase "${phase}" has an unarchived delivery run (existing archive does not match run.start "${runStart}") and cannot be removed.`,
        );
      }
      throw new Error(`Phase "${phase}" has an unarchived delivery run and cannot be removed.`);
    }
  }

  // 7. Surviving refs for both worktree HEAD (non-detached) and archive.report.commit.
  const currentBranch = branch(resolvedTarget);
  requireCondition(
    currentBranch.length > 0 && currentBranch !== "HEAD",
    `Phase "${phase}" is on a detached HEAD and cannot be removed safely.`,
  );
  const currentHead = head(resolvedTarget);
  requireCondition(
    hasSurvivingRef(resolvedTarget, currentHead, config.defaultBranch),
    `Phase "${phase}" HEAD commit "${currentHead}" has no surviving branch or tag.`,
  );
  // The archive covers the run and its report. Another branch here can be the next phase's.
  requireCondition(
    matchedArchive === null ||
      currentBranch === matchedArchive.runBranch ||
      currentHead === matchedArchive.reportCommit ||
      git(
        resolvedTarget,
        "for-each-ref",
        "--contains",
        currentHead,
        `refs/remotes/origin/${config.defaultBranch}`,
      ).length > 0,
    `Phase "${phase}" has branch "${currentBranch}" checked out, whose commits are not in its archive and not on origin/${config.defaultBranch}.`,
  );
  if (matchedArchive?.reportCommit !== undefined) {
    requireCondition(
      hasSurvivingRef(resolvedTarget, matchedArchive.reportCommit, config.defaultBranch),
      `Phase "${phase}" retro report commit "${matchedArchive.reportCommit}" has no surviving branch or tag and is not on origin/${config.defaultBranch}.`,
    );
  }

  return {
    ok: true,
    phase,
    worktreePath: resolvedTarget,
    branch: workspace.branch,
    archivePath: matchedArchive?.path ?? null,
    nextAction: `orca worktree rm --worktree path:${resolvedTarget}`,
  };
}

/** Remove a clean, unclaimed phase worktree passing all 7 safety gates. */
export function removeWorkspace(root: string, phase: string): void {
  validatePhaseSlug(phase);
  withPhaseLock(root, phase, () => {
    const checked = validateWorkspaceRemoval(root, phase);
    git(root, "worktree", "remove", checked.worktreePath);
  });
}
