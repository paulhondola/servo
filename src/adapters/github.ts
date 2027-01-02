import { unguarded, type WriteGuard } from "../core/claim.ts";
import { loadBaseConfig, loadConfig } from "../core/config.ts";
import {
  checkFiles,
  CONFLICT_HOLD,
  conflictHold,
  hasRead,
  knownBlockers,
  load,
  loadActive,
  openBlockers,
  openDifferences,
  pendingTask,
  runCardNumber,
  runCards,
  save,
  status,
  type Finding,
  type Landing,
  type MergedPr,
  type Run,
} from "../core/run.ts";
import { scrubPublicText } from "../core/scrub.ts";
import { phaseWorkspace, workspaceRoots } from "../core/workspace.ts";
import { addSubIssue, boardSync, resolveParentComponentNumber, resolveRepoSlug } from "./board.ts";
import { gh, ghWithInput, git, head, isAncestor, isClean, requireCondition } from "./git.ts";
import { runHooks } from "./hooks.ts";

const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,baseRefName,headRefOid,mergeable";
const RUN_LIST_FIELDS = "databaseId,headSha,status,conclusion,attempt,url";
const POLL_MS = 10_000;
const MISSING_WAITS = 6;
const PENDING_WAITS = 120;
const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const PR_NOT_FOUND_PATTERN = /not found|could not resolve|no pull requests/i;
const PR_URL_PATTERN = /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/pull\/(\d+)(?:[/?#]|$)/i;
const ISSUE_URL_NUMBER_PATTERN = /\/issues\/(\d+)\b/;
const FENCE_LINE_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const CHECKLIST_LINE_PATTERN = /^[ \t]*[-*+][ \t]+\[[ xX]\][ \t]+(.+)$/;
const UNCHECKED_LINE_PATTERN = /^([ \t]*[-*+][ \t]+\[) (\][ \t]+)(.+)$/;
const TAKES_OVER_SHORT_PATTERN = /^#(\d+)\s*(?:[:—–-]\s*(.+))$/;
const TAKES_OVER_URL_PATTERN =
  /^https:\/\/github\.com\/([^/\s]+)\/([^/\s]+)\/issues\/(\d+)\s*(?:[:—–-]\s*(.+))$/;

export interface PullRequest {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
  headRefOid: string;
  mergeable: string;
}

export interface WorkflowJob {
  name: string;
  status: string;
  conclusion: string | null;
}

export interface WorkflowRun {
  databaseId: number;
  headSha: string;
  status: string;
  conclusion: string | null;
  attempt: number;
  url?: string;
  jobs?: WorkflowJob[];
}

export interface CiOutcome {
  result: "passed" | "failed" | "missing" | "conflicted" | "pending" | "failing" | "review";
  runId: number;
  attempt: number;
  job?: string;
  blockers?: Finding[];
  since?: string;
  prRef?: string;
  runUrl?: string;
  fastRunUrl?: string;
  fastStatus?: string;
  /** Quick jobs are still running, so an early review can start before the whole workflow finishes. */
  earlyReview?: true;
}

export type IssueKind = "later" | "bug" | "enhancement";

export interface IssueCreateOptions {
  kind: IssueKind;
  title?: string;
  body?: string;
  items?: readonly string[];
  slug?: string;
  component?: number;
  dryRun?: boolean;
}

export interface IssueCreateResult {
  kind: IssueKind;
  title: string;
  label: string;
  created: boolean;
  updated: boolean;
  duplicate: boolean;
  dryRun: boolean;
  number: number | null;
  url: string | null;
  addedItems: string[];
  componentLinked?: boolean;
  warnings: string[];
}

export interface TakeoverResult {
  updated: { number: number; url: string; ticked: string[] }[];
  warnings: string[];
}

export interface ReadyResult {
  pr: PullRequest;
  landing: Landing;
  warnings: string[];
}

function defaultWait(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function asRecord(value: unknown, message: string): Record<string, unknown> {
  requireCondition(typeof value === "object" && value !== null && !Array.isArray(value), message);
  return value as Record<string, unknown>;
}

function parseJson(raw: string, message: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    throw new Error(message);
  }
}

function parsePullRequest(value: unknown): PullRequest {
  const record = asRecord(value, "GitHub returned an invalid pull request record.");
  requireCondition(
    typeof record.number === "number" && Number.isInteger(record.number) && record.number > 0,
    "GitHub returned a pull request with an invalid number.",
  );
  requireCondition(
    typeof record.url === "string" && record.url.trim().length > 0,
    "GitHub returned a pull request with an invalid URL.",
  );
  requireCondition(
    record.state === "OPEN" || record.state === "CLOSED" || record.state === "MERGED",
    "GitHub returned a pull request with an invalid state.",
  );
  requireCondition(
    typeof record.isDraft === "boolean",
    "GitHub returned a pull request with an invalid isDraft field.",
  );
  requireCondition(
    typeof record.isCrossRepository === "boolean",
    "GitHub returned a pull request with an invalid isCrossRepository field.",
  );
  requireCondition(
    typeof record.baseRefName === "string" && record.baseRefName.trim().length > 0,
    "GitHub returned a pull request with an invalid baseRefName.",
  );
  requireCondition(
    typeof record.headRefOid === "string" && record.headRefOid.trim().length > 0,
    "GitHub returned a pull request with an invalid headRefOid.",
  );
  const mergeable = typeof record.mergeable === "string" ? record.mergeable : "UNKNOWN";
  return {
    number: record.number,
    url: record.url,
    state: record.state,
    isDraft: record.isDraft,
    isCrossRepository: record.isCrossRepository,
    baseRefName: record.baseRefName,
    headRefOid: record.headRefOid,
    mergeable,
  };
}

function parseWorkflowJob(value: unknown): WorkflowJob {
  const record = asRecord(value, "GitHub returned an invalid workflow job record.");
  requireCondition(
    typeof record.name === "string" && record.name.trim().length > 0,
    "GitHub returned a workflow job with an invalid name.",
  );
  requireCondition(
    typeof record.status === "string" && record.status.trim().length > 0,
    "GitHub returned a workflow job with an invalid status.",
  );
  requireCondition(
    record.conclusion === undefined ||
      record.conclusion === null ||
      typeof record.conclusion === "string",
    "GitHub returned a workflow job with an invalid conclusion.",
  );
  return {
    name: record.name,
    status: record.status,
    conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
  };
}

function parseWorkflowRun(value: unknown): WorkflowRun {
  const record = asRecord(value, "GitHub returned an invalid workflow run record.");
  requireCondition(
    typeof record.databaseId === "number" &&
      Number.isInteger(record.databaseId) &&
      record.databaseId > 0,
    "GitHub returned a workflow run with an invalid databaseId.",
  );
  requireCondition(
    record.headSha === undefined || typeof record.headSha === "string",
    "GitHub returned a workflow run with an invalid headSha.",
  );
  requireCondition(
    typeof record.status === "string" && record.status.trim().length > 0,
    "GitHub returned a workflow run with an invalid status.",
  );
  requireCondition(
    record.conclusion === undefined ||
      record.conclusion === null ||
      typeof record.conclusion === "string",
    "GitHub returned a workflow run with an invalid conclusion.",
  );
  const attempt = record.attempt === undefined ? 1 : record.attempt;
  requireCondition(
    typeof attempt === "number" && Number.isInteger(attempt) && attempt > 0,
    "GitHub returned a workflow run with an invalid attempt.",
  );
  requireCondition(
    record.url === undefined || record.url === null || typeof record.url === "string",
    "GitHub returned a workflow run with an invalid url.",
  );
  const url =
    typeof record.url === "string" && record.url.trim().length > 0 ? record.url.trim() : undefined;
  let jobs: WorkflowJob[] | undefined;
  if (record.jobs !== undefined) {
    requireCondition(Array.isArray(record.jobs), "GitHub returned invalid workflow jobs.");
    jobs = record.jobs.map(parseWorkflowJob);
  }
  return {
    databaseId: record.databaseId,
    headSha: typeof record.headSha === "string" ? record.headSha : "",
    status: record.status,
    conclusion: typeof record.conclusion === "string" ? record.conclusion : null,
    attempt,
    ...(url !== undefined ? { url } : {}),
    ...(jobs !== undefined ? { jobs } : {}),
  };
}

function prRefFromUrl(url: string): string | undefined {
  const match = PR_URL_PATTERN.exec(url.trim());
  if (!match?.[1] || !match[2] || !match[3]) {
    return undefined;
  }
  return `${match[1]}/${match[2]}#${match[3]}`;
}

function isPassingWorkflowRun(run: WorkflowRun): boolean {
  return (
    run.status === "completed" && run.conclusion !== null && PASSING_CONCLUSIONS.has(run.conclusion)
  );
}

function isFailedWorkflowRun(run: WorkflowRun): boolean {
  return (
    run.status === "completed" &&
    (run.conclusion === null || !PASSING_CONCLUSIONS.has(run.conclusion))
  );
}

function isFailedJob(job: WorkflowJob): boolean {
  return (
    job.status === "completed" &&
    job.conclusion !== null &&
    !PASSING_CONCLUSIONS.has(job.conclusion)
  );
}

function isPassingJob(job: WorkflowJob): boolean {
  return (
    job.status === "completed" && job.conclusion !== null && PASSING_CONCLUSIONS.has(job.conclusion)
  );
}

function workflowJobs(root: string, runId: number): WorkflowJob[] {
  const raw = gh(root, "run", "view", String(runId), "--json", "jobs");
  const parsed = asRecord(
    parseJson(raw || "{}", "GitHub returned invalid JSON for workflow jobs."),
    "GitHub returned an invalid workflow view payload.",
  );
  if (parsed.jobs === undefined) {
    return [];
  }
  requireCondition(Array.isArray(parsed.jobs), "GitHub returned an invalid workflow jobs array.");
  return parsed.jobs.map(parseWorkflowJob);
}

/** What the reviewers of `revision` read last, or `null` if no review is due. While landing, only an unread change that holds the PR needs one. */
function dueReview(run: Run, revision: string): { since?: string } | null {
  const { landing } = run;
  if (landing && !landing.hold) {
    return null;
  }
  const since = landing ? landing.reviewed : run.review?.head;
  return since === revision ? null : since ? { since } : {};
}

function checkEarly(
  run: Run,
  revision: string,
  current: WorkflowRun,
  jobs: WorkflowJob[],
  slowJobs: readonly string[],
  earlyReviewOnShortJobs: boolean,
  whole: boolean,
): CiOutcome | null {
  const failed = jobs.find(isFailedJob);
  if (failed && !whole) {
    const blockers = knownBlockers(run);
    return {
      result: "failing",
      runId: current.databaseId,
      attempt: current.attempt,
      job: failed.name,
      ...(blockers.length > 0 ? { blockers } : {}),
    };
  }
  const due = dueReview(run, revision);
  if (!whole && earlyReviewOnShortJobs && due && jobs.length > 0) {
    const slowSet = new Set(slowJobs);
    const shortJobs = jobs.filter((job) => !slowSet.has(job.name));
    if (shortJobs.length > 0 && shortJobs.every(isPassingJob)) {
      return {
        result: "review",
        runId: current.databaseId,
        attempt: current.attempt,
        ...due,
      };
    }
  }
  return null;
}

function collectOpenBranches(root: string, currentBranch: string, defaultBranch: string): string[] {
  const target = `origin/${defaultBranch}`;
  const raw = git(
    root,
    "for-each-ref",
    "--format=%(refname:short)",
    `--no-merged=${target}`,
    "refs/heads",
    "refs/remotes/origin",
  );
  const excluded = new Set([currentBranch, defaultBranch, target, "origin", "origin/HEAD"]);
  const names = new Set<string>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || excluded.has(trimmed)) {
      continue;
    }
    const normalized = trimmed.startsWith("origin/") ? trimmed.slice("origin/".length) : trimmed;
    if (excluded.has(normalized)) {
      continue;
    }
    names.add(normalized);
  }
  return [...names].sort();
}

