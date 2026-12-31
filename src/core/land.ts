import { boardSync, type BoardSyncResult } from "../adapters/board.ts";
import {
  fetchMain,
  gh,
  git,
  head,
  isAncestor,
  isClean,
  ownMerge,
  requireCondition,
} from "../adapters/git.ts";
import type { OrcaRunner } from "../adapters/orca.ts";
import { findPr, tickTakesOver, type TakeoverResult } from "../adapters/github.ts";
import { runHooks, type HookContext } from "../adapters/hooks.ts";
import { findApproval, repoKey } from "./approvals.ts";
import { askCode, ownerAnswer, type Ask } from "./ask.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import { parsePlan } from "./plan.ts";
import { endWaiting, restCard } from "./queue.ts";
import { acquireLease, releaseOwnLease } from "./resources.ts";
import {
  blobAt,
  BLOCKER_HOLD,
  CONFLICT_HOLD,
  conflictHold,
  approvedPlan,
  checkFiles,
  loadActive,
  mergedMain,
  openBlockers,
  openDifferences,
  ownerOk,
  pendingTask,
  runCards,
  runLandsAfter,
  runTakesOver,
  save,
  status,
  type Landing,
  type Run,
  type Status,
  specStands,
  ownerOnly,
} from "./run.ts";

export interface LandResult extends Status {
  board?: BoardSyncResult;
  takeover?: TakeoverResult;
}

const LAPS = 5;

function dedupe(items: readonly string[]): string[] {
  return [...new Set(items.map((item) => item.trim()).filter(Boolean))];
}

function checkGitVersion(root: string): void {
  const version = git(root, "--version");
  const match = /(\d+)\.(\d+)/.exec(version);
  const major = Number(match?.[1] ?? 0);
  const minor = Number(match?.[2] ?? 0);
  requireCondition(
    major > 2 || (major === 2 && minor >= 38),
    `Git 2.38 or newer is required for guarded merges (found "${version.trim()}").`,
  );
}

function requireStatus(root: string, findPrFn: typeof findPr = findPr): Status {
  const current = status(root, findPrFn);
  requireCondition(current !== null, "No delivery run is in progress.");
  return current;
}

