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
import { findPr, tickTakesOver, type TakeoverResult } from "../adapters/github.ts";
import { runHooks, type HookContext } from "../adapters/hooks.ts";
import { findApproval } from "./approvals.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import { parsePlan } from "./plan.ts";
import {
  approvedPlan,
  checkFiles,
  loadActive,
  mergedMain,
  openBlockers,
  openDifferences,
  pendingTask,
  runCardNumber,
  runTakesOver,
  save,
  status,
  type Landing,
  type Run,
  type Status,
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

function blobAt(root: string, rev: string, filePath: string): string | null {
  try {
    return git(root, "rev-parse", `${rev}:${filePath}`).trim();
  } catch {
    return null;
  }
}

function verifyArtifactsUnchanged(
  root: string,
  run: Run,
  target: string,
  checkPlanUnchanged: boolean,
): void {
  if (run.mode === "full") {
    requireCondition(
      Boolean(run.spec && run.specBlob),
      "Full-mode run is missing its approved spec binding.",
    );
    const afterSpecBlob = blobAt(root, "HEAD", run.spec!);
    requireCondition(
      afterSpecBlob === run.specBlob,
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
  verifyArtifactsUnchanged(root, run, target, options.checkPlanUnchanged);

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
  requireCondition(
    conflicts.length === 0,
    `Pre-land hook reported unresolved conflicts: ${conflicts.join(", ")}.`,
  );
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
): { ok: true; head: string } | { ok: false; conflicts: string[] } {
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
    return { ok: false, conflicts: preConflicts };
  }

  try {
    git(root, "merge", "--no-ff", "--no-edit", target);
  } catch (error) {
    const gitConflicts = dedupe(git(root, "diff", "--name-only", "--diff-filter=U").split(/\r?\n/));
    abortMergeIfActive(root);
    if (gitConflicts.length > 0) {
      return { ok: false, conflicts: dedupe([...gitConflicts, ...preConflicts]) };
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
      return { ok: false, conflicts: postConflicts };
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
    save(root, {
      ...rest,
      base: merged,
      head: newHead,
      review: run.review ? { ...run.review, head: "" } : null,
      ...(resolving ? { resolved: [...(run.resolved ?? []), newHead] } : {}),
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
    save(root, { ...run, update: { target, conflicts: outcome.conflicts } });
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
    const card = runCardNumber(root, run);
    if (card !== null) {
      try {
        board = boardSync(root, card, "done", { unblock: true, config });
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        board = {
          enabled: true,
          ok: false,
          card,
          targetStatus: config.github.board.statuses.done,
          updated: [],
          unblocked: [],
          warnings: [`Board sync warning: ${message}`],
        };
      }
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
    const sideEffects = runPostMergeSideEffects(root, doneRun, config);
    return { ...requireStatus(root, () => pr), ...sideEffects };
  }
  if ((!pr && run.pr) || (pr && (pr.state !== "OPEN" || pr.baseRefName !== defaultBranch))) {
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

  const acceptLandMerge = (mergedTarget: string, mergeHead: string, resolving: boolean): void => {
    const nextLanding: Landing = {
      reviewed: !resolving && landing.reviewed === run.head ? mergeHead : landing.reviewed,
      laps: landing.laps + 1,
      fixed: [],
      ...(resolving
        ? { hold: landing.hold ?? "conflict resolved by an agent" }
        : landing.hold
          ? { hold: landing.hold }
          : {}),
    };
    save(root, {
      ...run,
      base: mergedTarget,
      head: mergeHead,
      landing: nextLanding,
      ...(resolving ? { resolved: [...(run.resolved ?? []), mergeHead] } : {}),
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
    return requireStatus(root);
  }

  const resolved = (run.resolved?.length ?? 0) > 0;
  const waived = hasWaivedBlocker(run);
  const blockers = run.review ? openBlockers(run.review) : [];
  if (!landing.hold && (resolved || waived || blockers.length > 0)) {
    save(root, {
      ...run,
      landing: {
        ...landing,
        hold: resolved
          ? "conflict resolved by an agent"
          : waived
            ? "a blocker was waived"
            : "open review blockers remain",
      },
    });
    return requireStatus(root);
  }

  if (landing.resolving && landing.resolving.target === target) {
    return requireStatus(root);
  }

  if (!isAncestor(root, target, "HEAD")) {
    requireCondition(landing.laps < LAPS, `No landing laps left (${LAPS} used).`);
    const outcome = mergeMain(root, run, target, config, { checkPlanUnchanged: true });
    if (!outcome.ok) {
      save(root, {
        ...run,
        landing: { ...landing, resolving: { target, conflicts: outcome.conflicts } },
      });
      return requireStatus(root);
    }
    acceptLandMerge(target, outcome.head, false);
    return requireStatus(root);
  }

  checkFiles(root, target, run.allowedRuleFiles, config);

  if (openDifferences(run).length > 0) {
    return requireStatus(root);
  }
  if (pr.headRefOid !== run.head) {
    return requireStatus(root);
  }
  if (run.ci?.head !== run.head || run.ci.result !== "passed") {
    return requireStatus(root);
  }
  if (landing.hold) {
    return requireStatus(root);
  }
  if (landing.reviewed !== run.head) {
    return requireStatus(root);
  }

  if (!run.autoMerge) {
    save(root, {
      ...run,
      landing: { ...landing, hold: "approval did not grant auto-merge" },
    });
    return requireStatus(root);
  }

  const artifactLabel = run.mode === "full" ? "spec" : "plan";
  const artifactPath = run.mode === "full" ? run.spec! : run.plan!;
  const artifactBlob = run.mode === "full" ? run.specBlob! : run.planBlob!;
  const approval = findApproval(root, run.branch, artifactPath, artifactBlob, run.mode);
  if (approval?.autoMerge !== true) {
    save(root, {
      ...run,
      landing: {
        ...landing,
        hold: `approval ledger does not grant auto-merge for this ${artifactLabel}`,
      },
    });
    return requireStatus(root);
  }

  if (run.mode === "full") {
    requireCondition(
      blobAt(root, "HEAD", run.spec!) === run.specBlob,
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
      ...run,
      landing: { ...landing, resolving: { target, conflicts: preLandConflicts } },
    });
    return requireStatus(root);
  }

  gh(root, "pr", "merge", String(pr.number), "--merge", "--match-head-commit", run.head);
  const after = findPr(root, run);
  requireCondition(
    after?.state === "MERGED" && after.baseRefName === defaultBranch,
    `GitHub did not report PR ${pr.url} as merged into ${defaultBranch} after merge.`,
  );
  const doneRun: Run = { ...run, done: true };
  save(root, doneRun);
  const sideEffects = runPostMergeSideEffects(root, doneRun, config);
  return { ...requireStatus(root, () => after), ...sideEffects };
}