function formatHookFailure(
  label: string,
  conflicts: string[],
  failures: { reason: string }[],
): string {
  const details = [
    ...conflicts.map((item) => `conflict: ${item}`),
    ...failures.map((item) => item.reason),
  ]
    .join("; ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\.+$/, "");
  return `${label} failed: ${details}.`;
}

function assertPlanBoundAndReviewed(run: Run): void {
  requireCondition(Boolean(run.plan && run.planBlob), "No plan has been bound to this run yet.");
  requireCondition(
    !(run.reviewPlan && !run.planReviewed),
    "The bound plan is waiting for human review; run start --accept after reviewing it.",
  );
}

function assertPrMatchesRun(
  root: string,
  run: Run,
  pr: PullRequest | null,
  defaultBranch: string,
): asserts pr is PullRequest {
  requireCondition(pr !== null, "No open pull request matches this delivery.");
  requireCondition(pr.state === "OPEN", `PR ${pr.url} is ${pr.state.toLowerCase()}, not open.`);
  requireCondition(
    !pr.isCrossRepository,
    `PR ${pr.url} is from a fork and cannot be used for delivery.`,
  );
  requireCondition(
    pr.baseRefName === defaultBranch,
    `PR ${pr.url} doesn't target ${defaultBranch}.`,
  );
  requireCondition(
    !run.pr || pr.number === run.pr.number,
    `PR ${pr.url} does not match the delivery's bound PR #${run.pr?.number}.`,
  );
  requireCondition(
    run.pr !== undefined || isAncestor(root, run.start, pr.headRefOid),
    `The open PR does not contain this delivery's starting commit: ${pr.url}.`,
  );
  requireCondition(
    pr.headRefOid === run.head,
    `PR ${pr.url} head does not match the delivery commit ${run.head}.`,
  );
}

function withoutReadyPending(run: Run): Run {
  const next: Run = { ...run };
  delete next.readyPending;
  return next;
}

/** List all GitHub pull requests whose head branch matches `branchName`. */
export function branchPrs(root: string, branchName: string): PullRequest[] {
  const raw = gh(root, "pr", "list", "--head", branchName, "--state", "all", "--json", PR_FIELDS);
  const parsed = parseJson(raw || "[]", "GitHub returned invalid JSON for pull request list.");
  requireCondition(Array.isArray(parsed), "GitHub returned an invalid pull request list.");
  return parsed.map(parsePullRequest);
}

/** Read pull request `number`, or throw GitHub's refusal. */
export function viewPr(root: string, number: number): PullRequest {
  return parsePullRequest(
    parseJson(
      gh(root, "pr", "view", String(number), "--json", PR_FIELDS),
      "GitHub returned invalid JSON for pull request details.",
    ),
  );
}

/** Find the delivery's bound PR (or its unique open non-fork PR on `run.branch`). */
export function findPr(root: string, run: Run): PullRequest | null {
  if (run.pr) {
    let pr: PullRequest;
    try {
      pr = viewPr(root, run.pr.number);
    } catch (error) {
      if (error instanceof Error && PR_NOT_FOUND_PATTERN.test(error.message)) {
        return null;
      }
      throw error;
    }
    requireCondition(
      pr.url === run.pr.url,
      `Pull request #${run.pr.number} resolved to ${pr.url}, not ${run.pr.url}.`,
    );
    return pr;
  }

  const open = branchPrs(root, run.branch).filter(
    (pr) => pr.state === "OPEN" && !pr.isCrossRepository,
  );
  if (open.length === 0) {
    return null;
  }
  requireCondition(
    open.length === 1,
    `Multiple open pull requests exist for branch ${run.branch}.`,
  );
  return open[0]!;
}

/** List the newest pull requests that were merged into `defaultBranch`. */
export function mergedPrs(root: string, defaultBranch: string): MergedPr[] {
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
    "number,headRefName,mergedAt,mergeCommit",
  );
  const invalid = "GitHub returned an invalid merged pull request list.";
  const parsed = parseJson(raw || "[]", invalid);
  requireCondition(Array.isArray(parsed), invalid);
  return parsed.map((entry) => {
    const { number, headRefName, mergedAt, mergeCommit } = asRecord(entry, invalid);
    const commit = asRecord(mergeCommit, invalid).oid;
    requireCondition(
      typeof number === "number" &&
        typeof headRefName === "string" &&
        typeof mergedAt === "string" &&
        typeof commit === "string" &&
        /^[0-9a-f]{40,64}$/.test(commit),
      invalid,
    );
    return { number, branch: headRefName, mergedAt, commit };
  });
}