function formatHookFailure(failures: readonly { reason: string }[]): string {
  const detail = failures
    .map((entry) => entry.reason)
    .join("; ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  return `Pre-land hook failed: ${detail}.`;
}

function runPreLand(root: string, config: ServoConfig, context: HookContext): string[] {
  if (config.hooks.preLand.length === 0) {
    return [];
  }
  const summary = runHooks(root, config.hooks.preLand, context);
  if (summary.failures.length > 0) {
    throw new Error(formatHookFailure(summary.failures));
  }
  const conflicts = dedupe(summary.conflicts);
  if (summary.conflicts.length > 0 && conflicts.length === 0) {
    throw new Error("Pre-land hook failed: Hook reported only empty conflict entries.");
  }
  return conflicts;
}

function verifyArtifactsUnchanged(
  root: string,
  run: Run,
  target: string,
  config: ServoConfig,
  checkPlanUnchanged: boolean,
): void {
  if (run.mode === "full") {
    requireCondition(
      Boolean(run.spec && run.specBlob),
      "Full-mode run is missing its approved spec binding.",
    );
    requireCondition(
      specStands(root, run, config.defaultBranch),
      `Merging ${target} changed the approved spec file ${run.spec}.`,
    );
  }

  if (checkPlanUnchanged && run.plan) {
    const beforePlanBlob = blobAt(root, run.head, run.plan);
    const afterPlanBlob = blobAt(root, "HEAD", run.plan);
    requireCondition(
      beforePlanBlob !== null && afterPlanBlob !== null && beforePlanBlob === afterPlanBlob,
      `Merging ${target} changed the approved plan file ${run.plan}.`,
    );
    if (run.planBlob) {
      requireCondition(
        parsePlan(git(root, "show", `HEAD:${run.plan}`)).body === approvedPlan(root, run).body,
        `Merging ${target} changed the approved plan file ${run.plan}.`,
      );
    }
  }
}

function verifyMergeCommit(
  root: string,
  run: Run,
  target: string,
  config: ServoConfig,
  options: { resolving: boolean; checkPlanUnchanged: boolean },
): string[] {
  const parents = git(root, "rev-list", "--parents", "-1", "HEAD").split(" ").slice(1);
  requireCondition(
    parents.length === 2 && parents[0] === run.head && parents[1] === target,
    `The merge commit parents do not match ${run.head} and ${target}.`,
  );

  if (!options.resolving) {
    const expectedTree = ownMerge(root, run.head, target);
    const actualTree = git(root, "rev-parse", "HEAD^{tree}");
    requireCondition(
      expectedTree !== null && expectedTree === actualTree,
      "The merge commit tree does not match a clean merge of HEAD and target.",
    );
  }

  const mergeHead = head(root);
  const conflicts = runPreLand(root, config, {
    root,
    branch: run.branch,
    head: mergeHead,
    ours: run.head,
    target,
    base: run.base,
    resolving: options.resolving,
  });
  if (conflicts.length > 0) {
    return conflicts;
  }

  checkFiles(root, target, run.allowedRuleFiles, config);
  verifyArtifactsUnchanged(root, run, target, config, options.checkPlanUnchanged);

  return [];
}

function checkMerge(
  root: string,
  run: Run,
  target: string,
  config: ServoConfig,
  options: { resolving: boolean; checkPlanUnchanged: boolean },
): void {
  const conflicts = verifyMergeCommit(root, run, target, config, options);
  if (conflicts.length > 0) {
    // The agent may amend the merge, and then no hook reports this again.
    save(root, withOwnerConflict(root, run, config, target, conflicts));
  }
  requireCondition(
    conflicts.length === 0,
    `Pre-land hook reported unresolved conflicts: ${conflicts.join(", ")}.`,
  );
}

/** Why a fix of small bugs needs the owner, or `null`. Only the default branch as it is now counts. */
function fixHold(root: string, run: Run): string | null {
  if (!run.fixes) {
    return null;
  }
  const { fixes, defaultBranch } = loadBaseConfig(root);
  if (fixes.maxIssues === 0) {
    return `[fixes] is off on ${defaultBranch}`;
  }
  const range = [run.base, run.head, "--", ".", `:(exclude)${run.plan}`];
  // Git counts no lines of a binary file, so its size is unknown.
  const lines = git(root, "diff", "--numstat", "--no-renames", ...range)
    .split("\n")
    .filter(Boolean)
    .flatMap((row) => row.split("\t", 2).map((count) => (count === "-" ? Infinity : Number(count))))
    .reduce((sum, count) => sum + count, 0);
  if (lines <= fixes.maxLines) {
    return null;
  }
  return Number.isFinite(lines)
    ? `the change has ${lines} lines, more than a small fix (${fixes.maxLines})`
    : "the change has a binary file, so it is no small fix";
}

/** Remember from now on if only the owner can clear the conflict with `target`. */
function withOwnerConflict(
  root: string,
  run: Run,
  config: ServoConfig,
  target: string,
  reported: readonly string[],
): Run {
  const ownerConflict = run.ownerConflict ?? ownerOnly(root, config, run.head, target, reported);
  return ownerConflict ? { ...run, ownerConflict } : run;
}

/** Record the accepted merge of `target` whose conflict an agent resolved. It may hold a newer `target` than the conflict did. */
function withResolved(
  root: string,
  run: Run,
  config: ServoConfig,
  target: string,
  merge: string,
): Run {
  const reported = run.ownerConflict
    ? []
    : runPreLand(root, config, {
        root,
        branch: run.branch,
        head: run.head,
        ours: run.head,
        target,
        base: run.base,
        resolving: false,
      });
  const ownerConflict =
    run.ownerConflict ?? ownerOnly(root, config, run.head, target, reported, merge);
  return {
    ...run,
    resolved: [...(run.resolved ?? []), merge],
    ...(ownerConflict ? { ownerConflict } : {}),
  };
}

function abortMergeIfActive(root: string): void {
  try {
    git(root, "rev-parse", "-q", "--verify", "MERGE_HEAD");
  } catch {
    return;
  }
  git(root, "merge", "--abort");
}

function mergeMain(
  root: string,
  run: Run,
  target: string,
  config: ServoConfig,
  options: { checkPlanUnchanged: boolean },
): { ok: true; head: string } | { ok: false; conflicts: string[]; reported: string[] } {
  const preConflicts = runPreLand(root, config, {
    root,
    branch: run.branch,
    head: run.head,
    ours: run.head,
    target,
    base: run.base,
    resolving: false,
  });
  const predictedTree = ownMerge(root, run.head, target);
  if (predictedTree !== null && preConflicts.length > 0) {
    return { ok: false, conflicts: preConflicts, reported: preConflicts };
  }

  try {
    git(root, "merge", "--no-ff", "--no-edit", target);
  } catch (error) {
    const gitConflicts = dedupe(git(root, "diff", "--name-only", "--diff-filter=U").split(/\r?\n/));
    abortMergeIfActive(root);
    if (gitConflicts.length > 0) {
      return {
        ok: false,
        conflicts: dedupe([...gitConflicts, ...preConflicts]),
        reported: preConflicts,
      };
    }
    throw error;
  }

  try {
    const postConflicts = verifyMergeCommit(root, run, target, config, {
      resolving: false,
      checkPlanUnchanged: options.checkPlanUnchanged,
    });
    if (postConflicts.length > 0) {
      git(root, "reset", "--hard", run.head);
      return { ok: false, conflicts: postConflicts, reported: postConflicts };
    }
  } catch (error) {
    git(root, "reset", "--hard", run.head);
    throw error;
  }

  return { ok: true, head: head(root) };
}

function hasWaivedBlocker(run: Run): boolean {
  return (
    run.review?.findings.some(
      (finding) => finding.severity === "blocker" && Boolean(finding.waived),
    ) ?? false
  );
}

interface MergedPrSummary {
  number?: number;
  headRefName?: string;
  state?: string;
  baseRefName?: string;
}

function parseGhJson<T>(raw: string, dep: string): T {
  try {
    return JSON.parse(raw) as T;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot verify Lands after dependency "${dep}": invalid JSON from gh (${detail}).`,
      { cause: error },
    );
  }
}

function originRefExists(root: string, branchName: string): boolean {
  try {
    git(root, "rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branchName}`);
    return true;
  } catch {
    return false;
  }
}

