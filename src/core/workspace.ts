import { randomUUID } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { branch, fetchMain, git, isClean, requireCondition } from "../adapters/git.ts";
import { loadConfig, stateHome } from "./config.ts";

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
  const tempPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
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
  const db = new DatabaseSync(join(lockDir, `${phase}.sqlite`));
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

function findArchiveEntry(
  root: string,
  phase: string,
  branchKinds: readonly string[],
): { detail: string } | null {
  const directory = archiveDirectory(root);
  if (!existsSync(directory)) {
    return null;
  }
  for (const entry of readdirSync(directory).filter((name) => name.endsWith(".json"))) {
    const archived = JSON.parse(readFileSync(join(directory, entry), "utf8")) as {
      phase?: unknown;
      branch?: unknown;
      run?: { branch?: unknown };
      pr?: { url?: unknown };
    };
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
      return { detail: typeof archived.pr?.url === "string" ? ` (${archived.pr.url})` : "" };
    }
  }
  return null;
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
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 15000");
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'writer'")
      .get();
    if (!table) {
      return undefined;
    }
    return db.prepare("SELECT owner, activity, session FROM writer WHERE slot = 1").get() as
      | { owner: string; activity: string; session: string }
      | undefined;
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

/** Remove a clean, unclaimed phase worktree unless it holds an unarchived delivery run. */
export function removeWorkspace(root: string, phase: string): void {
  validatePhaseSlug(phase);
  const config = loadConfig(root);
  withPhaseLock(root, phase, () => {
    const workspace = findWorkspace(root, phase, config.branchKinds);
    requireCondition(workspace !== null, `Phase "${phase}" does not have a registered workspace.`);
    requireCondition(
      workspace.gitDir !== commonGitDir(root),
      "Cannot remove the main repository worktree.",
    );
    requireCondition(
      gitDir(root) !== workspace.gitDir,
      "Run removeWorkspace from outside the worktree being removed.",
    );
    requireCondition(
      isClean(workspace.root),
      `Phase "${phase}" has uncommitted changes and cannot be removed.`,
    );
    const activeClaim = readActiveClaim(workspace.root);
    requireCondition(
      activeClaim === undefined,
      `Phase "${phase}" has an active writer claim by "${activeClaim?.owner ?? ""}" (${activeClaim?.activity ?? ""}, session "${activeClaim?.session ?? ""}").`,
    );
    if (
      existsSync(join(stateDirectory(workspace.root), "run.json")) &&
      findArchiveEntry(root, phase, config.branchKinds) === null
    ) {
      throw new Error(`Phase "${phase}" has an unarchived delivery run and cannot be removed.`);
    }
    git(root, "worktree", "remove", workspace.root);
  });
}