/** Return the newest GitHub Actions run for `workflow` on `revision`, or `null` if none exists. */
export function ciRun(root: string, revision: string, workflow: string): WorkflowRun | null {
  const raw = gh(
    root,
    "run",
    "list",
    "--workflow",
    workflow,
    "--commit",
    revision,
    "--json",
    RUN_LIST_FIELDS,
    "--limit",
    "20",
  );
  const parsed = parseJson(raw || "[]", "GitHub returned invalid JSON for workflow runs.");
  requireCondition(Array.isArray(parsed), "GitHub returned an invalid workflow run list.");
  const runs = parsed.map(parseWorkflowRun).filter((entry) => entry.headSha === revision);
  if (runs.length === 0) {
    return null;
  }
  runs.sort((a, b) => b.databaseId - a.databaseId || b.attempt - a.attempt);
  return runs[0]!;
}

/** Poll the configured CI workflow (or inspect a single zero-wait snapshot when `once` is true) for the current delivery commit. */
export async function ci(
  root: string,
  options?: {
    wait?: (ms: number) => Promise<unknown>;
    write?: WriteGuard;
    bind?: WriteGuard;
    whole?: boolean;
    once?: boolean;
  },
): Promise<CiOutcome> {
  requireCondition(!(options?.once && options?.whole), "Cannot combine --once and --wait.");

  const run = loadActive(root);
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  assertPlanBoundAndReviewed(run);
  requireCondition(pendingTask(root, run) === null, "Finish all plan tasks before checking CI.");
  requireCondition(head(root) === run.head, "HEAD has commits this run hasn't accepted.");

  const pr = findPr(root, run);
  assertPrMatchesRun(root, run, pr, config.defaultBranch);

  const writeGuard = options?.write ?? unguarded;
  const bindGuard = options?.bind ?? writeGuard;
  const wait = options?.wait ?? defaultWait;
  const whole = options?.whole ?? false;
  const revision = run.head;

  if (!run.pr) {
    bindGuard(() => {
      const latest = loadActive(root);
      requireCondition(latest.head === revision, "The delivery HEAD changed while binding the PR.");
      if (!latest.pr) {
        save(root, { ...latest, pr: { url: pr.url, number: pr.number } });
      }
    });
  }

  // A rerun whose quick jobs passed replaces the failed attempt, so the run waits for CI again.
  const dropRerunFailure = (current: WorkflowRun): void => {
    const { ci: failed } = loadActive(root);
    if (
      failed?.head !== revision ||
      failed.result !== "failed" ||
      (failed.runId === current.databaseId && failed.attempt >= current.attempt)
    ) {
      return;
    }
    writeGuard(() => {
      const latest = loadActive(root);
      requireCondition(latest.head === revision, "The delivery HEAD changed while checking CI.");
      save(root, { ...latest, ci: null });
    });
  };

  // A failed job settles the result, so the fix can start beside the other jobs, but not before a review that is due.
  const recordFailure = ({ runId, attempt }: CiOutcome): void => {
    const current = loadActive(root);
    if (
      dueReview(current, revision) ||
      (current.ci?.head === revision && current.ci.result === "passed")
    ) {
      return;
    }
    writeGuard(() => {
      const latest = loadActive(root);
      requireCondition(latest.head === revision, "The delivery HEAD changed while checking CI.");
      save(root, { ...latest, ci: { head: revision, result: "failed", runId, attempt } });
    });
  };

  /** The blockers whose fix doesn't wait for CI, as `next.step` says. */
  const fixableNow = (): { blockers?: Finding[] } => {
    const next = status(root, () => pr)?.next;
    return next?.step === "fix-review" ? { blockers: next.blockers } : {};
  };

  if (options?.once) {
    const prRef = prRefFromUrl(pr.url);
    if (pr.mergeable === "CONFLICTING") {
      return {
        result: "conflicted",
        runId: 0,
        attempt: 0,
        ...(prRef !== undefined ? { prRef } : {}),
      };
    }

    const primary = ciRun(root, revision, config.ci.workflow);
    // `next.step` goes by the recorded pass, so a run that isn't finished doesn't take it back.
    if (
      primary?.status !== "completed" &&
      run.ci?.head === revision &&
      run.ci.result === "passed"
    ) {
      return {
        result: "passed",
        runId: run.ci.runId,
        attempt: run.ci.attempt,
        ...(prRef !== undefined ? { prRef } : {}),
      };
    }

    const fastWorkflow = config.ci.fastWorkflow.trim();
    const fastRun =
      primary?.status === "completed" || fastWorkflow.length === 0
        ? null
        : ciRun(root, revision, fastWorkflow);
    const meta = {
      ...(prRef !== undefined ? { prRef } : {}),
      ...(primary?.url !== undefined ? { runUrl: primary.url } : {}),
      ...(fastRun?.url !== undefined ? { fastRunUrl: fastRun.url } : {}),
      ...(fastRun !== null ? { fastStatus: fastRun.status } : {}),
    };

    if (primary?.status === "completed") {
      const result: "passed" | "failed" = primary.conclusion === "success" ? "passed" : "failed";
      const saved = writeGuard(() => {
        const latest = loadActive(root);
        requireCondition(
          latest.head === revision,
          "The delivery HEAD changed while waiting for CI.",
        );
        return save(root, {
          ...latest,
          pr: latest.pr ?? { url: pr.url, number: pr.number },
          ci: { head: revision, result, runId: primary.databaseId, attempt: primary.attempt },
        });
      });
      const blockers = result === "failed" ? knownBlockers(saved) : [];
      return {
        result,
        runId: primary.databaseId,
        attempt: primary.attempt,
        ...meta,
        ...(blockers.length > 0 ? { blockers } : {}),
      };
    }

    if (fastRun !== null && isFailedWorkflowRun(fastRun)) {
      const blockers = knownBlockers(run);
      const failing: CiOutcome = {
        result: "failing",
        runId: fastRun.databaseId,
        attempt: fastRun.attempt,
        job: fastWorkflow,
        ...meta,
        ...(blockers.length > 0 ? { blockers } : {}),
      };
      recordFailure(failing);
      return failing;
    }

    const due = dueReview(run, revision);
    if (fastRun !== null && isPassingWorkflowRun(fastRun) && due) {
      if (primary) {
        dropRerunFailure(primary);
      }
      return {
        result: "review",
        runId: primary?.databaseId ?? fastRun.databaseId,
        attempt: primary?.attempt ?? fastRun.attempt,
        ...meta,
        ...due,
      };
    }

    if (!primary && !fastRun) {
      return {
        result: "missing",
        runId: 0,
        attempt: 0,
        ...(prRef !== undefined ? { prRef } : {}),
      };
    }

    let earlyReview = false;
    if (primary) {
      const jobs = primary.jobs ?? workflowJobs(root, primary.databaseId);
      const latest = loadActive(root);
      requireCondition(latest.head === revision, "The delivery HEAD changed while checking CI.");
      const early = checkEarly(
        latest,
        revision,
        primary,
        jobs,
        config.ci.slowJobs,
        fastWorkflow.length === 0 && config.ci.earlyReviewOnShortJobs,
        false,
      );
      if (early) {
        if (early.result === "review") {
          dropRerunFailure(primary);
        } else {
          recordFailure(early);
        }
        return { ...early, ...meta };
      }
      earlyReview =
        fastWorkflow.length === 0 &&
        config.ci.earlyReviewOnShortJobs &&
        config.ci.slowJobs.length > 0 &&
        dueReview(latest, revision) !== null;
    }

    return {
      result: "pending",
      runId: primary?.databaseId ?? 0,
      attempt: primary?.attempt ?? 0,
      ...meta,
      ...(earlyReview ? { earlyReview } : {}),
      ...fixableNow(),
    };
  }

  let missingWaits = 0;
  let pendingWaits = 0;
  while (true) {
    const current = ciRun(root, revision, config.ci.workflow);
    if (!current) {
      if (missingWaits >= MISSING_WAITS) {
        const latestPr = findPr(root, { ...run, pr: { url: pr.url, number: pr.number } });
        if (latestPr?.mergeable === "CONFLICTING") {
          return { result: "conflicted", runId: 0, attempt: 0 };
        }
        return { result: "missing", runId: 0, attempt: 0 };
      }
      await wait(POLL_MS);
      missingWaits += 1;
      continue;
    }

    if (current.status === "completed") {
      const result: "passed" | "failed" = current.conclusion === "success" ? "passed" : "failed";
      const saved = writeGuard(() => {
        const latest = loadActive(root);
        requireCondition(
          latest.head === revision,
          "The delivery HEAD changed while waiting for CI.",
        );
        return save(root, {
          ...latest,
          pr: latest.pr ?? { url: pr.url, number: pr.number },
          ci: { head: revision, result, runId: current.databaseId, attempt: current.attempt },
        });
      });
      const blockers = result === "failed" ? knownBlockers(saved) : [];
      return {
        result,
        runId: current.databaseId,
        attempt: current.attempt,
        ...(blockers.length > 0 ? { blockers } : {}),
      };
    }

    const jobs = current.jobs ?? workflowJobs(root, current.databaseId);
    const latest = loadActive(root);
    requireCondition(latest.head === revision, "The delivery HEAD changed while waiting for CI.");
    const early = checkEarly(
      latest,
      revision,
      current,
      jobs,
      config.ci.slowJobs,
      config.ci.earlyReviewOnShortJobs,
      whole,
    );
    if (early) {
      if (early.result === "review") {
        dropRerunFailure(current);
      } else {
        recordFailure(early);
      }
      return early;
    }

    const fixable = whole ? {} : fixableNow();
    if (fixable.blockers || pendingWaits >= PENDING_WAITS) {
      return {
        result: "pending",
        runId: current.databaseId,
        attempt: current.attempt,
        ...fixable,
      };
    }
    await wait(POLL_MS);
    pendingWaits += 1;
  }
}