function verifyLandsAfter(root: string, run: Run, defaultBranch: string): void {
  const deps = runLandsAfter(root, run);
  if (deps.length === 0) {
    return;
  }

  let fetchedMain = false;
  let cachedMergedPrs: MergedPrSummary[] | null = null;
  const unmerged: string[] = [];

  const loadAllMergedPrs = (dep: string): MergedPrSummary[] => {
    if (cachedMergedPrs !== null) {
      return cachedMergedPrs;
    }
    const raw = gh(
      root,
      "pr",
      "list",
      "--state",
      "merged",
      "--base",
      defaultBranch,
      "--limit",
      "100",
      "--json",
      "number,headRefName,state",
    );
    const parsed = parseGhJson<unknown>(raw, dep);
    requireCondition(
      Array.isArray(parsed),
      `Cannot verify Lands after dependency "${dep}": expected array from gh pr list.`,
    );
    cachedMergedPrs = parsed as MergedPrSummary[];
    return cachedMergedPrs;
  };

  for (const dep of deps) {
    requireCondition(
      !dep.startsWith("-"),
      `Cannot verify Lands after dependency "${dep}": invalid dependency name.`,
    );

    const prMatch = /^#(\d+)$/.exec(dep);
    if (prMatch?.[1]) {
      const raw = gh(root, "pr", "view", prMatch[1], "--json", "number,state,baseRefName");
      const parsed = parseGhJson<MergedPrSummary | null>(raw, dep);
      const merged =
        parsed !== null &&
        typeof parsed === "object" &&
        parsed.state === "MERGED" &&
        parsed.baseRefName === defaultBranch;
      if (!merged) {
        unmerged.push(dep);
      }
      continue;
    }

    if (dep.includes("/")) {
      const raw = gh(
        root,
        "pr",
        "list",
        "--state",
        "merged",
        "--base",
        defaultBranch,
        "--head",
        dep,
        "--limit",
        "5",
        "--json",
        "number,headRefName,state",
      );
      const parsed = parseGhJson<unknown>(raw, dep);
      requireCondition(
        Array.isArray(parsed),
        `Cannot verify Lands after dependency "${dep}": expected array from gh pr list.`,
      );
      const matchedPr = (parsed as MergedPrSummary[]).some(
        (item) =>
          item !== null &&
          typeof item === "object" &&
          item.state === "MERGED" &&
          item.headRefName === dep,
      );
      if (matchedPr) {
        continue;
      }
      if (originRefExists(root, dep)) {
        if (!fetchedMain) {
          fetchMain(root, defaultBranch);
          fetchedMain = true;
        }
        if (isAncestor(root, `origin/${dep}`, `origin/${defaultBranch}`)) {
          continue;
        }
      }
      unmerged.push(dep);
      continue;
    }

    const mergedPrs = loadAllMergedPrs(dep);
    const matchedSlug = mergedPrs.some(
      (item) =>
        item !== null &&
        typeof item === "object" &&
        item.state === "MERGED" &&
        typeof item.headRefName === "string" &&
        item.headRefName.endsWith(`/${dep}`),
    );
    if (!matchedSlug) {
      unmerged.push(dep);
    }
  }

  requireCondition(
    unmerged.length === 0,
    `Cannot land yet: waiting for Lands after dependencies to merge into ${defaultBranch}: ${unmerged.join(", ")}.`,
  );
}

