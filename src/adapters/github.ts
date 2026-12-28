import { unguarded, type WriteGuard } from "../core/claim.ts";
import { loadBaseConfig } from "../core/config.ts";
import {
  checkFiles,
  knownBlockers,
  loadActive,
  openBlockers,
  openDifferences,
  pendingTask,
  save,
  type Finding,
  type Landing,
  type Run,
} from "../core/run.ts";
import { gh, git, head, isAncestor, isClean, requireCondition } from "./git.ts";
import { runHooks } from "./hooks.ts";

const PR_FIELDS = "number,url,state,isDraft,isCrossRepository,baseRefName,headRefOid,mergeable";
const RUN_LIST_FIELDS = "databaseId,headSha,status,conclusion,attempt";
const POLL_MS = 10_000;
const MISSING_WAITS = 6;
const PENDING_WAITS = 120;
const PASSING_CONCLUSIONS = new Set(["success", "skipped", "neutral"]);
const PR_NOT_FOUND_PATTERN = /not found|could not resolve|no pull requests/i;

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
  jobs?: WorkflowJob[];
}

export interface CiOutcome {
  result: "passed" | "failed" | "missing" | "conflicted" | "pending" | "failing" | "review";
  runId: number;
  attempt: number;
  job?: string;
  blockers?: Finding[];
  since?: string;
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
    ...(jobs !== undefined ? { jobs } : {}),
  };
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
  if (failed) {
    const blockers = knownBlockers(run);
    return {
      result: "failing",
      runId: current.databaseId,
      attempt: current.attempt,
      job: failed.name,
      ...(blockers.length > 0 ? { blockers } : {}),
    };
  }
  if (!whole && earlyReviewOnShortJobs && run.review?.head !== revision && jobs.length > 0) {
    const slowSet = new Set(slowJobs);
    const shortJobs = jobs.filter((job) => !slowSet.has(job.name));
    if (shortJobs.length > 0 && shortJobs.every(isPassingJob)) {
      return {
        result: "review",
        runId: current.databaseId,
        attempt: current.attempt,
        ...(run.review?.head ? { since: run.review.head } : {}),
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

/** Find the delivery's bound PR (or its unique open non-fork PR on `run.branch`). */
export function findPr(root: string, run: Run): PullRequest | null {
  if (run.pr) {
    let raw: string;
    try {
      raw = gh(root, "pr", "view", String(run.pr.number), "--json", PR_FIELDS);
    } catch (error) {
      if (error instanceof Error && PR_NOT_FOUND_PATTERN.test(error.message)) {
        return null;
      }
      throw error;
    }
    const pr = parsePullRequest(
      parseJson(raw, "GitHub returned invalid JSON for pull request details."),
    );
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

/** Poll the configured CI workflow for the current delivery commit, returning early review/failure signals or recording completion. */
export async function ci(
  root: string,
  options?: {
    wait?: (ms: number) => Promise<unknown>;
    write?: WriteGuard;
    bind?: WriteGuard;
    whole?: boolean;
  },
): Promise<CiOutcome> {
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
      return early;
    }

    if (pendingWaits >= PENDING_WAITS) {
      return { result: "pending", runId: current.databaseId, attempt: current.attempt };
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
    "Resolve all open spec differences before marking the PR ready.",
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
    const resolved = (latest.resolved?.length ?? 0) > 0;
    const waived =
      latest.review?.findings.some(
        (finding) => finding.severity === "blocker" && Boolean(finding.waived),
      ) ?? false;
    const hold = resolved
      ? "conflict resolved by an agent"
      : waived
        ? "a blocker was waived"
        : undefined;
    const nextLanding: Landing = {
      reviewed: revision,
      laps: 0,
      fixed: [],
      ...(hold ? { hold } : {}),
    };
    save(root, {
      ...withoutReadyPending(latest),
      pr: { url: after.url, number: after.number },
      landing: nextLanding,
    });
    return nextLanding;
  });

  return { pr: after, landing, warnings };
}