/** Run `preReady` hooks, enforce CI/review/difference gates, mark the PR ready, guard against head races, and initialize `run.landing`. */
export async function ready(
  root: string,
  options?: { wait?: (ms: number) => Promise<unknown>; write?: WriteGuard },
): Promise<ReadyResult> {
  const run = loadActive(root);
  const config = loadBaseConfig(root, run.base, run.allowedRuleFiles);
  assertPlanBoundAndReviewed(run);
  requireCondition(
    pendingTask(root, run) === null,
    "Finish all plan tasks before marking the PR ready.",
  );
  requireCondition(isClean(root), "The checkout has uncommitted changes.");
  requireCondition(head(root) === run.head, "HEAD has commits this run hasn't accepted.");
  requireCondition(!run.landing, "The PR is already in landing.");
  checkFiles(root, run.base, run.allowedRuleFiles, config);

  const pr = findPr(root, run);
  assertPrMatchesRun(root, run, pr, config.defaultBranch);

  requireCondition(
    openDifferences(run).length === 0,
    "Resolve all open spec differences and known gaps before marking the PR ready.",
  );
  requireCondition(
    run.ci?.head === run.head && run.ci.result === "passed",
    "CI must pass for the current commit before marking the PR ready.",
  );
  requireCondition(
    run.review?.head === run.head,
    "Record a review for the current commit before marking the PR ready.",
  );
  requireCondition(
    openBlockers(run.review).length === 0,
    "Resolve or waive all open review blockers before marking the PR ready.",
  );

  const warnings: string[] = [];
  if (config.hooks.preReady.length > 0) {
    const openBranches = collectOpenBranches(root, run.branch, config.defaultBranch);
    const hookResult = runHooks(root, config.hooks.preReady, {
      root,
      branch: run.branch,
      head: run.head,
      target: `origin/${config.defaultBranch}`,
      base: run.base,
      openBranches,
    });
    if (hookResult.failures.length > 0 || hookResult.conflicts.length > 0) {
      throw new Error(
        formatHookFailure("Pre-ready hook", hookResult.conflicts, hookResult.failures),
      );
    }
    warnings.push(...hookResult.warnings);
  }

  const writeGuard = options?.write ?? unguarded;
  const wait = options?.wait ?? defaultWait;
  const revision = run.head;
  const boundRef = { url: pr.url, number: pr.number };
  let readied = Boolean(run.readyPending);

  if (pr.isDraft) {
    writeGuard(() => {
      const latest = loadActive(root);
      requireCondition(
        latest.head === revision,
        "The delivery HEAD changed before marking the PR ready.",
      );
      save(root, { ...latest, pr: latest.pr ?? boundRef, readyPending: true });
    });
    gh(root, "pr", "ready", String(pr.number));
    readied = true;
  }

  let after = findPr(root, { ...run, pr: boundRef });
  if (!after) {
    await wait(1_000);
    after = findPr(root, { ...run, pr: boundRef });
  }
  requireCondition(after !== null, `Could not re-read PR #${pr.number} after marking it ready.`);

  if (after.headRefOid !== revision) {
    let undone = false;
    if (readied && after.state === "OPEN") {
      try {
        gh(root, "pr", "ready", String(pr.number), "--undo");
        undone = true;
      } catch {
        throw new Error("The PR head changed while marking it ready, and undoing ready failed.");
      }
    }
    writeGuard(() => {
      save(root, withoutReadyPending(loadActive(root)));
    });
    throw new Error(
      undone
        ? "The PR head changed while marking it ready, so ready was undone."
        : "The PR head changed while marking it ready.",
    );
  }

  requireCondition(
    after.state === "OPEN",
    `PR ${after.url} is ${after.state.toLowerCase()}, not open.`,
  );
  requireCondition(
    after.baseRefName === config.defaultBranch,
    `PR ${after.url} doesn't target ${config.defaultBranch}.`,
  );
  requireCondition(
    !after.isDraft,
    `GitHub still reports PR ${after.url} as a draft after marking it ready.`,
  );

  const landing = writeGuard(() => {
    const latest = loadActive(root);
    requireCondition(
      latest.head === revision,
      "The delivery HEAD changed while finalizing ready state.",
    );
    // A full review at this commit has read the resolved conflicts. Otherwise the hold reviewers
    // read everything since the first of them.
    const roles = config.reviewers.holdRoles;
    const covered = new Set(latest.review?.coverage.filter(hasRead).map((entry) => entry.role));
    const checked =
      Boolean(latest.resolved?.length) &&
      roles.length > 0 &&
      roles.every((role) => covered.has(role));
    const conflict = conflictHold({
      ...latest,
      landing: { reviewed: revision, laps: 0, fixed: [], ...(checked ? { checked } : {}) },
    });
    const waived =
      latest.review?.findings.some(
        (finding) => finding.severity === "blocker" && Boolean(finding.waived),
      ) ?? false;
    const hold = conflict ?? (waived ? "a blocker was waived" : undefined);
    const nextLanding: Landing = {
      reviewed:
        conflict === CONFLICT_HOLD && roles.length > 0
          ? git(root, "rev-parse", `${latest.resolved![0]}^1`)
          : revision,
      laps: 0,
      fixed: [],
      ...(checked ? { checked } : {}),
      ...(hold ? { hold } : {}),
    };
    save(root, {
      ...withoutReadyPending(latest),
      pr: { url: after.url, number: after.number },
      landing: nextLanding,
    });
    return nextLanding;
  });

  if (config.github.board.enabled) {
    const latest = load(root) ?? run;
    for (const card of runCards(root, latest)) {
      try {
        const sync = boardSync(root, card, "inReview", { config });
        warnings.push(...sync.warnings);
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        warnings.push(`Board sync warning: ${message}`);
      }
    }
  }

  return { pr: after, landing, warnings };
}