function releaseOwnLandLease(root: string): void {
  releaseOwnLease(root, "land");
}

/** Merge `origin/<defaultBranch>` onto the active delivery before entering landing, or verify a resolved merge. */
export function update(root: string): Status {
  checkGitVersion(root);
  const run = loadActive(root);
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  const defaultBranch = config.defaultBranch;
  requireCondition(!run.landing, "The PR is already in landing; use land instead.");
  requireCondition(isClean(root), "The checkout has uncommitted changes.");

  fetchMain(root, defaultBranch);
  const target = git(root, "rev-parse", `origin/${defaultBranch}`);

  if (head(root) !== run.head) {
    const merged = mergedMain(root, run, defaultBranch);
    requireCondition(merged !== null, "HEAD has commits this run hasn't accepted.");
    const resolving = Boolean(run.update);
    if (run.update) {
      requireCondition(
        isAncestor(root, run.update.target, merged),
        `The merge commit does not include ${run.update.target}.`,
      );
    }
    checkMerge(root, run, merged, config, { resolving, checkPlanUnchanged: true });
    const newHead = head(root);
    const { update: _update, ...rest } = run;
    const { resolved, ownerConflict } = resolving
      ? withResolved(root, run, config, merged, newHead)
      : run;
    save(root, {
      ...rest,
      base: merged,
      head: newHead,
      review: run.review ? { ...run.review, head: "" } : null,
      resolved,
      ownerConflict,
    });
    return requireStatus(root);
  }

  if (run.update && run.update.target === target) {
    return requireStatus(root);
  }

  if (isAncestor(root, target, "HEAD")) {
    if (run.update) {
      const { update: _update, ...rest } = run;
      save(root, rest);
    }
    return requireStatus(root);
  }

  const outcome = mergeMain(root, run, target, config, { checkPlanUnchanged: true });
  if (!outcome.ok) {
    const { conflicts, reported } = outcome;
    save(root, {
      ...withOwnerConflict(root, run, config, target, reported),
      update: { target, conflicts },
    });
    return requireStatus(root);
  }

  const { update: _update, ...rest } = run;
  save(root, {
    ...rest,
    base: target,
    head: outcome.head,
    review: run.review ? { ...run.review, head: "" } : null,
  });
  return requireStatus(root);
}

