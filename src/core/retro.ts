import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  type Stats,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve } from "node:path";

import { branch, gh, git, head, isAncestor, requireCondition } from "../adapters/git.ts";
import {
  getOrcaSearchStatus,
  listOrcaWorkers,
  readLocalSessionTranscript,
  readOrcaWorkerTranscript,
  searchOrcaSessions,
  type OrcaRunner,
  type OrcaSearchHit,
  type OrcaTranscriptEntry,
  type OrcaWorkerSummary,
} from "../adapters/orca.ts";
import { loadConfig, stateHome, type ServoConfig } from "./config.ts";
import { parsePlan } from "./plan.ts";
import { rolesOf } from "./review.ts";
import {
  collectRunHistoryPaths,
  load,
  readMergedRunHistory,
  type HistoryEvent,
  type PullRequestLike,
  type RecordedDispatch,
  type Run,
} from "./run.ts";
import { parseSkillTrailers } from "./skills.ts";
import {
  recordRunTelemetry,
  type ReviewerScoreInput,
  type SkillAuditRecordInput,
  type SkillAuditVerdict,
} from "./telemetry.ts";
import {
  archiveDirectory,
  phaseWorkspace,
  stateDirectory,
  validateWorkspaceRemoval,
  workspaceRoots,
  type CleanupCheckResult,
} from "./workspace.ts";

export interface RetroArchive {
  repository: string;
  phase: string | null;
  pr: { url: string; number: number };
  run: Run;
  dispatches: RecordedDispatch[];
  history: string;
  /** `null` until the run has a retrospective. */
  report: { path: string; commit: string } | null;
  mergedBeforeReady?: boolean;
}

export interface RetroSessionSearchResult {
  available: boolean;
  enabled: boolean;
  phase: string | null;
  query: string | null;
  hits: OrcaSearchHit[];
  truncated: boolean;
  warning?: string;
}

export type RetroResolution =
  | {
      kind: "live";
      root: string;
      repository: string;
      phase: string | null;
      pr: PullRequestLike;
      run: Run;
      mergedBeforeReady: boolean;
      retrosDir: string;
      previousRetros: string[];
      historyPaths: string[];
      eventCount: number;
      recordedDispatches: RecordedDispatch[];
      discoveredWorkers: OrcaWorkerSummary[];
      sessionSearch: RetroSessionSearchResult | null;
      warnings: string[];
    }
  | {
      kind: "archive";
      archivePath: string;
      repository: string;
      phase: string | null;
      pr: { url: string; number: number };
      run: Run;
      report: { path: string; commit: string } | null;
      mergedBeforeReady: boolean;
      retrosDir: string;
      previousRetros: string[];
      historyPaths: string[];
      eventCount: number;
      recordedDispatches: RecordedDispatch[];
      discoveredWorkers: OrcaWorkerSummary[];
      sessionSearch: RetroSessionSearchResult | null;
      warnings: string[];
    }
  | {
      kind: "pr";
      repository: string;
      pr: PullRequestLike;
      retrosDir: string;
      previousRetros: string[];
      historyPaths: string[];
      eventCount: number;
      recordedDispatches: RecordedDispatch[];
      discoveredWorkers: OrcaWorkerSummary[];
      sessionSearch: RetroSessionSearchResult | null;
      warnings: string[];
    };

export interface RetroAuditSkill {
  name: string;
  path: string;
  required: boolean;
  claimedStatus: string | null;
  evidenceFound: boolean;
  verdict: SkillAuditVerdict;
}

export interface CodegraphCalls {
  mcp: number;
  shell: number;
}

export interface RetroAuditResult {
  selector: string | null;
  pr: { number: number; url: string };
  summary: {
    dispatchesAudited: number;
    verified: number;
    unverifiedClaim: number;
    missedRequired: number;
    notApplicableClaimed: number;
    transcriptUnavailable: number;
  };
  /** How many planning checkers, implementers and reviewers asked CodeGraph at least once. */
  codegraph: { used: number; unused: number; unknown: number };
  dispatches: Array<{
    dispatchId: string | null;
    step: string;
    role: string;
    agent: string | null;
    specFile: string;
    transcriptAvailable: boolean;
    truncated: boolean;
    reason?: string;
    /** `null` if the transcript can't be read in full. */
    codegraph: CodegraphCalls | null;
    skills: RetroAuditSkill[];
  }>;
  warnings: string[];
}