interface ListedIssue {
  number: number;
  title: string;
  url: string;
  body?: string;
}

interface ViewedIssue {
  number: number;
  state: string;
  body: string;
  url: string;
}

interface FenceState {
  marker: "`" | "~";
  length: number;
}

function stepFence(
  line: string,
  current: FenceState | null,
): { next: FenceState | null; skip: boolean } {
  const match = FENCE_LINE_PATTERN.exec(line);
  if (match) {
    const fence = match[1] ?? "";
    const rest = match[2] ?? "";
    const marker = fence[0] as "`" | "~";
    if (current !== null) {
      if (marker === current.marker && fence.length >= current.length && /^[ \t]*$/.test(rest)) {
        return { next: null, skip: true };
      }
      return { next: current, skip: true };
    }
    if (!(marker === "`" && rest.includes("`"))) {
      return { next: { marker, length: fence.length }, skip: true };
    }
  }
  return { next: current, skip: current !== null };
}

function normalizeInlineText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function extractChecklistSet(body: string): Set<string> {
  const seen = new Set<string>();
  let fence: FenceState | null = null;
  for (const line of body.split(/\r?\n/)) {
    const state = stepFence(line, fence);
    fence = state.next;
    if (state.skip) {
      continue;
    }
    const match = CHECKLIST_LINE_PATTERN.exec(line);
    if (match?.[1]) {
      seen.add(normalizeInlineText(match[1]));
    }
  }
  return seen;
}