function runPostMergeSideEffects(
  root: string,
  run: Run,
  config: ServoConfig,
): { board?: BoardSyncResult; takeover?: TakeoverResult } {
  let board: BoardSyncResult | undefined;
  if (config.github.board.enabled) {
    for (const card of runCards(root, run)) {
      let synced: BoardSyncResult;
      try {
        synced = boardSync(root, card, "done", { unblock: true, config });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        synced = {
          enabled: true,
          ok: false,
          card,
          targetStatus: config.github.board.statuses.done,
          updated: [],
          unblocked: [],
          warnings: [`Board sync warning: ${message}`],
        };
      }
      board = board
        ? {
            ...board,
            ok: board.ok && synced.ok,
            updated: [...board.updated, ...synced.updated],
            unblocked: [...board.unblocked, ...synced.unblocked],
            warnings: [...board.warnings, ...synced.warnings],
          }
        : synced;
    }
  }

  let takeover: TakeoverResult | undefined;
  const takesOver = runTakesOver(root, run);
  if (takesOver.length > 0) {
    try {
      takeover = tickTakesOver(root, takesOver);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      takeover = {
        updated: [],
        warnings: [`Takes-over warning: ${message}`],
      };
    }
  }

  return {
    ...(board ? { board } : {}),
    ...(takeover ? { takeover } : {}),
  };
}

