import { realpathSync } from "node:fs";

import { git } from "../adapters/git.ts";
import { findPr } from "../adapters/github.ts";
import { listOrcaWorkers, type OrcaRunner, type OrcaWorkerSummary } from "../adapters/orca.ts";
import { repoKey } from "./approvals.ts";
import { queueHealth, type QueueHealth } from "./check.ts";
import { currentClaim, type Activity } from "./claim.ts";
import { loadBaseConfig } from "./config.ts";
import { deliveries, isPlanning, usedSlots } from "./deliveries.ts";
import { failoverStatus, type FailoverStatus } from "./failover.ts";
import { parsePlan, parseSpec } from "./plan.ts";
import { loadQueue, type WaitingCard } from "./queue.ts";
import { listLeases, type ExclusiveLeaseRow, type PortBlockRow } from "./resources.ts";
import { load, runLandsAfter, status, type PullRequestLike, type Run } from "./run.ts";
import { listWorkspaces, type DeliveryMode, type PhaseWorkspace } from "./workspace.ts";

const LANDS_AFTER_SENTINELS = new Set(["none", "n/a"]);

export interface FleetClaimSummary {
  owner: string;
  activity: Activity;
  session: string;
}

export interface FleetWorkspaceEntry {
  phase: string;
  branch: string;
  mode: DeliveryMode;
  root: string;
  spec: string | null;
  plan: string | null;
  card: string | null;
  active: boolean;
  done: boolean;
  dirty: boolean | null;
  nextStep: string | null;
  itemId: string | null;
  /** What the card waits for from its owner. It uses no slot meanwhile. */
  waiting: WaitingCard | null;
  /** Whether it makes its plan while it waits for a slot. */
  planning: boolean;
  pr: PullRequestLike | null;
  landsAfter: string[];
  claim: FleetClaimSummary | null;
  portBlock: PortBlockRow | null;
  leases: ExclusiveLeaseRow[];
  activeWorkers: {
    dispatchId: string;
    taskId: string | null;
    state: string;
    liveness: string | null;
  }[];
  error?: string;
}

export interface FleetOverview {
  repoRoot: string;
  repoName: string;
  maxConcurrent: number;
  activeDeliveries: number;
  availableSlots: number;
  workspaces: FleetWorkspaceEntry[];
  leases: {
    portBlocks: PortBlockRow[];
    exclusive: ExclusiveLeaseRow[];
  };
  failover: FailoverStatus;
  /** What `servo next` did in the last 24 hours, or `null` if a run can't be read. */
  queue: QueueHealth | null;
  warnings: string[];
}

function normalizeRoot(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function readRegularHeadFile(root: string, path: string): string | null {
  if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes("\0")) {
    return null;
  }
  const segments = path.split("/");
  if (segments.some((seg) => seg.length === 0 || seg === "." || seg === "..")) {
    return null;
  }
  for (let i = 0; i < segments.length; i++) {
    const prefix = segments.slice(0, i + 1).join("/");
    const isLeaf = i === segments.length - 1;
    let entry: string;
    try {
      entry = git(root, "ls-tree", "HEAD", "--", prefix).trim();
    } catch {
      return null;
    }
    if (entry.length === 0) {
      return null;
    }
    const mode = entry.split(/\s+/, 1)[0];
    if (mode === "120000") {
      return null;
    }
    if (isLeaf ? mode !== "100644" && mode !== "100755" : mode !== "040000") {
      return null;
    }
  }
  try {
    return git(root, "show", `HEAD:${path}`);
  } catch {
    return null;
  }
}