function parseIssueList(raw: string): ListedIssue[] {
  const parsed = parseJson(raw || "[]", "GitHub returned invalid JSON for issue list.");
  requireCondition(Array.isArray(parsed), "GitHub returned an invalid issue list.");
  return parsed.map((entry) => {
    const record = asRecord(entry, "GitHub returned an invalid issue record.");
    requireCondition(
      typeof record.number === "number" && Number.isInteger(record.number) && record.number > 0,
      "GitHub returned an issue with an invalid number.",
    );
    requireCondition(
      typeof record.title === "string",
      "GitHub returned an issue with an invalid title.",
    );
    requireCondition(
      typeof record.url === "string",
      "GitHub returned an issue with an invalid url.",
    );
    return {
      number: record.number,
      title: record.title,
      url: record.url,
      ...(typeof record.body === "string" ? { body: record.body } : {}),
    };
  });
}

function parseCreatedIssue(output: string): { number: number | null; url: string | null } {
  const lines = output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const url = lines.find((line) => ISSUE_URL_NUMBER_PATTERN.test(line)) ?? lines[0] ?? null;
  const match = url ? ISSUE_URL_NUMBER_PATTERN.exec(url) : null;
  const num = match?.[1] ? Number.parseInt(match[1], 10) : null;
  return { number: num !== null && Number.isInteger(num) && num >= 1 ? num : null, url };
}

function dedupeItems(items: readonly string[], existing?: ReadonlySet<string>): string[] {
  const seen = new Set(existing);
  const result: string[] = [];
  for (const item of items) {
    const key = normalizeInlineText(item);
    if (key.length === 0 || seen.has(key)) {
      continue;
    }
    seen.add(key);
    result.push(item);
  }
  return result;
}

/**
 * Create (or deduplicate/append for `later`) a GitHub issue after fail-closed public-repo
 * scrubbing and repo-root path relativization.
 */