/** Advance a ready delivery through guarded `origin/<defaultBranch>` merges, live approval verification, and auto-merge. */
export function land(root: string): LandResult {
  checkGitVersion(root);
  const run = loadActive(root);
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  const defaultBranch = config.defaultBranch;
  requireCondition(run.landing !== undefined, "The PR isn't ready to land yet.");
  const landing = run.landing;

  const pr = findPr(root, run);
  if (pr?.state === "MERGED" && pr.baseRefName === defaultBranch) {
    const doneRun: Run = { ...run, done: true };
    save(root, doneRun);
    releaseOwnLandLease(root);
    const sideEffects = runPostMergeSideEffects(root, doneRun, config);
    return { ...requireStatus(root, () => pr), ...sideEffects };
  }
  if ((!pr && run.pr) || (pr && (pr.state !== "OPEN" || pr.baseRefName !== defaultBranch))) {
    releaseOwnLandLease(root);
    return requireStatus(root, () => pr);
  }
  requireCondition(pr !== null, "No open pull request matches this delivery.");
  requireCondition(
    !pr.isCrossRepository,
    `PR ${pr.url} is from a fork and cannot be used for delivery.`,
  );
  requireCondition(isClean(root), "The checkout has uncommitted changes.");
  requireCondition(pendingTask(root, run) === null, "Finish all plan tasks before landing.");
  requireCondition(Boolean(run.plan && run.planBlob), "No plan has been bound to this run yet.");
  if (run.mode === "full") {
    requireCondition(
      Boolean(run.spec && run.specBlob),
      "Full-mode run is missing its approved spec binding.",
    );
  }

  verifyLandsAfter(root, run, defaultBranch);
  acquireLease(root, "land", { branch: run.branch, config });

  const returnStatus = (nextStatus: Status): Status => {
    if (
      nextStatus.next.step === "held" ||
      nextStatus.next.step === "done" ||
      nextStatus.next.step === "ask"
    ) {
      releaseOwnLandLease(root);
    }
    return nextStatus;
  };

  /** The passed CI run counts for a merge that brought only files which no CI job reads. */
  const ciAfter = (mergeHead: string): Run["ci"] => {
    const globs = config.ci.untestedPaths.map((pattern) => new Bun.Glob(pattern));
    const brought = git(
      root,
      "diff",
      "--name-only",
      "--no-renames",
      "--ignore-submodules=none",
      "-z",
      run.head,
      mergeHead,
    );
    const files = brought.split("\0").filter(Boolean);
    return run.ci?.result === "passed" &&
      run.ci.head === run.head &&
      files.every((file) => globs.some((glob) => glob.match(file)))
      ? { ...run.ci, head: mergeHead }
      : run.ci;
  };

  const acceptLandMerge = (mergedTarget: string, mergeHead: string, resolving: boolean): void => {
    const { resolved, ownerConflict } = resolving
      ? withResolved(root, run, config, mergedTarget, mergeHead)
      : run;
    const nextLanding: Landing = {
      // Without hold reviewers only the owner can read a resolved conflict.
      reviewed:
        (!resolving && landing.reviewed === run.head) || config.reviewers.holdRoles.length === 0
          ? mergeHead
          : landing.reviewed,
      laps: landing.laps + 1,
      fixed: [],
      ...(resolving
        ? { hold: ownerConflict ?? landing.hold ?? CONFLICT_HOLD }
        : landing.hold
          ? { hold: landing.hold }
          : {}),
      ...(!resolving && landing.checked ? { checked: true } : {}),
      ...(!resolving && landing.ok?.head === run.head
        ? { ok: { ...landing.ok, head: mergeHead } }
        : {}),
    };
    save(root, {
      ...run,
      base: mergedTarget,
      head: mergeHead,
      ci: resolving ? run.ci : ciAfter(mergeHead),
      landing: nextLanding,
      resolved,
      ownerConflict,
    });
  };

  fetchMain(root, defaultBranch);
  const target = git(root, "rev-parse", `origin/${defaultBranch}`);

  if (head(root) !== run.head) {
    const merged = mergedMain(root, run, defaultBranch);
    requireCondition(merged !== null, "HEAD has commits this run hasn't accepted.");
    requireCondition(landing.laps < LAPS, `No landing laps left (${LAPS} used).`);
    const resolving = Boolean(landing.resolving);
    if (landing.resolving) {
      requireCondition(
        isAncestor(root, landing.resolving.target, merged),
        `The merge commit does not include ${landing.resolving.target}.`,
      );
    }
    checkMerge(root, run, merged, config, { resolving, checkPlanUnchanged: true });
    acceptLandMerge(merged, head(root), resolving);
    return returnStatus(requireStatus(root));
  }

  const conflict = conflictHold(run);
  const waived = hasWaivedBlocker(run);
  const unfit = fixHold(root, run);
  const blockers = run.review ? openBlockers(run.review) : [];
  const agreed = ownerOk(run, run.head);
  if (!landing.hold && !agreed && (conflict || waived || unfit || blockers.length > 0)) {
    save(root, {
      ...run,
      landing: {
        ...landing,
        hold: conflict ?? (waived ? "a blocker was waived" : (unfit ?? BLOCKER_HOLD)),
      },
    });
    return returnStatus(requireStatus(root));
  }

  if (landing.resolving && landing.resolving.target === target) {
    return returnStatus(requireStatus(root));
  }

  if (!isAncestor(root, target, "HEAD")) {
    requireCondition(landing.laps < LAPS, `No landing laps left (${LAPS} used).`);
    const outcome = mergeMain(root, run, target, config, { checkPlanUnchanged: true });
    if (!outcome.ok) {
      save(root, {
        ...withOwnerConflict(root, run, config, target, outcome.reported),
        landing: { ...landing, resolving: { target, conflicts: outcome.conflicts } },
      });
      return returnStatus(requireStatus(root));
    }
    acceptLandMerge(target, outcome.head, false);
    return returnStatus(requireStatus(root));
  }

  checkFiles(root, target, run.allowedRuleFiles, config);

  if (openDifferences(run).length > 0) {
    return returnStatus(requireStatus(root));
  }
  if (pr.headRefOid !== run.head) {
    return returnStatus(requireStatus(root));
  }
  if (run.ci?.head !== run.head || run.ci.result !== "passed") {
    return returnStatus(requireStatus(root));
  }
  if (landing.hold && !agreed) {
    return returnStatus(requireStatus(root));
  }
  if (landing.reviewed !== run.head) {
    return returnStatus(requireStatus(root));
  }

  if (!run.autoMerge && !agreed) {
    save(root, {
      ...run,
      landing: { ...landing, hold: "approval did not grant auto-merge" },
    });
    return returnStatus(requireStatus(root));
  }

  const artifactLabel = run.mode === "full" ? "spec" : "plan";
  const artifactPath = run.mode === "full" ? run.spec! : run.plan!;
  const artifactBlob = run.mode === "full" ? run.specBlob! : run.planBlob!;
  const approval = findApproval(root, run.branch, artifactPath, artifactBlob, run.mode, run.card);
  // `fixHold` has checked the permission of a fix.
  if (!run.fixes && approval?.autoMerge !== true && !agreed) {
    save(root, {
      ...run,
      landing: {
        ...landing,
        hold: `approval ledger does not grant auto-merge for this ${artifactLabel}`,
      },
    });
    return returnStatus(requireStatus(root));
  }

  if (run.mode === "full") {
    requireCondition(
      specStands(root, run, defaultBranch),
      "The spec changed since it was approved.",
    );
  }
  requireCondition(
    blobAt(root, "HEAD", run.plan!) !== null &&
      parsePlan(git(root, "show", `HEAD:${run.plan}`)).body === approvedPlan(root, run).body,
    "The plan changed since it was approved.",
  );

  const preLandConflicts = runPreLand(root, config, {
    root,
    branch: run.branch,
    head: run.head,
    ours: run.head,
    target,
    base: run.base,
    resolving: false,
  });
  if (preLandConflicts.length > 0) {
    save(root, {
      ...withOwnerConflict(root, run, config, target, preLandConflicts),
      landing: { ...landing, resolving: { target, conflicts: preLandConflicts } },
    });
    return returnStatus(requireStatus(root));
  }

  gh(root, "pr", "merge", String(pr.number), "--merge", "--match-head-commit", run.head);
  const after = findPr(root, run);
  requireCondition(
    after?.state === "MERGED" && after.baseRefName === defaultBranch,
    `GitHub did not report PR ${pr.url} as merged into ${defaultBranch} after merge.`,
  );
  const doneRun: Run = { ...run, done: true };
  save(root, doneRun);
  releaseOwnLandLease(root);
  const sideEffects = runPostMergeSideEffects(root, doneRun, config);
  return { ...requireStatus(root, () => after), ...sideEffects };
}

