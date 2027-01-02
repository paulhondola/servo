import { realpathSync } from "node:fs";

import { fetchMain, gh, git, ownMerge, requireCondition } from "../adapters/git.ts";
import { branchPrs, ciRun, viewPr, type PullRequest } from "../adapters/github.ts";
import type { OrcaRunner } from "../adapters/orca.ts";
import { repoKey } from "./approvals.ts";
import { askCode, ownerAnswer, type Ask } from "./ask.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import { acquireLease, listLeases, releaseOwnLease } from "./resources.ts";
import { load } from "./run.ts";
import { workspaceRoots } from "./workspace.ts";

const MAX_FILES = 30;
/** Backticks, and characters that are invisible or start a new line. */
const MISLEADING_NAME = /[`\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;

export interface MergeResult {
  pr: number;
  url: string;
  commit: string;
  merged: boolean;
}

export function isInside(file: string, dir: string): boolean {
  return file === dir || file.startsWith(`${dir.replace(/\/+$/, "")}/`);
}

/** The changed files, all of them or those that match the git pathspecs in `paths`. */
function changedFiles(
  root: string,
  from: string,
  to: string,
  paths: readonly string[] = [],
): string[] {
  const options = ["--name-only", "--no-renames", "--ignore-submodules=none", "-z"];
  return git(root, "diff", ...options, from, to, "--", ...paths)
    .split("\0")
    .filter(Boolean);
}

/** The changed files that the answer about a spec PR never merges. Git matches them, as for a delivery. */
export function ownerOnlyFiles(
  root: string,
  config: ServoConfig,
  from: string,
  to: string,
): string[] {
  const { protectedRules, forbiddenDelivery } = config.paths;
  return changedFiles(root, from, to, [...protectedRules, ...forbiddenDelivery]);
}

/** Read a pull request that Servo may merge into the default branch, or may have merged already. */
export function readPr(root: string, config: ServoConfig, number: number): PullRequest {
  const pr = viewPr(root, number);
  requireCondition(!pr.isCrossRepository, `PR #${number} is from a fork.`);
  requireCondition(
    pr.baseRefName === config.defaultBranch,
    `PR #${number} doesn't target ${config.defaultBranch}.`,
  );
  requireCondition(pr.state !== "CLOSED", `PR #${number} is closed.`);
  return pr;
}

/** Return the default branch's commit and the tree that merging the pull request would give it. */
export function previewMerge(
  root: string,
  { defaultBranch }: ServoConfig,
  pr: PullRequest,
): { main: string; tree: string } {
  requireCondition(!pr.isDraft, `PR #${pr.number} is a draft.`);
  git(root, "fetch", "origin", `refs/pull/${pr.number}/head`);
  const main = git(root, "rev-parse", `origin/${defaultBranch}`).trim();
  const tree = ownMerge(root, main, pr.headRefOid);
  requireCondition(tree !== null, `PR #${pr.number} has a conflict with ${defaultBranch}.`);
  return { main, tree };
}

export function requireGreenCi(root: string, config: ServoConfig, pr: PullRequest): void {
  const ci = ciRun(root, pr.headRefOid, config.ci.workflow);
  requireCondition(
    ci?.status === "completed" && ci.conclusion === "success",
    `CI hasn't passed for commit ${pr.headRefOid.slice(0, 8)} of PR #${pr.number} (${ci ? (ci.conclusion ?? ci.status) : "no run yet"}).`,
  );
}

/** Name the PR that holds the repository's landing lock and what a merge would cost it, or `null`. */
function landingNow(root: string): { own: boolean; expired: boolean; why: string } | null {
  const lease = listLeases(root).exclusive.find(
    ({ kind, sameRepo }) => kind === "land" && sameRepo,
  );
  if (!lease) {
    return null;
  }
  let pr: number | undefined;
  try {
    pr = load(lease.worktreePath)?.pr?.number;
  } catch {
    // The branch still names the holder of a worktree that can't be read.
  }
  const name = pr === undefined ? `Branch ${lease.branch}` : `PR #${pr} (${lease.branch})`;
  return {
    own: lease.worktreePath === realpathSync(root),
    expired: lease.expired,
    why: `${name} is landing, and a merge now would cost it another CI run. Try again once it has landed.`,
  };
}

/** Refuse while a PR is landing, also if it is this worktree's own, whose lock `mergePr` would share. */
function requireNoLanding(root: string): void {
  const landing = landingNow(root);
  const free = !landing || (landing.own ? !load(root)?.landing : landing.expired);
  requireCondition(free, landing?.why ?? "");
}