export function issueCreate(root: string, options: IssueCreateOptions): IssueCreateResult {
  const { kind } = options;
  requireCondition(
    kind === "later" || kind === "bug" || kind === "enhancement",
    `Invalid issue kind "${String(kind)}"; expected "later", "bug", or "enhancement".`,
  );
  if (options.component !== undefined) {
    requireCondition(
      Number.isInteger(options.component) && options.component >= 1,
      `Component issue number must be a positive integer, got ${String(options.component)}.`,
    );
  }

  const current = load(root);
  const activeRun = current && !current.done ? current : null;
  const config = activeRun
    ? loadBaseConfig(root, activeRun.base, activeRun.allowedRuleFiles)
    : loadConfig(root);

  const label =
    kind === "later"
      ? config.github.laterLabel
      : kind === "bug"
        ? config.github.bugLabel
        : config.github.upgradeLabel;

  let rawTitle: string;
  if (kind === "later") {
    const explicit = options.title?.trim();
    if (explicit) {
      rawTitle = explicit;
    } else {
      const slug = options.slug?.trim() || phaseWorkspace(root)?.phase || "";
      requireCondition(
        slug.length > 0,
        "Specify --slug or run inside a registered phase workspace for a later issue.",
      );
      rawTitle = `${slug}: later`;
    }
  } else {
    rawTitle = options.title?.trim() ?? "";
    requireCondition(rawTitle.length > 0, "Specify --title for bug and enhancement issues.");
  }

  const rawBody = options.body ?? "";
  const rawItems = (options.items ?? []).map((item) => item.trim()).filter(Boolean);
  const dryRun = Boolean(options.dryRun);

  // Scrub title, body, and every checklist item before invoking gh.
  const scrubOptions = {
    root,
    publicRepo: config.github.publicRepo,
    extraRoots: workspaceRoots(root),
  };
  const title = scrubPublicText(rawTitle, scrubOptions).text;
  const body = rawBody.length > 0 ? scrubPublicText(rawBody, scrubOptions).text : "";
  const items = rawItems.map((item) => scrubPublicText(item, scrubOptions).text);

  const warnings: string[] = [];

  if (kind === "later") {
    const existing = parseIssueList(
      gh(
        root,
        "issue",
        "list",
        "--state",
        "open",
        "--label",
        label,
        "--limit",
        "100",
        "--json",
        "number,title,url,body",
      ),
    );
    const match = existing.find((issue) => issue.title.trim() === title.trim());
    if (match) {
      const addedItems = dedupeItems(items, extractChecklistSet(match.body ?? ""));
      if (!dryRun && addedItems.length > 0) {
        const checklist = addedItems.map((item) => `- [ ] ${item}`).join("\n");
        const trimmedEnd = (match.body ?? "").trimEnd();
        const nextBody = trimmedEnd.length > 0 ? `${trimmedEnd}\n${checklist}` : checklist;
        ghWithInput(root, nextBody, "issue", "edit", String(match.number), "--body-file", "-");
      }
      return {
        kind,
        title,
        label,
        created: false,
        updated: !dryRun && addedItems.length > 0,
        duplicate: addedItems.length === 0,
        dryRun,
        number: match.number,
        url: match.url,
        addedItems,
        warnings,
      };
    }

    const addedItems = dedupeItems(items);
    if (dryRun) {
      return {
        kind,
        title,
        label,
        created: false,
        updated: false,
        duplicate: false,
        dryRun: true,
        number: null,
        url: null,
        addedItems,
        warnings,
      };
    }

    const checklist = addedItems.map((item) => `- [ ] ${item}`).join("\n");
    const newBody = [body.trimEnd(), checklist].filter((part) => part.length > 0).join("\n\n");
    const created = parseCreatedIssue(
      ghWithInput(
        root,
        newBody,
        "issue",
        "create",
        "--title",
        title,
        "--label",
        label,
        "--body-file",
        "-",
      ),
    );

    let componentLinked: boolean | undefined;
    let componentNumber = options.component;
    if (componentNumber === undefined && config.github.board.enabled && activeRun) {
      const cardNumber = runCardNumber(root, activeRun);
      if (cardNumber !== null) {
        componentNumber = resolveParentComponentNumber(root, cardNumber, config) ?? undefined;
      }
    }
    if (componentNumber !== undefined && created.number !== null) {
      const linked = addSubIssue(root, componentNumber, created.number);
      componentLinked = linked.ok;
      if (linked.warning) {
        warnings.push(linked.warning);
      }
    }

    return {
      kind,
      title,
      label,
      created: true,
      updated: false,
      duplicate: false,
      dryRun: false,
      number: created.number,
      url: created.url,
      addedItems,
      ...(componentLinked !== undefined ? { componentLinked } : {}),
      warnings,
    };
  }

  const existing = parseIssueList(
    gh(
      root,
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      label,
      "--limit",
      "100",
      "--json",
      "number,title,url",
    ),
  );
  const normalizedTitle = normalizeInlineText(title);
  const match = existing.find((issue) => normalizeInlineText(issue.title) === normalizedTitle);
  if (match) {
    return {
      kind,
      title,
      label,
      created: false,
      updated: false,
      duplicate: true,
      dryRun,
      number: match.number,
      url: match.url,
      addedItems: [],
      warnings,
    };
  }

  if (dryRun) {
    return {
      kind,
      title,
      label,
      created: false,
      updated: false,
      duplicate: false,
      dryRun: true,
      number: null,
      url: null,
      addedItems: [],
      warnings,
    };
  }

  const checklist = dedupeItems(items)
    .map((item) => `- [ ] ${item}`)
    .join("\n");
  const newBody = [body.trimEnd(), checklist].filter((part) => part.length > 0).join("\n\n");
  const created = parseCreatedIssue(
    ghWithInput(
      root,
      newBody,
      "issue",
      "create",
      "--title",
      title,
      "--label",
      label,
      "--body-file",
      "-",
    ),
  );
  return {
    kind,
    title,
    label,
    created: true,
    updated: false,
    duplicate: false,
    dryRun: false,
    number: created.number,
    url: created.url,
    addedItems: [],
    warnings,
  };
}