function readWorkspaceLandsAfter(ws: PhaseWorkspace): string[] {
  const sources: { path: string; kind: "spec" | "plan" }[] = [];
  if (ws.spec) {
    sources.push({ path: ws.spec, kind: "spec" });
  }
  if (ws.plan) {
    sources.push({ path: ws.plan, kind: "plan" });
  }
  const seen = new Set<string>();
  const entries: string[] = [];
  for (const source of sources) {
    const content = readRegularHeadFile(ws.root, source.path);
    if (content === null) {
      continue;
    }
    const headers =
      source.kind === "spec" ? parseSpec(content).headers : parsePlan(content).headers;
    for (const raw of headers.landsAfter) {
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

function redactClaim(root: string): FleetClaimSummary | null {
  const claim = currentClaim(root);
  if (!claim) {
    return null;
  }
  // Explicitly copy only non-secret fields; never expose claim.token.
  return {
    owner: claim.owner,
    activity: claim.activity,
    session: claim.session,
  };
}

function groupActiveWorkers(workers: readonly OrcaWorkerSummary[]): Map<
  string,
  {
    dispatchId: string;
    taskId: string | null;
    state: string;
    liveness: string | null;
  }[]
> {
  const byWorkspace = new Map<
    string,
    {
      dispatchId: string;
      taskId: string | null;
      state: string;
      liveness: string | null;
    }[]
  >();
  for (const worker of workers) {
    if (!worker.active || worker.workspacePath === null) {
      continue;
    }
    const summary = {
      dispatchId: worker.dispatchId,
      taskId: worker.taskId,
      state: worker.state,
      liveness: worker.liveness,
    };
    const existing = byWorkspace.get(worker.workspacePath);
    if (existing) {
      existing.push(summary);
    } else {
      byWorkspace.set(worker.workspacePath, [summary]);
    }
  }
  return byWorkspace;
}

/** Build a read-only portfolio overview across all registered phase workspaces, leases, workers, and provider cooldowns. */
export function gatherFleet(
  root: string,
  options?: {
    noGithub?: boolean;
    now?: Date;
    findPr?: (root: string, run: Run) => PullRequestLike | null;
    orcaRunner?: OrcaRunner;
  },
): FleetOverview {
  const config = loadBaseConfig(root);
  const repoRoot = repoKey(root);
  const warnings: string[] = [];

  const leases = listLeases(root, { all: true, now: options?.now });
  const failover = failoverStatus({ config, now: options?.now });
  const workersResult = listOrcaWorkers({ runner: options?.orcaRunner });
  if (workersResult.warning) {
    warnings.push(workersResult.warning);
  }

  const portBlockByRoot = new Map<string, PortBlockRow>();
  for (const block of leases.portBlocks) {
    portBlockByRoot.set(normalizeRoot(block.worktreePath), block);
  }

  const leasesByRoot = new Map<string, ExclusiveLeaseRow[]>();
  for (const lease of leases.exclusive) {
    const key = normalizeRoot(lease.worktreePath);
    const existing = leasesByRoot.get(key);
    if (existing) {
      existing.push(lease);
    } else {
      leasesByRoot.set(key, [lease]);
    }
  }

  const queue = loadQueue(root);
  const activeWorkersByRoot = groupActiveWorkers(workersResult.workers);
  const prLookup = options?.noGithub ? () => null : (options?.findPr ?? findPr);

  const workspaces: FleetWorkspaceEntry[] = listWorkspaces(root).map((ws) => {
    const wsRoot = normalizeRoot(ws.root);
    const entry: FleetWorkspaceEntry = {
      phase: ws.phase,
      branch: ws.branch,
      mode: ws.mode,
      root: wsRoot,
      spec: ws.spec ?? null,
      plan: ws.plan ?? null,
      card: ws.card ?? null,
      active: false,
      done: false,
      dirty: null,
      nextStep: null,
      itemId: null,
      waiting: null,
      planning: false,
      pr: null,
      landsAfter: [],
      claim: null,
      portBlock: portBlockByRoot.get(wsRoot) ?? null,
      leases: leasesByRoot.get(wsRoot) ?? [],
      activeWorkers: activeWorkersByRoot.get(wsRoot) ?? [],
    };

    try {
      entry.claim = redactClaim(ws.root);
      const run = load(ws.root);
      if (run) {
        entry.active = !run.done;
        entry.done = run.done;
        entry.spec = run.spec ?? entry.spec;
        entry.plan = run.plan ?? entry.plan;
        entry.itemId = run.itemId ?? null;
        entry.waiting =
          (entry.active && queue.waiting.find((card) => card.worktree === wsRoot)) || null;
        entry.planning = isPlanning(run, entry.waiting);
        entry.landsAfter = runLandsAfter(ws.root, run);
        const runStatus = status(ws.root, prLookup);
        if (runStatus) {
          entry.dirty = runStatus.dirty;
          entry.nextStep = runStatus.next.step;
          entry.pr = runStatus.pr;
        }
      } else {
        entry.landsAfter = readWorkspaceLandsAfter(ws);
      }
    } catch (error: unknown) {
      entry.error = error instanceof Error ? error.message : String(error);
    }

    return entry;
  });

  const maxConcurrent = config.concurrency.maxDeliveries;
  const activeDeliveries = workspaces.filter((ws) => ws.active).length;
  let availableSlots = 0;
  let health: QueueHealth | null = null;
  try {
    const now = options?.now ?? new Date();
    const used = usedSlots(deliveries(root, queue), queue, { now });
    availableSlots = Math.max(0, maxConcurrent - used);
    health = queueHealth(root, now);
  } catch (error: unknown) {
    const reason = error instanceof Error ? error.message : String(error);
    warnings.push(`Free slots are unknown, because a run can't be read: ${reason}`);
  }

  return {
    repoRoot,
    repoName: config.name,
    maxConcurrent,
    activeDeliveries,
    availableSlots,
    workspaces,
    leases: {
      portBlocks: leases.portBlocks,
      exclusive: leases.exclusive,
    },
    failover,
    queue: health,
    warnings,
  };
}