/** Merge the pull request at the commit that was checked, under the repository's landing lock. */
export function mergePr(root: string, { number, headRefOid }: PullRequest): void {
  let lease: ReturnType<typeof acquireLease>;
  try {
    lease = acquireLease(root, "land");
  } catch (error) {
    throw new Error(landingNow(root)?.why ?? String(error), { cause: error });
  }
  try {
    gh(root, "pr", "merge", String(number), "--merge", "--match-head-commit", headRefOid);
  } finally {
    if (!lease.reused) {
      releaseOwnLease(root, "land");
    }
  }
  const { state } = viewPr(root, number);
  requireCondition(state === "MERGED", `GitHub didn't report PR #${number} as merged.`);
}

/** A delivery's own PR has reviews, holds and blockers that only `servo land` checks. */
function requireNoDelivery(root: string, number: number): void {
  // A run may have started in a worktree that was never registered.
  for (const worktree of workspaceRoots(root)) {
    const run = load(worktree);
    if (run && !run.done) {
      const own = [...(run.pr ? [run.pr] : []), ...branchPrs(root, run.branch)];
      requireCondition(
        !own.some((pr) => pr.number === number),
        `PR #${number} belongs to the delivery of ${run.branch}, so only servo land merges it.`,
      );
    }
  }
}

/**
 * The owner decides about rule files by this text alone, so their list is never cut, and an answer
 * counts only for the rule files that it named.
 */
function buildAsk(
  root: string,
  pr: PullRequest,
  files: readonly string[],
  rules: readonly string[],
): Ask {
  const code = askCode(["merge", repoKey(root), pr.number, pr.headRefOid, rules]);
  const others = files.filter((file) => !rules.includes(file));
  const more = others.length - MAX_FILES;
  const ruleFiles = rules.length === 1 ? "1 rule file" : `${rules.length} rule files`;
  return {
    code,
    comment: [
      `${pr.url} isn't part of a delivery, so Servo's reviewers didn't read it. Its CI has passed.`,
      "",
      `Commit: ${pr.headRefOid.slice(0, 8)}`,
      ...(rules.length > 0
        ? [
            "",
            `It changes ${ruleFiles}. Rule files set what the agents and Servo may do:`,
            ...rules.map((file) => `- \`${file}\``),
          ]
        : []),
      ...(others.length > 0 ? ["", rules.length > 0 ? "Its other files:" : "It changes:"] : []),
      ...others.slice(0, MAX_FILES).map((file) => `- \`${file}\``),
      ...(more > 0 ? [`- and ${more} more`] : []),
    ].join("\n"),
    question: `Merge PR #${pr.number}, version ${code}?`,
    options: [
      { label: "Merge", detail: "Servo merges this commit once no other PR is landing" },
      { label: "Not now", detail: "The PR stays open" },
    ],
  };
}

/** Read a pull request and its question, which is `null` once it is merged. */
function readOtherPr(root: string, number: number): { pr: PullRequest; ask: Ask | null } {
  fetchMain(root, loadBaseConfig(root).defaultBranch);
  const config = loadBaseConfig(root);
  const pr = readPr(root, config, number);
  if (pr.state === "MERGED") {
    return { pr, ask: null };
  }
  requireNoDelivery(root, number);
  const { main, tree } = previewMerge(root, config, pr);
  const files = changedFiles(root, main, tree);
  const misleading = files.find((file) => MISLEADING_NAME.test(file));
  requireCondition(
    misleading === undefined,
    `PR #${number} changes a file whose name can't be shown safely, so only the owner merges it, by hand: ${JSON.stringify(misleading)}.`,
  );
  const { protectedRules, forbiddenDelivery } = config.paths;
  // Without a path, git would name every file.
  const refused =
    forbiddenDelivery.length > 0 ? changedFiles(root, main, tree, forbiddenDelivery) : [];
  requireCondition(
    refused.length === 0,
    `PR #${number} changes files that only the owner merges, by hand: ${refused.join(", ")}.`,
  );
  requireGreenCi(root, config, pr);
  const rules = changedFiles(root, main, tree, protectedRules);
  return { pr, ask: buildAsk(root, pr, files, rules) };
}

/**
 * Return the question about merging a pull request that no delivery owns. The lock comes first, so any
 * other refusal also says that the owner can merge by hand now.
 */
export function mergeAsk(root: string, number: number): Ask {
  requireNoLanding(root);
  const { ask } = readOtherPr(root, number);
  requireCondition(ask, `PR #${number} is already merged.`);
  return ask;
}

/** Verify the owner's answer about the pull request's current commit, and merge it if they agreed. */
export function mergeAnswer(
  root: string,
  number: number,
  itemId: string,
  options?: { runner?: OrcaRunner },
): MergeResult {
  const { pr, ask } = readOtherPr(root, number);
  const merge = ask && ownerAnswer(itemId, ask, options).label === ask.options[0]!.label;
  if (merge) {
    requireNoLanding(root);
    mergePr(root, pr);
  }
  return { pr: number, url: pr.url, commit: pr.headRefOid, merged: merge ?? true };
}