/** Return the question about merging the held PR at its reviewed commit. */
export function landAsk(root: string): Ask {
  const current = requireStatus(root);
  const { next, pr } = current;
  requireCondition(
    next.step === "held" && pr !== null,
    `The PR isn't held; the next step is "${next.step}".`,
  );
  const count = next.blockers.length;
  requireCondition(
    count === 0,
    `The PR has ${count} open ${count === 1 ? "blocker" : "blockers"}. Fix or waive ${count === 1 ? "it" : "them"} first.`,
  );
  const run = loadActive(root);
  const waived = (run.review?.findings ?? []).filter(
    (finding) => finding.severity === "blocker" && finding.waived,
  );
  // Every reason, because `land` stores only the first that applies.
  const reasons = dedupe([
    run.autoMerge ? "" : "approval did not grant auto-merge",
    conflictHold(run) ?? "",
    waived.length > 0 ? "a blocker was waived" : "",
    fixHold(root, run) ?? "",
    next.reason,
  ]);
  const code = askCode([
    "land",
    repoKey(root),
    pr.number,
    run.head,
    reasons,
    waived.map(({ problem, waived: why }) => [problem, why]),
  ]);
  return {
    code,
    comment: [
      `${pr.url} is ready, but Servo didn't merge it by itself.`,
      "",
      `Reason: ${reasons.join("; ")}`,
      `Reviewed commit: ${run.head.slice(0, 8)}`,
      ...waived.map((finding) => `Waived blocker: ${finding.problem} (${finding.waived})`),
    ].join("\n"),
    question: `Merge PR #${pr.number}, version ${code}?`,
    options: [
      { label: "Merge", detail: "Servo merges it now if every check still passes" },
      { label: "Not now", detail: "The PR stays open and held" },
    ],
  };
}

/** Verify the owner's answer about the held PR's current commit, and land it if they agreed. */
export function landAnswer(
  root: string,
  itemId: string,
  options?: { runner?: OrcaRunner },
): LandResult {
  const { label, item, questionEvent, answerEvent } = ownerAnswer(itemId, landAsk(root), options);
  if (label !== "Merge") {
    restCard(root, item);
    return requireStatus(root);
  }
  const run = loadActive(root);
  const ok = { head: run.head, item, questionEvent, answerEvent };
  save(root, { ...run, landing: { ...run.landing!, ok } });
  // Landing needs CI and no workers, so it doesn't wait for a slot.
  endWaiting(root);
  return land(root);
}