const PR_FIELDS = "number,url,state,baseRefName,headRefOid";
const PR_URL_RE = /^https?:\/\/[^/]+\/[^/]+\/[^/]+\/pull\/(\d+)(?:[/?#].*)?$/;
const PR_NUMBER_RE = /^#?(\d+)$/;
const PR_NOT_FOUND_RE = /no pull requests? found|not found|could not resolve to a pullrequest/i;
const DATED_RETRO_RE = /^\d{4}-\d{2}-\d{2}-/;
const INJECTED_LINE_RE =
  /\bMandatory Step 1\b|\bRequired skill:|Read every active `required` skill|^\s*[-*]\s*`[^`]+`.*—\s*`[^\s`]*SKILL\.md`/i;
const VALID_VERDICTS = new Set<SkillAuditVerdict>([
  "verified",
  "unverified_claim",
  "missed_required",
  "not_applicable_claimed",
  "transcript_unavailable",
  "missed_recommended",
]);
/** Roles whose commits each accepting command takes in. */
const ACCEPTED_ROLES: Record<string, readonly string[]> = {
  task: ["implementer"],
  fix: ["ci-fixer", "review-fixer", "fixer"],
};

interface LoadedArchive {
  path: string;
  archive: RetroArchive;
}

interface ParsedPrSelector {
  number: number;
  ref: string;
}

interface PreparedDispatchEvent {
  /** Position of the `prepare` event in the run history. */
  index: number;
  at: string;
  step: string;
  head: string;
  role: string;
  agent: string | null;
  model: string | null;
  specFile: string;
  requiredSkills: Array<{ name: string; path: string }>;
  recommendedSkills: Array<{ name: string; path: string }>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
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

function realpathSafe(filePath: string): string {
  try {
    return realpathSync(filePath);
  } catch {
    return filePath;
  }
}

function normalizeDir(dir: string): string {
  return posix.normalize(dir.replaceAll("\\", "/")).replace(/\/+$/, "");
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function parsePrSelector(selector: string): ParsedPrSelector | null {
  const trimmed = selector.trim();
  const numMatch = PR_NUMBER_RE.exec(trimmed);
  if (numMatch?.[1]) {
    const num = Number.parseInt(numMatch[1], 10);
    if (Number.isInteger(num) && num >= 1) {
      return { number: num, ref: String(num) };
    }
  }
  const urlMatch = PR_URL_RE.exec(trimmed);
  if (urlMatch?.[1]) {
    const num = Number.parseInt(urlMatch[1], 10);
    if (Number.isInteger(num) && num >= 1) {
      return { number: num, ref: trimmed };
    }
  }
  return null;
}

function parsePullRequest(raw: unknown): PullRequestLike {
  requireCondition(isRecord(raw), "GitHub returned an invalid pull request payload.");
  const number = raw.number;
  const url = raw.url;
  const state = raw.state;
  const baseRefName = raw.baseRefName;
  const headRefOid = raw.headRefOid;
  requireCondition(
    typeof number === "number" && Number.isInteger(number) && number >= 1,
    "GitHub pull request payload has an invalid number.",
  );
  requireCondition(
    typeof url === "string" && url.length > 0,
    "GitHub pull request payload has an invalid url.",
  );
  requireCondition(
    state === "OPEN" || state === "CLOSED" || state === "MERGED",
    "GitHub pull request payload has an invalid state.",
  );
  requireCondition(
    typeof baseRefName === "string" && baseRefName.length > 0,
    "GitHub pull request payload has an invalid baseRefName.",
  );
  requireCondition(
    typeof headRefOid === "string" && headRefOid.length > 0,
    "GitHub pull request payload has an invalid headRefOid.",
  );
  return { number, url, state, baseRefName, headRefOid };
}

function viewPr(root: string, ref: string): PullRequestLike | null {
  let raw: string;
  try {
    raw = gh(root, "pr", "view", ref, "--json", PR_FIELDS);
  } catch (error) {
    if (error instanceof Error && PR_NOT_FOUND_RE.test(error.message)) {
      return null;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("GitHub returned invalid JSON for pull request details.");
  }
  return parsePullRequest(parsed);
}

function listPreviousRetros(root: string, retrosDir: string): string[] {
  const normalized = normalizeDir(retrosDir);
  if (normalized.length === 0 || normalized === "." || normalized.startsWith("..")) {
    return [];
  }
  let current = root;
  for (const segment of normalized.split("/")) {
    if (!segment || segment === ".") {
      continue;
    }
    if (segment === "..") {
      return [];
    }
    current = join(current, segment);
    const stat = safeLstat(current);
    if (stat === null || stat.isSymbolicLink() || !stat.isDirectory()) {
      return [];
    }
  }
  const files: Array<{ name: string; mtimeMs: number }> = [];
  for (const name of readdirSync(current)) {
    if (!name.endsWith(".md")) {
      continue;
    }
    const stat = safeLstat(join(current, name));
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    files.push({ name, mtimeMs: stat.mtimeMs });
  }
  files.sort((a, b) => {
    const aDated = DATED_RETRO_RE.test(a.name);
    const bDated = DATED_RETRO_RE.test(b.name);
    if (aDated !== bDated) {
      return aDated ? -1 : 1;
    }
    if (aDated && bDated) {
      return b.name.localeCompare(a.name);
    }
    if (b.mtimeMs !== a.mtimeMs) {
      return b.mtimeMs - a.mtimeMs;
    }
    return b.name.localeCompare(a.name);
  });
  return files.slice(0, 3).map((entry) => `${normalized}/${entry.name}`);
}

function isReport(value: unknown): value is { path: string; commit: string } {
  return isRecord(value) && typeof value.path === "string" && typeof value.commit === "string";
}

function loadArchiveEntries(root: string): LoadedArchive[] {
  const directory = archiveDirectory(root);
  const dirStat = safeLstat(directory);
  if (dirStat === null || dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }
  const entries: LoadedArchive[] = [];
  for (const name of readdirSync(directory).filter((item) => item.endsWith(".json"))) {
    const filePath = join(directory, name);
    const stat = safeLstat(filePath);
    if (stat === null || stat.isSymbolicLink() || !stat.isFile()) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(filePath, "utf8"));
    } catch {
      continue;
    }
    if (
      isRecord(parsed) &&
      typeof parsed.repository === "string" &&
      isRecord(parsed.pr) &&
      typeof parsed.pr.number === "number" &&
      typeof parsed.pr.url === "string" &&
      isRecord(parsed.run) &&
      (parsed.report === undefined || parsed.report === null || isReport(parsed.report))
    ) {
      const archive = parsed as unknown as RetroArchive;
      entries.push({
        path: filePath,
        archive: {
          ...archive,
          report: archive.report ?? null,
          dispatches: Array.isArray(archive.dispatches) ? archive.dispatches : [],
          history: typeof archive.history === "string" ? archive.history : "",
        },
      });
    }
  }
  return entries;
}

function branchSlug(branchName: string): string {
  const slash = branchName.indexOf("/");
  return slash >= 0 ? branchName.slice(slash + 1) : branchName;
}

function matchesTextSelector(
  selector: string,
  fields: {
    phase?: string | null;
    plan?: string;
    spec?: string;
    branch?: string;
  },
): boolean {
  const candidates = new Set<string>();
  if (fields.phase) {
    candidates.add(fields.phase);
  }
  if (fields.plan) {
    candidates.add(fields.plan);
    candidates.add(basename(fields.plan));
    candidates.add(basename(fields.plan, ".md"));
  }
  if (fields.spec) {
    candidates.add(fields.spec);
    candidates.add(basename(fields.spec));
    candidates.add(basename(fields.spec, ".md"));
  }
  if (fields.branch) {
    candidates.add(fields.branch);
    candidates.add(branchSlug(fields.branch));
  }
  return candidates.has(selector);
}

function matchesArchiveSelector(
  item: LoadedArchive,
  selector: string,
  prSelector: ParsedPrSelector | null,
): boolean {
  if (prSelector !== null) {
    return item.archive.pr.number === prSelector.number || item.archive.pr.url === prSelector.ref;
  }
  return matchesTextSelector(selector, {
    phase: item.archive.phase,
    plan: item.archive.run.plan,
    spec: item.archive.run.spec,
    branch: item.archive.run.branch,
  });
}

function matchesLiveSelector(
  wtRoot: string,
  run: Run,
  selector: string,
  prSelector: ParsedPrSelector | null,
): boolean {
  if (prSelector !== null) {
    return run.pr?.number === prSelector.number || run.pr?.url === prSelector.ref;
  }
  return matchesTextSelector(selector, {
    phase: phaseWorkspace(wtRoot)?.phase ?? null,
    plan: run.plan,
    spec: run.spec,
    branch: run.branch,
  });
}

function parseArchiveHistory(history: string): { entries: HistoryEvent[]; warnings: string[] } {
  const entries: HistoryEvent[] = [];
  const warnings: string[] = [];
  const lines = history.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!.trim();
    if (line.length === 0) {
      continue;
    }
    try {
      const parsed = JSON.parse(line) as unknown;
      if (
        isRecord(parsed) &&
        typeof parsed.at === "string" &&
        typeof parsed.head === "string" &&
        Array.isArray(parsed.command)
      ) {
        entries.push(parsed as unknown as HistoryEvent);
      } else {
        warnings.push(`Invalid history event in archive line ${i + 1}.`);
      }
    } catch {
      warnings.push(`Malformed JSONL line in archive line ${i + 1}.`);
    }
  }
  return { entries, warnings };
}

function earliestTimestampIso(entries: readonly HistoryEvent[]): string | null {
  let minMs = Number.POSITIVE_INFINITY;
  for (const entry of entries) {
    const ms = Date.parse(entry.at);
    if (Number.isFinite(ms) && ms < minMs) {
      minMs = ms;
    }
  }
  return Number.isFinite(minMs) ? new Date(minMs).toISOString() : null;
}

function commitTimestampIso(root: string, commit: string): string | null {
  try {
    const raw = git(root, "show", "-s", "--format=%cI", commit).trim();
    const ms = Date.parse(raw);
    return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
  } catch {
    return null;
  }
}

function discoverOrcaContext(options: {
  checkoutPath: string | null;
  query: string | null;
  since: string | null;
  recordedDispatches: readonly RecordedDispatch[];
  noOrca?: boolean;
  orcaRunner?: OrcaRunner;
  warnings: string[];
}): {
  discoveredWorkers: OrcaWorkerSummary[];
  sessionSearch: RetroSessionSearchResult | null;
} {
  if (options.noOrca) {
    return { discoveredWorkers: [], sessionSearch: null };
  }

  const recordedIds = new Set(options.recordedDispatches.map((entry) => entry.dispatchId));
  const targetRealPath = options.checkoutPath ? realpathSafe(options.checkoutPath) : null;

  const workersRes = listOrcaWorkers({ runner: options.orcaRunner });
  if (workersRes.warning) {
    options.warnings.push(workersRes.warning);
  }
  const discoveredWorkers =
    workersRes.available && targetRealPath !== null
      ? workersRes.workers.filter(
          (worker) =>
            worker.workspacePath !== null &&
            realpathSafe(worker.workspacePath) === targetRealPath &&
            !recordedIds.has(worker.dispatchId),
        )
      : [];

  const statusRes = getOrcaSearchStatus({ runner: options.orcaRunner });
  if (statusRes.warning) {
    options.warnings.push(statusRes.warning);
  }
  if (!statusRes.available) {
    return {
      discoveredWorkers,
      sessionSearch: {
        available: false,
        enabled: false,
        phase: null,
        query: null,
        hits: [],
        truncated: false,
        ...(statusRes.warning ? { warning: statusRes.warning } : {}),
      },
    };
  }
  if (!statusRes.enabled) {
    const warning = "Orca session search is disabled.";
    return {
      discoveredWorkers,
      sessionSearch: {
        available: true,
        enabled: false,
        phase: statusRes.phase,
        query: null,
        hits: [],
        truncated: false,
        warning,
      },
    };
  }
  if (statusRes.phase === "indexing") {
    options.warnings.push(
      "Orca session search index is still indexing; results may be incomplete.",
    );
  }
  if (!options.query) {
    return {
      discoveredWorkers,
      sessionSearch: {
        available: true,
        enabled: true,
        phase: statusRes.phase,
        query: null,
        hits: [],
        truncated: false,
      },
    };
  }

  const searchRes = searchOrcaSessions(options.query, {
    ...(targetRealPath !== null ? { path: targetRealPath } : {}),
    ...(options.since !== null ? { since: options.since } : {}),
    limit: 20,
    sort: "newest",
    runner: options.orcaRunner,
  });
  if (searchRes.warning) {
    options.warnings.push(searchRes.warning);
  }
  return {
    discoveredWorkers,
    sessionSearch: {
      available: searchRes.available,
      enabled: true,
      phase: statusRes.phase,
      query: options.query,
      hits: searchRes.hits,
      truncated: searchRes.truncated,
      ...(searchRes.warning ? { warning: searchRes.warning } : {}),
    },
  };
}

function findMatchingWorktreeForArchive(root: string, archive: RetroArchive): string | null {
  for (const wtRoot of workspaceRoots(root)) {
    const ws = phaseWorkspace(wtRoot);
    if (
      (archive.phase && ws?.phase === archive.phase) ||
      (archive.run.branch && ws?.branch === archive.run.branch)
    ) {
      return wtRoot;
    }
  }
  return null;
}

function computeMergedBeforeReady(run: Run, pr: PullRequestLike): boolean {
  return !(
    run.done ||
    Boolean(run.landing) ||
    (run.readyPending && run.pr?.url === pr.url && pr.headRefOid === run.head)
  );
}

/** Resolve a finished delivery run (live, archived, or PR-only) for retrospective analysis. */
export function resolveRetro(
  root: string,
  selector?: string,
  options?: { noOrca?: boolean; orcaRunner?: OrcaRunner; includeArchive?: boolean },
): RetroResolution {
  const config = loadConfig(root);
  const includeArchive = options?.includeArchive ?? true;
  const trimmedSelector = selector?.trim();
  const hasSelector = trimmedSelector !== undefined && trimmedSelector.length > 0;
  const prSelector = hasSelector ? parsePrSelector(trimmedSelector) : null;
  const retrosDir = config.paths.retrosDir;
  const previousRetros = listPreviousRetros(root, retrosDir);
  const warnings: string[] = [];

  const archives = includeArchive ? loadArchiveEntries(root) : [];
  const allWorktrees = workspaceRoots(root);
  const liveCandidates: Array<{ root: string; run: Run }> = [];
  for (const wtRoot of allWorktrees) {
    const wtRun = load(wtRoot);
    if (wtRun !== null) {
      liveCandidates.push({ root: wtRoot, run: wtRun });
    }
  }

  let matchedArchives: LoadedArchive[] = [];
  let matchedLives: Array<{ root: string; run: Run }> = [];

  if (!hasSelector) {
    const localRun = load(root);
    if (localRun !== null) {
      matchedLives = [{ root, run: localRun }];
      if (includeArchive) {
        matchedArchives = archives.filter(
          (item) =>
            item.archive.run.start === localRun.start ||
            (localRun.pr !== undefined && item.archive.pr.number === localRun.pr.number),
        );
      }
    }
  } else {
    matchedArchives = archives.filter((item) =>
      matchesArchiveSelector(item, trimmedSelector, prSelector),
    );
    matchedLives = liveCandidates.filter((item) =>
      matchesLiveSelector(item.root, item.run, trimmedSelector, prSelector),
    );
  }

  // A run without a report is still waiting for its retrospective, which needs its worktree.
  matchedArchives = matchedArchives.filter(
    ({ archive }) =>
      archive.report !== null || !matchedLives.some((live) => live.run.start === archive.run.start),
  );

  // Deduplicate live runs that correspond to an already-matched archive.
  if (matchedArchives.length === 1 && matchedLives.length > 0) {
    const single = matchedArchives[0]!.archive;
    matchedLives = matchedLives.filter(
      (live) => live.run.start !== single.run.start && live.run.pr?.number !== single.pr.number,
    );
  }

  if (matchedArchives.length + matchedLives.length > 1) {
    const labels = [
      ...matchedArchives.map((item) => `archive PR #${item.archive.pr.number}`),
      ...matchedLives.map((item) => `live ${item.run.branch} (${item.root})`),
    ];
    throw new Error(`Several deliveries match: ${labels.join(", ")}.`);
  }

  if (matchedArchives.length === 1) {
    const loaded = matchedArchives[0]!;
    const archive = loaded.archive;
    const historyParsed = parseArchiveHistory(archive.history);
    warnings.push(...historyParsed.warnings);
    const matchingWt = findMatchingWorktreeForArchive(root, archive);
    const historyPaths = matchingWt !== null ? collectRunHistoryPaths(matchingWt, archive.run) : [];
    const since =
      earliestTimestampIso(historyParsed.entries) ?? commitTimestampIso(root, archive.run.start);
    const query = archive.phase ?? archive.run.branch;
    const orca = discoverOrcaContext({
      checkoutPath: matchingWt,
      query,
      since,
      recordedDispatches: archive.dispatches,
      noOrca: options?.noOrca,
      orcaRunner: options?.orcaRunner,
      warnings,
    });
    return {
      kind: "archive",
      archivePath: loaded.path,
      repository: archive.repository,
      phase: archive.phase,
      pr: archive.pr,
      run: archive.run,
      report: archive.report,
      mergedBeforeReady: archive.mergedBeforeReady === true,
      retrosDir,
      previousRetros,
      historyPaths,
      eventCount: historyParsed.entries.length,
      recordedDispatches: archive.dispatches,
      discoveredWorkers: orca.discoveredWorkers,
      sessionSearch: orca.sessionSearch,
      warnings,
    };
  }

  if (matchedLives.length === 1) {
    const live = matchedLives[0]!;
    const prRef = live.run.pr?.url ?? (live.run.pr ? String(live.run.pr.number) : live.run.branch);
    const pr = viewPr(live.root, prRef);
    requireCondition(
      pr !== null && pr.state === "MERGED",
      `Delivery on "${live.run.branch}" does not have a merged pull request.`,
    );
    requireCondition(
      pr.baseRefName === config.defaultBranch,
      `Pull request #${pr.number} targets base branch "${pr.baseRefName}", expected "${config.defaultBranch}".`,
    );
    const historyPaths = collectRunHistoryPaths(live.root, live.run);
    const mergedHistory = readMergedRunHistory(historyPaths);
    warnings.push(...mergedHistory.warnings);
    const phase = phaseWorkspace(live.root)?.phase ?? null;
    const recordedDispatches = live.run.dispatches ?? [];
    const since =
      earliestTimestampIso(mergedHistory.entries) ?? commitTimestampIso(live.root, live.run.start);
    const query = phase ?? live.run.branch;
    const orca = discoverOrcaContext({
      checkoutPath: live.root,
      query,
      since,
      recordedDispatches,
      noOrca: options?.noOrca,
      orcaRunner: options?.orcaRunner,
      warnings,
    });
    return {
      kind: "live",
      root: live.root,
      repository: config.name,
      phase,
      pr,
      run: live.run,
      mergedBeforeReady: computeMergedBeforeReady(live.run, pr),
      retrosDir,
      previousRetros,
      historyPaths,
      eventCount: mergedHistory.entries.length,
      recordedDispatches,
      discoveredWorkers: orca.discoveredWorkers,
      sessionSearch: orca.sessionSearch,
      warnings,
    };
  }

  if (prSelector !== null) {
    const pr = viewPr(root, prSelector.ref);
    requireCondition(pr !== null, `Pull request "${trimmedSelector}" was not found.`);
    requireCondition(
      pr.state === "MERGED",
      `Pull request #${pr.number} is ${pr.state}, not MERGED.`,
    );
    requireCondition(
      pr.baseRefName === config.defaultBranch,
      `Pull request #${pr.number} targets base branch "${pr.baseRefName}", expected "${config.defaultBranch}".`,
    );
    return {
      kind: "pr",
      repository: config.name,
      pr,
      retrosDir,
      previousRetros,
      historyPaths: [],
      eventCount: 0,
      recordedDispatches: [],
      discoveredWorkers: [],
      sessionSearch: null,
      warnings,
    };
  }

  throw new Error(
    hasSelector
      ? `No matching finished delivery found for "${trimmedSelector}".`
      : "No finished delivery run found in this checkout.",
  );
}

function parseSkillList(raw: unknown): Array<{ name: string; path: string }> {
  if (!Array.isArray(raw)) {
    return [];
  }
  const skills: Array<{ name: string; path: string }> = [];
  for (const item of raw) {
    if (isRecord(item) && typeof item.name === "string" && typeof item.path === "string") {
      skills.push({ name: item.name, path: item.path });
    }
  }
  return skills;
}

function extractPreparedDispatches(entries: readonly HistoryEvent[]): PreparedDispatchEvent[] {
  const prepared: PreparedDispatchEvent[] = [];
  for (const [index, entry] of entries.entries()) {
    if (entry.command[0] !== "prepare" || !isRecord(entry.outcome)) {
      continue;
    }
    const step = typeof entry.outcome.step === "string" ? entry.outcome.step : "";
    const eventHead = typeof entry.outcome.head === "string" ? entry.outcome.head : entry.head;
    const rawDispatches = entry.outcome.dispatches;
    if (!Array.isArray(rawDispatches)) {
      continue;
    }
    for (const raw of rawDispatches) {
      if (!isRecord(raw) || typeof raw.role !== "string") {
        continue;
      }
      prepared.push({
        index,
        at: entry.at,
        step,
        head: eventHead,
        role: raw.role,
        agent: typeof raw.agent === "string" ? raw.agent : null,
        model: typeof raw.model === "string" ? raw.model : null,
        specFile: typeof raw.specFile === "string" ? raw.specFile : "",
        requiredSkills: parseSkillList(raw.requiredSkills),
        recommendedSkills: parseSkillList(raw.recommendedSkills),
      });
    }
  }
  return prepared;
}

/** Every dispatch known to the run, keeping the time each one was first recorded. */
function collectAllRecordedDispatches(
  initial: readonly RecordedDispatch[],
  entries: readonly HistoryEvent[],
): RecordedDispatch[] {
  const byId = new Map<string, RecordedDispatch>();
  for (const entry of entries) {
    if (
      entry.command[0] === "dispatch" &&
      entry.command[1] === "record" &&
      isRecord(entry.outcome)
    ) {
      const outcome = entry.outcome;
      if (
        typeof outcome.dispatchId === "string" &&
        typeof outcome.step === "string" &&
        typeof outcome.role === "string"
      ) {
        const recordedAt = byId.get(outcome.dispatchId)?.recordedAt ?? entry.at;
        byId.set(outcome.dispatchId, { ...(outcome as unknown as RecordedDispatch), recordedAt });
      }
    }
  }
  for (const item of initial) {
    const recordedAt = byId.get(item.dispatchId)?.recordedAt ?? item.recordedAt;
    byId.set(item.dispatchId, { ...item, recordedAt });
  }
  return [...byId.values()];
}

interface AuditRow {
  prepared: PreparedDispatchEvent;
  matched: RecordedDispatch | null;
}

interface RowClaims {
  /** Claimed status by skill name; null when the claims could not be read. */
  statuses: Map<string, string> | null;
  /** Why these claims can't be tied to the row's dispatch; absent when they can. */
  untied?: string;
}

function isSameSpec(a: string | undefined, b: string): boolean {
  return a !== undefined && (a === b || realpathSafe(a) === realpathSafe(b));
}

function parseClaims(raw: unknown): Map<string, string> {
  const statuses = new Map<string, string>();
  for (const item of Array.isArray(raw) ? raw : []) {
    if (isRecord(item) && typeof item.name === "string" && typeof item.status === "string") {
      statuses.set(item.name, item.status.toLowerCase());
    }
  }
  return statuses;
}

/**
 * Tie each skill claim to the one dispatch that made it.
 *
 * `task` and `fix` accept the commits since the run's previous head, and a writing brief is only
 * prepared at that head, so the claim belongs to the brief prepared there. A review claim belongs
 * to the reviewer dispatched at the reviewed head since that role's last report. When several
 * dispatches fit, or none does, the claim stays untied and says why.
 */
function tieClaims(
  root: string,
  run: Run,
  entries: readonly HistoryEvent[],
  rows: readonly AuditRow[],
  recorded: readonly RecordedDispatch[],
  warnings: string[],
): Map<AuditRow, RowClaims> {
  // A worker with several roles makes one set of claims per role, and a role's later report replaces
  // only its own.
  const perRole = new Map<AuditRow, Map<string, RowClaims>>();
  const holds = (role: string, roles: readonly string[]): boolean =>
    rolesOf(role).some((name) => roles.includes(name));

  const tie = (input: {
    label: string;
    roles: readonly string[];
    head: string;
    /** History positions of the previous claim by these roles (-1 if none) and of this one. */
    after: number;
    index: number;
    statuses: Map<string, string> | null;
    unreadable?: string;
  }): void => {
    const { label, roles, statuses } = input;
    const inWindow = rows.filter(
      ({ prepared }) =>
        holds(prepared.role, roles) && prepared.index > input.after && prepared.index < input.index,
    );
    const own = inWindow.filter(({ prepared }) => prepared.head === input.head);
    const matchedElsewhere = new Set(
      rows.filter((row) => !own.includes(row)).map((row) => row.matched?.dispatchId),
    );
    const from = input.after < 0 ? -Infinity : Date.parse(entries[input.after]!.at);
    const to = Date.parse(entries[input.index]!.at);
    // A follow-up may be recorded without a brief of its own, so look past the matched rows. Its
    // spec file, when it names a brief, says which head it worked from.
    const usesSpecOf = (item: RecordedDispatch, row: AuditRow): boolean =>
      isSameSpec(item.specFile, row.prepared.specFile);
    const extra = recorded.filter((item) => {
      const time = Date.parse(item.recordedAt);
      return (
        holds(item.role, roles) &&
        time > from &&
        time <= to &&
        !matchedElsewhere.has(item.dispatchId) &&
        (own.some((row) => usesSpecOf(item, row)) || !rows.some((row) => usesSpecOf(item, row)))
      );
    });
    const candidates = new Set([
      ...own.map(({ prepared, matched }) => matched?.dispatchId ?? `unrecorded ${prepared.role}`),
      ...extra.map((item) => item.dispatchId),
    ]);

    let untied: string | undefined;
    if (input.unreadable !== undefined) {
      untied = input.unreadable;
    } else if (own.length === 0) {
      untied = `Skill claims of ${label} can't be tied to a dispatch: no new brief was prepared at ${input.head.slice(0, 7)}.`;
    } else if (candidates.size > 1) {
      untied = `Skill claims of ${label} can't be tied to one dispatch: ${[...candidates].join(", ")}.`;
    }
    if (untied !== undefined && statuses?.size !== 0) {
      warnings.push(untied);
    }
    const key = roles.join(":");
    for (const row of own.length > 0
      ? own
      : inWindow.filter((item) => !perRole.get(item)?.has(key))) {
      const rowClaims = perRole.get(row) ?? new Map<string, RowClaims>();
      perRole.set(
        row,
        rowClaims.set(key, { statuses, ...(untied !== undefined ? { untied } : {}) }),
      );
    }
  };

  let head = run.start;
  let lastAccept = -1;
  const lastReports = new Map<string, { head: string; after: number; index: number }>();
  for (const [index, entry] of entries.entries()) {
    const base = head;
    head = entry.head;
    const command = entry.command[0] ?? "";
    if (entry.refused !== undefined) {
      continue;
    }

    const roles = Object.hasOwn(ACCEPTED_ROLES, command) ? ACCEPTED_ROLES[command]! : null;
    if (roles !== null) {
      const label = `${entry.command.join(" ")} (${entry.head.slice(0, 7)})`;
      let statuses: Map<string, string> | null;
      let unreadable: string | undefined;
      if (isRecord(entry.outcome) && Array.isArray(entry.outcome.skillsApplied)) {
        statuses = parseClaims(entry.outcome.skillsApplied);
      } else {
        try {
          statuses = parseClaims(
            parseSkillTrailers(
              git(root, "log", "--reverse", "--format=%B", `${base}..${entry.head}`),
            ),
          );
        } catch {
          statuses = null;
          unreadable = `Skill claims of ${label} are unknown: its commits could not be read.`;
        }
      }
      tie({
        label,
        roles,
        head: base,
        after: lastAccept,
        index,
        statuses,
        ...(unreadable !== undefined ? { unreadable } : {}),
      });
      lastAccept = index;
      continue;
    }

    if (command !== "review" || !isRecord(entry.review) || !Array.isArray(entry.review.coverage)) {
      continue;
    }
    for (const item of entry.review.coverage) {
      if (!isRecord(item) || typeof item.role !== "string" || typeof item.head !== "string") {
        continue;
      }
      const { role, head: reviewedHead } = item;
      const last = lastReports.get(role);
      // A report resubmitted without a new brief or dispatch replaces the claims of the one before it.
      const resubmitted =
        last?.head === reviewedHead &&
        !rows.some(
          ({ prepared }) =>
            holds(prepared.role, [role]) && prepared.index > last.index && prepared.index < index,
        ) &&
        !recorded.some(
          (item) =>
            holds(item.role, [role]) &&
            Date.parse(item.recordedAt) > Date.parse(entries[last.index]!.at) &&
            Date.parse(item.recordedAt) <= Date.parse(entry.at),
        );
      const after = resubmitted ? last.after : (last?.index ?? -1);
      tie({
        label: `the ${role} review (${reviewedHead.slice(0, 7)})`,
        roles: [role],
        head: reviewedHead,
        after,
        index,
        statuses: parseClaims(item.skills_applied),
      });
      lastReports.set(role, { head: reviewedHead, after, index });
    }
  }
  return new Map([...perRole].map(([row, claims]) => [row, mergeClaims([...claims.values()])]));
}

/** One worker read a skill for all its roles, so it applied the skill if one of them did. */
function mergeClaims(claims: readonly RowClaims[]): RowClaims {
  const readable = claims.flatMap(({ statuses }) => (statuses ? [statuses] : []));
  const statuses = new Map<string, string>();
  for (const [name, status] of readable.flatMap((entries) => [...entries])) {
    if (statuses.get(name) !== "applied") {
      statuses.set(name, status);
    }
  }
  const untied = claims.find((claim) => claim.untied !== undefined)?.untied;
  return {
    statuses: readable.length > 0 ? statuses : null,
    ...(untied !== undefined ? { untied } : {}),
  };
}

const NON_EVIDENCE_ROLES = new Set(["user", "human", "system", "developer"]);

/** Steps whose workers have to find their way in the code. */
export const CODEGRAPH_STEPS = new Set([
  "task",
  "check-plan",
  "review",
  "fix-ci",
  "fix-review",
  "fix",
]);

function normalizeTranscriptRole(role: string | null): string | null {
  const trimmed = role?.trim().toLowerCase() ?? "";
  return trimmed.length > 0 ? trimmed : null;
}

/**
 * Count the CodeGraph lookups that a worker made. Only real tool calls count: text that quotes one,
 * such as a brief or a tool's output, is a string and stays unparsed. A transcript can hold one call
 * in several records, so calls with the same ID count once. Each call without an ID counts.
 */
function countCodegraphCalls(entries: readonly OrcaTranscriptEntry[]): CodegraphCalls {
  const calls: CodegraphCalls = { mcp: 0, shell: 0 };
  const seen = new Set<string>();
  /** Whether an earlier record had this call. Orca, and the records of a Claude session, each name the ID differently. */
  const repeated = (value: Record<string, unknown>): boolean => {
    const id = [value.callId, value.toolUseId, value.id].find(
      (entry): entry is string => typeof entry === "string" && entry.length > 0,
    );
    if (id === undefined) {
      return false;
    }
    const known = seen.has(id);
    seen.add(id);
    return known;
  };
  const walk = (value: unknown): void => {
    if (Array.isArray(value)) {
      value.forEach(walk);
      return;
    }
    if (!isRecord(value)) {
      return;
    }
    const input = [value.input, value.args, value.arguments].find(isRecord);
    if (typeof value.name !== "string" || input === undefined) {
      Object.values(value).forEach(walk);
      return;
    }
    if (repeated(value)) {
      return;
    }
    if (
      value.name.endsWith("codegraph_explore") ||
      (value.name === "call_mcp_tool" && String(input.ToolName).includes("codegraph_explore"))
    ) {
      calls.mcp += 1;
    } else if (/\bcodegraph explore\b/.test(String(input.command ?? input.CommandLine))) {
      calls.shell += 1;
    }
  };
  for (const entry of entries) {
    if (NON_EVIDENCE_ROLES.has(normalizeTranscriptRole(entry.role) ?? "")) {
      continue;
    }
    try {
      walk(JSON.parse(entry.raw));
    } catch {
      // Plain text has no tool calls.
    }
  }
  return calls;
}

function extractVerifiableTranscriptText(entries: readonly OrcaTranscriptEntry[]): string[] {
  const texts: string[] = [];
  for (const entry of entries) {
    const role = normalizeTranscriptRole(entry.role);
    if (role !== null && NON_EVIDENCE_ROLES.has(role)) {
      continue;
    }
    if (role === null) {
      const filtered = entry.text
        .split(/\r?\n/)
        .filter((line) => !INJECTED_LINE_RE.test(line))
        .join("\n")
        .trim();
      if (filtered.length > 0) {
        texts.push(filtered);
      }
      continue;
    }
    if (entry.text.trim().length > 0) {
      texts.push(entry.text);
    }
  }
  return texts;
}

function hasSkillEvidence(
  skill: { name: string; path: string },
  verifiableTexts: readonly string[],
): boolean {
  if (verifiableTexts.length === 0) {
    return false;
  }
  const normalizedPath = skill.path.replaceAll("\\", "/");
  const segments = normalizedPath.split("/").filter(Boolean);
  const parentSuffix =
    segments.length >= 2
      ? `${segments[segments.length - 2]}/${segments[segments.length - 1]}`
      : null;
  const suffixRe = parentSuffix
    ? new RegExp(`(?:^|[^A-Za-z0-9._-])${escapeRegExp(parentSuffix)}(?:$|[^A-Za-z0-9._-])`)
    : null;
  const escapedName = escapeRegExp(skill.name);
  const skillFieldRe = new RegExp(
    `["']?skill["']?\\s*[:=]\\s*["']?${escapedName}(?:$|[^A-Za-z0-9._:-])`,
    "i",
  );
  const slashInvokeRe = new RegExp(
    `(?:^|[\\s"'\`(\\[])/${escapedName}(?:$|[\\s"'\`),.;!\\]])`,
    "i",
  );

  for (const chunk of verifiableTexts) {
    const normalizedChunk = chunk.replaceAll("\\", "/");
    if (normalizedPath.length > 0 && normalizedChunk.includes(normalizedPath)) {
      return true;
    }
    if (suffixRe !== null && suffixRe.test(normalizedChunk)) {
      return true;
    }
    if (skillFieldRe.test(chunk) || slashInvokeRe.test(chunk)) {
      return true;
    }
  }
  return false;
}

function determineSkillVerdict(input: {
  required: boolean;
  claimedStatus: string | null;
  transcriptAvailable: boolean;
  truncated?: boolean;
  claimUntied?: boolean;
  evidenceFound: boolean;
}): SkillAuditVerdict {
  if (!input.transcriptAvailable) {
    return "transcript_unavailable";
  }
  if (input.claimedStatus === "not_applicable") {
    return "not_applicable_claimed";
  }
  if (input.evidenceFound) {
    return "verified";
  }
  if (input.truncated || input.claimUntied) {
    return "transcript_unavailable";
  }
  if (input.claimedStatus === "applied") {
    return "unverified_claim";
  }
  return input.required ? "missed_required" : "missed_recommended";
}

/**
 * Find the dispatch that ran a prepared brief. Re-preparing at one head reuses the spec path, so a
 * dispatch recorded before the next brief of that step and role is preferred over other matches.
 */
function matchRecordedDispatch(
  prepared: PreparedDispatchEvent,
  all: readonly PreparedDispatchEvent[],
  recorded: readonly RecordedDispatch[],
  usedIds: Set<string>,
): RecordedDispatch | null {
  const next = all.find(
    (item) =>
      item.index > prepared.index && item.step === prepared.step && item.role === prepared.role,
  );
  const from = Date.parse(prepared.at);
  const to = next ? Date.parse(next.at) : Infinity;
  const inTime = (item: RecordedDispatch): boolean => {
    const time = Date.parse(item.recordedAt);
    return time >= from && time < to;
  };
  if (prepared.specFile.length > 0) {
    const sameSpec = recorded.filter((item) => isSameSpec(item.specFile, prepared.specFile));
    const bySpec = sameSpec.find(inTime) ?? sameSpec[0];
    if (bySpec) {
      usedIds.add(bySpec.dispatchId);
      return bySpec;
    }
  }
  const sameRole = recorded.filter(
    (item) =>
      !usedIds.has(item.dispatchId) &&
      item.step === prepared.step &&
      item.role === prepared.role &&
      item.specFile === undefined,
  );
  const byRole = sameRole.findLast(inTime) ?? sameRole.at(-1);
  if (byRole) {
    usedIds.add(byRole.dispatchId);
  }
  return byRole ?? null;
}

/**
 * Keep one row per recorded dispatch: the last brief prepared before it started, because that is
 * the one it read. Briefs without a recorded dispatch all stay.
 */
function onePerDispatch(rows: readonly AuditRow[]): AuditRow[] {
  const kept = new Map<string, AuditRow>();
  for (const row of rows) {
    const { prepared, matched } = row;
    if (
      matched &&
      (!kept.has(matched.dispatchId) || Date.parse(prepared.at) <= Date.parse(matched.recordedAt))
    ) {
      kept.set(matched.dispatchId, row);
    }
  }
  return rows.filter((row) => !row.matched || kept.get(row.matched.dispatchId) === row);
}

/** Perform deterministic Layer 3 skill-attestation verification across worker transcripts. */
export function auditRetro(
  root: string,
  selector?: string,
  options?: { maxPages?: number; orcaRunner?: OrcaRunner; resolved?: RetroResolution },
): RetroAuditResult {
  const resolved = options?.resolved ?? resolveRetro(root, selector, { noOrca: true });
  const warnings: string[] = [...resolved.warnings];
  const emptySummary: RetroAuditResult["summary"] = {
    dispatchesAudited: 0,
    verified: 0,
    unverifiedClaim: 0,
    missedRequired: 0,
    notApplicableClaimed: 0,
    transcriptUnavailable: 0,
  };

  if (resolved.kind === "pr") {
    warnings.push("PR-only retrospective has no local run history or dispatch records to audit.");
    return {
      selector: selector ?? null,
      pr: { number: resolved.pr.number, url: resolved.pr.url },
      summary: emptySummary,
      codegraph: { used: 0, unused: 0, unknown: 0 },
      dispatches: [],
      warnings,
    };
  }

  let historyEntries: HistoryEvent[];
  if (resolved.kind === "live") {
    const merged = readMergedRunHistory(resolved.historyPaths);
    historyEntries = merged.entries;
  } else {
    const rawArchive = readFileSync(resolved.archivePath, "utf8");
    const parsed = parseArchiveHistory(
      rawArchive.length > 0 ? ((JSON.parse(rawArchive) as RetroArchive).history ?? "") : "",
    );
    historyEntries = parsed.entries;
    if (historyEntries.length === 0 && resolved.historyPaths.length > 0) {
      historyEntries = readMergedRunHistory(resolved.historyPaths).entries;
    }
  }

  const preparedDispatches = extractPreparedDispatches(historyEntries);
  const allRecorded = collectAllRecordedDispatches(resolved.recordedDispatches, historyEntries);
  const claimsRoot = resolved.kind === "live" ? resolved.root : root;
  const usedIds = new Set<string>();
  const rows: AuditRow[] = preparedDispatches.map((prepared) => ({
    prepared,
    matched: matchRecordedDispatch(prepared, preparedDispatches, allRecorded, usedIds),
  }));
  const claims = tieClaims(claimsRoot, resolved.run, historyEntries, rows, allRecorded, warnings);

  const summary: RetroAuditResult["summary"] = { ...emptySummary };
  const codegraphTotals: RetroAuditResult["codegraph"] = { used: 0, unused: 0, unknown: 0 };
  const dispatches: RetroAuditResult["dispatches"] = [];

  for (const row of onePerDispatch(rows)) {
    const { prepared, matched } = row;
    const allSkills = [
      ...prepared.requiredSkills.map((s) => ({ ...s, required: true })),
      ...prepared.recommendedSkills.map((s) => ({ ...s, required: false })),
    ];
    if (allSkills.length > 0) {
      summary.dispatchesAudited += 1;
    }
    const dispatchId = matched?.dispatchId ?? null;
    let transcriptAvailable = false;
    let truncated = false;
    let reason: string | undefined;
    let verifiableTexts: string[] = [];
    let codegraph: CodegraphCalls | null = null;

    if (dispatchId === null) {
      reason = "no recorded dispatchId";
    } else {
      const transcript = readOrcaWorkerTranscript(dispatchId, {
        source: "transcript",
        ...(options?.maxPages !== undefined ? { maxPages: options.maxPages } : {}),
        runner: options?.orcaRunner,
      });
      if (transcript.available) {
        transcriptAvailable = true;
        truncated = transcript.truncated;
        let entries = transcript.entries;

        // When Orca's worker-read left out or clipped earlier turns, try resolving the
        // full local session JSONL via `orca search <dispatchId>` before flagging missing reads.
        // Later sessions, such as a retro, may mention the dispatch; only its own session counts.
        if (truncated) {
          const searchResult = searchOrcaSessions(dispatchId, {
            path: claimsRoot,
            sort: "newest",
            runner: options?.orcaRunner,
          });
          let resolvedFull = false;
          for (const hit of searchResult.hits) {
            if (hit.sourcePath === null) {
              continue;
            }
            const local = readLocalSessionTranscript(hit.sourcePath, dispatchId);
            if (local.available) {
              entries = local.entries;
              truncated = false;
              resolvedFull = true;
              break;
            }
          }
          if (!resolvedFull) {
            if (transcript.warning) {
              warnings.push(transcript.warning);
            }
            reason = transcript.warning ?? "transcript head truncated";
          }
        } else if (transcript.warning) {
          warnings.push(transcript.warning);
        }

        verifiableTexts = extractVerifiableTranscriptText(entries);
        codegraph = truncated ? null : countCodegraphCalls(entries);
      } else {
        if (transcript.warning) {
          warnings.push(transcript.warning);
        }
        reason = transcript.reason ?? transcript.warning ?? "transcript unavailable";
      }
    }

    if (CODEGRAPH_STEPS.has(prepared.step)) {
      const key =
        codegraph === null ? "unknown" : codegraph.mcp + codegraph.shell > 0 ? "used" : "unused";
      codegraphTotals[key] += 1;
    }

    const rowClaims = claims.get(row);
    const skills: RetroAuditSkill[] = [];
    for (const skill of allSkills) {
      const claimUntied =
        rowClaims?.untied !== undefined && (rowClaims.statuses?.has(skill.name) ?? true);
      const claimedStatus = claimUntied ? null : (rowClaims?.statuses?.get(skill.name) ?? null);
      if (claimUntied) {
        reason ??= rowClaims.untied;
      }
      const evidenceFound = transcriptAvailable && hasSkillEvidence(skill, verifiableTexts);
      const verdict = determineSkillVerdict({
        required: skill.required,
        claimedStatus,
        transcriptAvailable,
        truncated,
        claimUntied,
        evidenceFound,
      });

      switch (verdict) {
        case "verified":
          summary.verified += 1;
          break;
        case "unverified_claim":
          summary.unverifiedClaim += 1;
          break;
        case "missed_required":
          summary.missedRequired += 1;
          break;
        case "not_applicable_claimed":
          summary.notApplicableClaimed += 1;
          break;
        case "transcript_unavailable":
          summary.transcriptUnavailable += 1;
          break;
        case "missed_recommended":
          // Excluded from failure counts per spec §4.2.
          break;
      }

      skills.push({
        name: skill.name,
        path: skill.path,
        required: skill.required,
        claimedStatus,
        evidenceFound,
        verdict,
      });
    }

    dispatches.push({
      dispatchId,
      step: prepared.step,
      role: prepared.role,
      agent: matched?.agent ?? prepared.agent,
      specFile: prepared.specFile,
      transcriptAvailable,
      truncated,
      ...(reason !== undefined ? { reason } : {}),
      codegraph,
      skills,
    });
  }

  return {
    selector: selector ?? null,
    pr: { number: resolved.pr.number, url: resolved.pr.url },
    summary,
    codegraph: codegraphTotals,
    dispatches,
    warnings,
  };
}

function validateReportPath(reportPath: string, config: ServoConfig): string {
  const retrosDir = normalizeDir(config.paths.retrosDir);
  requireCondition(
    typeof reportPath === "string" &&
      reportPath.length > 0 &&
      !reportPath.includes("\0") &&
      !reportPath.includes("\\"),
    `Invalid report path: ${reportPath}.`,
  );
  requireCondition(
    !isAbsolute(reportPath) && !reportPath.startsWith("/"),
    `Invalid report path: ${reportPath} must be relative.`,
  );
  const segments = reportPath.split("/");
  requireCondition(
    !segments.includes("..") &&
      !segments.includes(".") &&
      segments.every((segment) => segment.length > 0),
    `Invalid report path: ${reportPath} contains invalid path segments.`,
  );
  requireCondition(
    reportPath.startsWith(`${retrosDir}/`) &&
      reportPath.endsWith(".md") &&
      basename(reportPath).length > 3,
    `Invalid report path: ${reportPath} must be a .md file under ${retrosDir}.`,
  );
  return reportPath;
}

function assertNoWorkingTreeSymlink(root: string, relPath: string): void {
  const segments = relPath.split("/");
  let current = root;
  for (let i = 0; i < segments.length; i += 1) {
    current = join(current, segments[i]!);
    const stat = safeLstat(current);
    if (stat === null) {
      return;
    }
    const label = segments.slice(0, i + 1).join("/");
    requireCondition(!stat.isSymbolicLink(), `Invalid report path: ${label} is a symlink.`);
    if (i === segments.length - 1) {
      requireCondition(stat.isFile(), `Invalid report path: ${relPath} is not a regular file.`);
    } else {
      requireCondition(stat.isDirectory(), `Invalid report path: ${label} is not a directory.`);
    }
  }
}

function assertCommittedRegularFile(root: string, relPath: string): void {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const prefix = segments.slice(0, i + 1).join("/");
    const isLeaf = i === segments.length - 1;
    let entry: string;
    try {
      entry = git(root, "ls-tree", "HEAD", "--", prefix).trim();
    } catch {
      throw new Error(`Retro report is not committed on HEAD: ${relPath}.`);
    }
    requireCondition(entry.length > 0, `Retro report is not committed on HEAD: ${relPath}.`);
    const mode = entry.split(/\s+/, 1)[0];
    requireCondition(mode !== "120000", `Invalid report path: ${prefix} is a symlink.`);
    if (isLeaf) {
      requireCondition(
        mode === "100644" || mode === "100755",
        `Invalid report path: ${relPath} is not a regular file.`,
      );
    } else {
      requireCondition(mode === "040000", `Invalid report path: ${prefix} is not a directory.`);
    }
  }
}

function assertNoSymlinkBelowBases(rawPath: string, root: string, label: string): string {
  requireCondition(
    typeof rawPath === "string" && rawPath.trim().length > 0 && !rawPath.includes("\0"),
    `Invalid ${label} path: ${rawPath}.`,
  );
  const resolved = isAbsolute(rawPath) ? resolve(rawPath) : resolve(root, rawPath);
  const leafStat = safeLstat(resolved);
  requireCondition(leafStat !== null, `${label} file does not exist: ${rawPath}.`);
  requireCondition(!leafStat.isSymbolicLink(), `Refusing symlink ${label} file: ${rawPath}.`);
  requireCondition(leafStat.isFile(), `${label} path is not a regular file: ${rawPath}.`);

  const baseCandidates = [
    root,
    stateDirectory(root),
    stateHome(),
    tmpdir(),
    ...(existsSync("/tmp") ? ["/tmp"] : []),
  ];
  let matchedBase: string | null = null;
  let matchedRel: string | null = null;
  for (const base of baseCandidates) {
    const rel = relative(base, resolved);
    if (rel.length > 0 && !rel.startsWith("..") && !isAbsolute(rel)) {
      if (matchedRel === null || rel.length < matchedRel.length) {
        matchedBase = base;
        matchedRel = rel;
      }
      continue;
    }
    const realBase = realpathSafe(base);
    const realRel = relative(realBase, resolved);
    if (realRel.length > 0 && !realRel.startsWith("..") && !isAbsolute(realRel)) {
      if (matchedRel === null || realRel.length < matchedRel.length) {
        matchedBase = realBase;
        matchedRel = realRel;
      }
    }
  }

  if (matchedBase !== null && matchedRel !== null) {
    let cursor = matchedBase;
    const segments = matchedRel.split(/[/\\]/);
    for (let i = 0; i < segments.length; i += 1) {
      cursor = join(cursor, segments[i]!);
      const stat = safeLstat(cursor);
      requireCondition(stat !== null, `${label} file does not exist: ${rawPath}.`);
      requireCondition(
        !stat.isSymbolicLink(),
        `Refusing symlink component "${cursor}" in ${label} path.`,
      );
    }
  } else {
    // Fallback for paths outside repo/stateHome/tmpdir: reject any intermediate symlink below parent dirs.
    let cursor = dirname(resolved);
    while (cursor !== dirname(cursor)) {
      const stat = safeLstat(cursor);
      if (stat?.isSymbolicLink()) {
        throw new Error(`Refusing symlink component "${cursor}" in ${label} path.`);
      }
      cursor = dirname(cursor);
    }
  }

  return resolved;
}

function readRegularJsonFile(root: string, rawPath: string, label: string): unknown {
  const safePath = assertNoSymlinkBelowBases(rawPath, root, label);
  try {
    return JSON.parse(readFileSync(safePath, "utf8"));
  } catch {
    throw new Error(`Invalid JSON in ${label} file: ${rawPath}.`);
  }
}

function requireNonNegativeIntField(value: unknown, label: string): number {
  requireCondition(
    typeof value === "number" && Number.isInteger(value) && value >= 0,
    `${label} must be a non-negative integer.`,
  );
  return value;
}

function parseScoresFile(
  root: string,
  scoresPath: string,
): {
  reviewers: ReviewerScoreInput[];
  postMergeFixes: number;
  laterFallout: number;
} {
  const raw = readRegularJsonFile(root, scoresPath, "--scores");
  requireCondition(isRecord(raw), "--scores file must contain a JSON object.");

  const postMergeFixes =
    raw.postMergeFixes === undefined
      ? 0
      : requireNonNegativeIntField(raw.postMergeFixes, "--scores.postMergeFixes");
  const laterFallout =
    raw.laterFallout === undefined
      ? 0
      : requireNonNegativeIntField(raw.laterFallout, "--scores.laterFallout");

  const reviewers: ReviewerScoreInput[] = [];
  if (raw.reviewers !== undefined) {
    requireCondition(Array.isArray(raw.reviewers), "--scores.reviewers must be an array.");
    for (let i = 0; i < raw.reviewers.length; i += 1) {
      const entry = raw.reviewers[i];
      requireCondition(isRecord(entry), `--scores.reviewers[${i}] must be an object.`);
      requireCondition(
        typeof entry.role === "string" && entry.role.trim().length > 0,
        `--scores.reviewers[${i}].role must be a non-empty string.`,
      );
      const role = entry.role.trim();
      requireCondition(
        rolesOf(role).length === 1,
        `--scores.reviewers[${i}].role "${role}" names several roles. Score each on its own.`,
      );
      const confirmed = requireNonNegativeIntField(
        entry.confirmed,
        `--scores.reviewers[${i}].confirmed`,
      );
      const rawFalseAlarm = entry.falseAlarm !== undefined ? entry.falseAlarm : entry.false_alarm;
      const falseAlarm = requireNonNegativeIntField(
        rawFalseAlarm,
        `--scores.reviewers[${i}].falseAlarm`,
      );
      const missed = requireNonNegativeIntField(entry.missed, `--scores.reviewers[${i}].missed`);
      const unchecked =
        entry.unchecked === undefined
          ? 0
          : requireNonNegativeIntField(entry.unchecked, `--scores.reviewers[${i}].unchecked`);
      reviewers.push({ role, confirmed, falseAlarm, missed, unchecked });
    }
  }

  return { reviewers, postMergeFixes, laterFallout };
}

function parseAuditFile(root: string, auditPath: string): SkillAuditRecordInput[] {
  const raw = readRegularJsonFile(root, auditPath, "--audit");
  requireCondition(
    isRecord(raw) && Array.isArray(raw.dispatches),
    "--audit file must contain a JSON object with a dispatches array.",
  );
  const records: SkillAuditRecordInput[] = [];
  for (let i = 0; i < raw.dispatches.length; i += 1) {
    const dispatch = raw.dispatches[i];
    requireCondition(isRecord(dispatch), `--audit.dispatches[${i}] must be an object.`);
    requireCondition(
      typeof dispatch.role === "string" && dispatch.role.trim().length > 0,
      `--audit.dispatches[${i}].role must be a non-empty string.`,
    );
    const dispatchId =
      typeof dispatch.dispatchId === "string" && dispatch.dispatchId.trim().length > 0
        ? dispatch.dispatchId.trim()
        : null;
    requireCondition(
      Array.isArray(dispatch.skills),
      `--audit.dispatches[${i}].skills must be an array.`,
    );
    for (let j = 0; j < dispatch.skills.length; j += 1) {
      const skill = dispatch.skills[j];
      requireCondition(isRecord(skill), `--audit.dispatches[${i}].skills[${j}] must be an object.`);
      requireCondition(
        typeof skill.name === "string" && skill.name.trim().length > 0,
        `--audit.dispatches[${i}].skills[${j}].name must be a non-empty string.`,
      );
      requireCondition(
        typeof skill.required === "boolean",
        `--audit.dispatches[${i}].skills[${j}].required must be a boolean.`,
      );
      requireCondition(
        typeof skill.verdict === "string" && VALID_VERDICTS.has(skill.verdict as SkillAuditVerdict),
        `--audit.dispatches[${i}].skills[${j}].verdict is invalid.`,
      );
      records.push({
        dispatchId,
        role: dispatch.role.trim(),
        skillName: skill.name.trim(),
        required: skill.required,
        verdict: skill.verdict as SkillAuditVerdict,
      });
    }
  }
  return records;
}

function extractMechanicalMetrics(
  root: string,
  archive: RetroArchive,
  historyEntries: readonly HistoryEvent[],
  archivedAt: string,
): {
  outcome: "auto_merged" | "held_merged" | "merged_before_ready";
  startedAt: string;
  cycleSeconds: number | null;
  taskCount: number;
  planRounds: number;
  ciRounds: number;
  reviewRounds: number;
  landingLaps: number;
  blockersTotal: number;
  blockersWaived: number;
  blockersDeferred: number;
  failoverCount: number;
} {
  const { run } = archive;
  const outcome =
    archive.mergedBeforeReady === true
      ? "merged_before_ready"
      : run.landing?.hold !== undefined || !run.autoMerge
        ? "held_merged"
        : "auto_merged";

  const validTimes = historyEntries
    .map((entry) => Date.parse(entry.at))
    .filter((ms) => Number.isFinite(ms))
    .sort((a, b) => a - b);
  const cycleSeconds =
    validTimes.length >= 2
      ? Math.max(0, Math.round((validTimes[validTimes.length - 1]! - validTimes[0]!) / 1000))
      : null;
  const earliestHistory = earliestTimestampIso(historyEntries);
  const startedAt = earliestHistory ?? commitTimestampIso(root, run.start) ?? archivedAt;

  let taskCount = 0;
  if (run.planBlob) {
    try {
      const parsed = parsePlan(git(root, "cat-file", "blob", run.planBlob));
      taskCount = new Set(parsed.tasks.map((t) => t.number)).size;
    } catch {
      taskCount = 0;
    }
  }
  if (taskCount === 0) {
    const taskNumbers = new Set<string>();
    for (const entry of historyEntries) {
      if (entry.command[0] === "task" && entry.command[1] !== undefined) {
        taskNumbers.add(entry.command[1]);
      }
    }
    taskCount = taskNumbers.size;
  }

  // Deduplicate findings across review history entries and archive snapshot by (role, where, problem).
  const blockerMap = new Map<string, { waived: boolean; deferred: boolean }>();
  const recordFindings = (findings: unknown): void => {
    if (!Array.isArray(findings)) {
      return;
    }
    for (const f of findings) {
      if (!isRecord(f) || f.severity !== "blocker") {
        continue;
      }
      const key = `${String(f.role ?? "")}\0${String(f.where ?? "")}\0${String(f.problem ?? "")}`;
      const existing = blockerMap.get(key) ?? { waived: false, deferred: false };
      if (typeof f.waived === "string" && f.waived.length > 0) {
        existing.waived = true;
      }
      if (typeof f.deferred === "string" && f.deferred.length > 0) {
        existing.deferred = true;
      }
      blockerMap.set(key, existing);
    }
  };
  for (const entry of historyEntries) {
    if (entry.command[0] !== "review" || !isRecord(entry.review)) {
      continue;
    }
    recordFindings(entry.review.findings);
  }
  recordFindings(run.review?.findings);
  let blockersWaived = 0;
  let blockersDeferred = 0;
  for (const state of blockerMap.values()) {
    if (state.waived) {
      blockersWaived += 1;
    }
    if (state.deferred) {
      blockersDeferred += 1;
    }
  }

  // Distinct (provider, until) tuples across failover set events and prepared dispatch failover metadata.
  const failoverWindows = new Set<string>();
  for (const entry of historyEntries) {
    if (
      entry.command[0] === "failover" &&
      entry.command[1] === "set" &&
      isRecord(entry.outcome) &&
      typeof entry.outcome.provider === "string" &&
      typeof entry.outcome.until === "string"
    ) {
      failoverWindows.add(`${entry.outcome.provider}\0${entry.outcome.until}`);
    }
    if (
      entry.command[0] === "prepare" &&
      isRecord(entry.outcome) &&
      Array.isArray(entry.outcome.dispatches)
    ) {
      for (const d of entry.outcome.dispatches) {
        if (
          isRecord(d) &&
          isRecord(d.failover) &&
          typeof d.failover.from === "string" &&
          typeof d.failover.until === "string"
        ) {
          failoverWindows.add(`${d.failover.from}\0${d.failover.until}`);
        }
      }
    }
  }

  return {
    outcome,
    startedAt,
    cycleSeconds,
    taskCount,
    planRounds: run.rounds.plan.heads.length,
    ciRounds: run.rounds.ci.heads.length,
    reviewRounds: run.rounds.review.heads.length,
    landingLaps: run.landing?.laps ?? 0,
    blockersTotal: blockerMap.size,
    blockersWaived,
    blockersDeferred,
    failoverCount: failoverWindows.size,
  };
}

function writeTelemetryForArchive(
  root: string,
  archive: RetroArchive,
  historyEntries: readonly HistoryEvent[],
  options: {
    scores: ReturnType<typeof parseScoresFile> | null;
    skillAudits: SkillAuditRecordInput[] | undefined;
    archivedAt: string;
  },
): void {
  const metrics = extractMechanicalMetrics(root, archive, historyEntries, options.archivedAt);
  recordRunTelemetry({
    runKey: `${archive.repository}#${archive.pr.number}@${archive.run.start}`,
    repo: archive.repository,
    phase: archive.phase,
    branch: archive.run.branch,
    prNumber: archive.pr.number,
    prUrl: archive.pr.url,
    mode: archive.run.mode,
    outcome: metrics.outcome,
    startedAt: metrics.startedAt,
    archivedAt: options.archivedAt,
    cycleSeconds: metrics.cycleSeconds,
    taskCount: metrics.taskCount,
    planRounds: metrics.planRounds,
    ciRounds: metrics.ciRounds,
    reviewRounds: metrics.reviewRounds,
    landingLaps: metrics.landingLaps,
    blockersTotal: metrics.blockersTotal,
    blockersWaived: metrics.blockersWaived,
    blockersDeferred: metrics.blockersDeferred,
    failoverCount: metrics.failoverCount,
    ...(options.scores !== null
      ? {
          postMergeFixes: options.scores.postMergeFixes,
          laterFallout: options.scores.laterFallout,
          reviewerScores: options.scores.reviewers,
        }
      : {}),
    ...(options.skillAudits !== undefined ? { skillAudits: options.skillAudits } : {}),
    report: archive.report,
  });
}

/** Return the commit that put a merged pull request on its base branch, for any merge method. */
function viewMergeCommit(root: string, prUrl: string): string | null {
  const parsed: unknown = JSON.parse(gh(root, "pr", "view", prUrl, "--json", "mergeCommit"));
  const commit = isRecord(parsed) ? parsed.mergeCommit : null;
  return isRecord(commit) && typeof commit.oid === "string" && /^[0-9a-f]{40,64}$/.test(commit.oid)
    ? commit.oid
    : null;
}

/**
 * Require that a report already on the default branch is this delivery's own: unchanged since
 * `mergeBase`, added after the delivery's merge commit, and named for the delivery. The name is
 * what tells it from another phase's report merged after the same delivery.
 */
function assertMergedReportOfDelivery(
  root: string,
  relPath: string,
  mergeBase: string,
  source: LiveRun,
  defaultBranch: string,
): void {
  const { pr } = source;
  const label = `Retro report "${relPath}"`;
  requireCondition(
    git(root, "rev-parse", `${mergeBase}:${relPath}`) === git(root, "rev-parse", `HEAD:${relPath}`),
    `${label} must be a newly added file relative to ${defaultBranch}; this branch changed one that is already there.`,
  );
  const mergeCommit = viewMergeCommit(root, pr.url);
  requireCondition(
    mergeCommit !== null,
    `${label} is already on ${defaultBranch}, and GitHub reports no merge commit for pull request #${pr.number} to prove it was added later.`,
  );
  let containsDelivery: boolean;
  try {
    containsDelivery = isAncestor(root, mergeCommit, mergeBase);
  } catch {
    // Git fails instead of answering when the commit has not been fetched.
    containsDelivery = false;
  }
  requireCondition(
    containsDelivery,
    `${label} is already on ${defaultBranch}, but the history shared with origin/${defaultBranch} does not contain the merge commit "${mergeCommit}" of pull request #${pr.number}; fetch origin and update this branch.`,
  );
  requireCondition(
    git(root, "ls-tree", mergeCommit, "--", relPath).length === 0,
    `${label} was on ${defaultBranch} before pull request #${pr.number} merged, so it is not this delivery's report.`,
  );
  const slug = basename(relPath, ".md").replace(DATED_RETRO_RE, "");
  requireCondition(
    matchesTextSelector(slug, { phase: source.phase, branch: source.run.branch }),
    `${label} is already on ${defaultBranch} and is not named for this delivery; expected "YYYY-MM-DD-${source.phase ?? branchSlug(source.run.branch)}.md".`,
  );
}

type LiveRun = Extract<RetroResolution, { kind: "live" }>;

/** The merged run of this worktree. An archive can't be written from any other checkout. */
function resolveOwnRun(root: string, selector?: string): LiveRun {
  const source = resolveRetro(root, selector, { includeArchive: false, noOrca: true });
  requireCondition(
    source.kind === "live" && realpathSafe(source.root) === realpathSafe(root),
    "Retro archive must be run from the original phase worktree of the live run.",
  );
  return source;
}

/**
 * Write the archive and the telemetry row of a finished run. An archive that has a report is never
 * changed: the same report, or none, only refreshes the telemetry.
 */
function writeArchive(
  root: string,
  source: LiveRun,
  report: RetroArchive["report"],
  options: {
    scores: ReturnType<typeof parseScoresFile> | null;
    skillAudits: SkillAuditRecordInput[] | undefined;
    now?: Date;
  },
): { path: string; archive: RetroArchive } {
  const telemetry = {
    scores: options.scores,
    skillAudits: options.skillAudits,
    archivedAt: (options.now ?? new Date()).toISOString(),
  };
  const dir = archiveDirectory(root);
  const servoDeliveryDir = dirname(dir);
  for (const targetDir of [servoDeliveryDir, dir]) {
    const stat = safeLstat(targetDir);
    if (stat !== null) {
      requireCondition(
        !stat.isSymbolicLink() && stat.isDirectory(),
        `Refusing symlink or non-directory archive path at "${targetDir}".`,
      );
    }
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const path = join(dir, `${encodeURIComponent(source.repository)}-${source.pr.number}.json`);

  const existingStat = safeLstat(path);
  if (existingStat !== null) {
    requireCondition(
      !existingStat.isSymbolicLink() && existingStat.isFile(),
      `Refusing non-regular archive file at "${path}".`,
    );
    let saved: RetroArchive;
    try {
      saved = JSON.parse(readFileSync(path, "utf8")) as RetroArchive;
    } catch {
      throw new Error(`Existing archive file is corrupted or malformed JSON: "${path}".`);
    }
    requireCondition(
      isRecord(saved) && isRecord(saved.run) && (!saved.report || isReport(saved.report)),
      `Existing archive file is malformed: "${path}".`,
    );
    requireCondition(
      saved.run.start === source.run.start,
      "A different run already uses this archive key.",
    );
    if (saved.report) {
      requireCondition(
        report === null ||
          (saved.report.path === report.path && saved.report.commit === report.commit),
        "A different retrospective already uses this archive key.",
      );
      const historyParsed = parseArchiveHistory(saved.history ?? "");
      writeTelemetryForArchive(root, saved, historyParsed.entries, telemetry);
      return { path, archive: saved };
    }
  }

  const mergedHistory = readMergedRunHistory(source.historyPaths);
  const archive: RetroArchive = {
    repository: source.repository,
    phase: source.phase,
    pr: { url: source.pr.url, number: source.pr.number },
    run: source.run,
    dispatches: source.recordedDispatches,
    history: mergedHistory.rawJsonl,
    report,
    ...(source.mergedBeforeReady ? { mergedBeforeReady: true } : {}),
  };

  // Before the file, because the cleanup check takes an archive as proof that nothing is missing.
  writeTelemetryForArchive(root, archive, mergedHistory.entries, telemetry);
  const tempPath = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  try {
    writeFileSync(tempPath, `${JSON.stringify(archive, null, 2)}\n`, {
      encoding: "utf8",
      mode: 0o600,
      flush: true,
    });
    renameSync(tempPath, path);
  } catch (err) {
    rmSync(tempPath, { force: true });
    throw err;
  }
  return { path, archive };
}

/** Archive a committed retro report on a separate branch and record run telemetry atomically. */
export function archiveRetro(
  root: string,
  reportPath: string,
  selector?: string,
  options?: { scoresPath?: string; auditPath?: string; now?: Date },
): RetroArchive {
  const config = loadConfig(root);
  const safeReportPath = validateReportPath(reportPath, config);
  assertNoWorkingTreeSymlink(root, safeReportPath);

  const source = resolveOwnRun(root, selector);

  assertCommittedRegularFile(root, safeReportPath);
  requireCondition(
    git(root, "status", "--porcelain", "--", safeReportPath).length === 0,
    `Retro report "${safeReportPath}" has uncommitted changes; commit or discard them first.`,
  );

  const reportBranch = branch(root);
  requireCondition(
    reportBranch.length > 0 && reportBranch !== "HEAD",
    "Retro archive cannot run on a detached HEAD; switch to a separate docs/retro-<slug> branch.",
  );
  requireCondition(
    reportBranch !== config.defaultBranch,
    `Retro archive cannot run on "${config.defaultBranch}"; switch to a separate docs/retro-<slug> branch.`,
  );
  requireCondition(
    reportBranch !== source.run.branch,
    `Retro archive cannot run on the delivery branch "${source.run.branch}"; switch to a separate branch.`,
  );

  let mergeBase: string;
  try {
    mergeBase = git(root, "merge-base", `origin/${config.defaultBranch}`, "HEAD").trim();
  } catch {
    mergeBase = source.run.base;
  }
  const addedFiles = git(
    root,
    "diff",
    "--diff-filter=A",
    "--name-only",
    "--no-renames",
    "-z",
    mergeBase,
    "HEAD",
    "--",
    safeReportPath,
  )
    .split("\0")
    .filter(Boolean);
  if (!addedFiles.includes(safeReportPath)) {
    assertMergedReportOfDelivery(root, safeReportPath, mergeBase, source, config.defaultBranch);
  }

  const scores =
    options?.scoresPath !== undefined ? parseScoresFile(root, options.scoresPath) : null;
  const skillAudits =
    options?.auditPath !== undefined ? parseAuditFile(root, options.auditPath) : undefined;

  const report = { path: safeReportPath, commit: head(root) };
  return writeArchive(root, source, report, { scores, skillAudits, now: options?.now }).archive;
}

/** Archive the finished run of this worktree. A report that its archive already has stays. */
export function archiveRun(
  root: string,
  options?: { now?: Date },
): { path: string; archive: RetroArchive } {
  const source = resolveOwnRun(root);
  return writeArchive(root, source, null, { scores: null, skillAudits: undefined, ...options });
}

/** Read-only 7-point teardown check delegating to `validateWorkspaceRemoval`. */
export function checkCleanup(fromRoot: string, phase: string): CleanupCheckResult {
  return validateWorkspaceRemoval(fromRoot, phase);
}