interface ParsedTakesOverEntry {
  owner?: string;
  repo?: string;
  number: number;
  target: string;
}

function parseTakesOverEntry(entry: string): ParsedTakesOverEntry | null {
  const trimmed = entry
    .trim()
    .replace(/^[-*+]\s+/, "")
    .trim();
  const shortMatch = TAKES_OVER_SHORT_PATTERN.exec(trimmed);
  if (shortMatch?.[1] && shortMatch[2]) {
    const num = Number.parseInt(shortMatch[1], 10);
    const target = shortMatch[2].trim();
    if (!Number.isInteger(num) || num < 1 || target.length === 0) {
      return null;
    }
    return { number: num, target };
  }
  const urlMatch = TAKES_OVER_URL_PATTERN.exec(trimmed);
  if (urlMatch?.[1] && urlMatch[2] && urlMatch[3] && urlMatch[4]) {
    const num = Number.parseInt(urlMatch[3], 10);
    const target = urlMatch[4].trim();
    if (!Number.isInteger(num) || num < 1 || target.length === 0) {
      return null;
    }
    return { owner: urlMatch[1], repo: urlMatch[2], number: num, target };
  }
  return null;
}

function parseViewedIssue(raw: string): ViewedIssue {
  const record = asRecord(
    parseJson(raw, "GitHub returned invalid JSON for issue details."),
    "GitHub returned an invalid issue record.",
  );
  requireCondition(
    typeof record.number === "number" && Number.isInteger(record.number) && record.number > 0,
    "GitHub returned an issue with an invalid number.",
  );
  requireCondition(typeof record.url === "string", "GitHub returned an issue with an invalid url.");
  return {
    number: record.number,
    state: typeof record.state === "string" ? record.state : "",
    body: typeof record.body === "string" ? record.body : "",
    url: record.url,
  };
}

/**
 * Tick matching unchecked checklist lines for `**Takes over:**` entries. Never throws;
 * missing items and GitHub API failures are returned in `warnings`.
 */
export function tickTakesOver(root: string, entries: readonly string[]): TakeoverResult {
  const updated: { number: number; url: string; ticked: string[] }[] = [];
  const warnings: string[] = [];
  const grouped = new Map<number, string[]>();
  const parsedEntries: ParsedTakesOverEntry[] = [];

  for (const entry of entries) {
    const parsed = parseTakesOverEntry(entry);
    if (!parsed) {
      warnings.push(`Skipped takes-over entry without item text: "${entry.trim()}".`);
      continue;
    }
    parsedEntries.push(parsed);
  }

  let currentSlug: { owner: string; name: string } | null = null;
  const hasUrlEntry = parsedEntries.some(
    (entry) => entry.owner !== undefined && entry.repo !== undefined,
  );
  if (hasUrlEntry) {
    try {
      const slug = resolveRepoSlug(root);
      currentSlug = {
        owner: slug.owner.trim().toLowerCase(),
        name: slug.name.trim().toLowerCase(),
      };
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(
        `Could not resolve current repository slug for takes-over URL entries: ${message}`,
      );
    }
  }

  for (const parsed of parsedEntries) {
    if (parsed.owner !== undefined && parsed.repo !== undefined) {
      if (currentSlug === null) {
        warnings.push(
          `Skipped takes-over URL entry "${parsed.owner}/${parsed.repo}#${parsed.number}" because current repository slug is unavailable.`,
        );
        continue;
      }
      if (
        parsed.owner.toLowerCase() !== currentSlug.owner ||
        parsed.repo.toLowerCase() !== currentSlug.name
      ) {
        warnings.push(
          `Skipped cross-repo takes-over entry "${parsed.owner}/${parsed.repo}#${parsed.number}" (current repository is "${currentSlug.owner}/${currentSlug.name}").`,
        );
        continue;
      }
    }
    const list = grouped.get(parsed.number) ?? [];
    list.push(parsed.target);
    grouped.set(parsed.number, list);
  }

  for (const [issueNumber, targets] of grouped) {
    try {
      const issue = parseViewedIssue(
        gh(root, "issue", "view", String(issueNumber), "--json", "number,state,body,url"),
      );
      const newline = issue.body.includes("\r\n") ? "\r\n" : "\n";
      const lines = issue.body.split(/\r?\n/);
      const matchedIndexes = new Set<number>();
      let fence: FenceState | null = null;
      let changed = false;

      const nextLines = lines.map((line) => {
        const state = stepFence(line, fence);
        fence = state.next;
        if (state.skip) {
          return line;
        }
        const match = UNCHECKED_LINE_PATTERN.exec(line);
        if (!match?.[1] || !match[2] || !match[3]) {
          return line;
        }
        const normalizedLine = normalizeInlineText(match[3]);
        let hit = false;
        for (let i = 0; i < targets.length; i += 1) {
          if (matchedIndexes.has(i)) {
            continue;
          }
          const needle = normalizeInlineText(targets[i]!);
          if (needle.length > 0 && normalizedLine.includes(needle)) {
            matchedIndexes.add(i);
            hit = true;
          }
        }
        if (!hit) {
          return line;
        }
        changed = true;
        return `${match[1]}x${match[2]}${match[3]}`;
      });

      const ticked: string[] = [];
      for (let i = 0; i < targets.length; i += 1) {
        if (matchedIndexes.has(i)) {
          ticked.push(targets[i]!);
        } else {
          warnings.push(
            `Could not find unchecked takes-over item "${targets[i]}" on issue #${issueNumber}.`,
          );
        }
      }

      if (changed) {
        const nextBody = nextLines.join(newline);
        ghWithInput(root, nextBody, "issue", "edit", String(issueNumber), "--body-file", "-");
        updated.push({ number: issueNumber, url: issue.url, ticked });
      }
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      warnings.push(`Takes-over warning for issue #${issueNumber}: ${message}`);
    }
  }

  return { updated, warnings };
}
