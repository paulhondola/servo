#!/usr/bin/env bun
import { existsSync, lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import { boardCheck, boardLinkSpec, boardSync, parseCardNumber } from "../src/adapters/board.ts";
import { refreshIndex, usesCodegraph } from "../src/adapters/codegraph.ts";
import { branch, git, head, isClean, requireCondition } from "../src/adapters/git.ts";
import {
  ci,
  findPr,
  issueCreate,
  mergedPrs,
  ready,
  tickTakesOver,
  type IssueKind,
} from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import {
  acquireClaim,
  releaseClaim,
  withClaim,
  type Activity,
  type WriteGuard,
} from "../src/core/claim.ts";
import { getAgentContext, getHelpPayload, overviewUsage } from "../src/core/cli-schema.ts";
import {
  componentAnswer,
  componentAsk,
  componentConfirm,
  specPrAnswer,
  specPrAsk,
} from "../src/core/component.ts";
import { loadBaseConfig, type BoardStatusKey, type ServoConfig } from "../src/core/config.ts";
import { gatherContext } from "../src/core/context.ts";
import { clearFailover, failoverStatus, setFailover } from "../src/core/failover.ts";
import { gatherFleet } from "../src/core/fleet.ts";
import { listOrcaWorkers } from "../src/adapters/orca.ts";
import { checkNext, nextAction, previewNext } from "../src/core/check.ts";
import { gatherFacts, releaseFix, retryAction, settlePosted } from "../src/core/next.ts";
import { park, unpark } from "../src/core/park.ts";
import { waitingCard } from "../src/core/queue.ts";
import { land, landAnswer, landAsk, update } from "../src/core/land.ts";
import { mergeAnswer, mergeAsk } from "../src/core/merge.ts";
import { parsePlan, parseSpec } from "../src/core/plan.ts";
import { prepare, prepareRetro, summarizePrepareOutcome } from "../src/core/prepare.ts";
import {
  acquireLease,
  listLeases,
  recoverStaleLeases,
  releaseLease,
} from "../src/core/resources.ts";
import {
  archiveRetro,
  archiveRun,
  auditRetro,
  checkCleanup,
  resolveRetro,
} from "../src/core/retro.ts";
import { review } from "../src/core/review.ts";
import {
  bindItem,
  draftPlan,
  fix,
  inferArtifactKind,
  load,
  note,
  recordDispatch,
  registerPhasePlan,
  remember,
  round,
  runTakesOver,
  start,
  status,
  task,
  validateWorkspaceArtifact,
  type Review,
  type RoundKind,
} from "../src/core/run.ts";
import { runSetup } from "../src/core/setup.ts";
import { checkAllSkills, parseSkillTrailers, resolveSkillsForRole } from "../src/core/skills.ts";
import { queryStats } from "../src/core/telemetry.ts";
import { addWatch, bumpWatch, listWatch, removeWatch } from "../src/core/watch.ts";
import {
  bindWorkspacePlan,
  bindWorkspaceSpec,
  ensureWorkspace,
  listWorkspaces,
  phaseWorkspace,
  registerCurrentWorkspace,
  removeWorkspace,
  renameWorkspace,
  stateDirectory,
  workspaceRoots,
  type DeliveryMode,
  type PhaseWorkspace,
} from "../src/core/workspace.ts";

const ACTIVITIES = new Set<Activity>(["phase", "deliver", "retro", "cleanup"]);
const CLI_BOARD_STATUSES: Record<string, BoardStatusKey> = {
  backlog: "backlog",
  ready: "ready",
  in_progress: "inProgress",
  in_review: "inReview",
  done: "done",
};
const ISSUE_KINDS = new Set<IssueKind>(["later", "bug", "enhancement"]);

function readBodyFile(bodyFilePath: string): string {
  if (bodyFilePath === "-") {
    return readFileSync(0, "utf8");
  }
  const fullPath = resolve(process.cwd(), bodyFilePath);
  let stat: ReturnType<typeof lstatSync>;
  try {
    stat = lstatSync(fullPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`Body file "${bodyFilePath}" does not exist.`, { cause: error });
    }
    throw new Error(`Could not inspect body file "${bodyFilePath}".`, { cause: error });
  }
  requireCondition(!stat.isSymbolicLink(), `Invalid --body-file: "${bodyFilePath}" is a symlink.`);
  requireCondition(stat.isFile(), `Invalid --body-file: "${bodyFilePath}" is not a regular file.`);
  return readFileSync(fullPath, "utf8");
}

function parseBoardCheckArgs(args: string[]): { card: string; key?: string } {
  const usage = "Usage: servo board check <card> [--key <card-key>].";
  let card: string | undefined;
  let key: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--key") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      key = value;
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for board check: ${arg}. ${usage}`);
    requireCondition(card === undefined, usage);
    card = arg;
  }
  requireCondition(card !== undefined, usage);
  return { card, ...(key !== undefined ? { key } : {}) };
}

function parseBoardSyncArgs(args: string[]): {
  card: string;
  statusKey?: BoardStatusKey;
  unblock: boolean;
} {
  const usage =
    "Usage: servo board sync <card> [--status <backlog|ready|in_progress|in_review|done>] [--unblock].";
  let card: string | undefined;
  let statusKey: BoardStatusKey | undefined;
  let unblock = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--status") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      const mapped = CLI_BOARD_STATUSES[value];
      requireCondition(
        mapped !== undefined,
        `Invalid --status "${value}"; expected one of: ${Object.keys(CLI_BOARD_STATUSES).join(", ")}.`,
      );
      statusKey = mapped;
      i += 1;
      continue;
    }
    if (arg === "--unblock") {
      unblock = true;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for board sync: ${arg}. ${usage}`);
    requireCondition(card === undefined, usage);
    card = arg;
  }
  requireCondition(card !== undefined, usage);
  requireCondition(
    statusKey !== undefined || unblock,
    "Specify at least one of --status or --unblock for servo board sync.",
  );
  parseCardNumber(card);
  return { card, ...(statusKey !== undefined ? { statusKey } : {}), unblock };
}

function parseIssueCreateArgs(args: string[]): {
  kind: IssueKind;
  title?: string;
  body?: string;
  items: string[];
  slug?: string;
  component?: number;
  dryRun: boolean;
} {
  const usage =
    "Usage: servo issue create <later|bug|enhancement> [--title <text>] [--body <text> | --body-file <path|->] [--item <text>]... [--slug <slug>] [--component <n>] [--dry-run].";
  const [rawKind, ...rest] = args;
  requireCondition(rawKind !== undefined && ISSUE_KINDS.has(rawKind as IssueKind), usage);
  const kind = rawKind as IssueKind;
  let title: string | undefined;
  let body: string | undefined;
  let bodyFile: string | undefined;
  const items: string[] = [];
  let slug: string | undefined;
  let component: number | undefined;
  let dryRun = false;

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--title") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && !value.startsWith("--"), usage);
      title = value;
      i += 1;
      continue;
    }
    if (arg === "--body") {
      const value = rest[i + 1];
      requireCondition(value !== undefined, usage);
      body = value;
      i += 1;
      continue;
    }
    if (arg === "--body-file") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && value.length > 0, usage);
      bodyFile = value;
      i += 1;
      continue;
    }
    if (arg === "--item") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && value.length > 0, usage);
      items.push(value);
      i += 1;
      continue;
    }
    if (arg === "--slug") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      slug = value;
      i += 1;
      continue;
    }
    if (arg === "--component") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && /^\d+$/.test(value), usage);
      const parsed = Number.parseInt(value, 10);
      requireCondition(parsed >= 1, "Component issue number must be a positive integer.");
      component = parsed;
      i += 1;
      continue;
    }
    if (arg === "--dry-run") {
      dryRun = true;
      continue;
    }
    throw new Error(`Unknown option for issue create: ${arg}. ${usage}`);
  }

  requireCondition(
    !(body !== undefined && bodyFile !== undefined),
    "Cannot combine --body and --body-file.",
  );
  const resolvedBody = bodyFile !== undefined ? readBodyFile(bodyFile) : body;
  return {
    kind,
    ...(title !== undefined ? { title } : {}),
    ...(resolvedBody !== undefined ? { body: resolvedBody } : {}),
    items,
    ...(slug !== undefined ? { slug } : {}),
    ...(component !== undefined ? { component } : {}),
    dryRun,
  };
}

function parseContextArgs(args: string[]): { areas: string[]; noGithub: boolean } {
  const usage = "Usage: servo context [--area <keyword>]... [--no-github].";
  const areas: string[] = [];
  let noGithub = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--area") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      areas.push(value);
      i += 1;
      continue;
    }
    if (arg === "--no-github") {
      noGithub = true;
      continue;
    }
    throw new Error(`Unknown option for context: ${arg}. ${usage}`);
  }
  return { areas, noGithub };
}

function tryGitRoot(cwd: string): string | null {
  try {
    const top = git(cwd, "rev-parse", "--show-toplevel").trim();
    return top.length > 0 ? top : null;
  } catch {
    return null;
  }
}

function parseLeaseAcquireArgs(args: string[]): {
  resource: string;
  ttlSeconds?: number;
  probe: boolean;
} {
  const usage = "Usage: servo lease acquire <resource> [--ttl <seconds>] [--no-probe].";
  let resource: string | undefined;
  let ttlSeconds: number | undefined;
  let probe = true;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--ttl") {
      const value = args[i + 1];
      requireCondition(value !== undefined && /^\d+$/.test(value), usage);
      const parsed = Number.parseInt(value, 10);
      requireCondition(parsed >= 1, "TTL must be a positive integer number of seconds.");
      ttlSeconds = parsed;
      i += 1;
      continue;
    }
    if (arg === "--no-probe") {
      probe = false;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for lease acquire: ${arg}. ${usage}`);
    requireCondition(resource === undefined, usage);
    resource = arg;
  }
  requireCondition(resource !== undefined && resource.length > 0, usage);
  return {
    resource,
    ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
    probe,
  };
}

function parseLeaseListArgs(args: string[]): { all: boolean } {
  const usage = "Usage: servo lease list [--all].";
  let all = false;
  for (const arg of args) {
    if (arg === "--all") {
      all = true;
      continue;
    }
    throw new Error(`Unknown option for lease list: ${arg}. ${usage}`);
  }
  return { all };
}

function parseLeaseRecoverArgs(args: string[]): {
  target: string;
  force: boolean;
  expiredOnly: boolean;
} {
  const usage = "Usage: servo lease recover [<resource|all>] [--expired-only] [--force].";
  let target: string | undefined;
  let force = false;
  let expiredOnly = false;
  for (const arg of args) {
    if (arg === "--force") {
      force = true;
      continue;
    }
    if (arg === "--expired-only") {
      expiredOnly = true;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for lease recover: ${arg}. ${usage}`);
    requireCondition(target === undefined, usage);
    target = arg;
  }
  return { target: target ?? "all", force, expiredOnly };
}

function parseFailoverSetArgs(args: string[]): {
  provider: string;
  until: string;
  reason?: string;
} {
  const usage = "Usage: servo failover set <provider> --until <iso> [--reason <text>].";
  let provider: string | undefined;
  let until: string | undefined;
  let reason: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--until") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      until = value;
      i += 1;
      continue;
    }
    if (arg === "--reason") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0, usage);
      reason = value;
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for failover set: ${arg}. ${usage}`);
    requireCondition(provider === undefined, usage);
    provider = arg;
  }
  requireCondition(provider !== undefined && until !== undefined, usage);
  return { provider, until, ...(reason !== undefined ? { reason } : {}) };
}

function parseFailoverClearArgs(args: string[]): { provider?: string } {
  const usage = "Usage: servo failover clear [<provider> | --all].";
  let provider: string | undefined;
  let clearAll = false;
  for (const arg of args) {
    if (arg === "--all") {
      clearAll = true;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for failover clear: ${arg}. ${usage}`);
    requireCondition(provider === undefined, usage);
    provider = arg;
  }
  requireCondition(
    !(provider !== undefined && clearAll),
    "Cannot combine <provider> and --all for failover clear.",
  );
  return provider !== undefined ? { provider } : {};
}

function parseFleetArgs(args: string[]): { noGithub: boolean } {
  const usage = "Usage: servo fleet [--no-github].";
  let noGithub = false;
  for (const arg of args) {
    if (arg === "--no-github") {
      noGithub = true;
      continue;
    }
    throw new Error(`Unknown option for fleet: ${arg}. ${usage}`);
  }
  return { noGithub };
}

function parsePositiveIntOption(value: string | undefined, label: string, usage: string): number {
  requireCondition(value !== undefined && /^\d+$/.test(value), usage);
  const parsed = Number.parseInt(value, 10);
  requireCondition(
    Number.isSafeInteger(parsed) && parsed >= 1,
    `${label} must be a positive integer.`,
  );
  return parsed;
}

function parseStatsArgs(args: string[]): { repo?: string; since?: string; limit?: number } {
  const usage = "Usage: servo stats [--repo <name>] [--since <iso|Nd>] [--limit <n>].";
  let repo: string | undefined;
  let since: string | undefined;
  let limit: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--repo") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      repo = value;
      i += 1;
      continue;
    }
    if (arg === "--since") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      since = value;
      i += 1;
      continue;
    }
    if (arg === "--limit") {
      const value = args[i + 1];
      requireCondition(value !== undefined && /^\d+$/.test(value), usage);
      limit = Number.parseInt(value, 10);
      i += 1;
      continue;
    }
    throw new Error(`Unknown option for stats: ${arg}. ${usage}`);
  }
  return {
    ...(repo !== undefined ? { repo } : {}),
    ...(since !== undefined ? { since } : {}),
    ...(limit !== undefined ? { limit } : {}),
  };
}

function parseWatchListArgs(args: string[]): {
  repo?: string;
  area?: string;
  readyOnly: boolean;
} {
  const usage = "Usage: servo watch list [--repo <name>] [--area <area>] [--ready].";
  let repo: string | undefined;
  let area: string | undefined;
  let readyOnly = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--repo") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      repo = value;
      i += 1;
      continue;
    }
    if (arg === "--area") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      area = value;
      i += 1;
      continue;
    }
    if (arg === "--ready") {
      readyOnly = true;
      continue;
    }
    throw new Error(`Unknown option for watch list: ${arg}. ${usage}`);
  }
  return {
    ...(repo !== undefined ? { repo } : {}),
    ...(area !== undefined ? { area } : {}),
    readyOnly,
  };
}

function parseWatchAddArgs(args: string[]): {
  lesson: string;
  repo?: string;
  area?: string;
  count?: number;
} {
  const usage = "Usage: servo watch add <lesson> [--repo <name>] [--area <area>] [--count <n>].";
  let lesson: string | undefined;
  let repo: string | undefined;
  let area: string | undefined;
  let count: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--repo") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      repo = value;
      i += 1;
      continue;
    }
    if (arg === "--area") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      area = value;
      i += 1;
      continue;
    }
    if (arg === "--count") {
      count = parsePositiveIntOption(args[i + 1], "Count", usage);
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for watch add: ${arg}. ${usage}`);
    requireCondition(lesson === undefined, usage);
    lesson = arg;
  }
  requireCondition(lesson !== undefined && lesson.length > 0, usage);
  return {
    lesson,
    ...(repo !== undefined ? { repo } : {}),
    ...(area !== undefined ? { area } : {}),
    ...(count !== undefined ? { count } : {}),
  };
}

function parseWatchBumpArgs(args: string[]): { id: string; by?: number } {
  const usage = "Usage: servo watch bump <id> [--by <n>].";
  let id: string | undefined;
  let by: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--by") {
      by = parsePositiveIntOption(args[i + 1], "Bump amount", usage);
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for watch bump: ${arg}. ${usage}`);
    requireCondition(id === undefined, usage);
    id = arg;
  }
  requireCondition(id !== undefined && id.length > 0, usage);
  return { id, ...(by !== undefined ? { by } : {}) };
}

function parseDispatchRecordArgs(args: string[]): {
  dispatchId: string;
  step: string;
  role: string;
  agent?: string;
  model?: string;
  specFile?: string;
} {
  const usage =
    "Usage: servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <agent>] [--model <model>] [--spec-file <path>].";
  let dispatchId: string | undefined;
  let step: string | undefined;
  let role: string | undefined;
  let agent: string | undefined;
  let model: string | undefined;
  let specFile: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--step") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      step = value;
      i += 1;
      continue;
    }
    if (arg === "--role") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      role = value;
      i += 1;
      continue;
    }
    if (arg === "--agent") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      agent = value;
      i += 1;
      continue;
    }
    if (arg === "--model") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      model = value;
      i += 1;
      continue;
    }
    if (arg === "--spec-file") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      specFile = isAbsolute(value) ? value : resolve(process.cwd(), value);
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for dispatch record: ${arg}. ${usage}`);
    requireCondition(dispatchId === undefined, usage);
    dispatchId = arg;
  }
  requireCondition(
    dispatchId !== undefined && dispatchId.length > 0 && step !== undefined && role !== undefined,
    usage,
  );
  return {
    dispatchId,
    step,
    role,
    ...(agent !== undefined ? { agent } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(specFile !== undefined ? { specFile } : {}),
  };
}

function parseRetroResolveArgs(args: string[]): { selector?: string; noOrca: boolean } {
  const usage = "Usage: servo retro resolve [<plan-or-PR>] [--no-orca].";
  let selector: string | undefined;
  let noOrca = false;
  for (const arg of args) {
    if (arg === "--no-orca") {
      noOrca = true;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for retro resolve: ${arg}. ${usage}`);
    requireCondition(selector === undefined, usage);
    selector = arg;
  }
  return { ...(selector !== undefined ? { selector } : {}), noOrca };
}

function parseRetroAuditArgs(args: string[]): { selector?: string; maxPages?: number } {
  const usage = "Usage: servo retro audit [<plan-or-PR>] [--max-pages <n>].";
  let selector: string | undefined;
  let maxPages: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--max-pages") {
      maxPages = parsePositiveIntOption(args[i + 1], "max-pages", usage);
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for retro audit: ${arg}. ${usage}`);
    requireCondition(selector === undefined, usage);
    selector = arg;
  }
  return {
    ...(selector !== undefined ? { selector } : {}),
    ...(maxPages !== undefined ? { maxPages } : {}),
  };
}

function parseRetroArchiveArgs(args: string[]): {
  reportPath?: string;
  selector?: string;
  scoresPath?: string;
  auditPath?: string;
} {
  const usage =
    "Usage: servo retro archive [<report-path> [<selector>] [--scores <file>] [--audit <file>]].";
  let reportPath: string | undefined;
  let selector: string | undefined;
  let scoresPath: string | undefined;
  let auditPath: string | undefined;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--scores") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      scoresPath = isAbsolute(value) ? value : resolve(process.cwd(), value);
      i += 1;
      continue;
    }
    if (arg === "--audit") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      auditPath = isAbsolute(value) ? value : resolve(process.cwd(), value);
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for retro archive: ${arg}. ${usage}`);
    if (reportPath === undefined) {
      reportPath = arg;
    } else if (selector === undefined) {
      selector = arg;
    } else {
      throw new Error(usage);
    }
  }
  requireCondition(args.length === 0 || Boolean(reportPath), usage);
  return {
    ...(reportPath !== undefined ? { reportPath } : {}),
    ...(selector !== undefined ? { selector } : {}),
    ...(scoresPath !== undefined ? { scoresPath } : {}),
    ...(auditPath !== undefined ? { auditPath } : {}),
  };
}

function parsePrepareRetroArgs(args: string[]): {
  selector?: string;
  agent?: string;
  noOrca: boolean;
} {
  const usage = "Usage: servo prepare retro [--selector <plan|PR>] [--agent <id>] [--no-orca].";
  let selector: string | undefined;
  let agent: string | undefined;
  let noOrca = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--selector") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      selector = value;
      i += 1;
      continue;
    }
    if (arg === "--agent") {
      const value = args[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      agent = value;
      i += 1;
      continue;
    }
    if (arg === "--no-orca") {
      noOrca = true;
      continue;
    }
    throw new Error(`Unknown option for prepare retro: ${arg}. ${usage}`);
  }
  return {
    ...(selector !== undefined ? { selector } : {}),
    ...(agent !== undefined ? { agent } : {}),
    noOrca,
  };
}

function printJson(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

function formatError(error: unknown): string {
  const message = error instanceof Error ? error.message : String(error);
  return message.replace(/\r?\n/g, " ").replace(/\s+/g, " ").trim();
}

function recordRefusal(root: string, token: string, argv: string[], error: unknown): void {
  const refused = formatError(error);
  try {
    withClaim(root, token, () => remember(root, argv, { refused }));
  } catch {
    // Do not pollute another writer's history when the claim check failed.
  }
}

function parseActivity(value: string | undefined): Activity {
  requireCondition(
    value !== undefined && ACTIVITIES.has(value as Activity),
    "Activity must be one of: phase, deliver, retro, cleanup.",
  );
  return value as Activity;
}

function parseSetupArgs(rest: string[]): { binDir?: string; skillDirs?: string[] } {
  let binDir: string | undefined;
  let skillDirs: string[] | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--bin-dir") {
      const value = rest[i + 1];
      requireCondition(
        value !== undefined && value.length > 0 && !value.startsWith("--"),
        "Usage: servo setup [--bin-dir <dir>] [--skill-dirs <comma-separated-dirs>].",
      );
      binDir = value;
      i += 1;
      continue;
    }
    if (arg === "--skill-dirs") {
      const value = rest[i + 1];
      requireCondition(
        value !== undefined && value.length > 0 && !value.startsWith("--"),
        "Usage: servo setup [--bin-dir <dir>] [--skill-dirs <comma-separated-dirs>].",
      );
      skillDirs = value
        .split(",")
        .map((entry) => entry.trim())
        .filter((entry) => entry.length > 0);
      requireCondition(
        skillDirs.length > 0,
        "The --skill-dirs option must list at least one directory.",
      );
      i += 1;
      continue;
    }
    throw new Error(`Unknown option for setup: ${arg}.`);
  }
  return {
    ...(binDir !== undefined ? { binDir } : {}),
    ...(skillDirs !== undefined ? { skillDirs } : {}),
  };
}

function parseInitArgs(rest: string[]): { target: string; home?: string; fast: boolean } {
  let target: string | undefined;
  let home: string | undefined;
  let fast = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--home") {
      const value = rest[i + 1];
      requireCondition(
        value !== undefined && value.length > 0 && !value.startsWith("--"),
        "Usage: servo init <kind>/<phase> [--home <abs-path>] [--fast].",
      );
      home = value;
      i += 1;
      continue;
    }
    if (arg === "--fast") {
      fast = true;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for init: ${arg}.`);
    requireCondition(
      target === undefined,
      "Usage: servo init <kind>/<phase> [--home <abs-path>] [--fast].",
    );
    target = arg;
  }
  requireCondition(
    target !== undefined,
    "Usage: servo init <kind>/<phase> [--home <abs-path>] [--fast].",
  );
  return { target, ...(home !== undefined ? { home } : {}), fast };
}

function parseWorkspaceRegisterArgs(rest: string[]): {
  target?: string;
  mode?: DeliveryMode;
  spec?: string;
  card?: string;
} {
  let target: string | undefined;
  let mode: DeliveryMode | undefined;
  let spec: string | undefined;
  let card: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--fast") {
      mode = "fast";
      continue;
    }
    if (arg === "--spec") {
      const value = rest[i + 1];
      requireCondition(
        value !== undefined && value.length > 0 && !value.startsWith("--"),
        'Usage: servo workspace register [<kind>/<phase>] [--fast] [--spec <path>] [--card "<key>, #<number>"].',
      );
      spec = value;
      i += 1;
      continue;
    }
    if (arg === "--card") {
      const value = rest[i + 1];
      requireCondition(
        value !== undefined && value.length > 0 && !value.startsWith("--"),
        'Usage: servo workspace register [<kind>/<phase>] [--fast] [--spec <path>] [--card "<key>, #<number>"].',
      );
      card = value;
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for workspace register: ${arg}.`);
    requireCondition(
      target === undefined,
      'Usage: servo workspace register [<kind>/<phase>] [--fast] [--spec <path>] [--card "<key>, #<number>"].',
    );
    target = arg;
  }
  return {
    ...(target !== undefined ? { target } : {}),
    ...(mode !== undefined ? { mode } : {}),
    ...(spec !== undefined ? { spec } : {}),
    ...(card !== undefined ? { card } : {}),
  };
}

function parseOptionalArtifactAndFlags(
  rest: string[],
  allowedFlags: readonly string[],
  usage: string,
): { artifactPath?: string; flags: Set<string> } {
  const allowed = new Set(allowedFlags);
  const flags = new Set<string>();
  let artifactPath: string | undefined;
  for (const arg of rest) {
    if (arg.startsWith("--")) {
      requireCondition(allowed.has(arg), `Unknown option: ${arg}. ${usage}`);
      flags.add(arg);
      continue;
    }
    requireCondition(artifactPath === undefined, usage);
    artifactPath = arg;
  }
  return { ...(artifactPath !== undefined ? { artifactPath } : {}), flags };
}

function parseRequiredArtifactAndFlags(
  rest: string[],
  allowedFlags: readonly string[],
  usage: string,
): { artifactPath: string; flags: Set<string> } {
  const parsed = parseOptionalArtifactAndFlags(rest, allowedFlags, usage);
  requireCondition(parsed.artifactPath !== undefined, usage);
  return { artifactPath: parsed.artifactPath, flags: parsed.flags };
}

function normalizeDirPrefix(dir: string): string {
  const normalized = dir.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  return normalized.length > 0 ? `${normalized}/` : "";
}

function assertNotOwnedByOtherWorkspace(
  root: string,
  artifactPath: string,
  kind: "spec" | "plan",
): void {
  const config = loadBaseConfig(root, load(root)?.base);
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
      return candidateBound === artifactPath;
    }
    const otherRun = load(other);
    const otherRunBound = kind === "spec" ? otherRun?.spec : otherRun?.plan;
    if (otherRunBound === artifactPath) {
      return true;
    }
    if (!existsSync(join(other, artifactPath))) {
      return false;
    }
    const base = git(other, "merge-base", `origin/${config.defaultBranch}`, "HEAD");
    return Boolean(
      git(other, "diff", "--diff-filter=A", "--name-only", base, "HEAD", "--", artifactPath),
    );
  });
  requireCondition(
    owners.length === 0,
    `Open this ${kind} in its phase workspace: ${owners.join(", ")}.`,
  );
}

function validateArtifactForCommand(
  root: string,
  artifactPath: string,
  kind: "spec" | "plan",
): void {
  const local = phaseWorkspace(root);
  const localBound = kind === "spec" ? local?.spec : local?.plan;
  if (!local || localBound !== undefined) {
    validateWorkspaceArtifact(root, artifactPath, kind);
    return;
  }
  const config = loadBaseConfig(root, load(root)?.base);
  const expectedPrefix = normalizeDirPrefix(
    kind === "spec" ? config.paths.specsDir : config.paths.plansDir,
  );
  requireCondition(
    artifactPath.length > 0 && !artifactPath.includes("\0") && !artifactPath.includes("\\"),
    `Invalid ${kind} path: ${artifactPath}.`,
  );
  requireCondition(
    !isAbsolute(artifactPath) && !artifactPath.startsWith("/"),
    `Invalid ${kind} path: ${artifactPath} must be relative.`,
  );
  const segments = artifactPath.split("/");
  requireCondition(
    !segments.includes("..") &&
      !segments.includes(".") &&
      segments.every((segment) => segment.length > 0),
    `Invalid ${kind} path: ${artifactPath} contains invalid path segments.`,
  );
  requireCondition(
    artifactPath.startsWith(expectedPrefix) &&
      artifactPath.endsWith(".md") &&
      basename(artifactPath).length > 3,
    `Invalid ${kind} path: ${artifactPath} must be a .md file under ${expectedPrefix.replace(/\/$/, "")}.`,
  );
  requireCondition(
    branch(root) === local.branch,
    `The phase's delivery branch is ${local.branch}.`,
  );
  for (let i = 1; i <= segments.length; i += 1) {
    const prefix = segments.slice(0, i).join("/");
    const treeEntry = git(root, "ls-tree", "HEAD", "--", prefix).trim();
    requireCondition(
      treeEntry.length > 0,
      `The ${kind} path "${prefix}" is not committed in HEAD.`,
    );
    const entryMode = treeEntry.split(/\s+/, 1)[0] ?? "";
    requireCondition(entryMode !== "120000", `The ${kind} path "${prefix}" must not be a symlink.`);
    if (i === segments.length) {
      requireCondition(
        entryMode === "100644" || entryMode === "100755",
        `The ${kind} file "${artifactPath}" must be a regular file.`,
      );
    } else {
      requireCondition(
        entryMode === "040000",
        `The ${kind} parent path "${prefix}" must be a directory.`,
      );
    }
  }
  assertNotOwnedByOtherWorkspace(root, artifactPath, kind);
}

function readReviewReport(reportPath: string): Review {
  const fullPath = resolve(process.cwd(), reportPath);
  let raw: string;
  try {
    raw = readFileSync(fullPath, "utf8");
  } catch {
    throw new Error(`Could not read review report file "${reportPath}".`);
  }
  try {
    return JSON.parse(raw) as Review;
  } catch {
    throw new Error(`Review report file "${reportPath}" is not valid JSON.`);
  }
}

function parseSkillsArgs(rest: string[], usage: string): { role?: string; isUi: boolean } {
  let role: string | undefined;
  let isUi = false;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--role") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      role = value;
      i += 1;
      continue;
    }
    if (arg === "--ui") {
      isUi = true;
      continue;
    }
    throw new Error(`Unknown option for skills: ${arg}. ${usage}`);
  }
  return { ...(role !== undefined ? { role } : {}), isUi };
}

function parsePrepareArgs(rest: string[]): { step?: string; agent?: string; note?: number } {
  const usage = "Usage: servo prepare [step] [--agent <spec>] [--note <n>].";
  let step: string | undefined;
  let note: number | undefined;
  let agent: string | undefined;
  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i]!;
    if (arg === "--agent") {
      const value = rest[i + 1];
      requireCondition(value !== undefined && value.length > 0 && !value.startsWith("--"), usage);
      agent = value;
      i += 1;
      continue;
    }
    if (arg === "--note") {
      const value = rest[i + 1] ?? "";
      requireCondition(/^[1-9]\d*$/.test(value), usage);
      note = Number(value);
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for prepare: ${arg}. ${usage}`);
    requireCondition(step === undefined, usage);
    step = arg;
  }
  return {
    ...(step !== undefined ? { step } : {}),
    ...(agent !== undefined ? { agent } : {}),
    ...(note !== undefined ? { note } : {}),
  };
}

function runGuarded<T>(root: string, token: string, argv: string[], operation: () => T): T {
  try {
    return withClaim(root, token, () => {
      const result = operation();
      remember(root, argv);
      return result;
    });
  } catch (error) {
    recordRefusal(root, token, argv, error);
    throw error;
  }
}

/** Build the index of a new workspace. Planning goes on without one, so a failure only warns. */
function withIndex(
  workspace: PhaseWorkspace,
): PhaseWorkspace & { codegraph?: "ready" | "missing"; warning?: string } {
  if (!usesCodegraph(workspace.root)) {
    return workspace;
  }
  try {
    refreshIndex(workspace.root);
    return { ...workspace, codegraph: "ready" };
  } catch (error) {
    const warning = error instanceof Error ? error.message : String(error);
    return { ...workspace, codegraph: "missing", warning };
  }
}

/** Archive a run whose merge is already recorded. The merge counts, whatever goes wrong here. */
function archiveLanded(root: string, token: string): { path: string } | { warning: string } {
  try {
    return { path: withClaim(root, token, () => archiveRun(root)).path };
  } catch (error) {
    return { warning: error instanceof Error ? error.message : String(error) };
  }
}

function runCommitAcceptCommand<T>(
  root: string,
  token: string,
  argv: string[],
  operation: () => T,
): T {
  try {
    return withClaim(root, token, () => {
      const prevHead = load(root)?.head;
      const result = operation();
      const skillsApplied = prevHead
        ? parseSkillTrailers(git(root, "log", "--reverse", "--format=%B", `${prevHead}..HEAD`))
        : [];
      remember(root, argv, skillsApplied.length > 0 ? { outcome: { skillsApplied } } : undefined);
      return result;
    });
  } catch (error) {
    recordRefusal(root, token, argv, error);
    throw error;
  }
}

const GREENFLAG_USAGE =
  "Usage: servo greenflag <spec-or-plan> [--fast] [--review-plan] [--chat] | --component <n> [--ask | --item <id>] | --component <n> --pr <pr> <--ask | --item <id>>.";

async function confirmOnTty(prompt: string): Promise<boolean> {
  process.stderr.write(prompt);
  const reader = Bun.stdin.stream().getReader();
  const chunks: Uint8Array[] = [];
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      const newlineIdx = value.indexOf(0x0a);
      if (newlineIdx !== -1) {
        chunks.push(value.subarray(0, newlineIdx));
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const answer = Buffer.concat(chunks).toString("utf8").trim().toLowerCase();
  return answer === "y" || answer === "yes";
}

async function runComponentGreenFlag(root: string, rest: string[]): Promise<unknown> {
  const [flag, number, ...options] = rest;
  const pr = options[0] === "--pr" ? (options.splice(0, 2)[1] ?? "") : null;
  const [mode, itemId, ...more] = options;
  requireCondition(pr === null || (/^[1-9]\d*$/.test(pr) && mode !== undefined), GREENFLAG_USAGE);
  requireCondition(
    flag === "--component" && /^[1-9]\d*$/.test(number ?? "") && more.length === 0,
    GREENFLAG_USAGE,
  );
  const component = Number(number);
  if (mode === undefined) {
    return componentConfirm(root, component, (summary) =>
      confirmOnTty(`${summary}\nGrant auto-merge green flag? [y/N] `),
    );
  }
  if (mode === "--ask" && itemId === undefined) {
    return pr === null ? componentAsk(root, component) : specPrAsk(root, component, Number(pr));
  }
  requireCondition(mode === "--item" && itemId !== undefined, GREENFLAG_USAGE);
  return pr === null
    ? componentAnswer(root, component, itemId)
    : specPrAnswer(root, component, Number(pr), itemId);
}

async function runGreenFlag(root: string, rest: string[]): Promise<unknown> {
  if (rest.includes("--component")) {
    return runComponentGreenFlag(root, rest);
  }
  const { artifactPath, flags } = parseRequiredArtifactAndFlags(
    rest,
    ["--fast", "--review-plan", "--chat"],
    GREENFLAG_USAGE,
  );
  const fast = flags.has("--fast");
  const mode: DeliveryMode = fast ? "fast" : "full";
  const kind: "spec" | "plan" = fast ? "plan" : "spec";
  const reviewPlan = flags.has("--review-plan");
  const chat = flags.has("--chat");

  requireCondition(
    !(fast && reviewPlan),
    "The --review-plan flag is only supported for full-mode spec approvals.",
  );

  if (!chat) {
    requireCondition(
      Boolean(process.stdin.isTTY && process.stdout.isTTY),
      "Interactive TTY confirmation is required to grant auto-merge.",
    );
  }

  requireCondition(isClean(root), "The checkout has uncommitted changes.");
  const local = phaseWorkspace(root);
  if (local) {
    requireCondition(
      local.mode === mode,
      `This workspace is registered for "${local.mode}" mode, not "${mode}" mode.`,
    );
  }

  validateArtifactForCommand(root, artifactPath, kind);
  const content = git(root, "show", `HEAD:${artifactPath}`);

  let allowedRuleFiles: string[];
  let summaryLines: string[];
  if (mode === "full") {
    const spec = parseSpec(content);
    allowedRuleFiles = spec.headers.ruleFiles;
    const ruleFiles = allowedRuleFiles.length > 0 ? allowedRuleFiles.join(", ") : "none";
    const landsAfter =
      spec.headers.landsAfter.length > 0 ? spec.headers.landsAfter.join(", ") : "none";
    summaryLines = [
      "Green-flag handoff summary:",
      `  Mode: full`,
      `  Spec: ${artifactPath}`,
      `  reviewPlan: ${reviewPlan}`,
      `  Rule files changed: ${ruleFiles}`,
      `  Lands after: ${landsAfter}`,
    ];
  } else {
    const plan = parsePlan(content);
    requireCondition(
      plan.tasks.length > 0 &&
        plan.stray === 0 &&
        plan.tasks.every((item) => item.marks.length > 0),
      "Every box must sit under a numbered task, and every task needs a box.",
    );
    allowedRuleFiles = plan.headers.ruleFiles;
    const ruleFiles = allowedRuleFiles.length > 0 ? allowedRuleFiles.join(", ") : "none";
    const landsAfter =
      plan.headers.landsAfter.length > 0 ? plan.headers.landsAfter.join(", ") : "none";
    summaryLines = [
      "Green-flag handoff summary:",
      `  Mode: fast`,
      `  Plan: ${artifactPath}`,
      `  Tasks: ${plan.tasks.length}`,
      `  Rule files changed: ${ruleFiles}`,
      `  Lands after: ${landsAfter}`,
    ];
  }

  const currentBranch = branch(root);
  const artifactBlob = git(root, "rev-parse", `HEAD:${artifactPath}`).trim();
  const currentHead = head(root);

  const bindIfNeeded = (): void => {
    if (!local) {
      return;
    }
    if (mode === "full" && !local.spec) {
      bindWorkspaceSpec(root, artifactPath);
    } else if (mode === "fast" && !local.plan) {
      bindWorkspacePlan(root, artifactPath);
    }
  };

  if (chat) {
    const record = recordApproval({
      root,
      artifactPath,
      mode,
      autoMerge: false,
      reviewPlan,
      allowedRuleFiles,
      source: "chat",
      expectedBlob: artifactBlob,
      expectedBranch: currentBranch,
      expectedHead: currentHead,
    });
    bindIfNeeded();
    return record;
  }

  process.stderr.write(
    [
      ...summaryLines,
      `  Artifact blob: ${artifactBlob}`,
      `  HEAD: ${currentHead}`,
      "  autoMerge: true",
      "",
    ].join("\n"),
  );

  requireCondition(
    await confirmOnTty("Grant auto-merge green flag? [y/N] "),
    "Green-flag approval cancelled.",
  );

  const record = recordApproval({
    root,
    artifactPath,
    mode,
    autoMerge: true,
    reviewPlan,
    allowedRuleFiles,
    source: "tty",
    expectedBlob: artifactBlob,
    expectedBranch: currentBranch,
    expectedHead: currentHead,
  });
  bindIfNeeded();
  return record;
}

/** A worker of the old writer would edit the worktree together with the new one's. */
function requireNoWorker(root: string, force: boolean): void {
  const { available, workers, warning } = listOrcaWorkers();
  const worktree = realpathSync(root);
  const alive = workers.filter((worker) => worker.active && worker.workspacePath === worktree);
  requireCondition(
    alive.length === 0,
    `This worktree still has a live worker: ${alive.map((worker) => worker.dispatchId).join(", ")}.`,
  );
  requireCondition(
    available || force,
    `Servo can't tell whether a worker is alive here (${warning}). Pass --force once you have checked.`,
  );
}

function runNext(root: string, args: readonly string[]): unknown {
  const job = args.includes("--backup") ? "backup" : "main";
  const [mode, id, ...more] = args.filter((arg) => arg !== "--backup");
  const usage =
    "Usage: servo next [--check] [--backup], servo next --dry-run, servo next --posted <id> [--item <n>], servo next --retry <id>, or servo next --release <id>.";
  if (mode === undefined) {
    return nextAction(root, { job });
  }
  if (mode === "--check" && id === undefined) {
    const result = checkNext(root, { job });
    // Orca's precheck starts a chat on exit 0 and skips the run on anything else.
    process.exitCode = result.needed ? 0 : 1;
    return result;
  }
  requireCondition(job === "main", usage);
  if (mode === "--posted" && more[0] === "--item" && more.length === 2) {
    requireCondition(/^\d+$/.test(id ?? ""), usage);
    return settlePosted(root, Number(id), { item: more[1]! });
  }
  requireCondition(more.length === 0, usage);
  if (mode === "--dry-run" && id === undefined) {
    return previewNext(root, gatherFacts(root));
  }
  const act = { "--posted": settlePosted, "--retry": retryAction, "--release": releaseFix }[
    mode ?? ""
  ];
  requireCondition(act && /^\d+$/.test(id ?? ""), usage);
  return act(root, Number(id));
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [command, ...rest] = argv;
  requireCondition(command !== undefined && command.length > 0, overviewUsage());

  if (command === "--help" || command === "-h") {
    printJson(getHelpPayload());
    return;
  }

  if (rest.length === 1 && (rest[0] === "--help" || rest[0] === "-h")) {
    printJson(getHelpPayload(command));
    return;
  }

  if (command === "setup") {
    const { binDir, skillDirs } = parseSetupArgs(rest);
    const repoRoot = resolve(import.meta.dir, "..");
    printJson(runSetup({ repoRoot, binDir, skillDirs }));
    return;
  }

  if (command === "agent-context") {
    requireCondition(rest.length === 0, "Usage: servo agent-context.");
    printJson(getAgentContext());
    return;
  }

  if (command === "help") {
    requireCondition(rest.length <= 1, "Usage: servo help [<command>].");
    printJson(getHelpPayload(rest[0]));
    return;
  }

  const token = process.env.SERVO_CLAIM ?? "";

  if (command === "failover") {
    const [sub, ...args] = rest;
    if (sub === "set") {
      const { provider, until, reason } = parseFailoverSetArgs(args);
      const maybeRoot = tryGitRoot(process.cwd());
      printJson(
        setFailover(provider, {
          until,
          ...(reason !== undefined ? { reason } : {}),
          ...(maybeRoot !== null ? { root: maybeRoot, claimToken: token } : {}),
        }),
      );
      return;
    }
    if (sub === "clear") {
      const { provider } = parseFailoverClearArgs(args);
      printJson(clearFailover(provider));
      return;
    }
    if (sub === "status" && args.length === 0) {
      const maybeRoot = tryGitRoot(process.cwd());
      let config: ServoConfig | undefined;
      if (maybeRoot !== null) {
        const currentRun = load(maybeRoot);
        config = loadBaseConfig(maybeRoot, currentRun?.base, currentRun?.allowedRuleFiles);
      }
      printJson(failoverStatus(config !== undefined ? { config } : undefined));
      return;
    }
    throw new Error(
      "Usage: servo failover <set <provider> --until <iso> [--reason <text>]|clear [<provider> | --all]|status>.",
    );
  }

  if (command === "lease") {
    const [sub, ...args] = rest;
    if (sub === "acquire") {
      const { resource, ttlSeconds, probe } = parseLeaseAcquireArgs(args);
      const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
      printJson(
        acquireLease(root, resource, {
          ...(ttlSeconds !== undefined ? { ttlSeconds } : {}),
          probe,
        }),
      );
      return;
    }
    if (sub === "release" && args.length === 1 && !args[0]!.startsWith("--")) {
      const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();
      printJson(releaseLease(root, args[0]!));
      return;
    }
    if (sub === "list") {
      const { all } = parseLeaseListArgs(args);
      const maybeRoot = tryGitRoot(process.cwd());
      requireCondition(
        maybeRoot !== null || all,
        "Outside a git repository, pass --all to list all leases.",
      );
      printJson(listLeases(maybeRoot, { all }));
      return;
    }
    if (sub === "recover") {
      const { target, force, expiredOnly } = parseLeaseRecoverArgs(args);
      const maybeRoot = tryGitRoot(process.cwd());
      printJson(recoverStaleLeases(maybeRoot, target, { force, expiredOnly }));
      return;
    }
    throw new Error(
      "Usage: servo lease <acquire <resource> [--ttl <seconds>] [--no-probe]|release <resource|all>|list [--all]|recover [<resource|all>] [--expired-only] [--force]>.",
    );
  }

  if (command === "stats") {
    printJson(queryStats(parseStatsArgs(rest)));
    return;
  }

  if (command === "watch") {
    const [sub, ...args] = rest;
    if (sub === "list") {
      printJson(listWatch(parseWatchListArgs(args)));
      return;
    }
    if (sub === "add") {
      const { lesson, repo, area, count } = parseWatchAddArgs(args);
      printJson(
        addWatch(lesson, {
          ...(repo !== undefined ? { repo } : {}),
          ...(area !== undefined ? { area } : {}),
          ...(count !== undefined ? { count } : {}),
        }),
      );
      return;
    }
    if (sub === "bump") {
      const { id, by } = parseWatchBumpArgs(args);
      printJson(bumpWatch(id, by !== undefined ? { by } : undefined));
      return;
    }
    if (
      sub === "remove" &&
      args.length === 1 &&
      args[0]!.length > 0 &&
      !args[0]!.startsWith("--")
    ) {
      printJson(removeWatch(args[0]!));
      return;
    }
    throw new Error(
      "Usage: servo watch <list [--repo <name>] [--area <area>] [--ready]|add <lesson> [--repo <name>] [--area <area>] [--count <n>]|bump <id> [--by <n>]|remove <id>>.",
    );
  }

  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();

  switch (command) {
    case "init": {
      const { target, home, fast } = parseInitArgs(rest);
      printJson(withIndex(ensureWorkspace(root, target, home, fast ? "fast" : undefined)));
      return;
    }

    case "workspace": {
      const [sub, ...args] = rest;
      if (sub === "register") {
        const parsed = parseWorkspaceRegisterArgs(args);
        printJson(withIndex(registerCurrentWorkspace(root, parsed)));
        return;
      }
      if (sub === "current" && args.length === 0) {
        printJson(phaseWorkspace(root));
        return;
      }
      if (sub === "list" && args.length === 0) {
        printJson(listWorkspaces(root));
        return;
      }
      if (sub === "rename" && args.length === 1) {
        printJson(withClaim(root, token, () => renameWorkspace(root, args[0]!)));
        return;
      }
      if (sub === "remove" && args.length === 1) {
        removeWorkspace(root, args[0]!);
        printJson({ ok: true, phase: args[0]! });
        return;
      }
      throw new Error(
        'Usage: servo workspace <register [<kind>/<phase>] [--fast] [--spec <path>] [--card "<key>, #<number>"]|current|list|rename <phase>|remove <phase>>.',
      );
    }

    case "claim": {
      const [sub, ...args] = rest;
      if (sub === "acquire" && args.length === 2) {
        const activity = parseActivity(args[0]);
        printJson(acquireClaim(root, activity, args[1]!, undefined, token || undefined));
        return;
      }
      if (
        sub === "recover" &&
        (args.length === 3 || (args.length === 4 && args[3] === "--force"))
      ) {
        const activity = parseActivity(args[1]);
        requireNoWorker(root, args[3] === "--force");
        printJson(acquireClaim(root, activity, args[2]!, args[0]!));
        return;
      }
      if (sub === "release" && args.length === 0) {
        releaseClaim(root, token);
        printJson({ ok: true });
        return;
      }
      throw new Error(
        "Usage: servo claim <acquire <activity> <session>|recover <owner> <activity> <session> [--force]|release>.",
      );
    }

    case "plan": {
      const [sub, ...args] = rest;
      if (sub === "check" && args.length === 1) {
        printJson(draftPlan(root, args[0]!));
        return;
      }
      if (sub === "bind" && args.length === 2) {
        const [planPath, checkedSha] = args;
        runGuarded(root, token, argv, () => registerPhasePlan(root, planPath!, checkedSha!));
        printJson({ ok: true, plan: planPath, checked: checkedSha });
        return;
      }
      throw new Error("Usage: servo plan <check <plan>|bind <plan> <checked-sha>>.");
    }

    case "greenflag": {
      printJson(await runGreenFlag(root, rest));
      return;
    }

    case "start": {
      const usage = "Usage: servo start [<spec-or-plan>] [--now | --accept [--new-spec]].";
      const { artifactPath, flags } = parseOptionalArtifactAndFlags(
        rest,
        ["--now", "--accept", "--new-spec"],
        usage,
      );
      requireCondition(!flags.has("--now") || flags.size === 1, usage);
      const result = runGuarded(root, token, argv, () => {
        if (artifactPath !== undefined) {
          const local = phaseWorkspace(root);
          const baseConfig = loadBaseConfig(root, load(root)?.base);
          const kind = inferArtifactKind(artifactPath, baseConfig, local?.mode);
          validateArtifactForCommand(root, artifactPath, kind);
        }
        const started = start(root, artifactPath, {
          accept: flags.has("--accept"),
          newSpec: flags.has("--new-spec"),
          skipQueue: flags.has("--now"),
        });
        const local = phaseWorkspace(root);
        if (local) {
          if (started.mode === "full" && started.spec && !local.spec) {
            bindWorkspaceSpec(root, started.spec);
          } else if (started.mode === "fast" && started.plan && !local.plan) {
            bindWorkspacePlan(root, started.plan);
          }
        }
        return started;
      });
      const waiting = waitingCard(root);
      printJson({ ...result, ...(waiting ? { waiting } : {}) });
      return;
    }

    case "status": {
      requireCondition(rest.length === 0, "Usage: servo status.");
      printJson(status(root, findPr, mergedPrs));
      return;
    }

    case "skills": {
      const [sub, ...args] = rest;
      if (sub === "check") {
        const usage = "Usage: servo skills check [--role <role>] [--ui].";
        const { role, isUi } = parseSkillsArgs(args, usage);
        const currentRun = load(root);
        const activeRun = currentRun && !currentRun.done ? currentRun : null;
        const config = loadBaseConfig(root, activeRun?.base, activeRun?.allowedRuleFiles);
        const report = checkAllSkills(root, config, {
          role,
          isUi,
          repo: activeRun
            ? { baseRev: activeRun.base, allowedRuleFiles: activeRun.allowedRuleFiles }
            : undefined,
        });
        printJson(report);
        if (!report.ok) {
          const missing = report.missingRequired.map((entry) => entry.name).join(", ");
          process.stderr.write(`Missing required skill(s): ${missing}.\n`);
          process.exitCode = 1;
        }
        return;
      }
      if (sub === "resolve") {
        const usage = "Usage: servo skills resolve --role <role> [--ui].";
        const { role, isUi } = parseSkillsArgs(args, usage);
        requireCondition(role !== undefined, usage);
        const currentRun = load(root);
        const activeRun = currentRun && !currentRun.done ? currentRun : null;
        const config = loadBaseConfig(root, activeRun?.base, activeRun?.allowedRuleFiles);
        printJson(
          resolveSkillsForRole(root, config, role, {
            isUi,
            strictRequired: true,
            repo: {
              materializeDir: join(stateDirectory(root), "specs", "skills"),
              useCheckoutFallback: !activeRun,
              ...(activeRun
                ? { baseRev: activeRun.base, allowedRuleFiles: activeRun.allowedRuleFiles }
                : {}),
            },
          }),
        );
        return;
      }
      throw new Error(
        "Usage: servo skills <check [--role <role>] [--ui]|resolve --role <role> [--ui]>.",
      );
    }

    case "prepare": {
      if (rest[0] === "retro") {
        const { selector, agent, noOrca } = parsePrepareRetroArgs(rest.slice(1));
        printJson(
          prepareRetro(root, {
            ...(selector !== undefined ? { selector } : {}),
            ...(agent !== undefined ? { agent } : {}),
            noOrca,
            promptsRoot: resolve(import.meta.dir, "..", "prompts"),
          }),
        );
        return;
      }
      const { step, agent, note } = parsePrepareArgs(rest);
      try {
        const manifest = withClaim(root, token, () => {
          const prepared = prepare(root, {
            step,
            agent,
            note,
            findPr,
            mergedPrs,
            promptsRoot: resolve(import.meta.dir, "..", "prompts"),
          });
          remember(root, argv, { outcome: summarizePrepareOutcome(prepared) });
          return prepared;
        });
        printJson(manifest);
      } catch (error) {
        recordRefusal(root, token, argv, error);
        throw error;
      }
      return;
    }

    case "dispatch": {
      const [sub, ...args] = rest;
      if (sub === "record") {
        const parsed = parseDispatchRecordArgs(args);
        try {
          // recordDispatch() logs via remember() internally, so avoid double-logging with runGuarded.
          const recorded = withClaim(root, token, () => recordDispatch(root, parsed));
          printJson(recorded);
        } catch (error) {
          recordRefusal(root, token, argv, error);
          throw error;
        }
        return;
      }
      throw new Error(
        "Usage: servo dispatch record <dispatch-id> --step <step> --role <role> [--agent <agent>] [--model <model>] [--spec-file <path>].",
      );
    }

    case "retro": {
      const [sub, ...args] = rest;
      if (sub === "resolve") {
        const { selector, noOrca } = parseRetroResolveArgs(args);
        printJson(resolveRetro(root, selector, { noOrca }));
        return;
      }
      if (sub === "audit") {
        const { selector, maxPages } = parseRetroAuditArgs(args);
        printJson(auditRetro(root, selector, maxPages !== undefined ? { maxPages } : undefined));
        return;
      }
      if (sub === "archive") {
        const { reportPath, selector, scoresPath, auditPath } = parseRetroArchiveArgs(args);
        const archived = withClaim(root, token, () =>
          reportPath === undefined
            ? archiveRun(root).archive
            : archiveRetro(root, reportPath, selector, {
                ...(scoresPath !== undefined ? { scoresPath } : {}),
                ...(auditPath !== undefined ? { auditPath } : {}),
              }),
        );
        printJson(archived);
        return;
      }
      if (
        sub === "check-cleanup" &&
        args.length === 1 &&
        args[0]!.length > 0 &&
        !args[0]!.startsWith("--")
      ) {
        printJson(checkCleanup(root, args[0]!));
        return;
      }
      throw new Error(
        "Usage: servo retro <resolve [<plan-or-PR>] [--no-orca]|audit [<plan-or-PR>] [--max-pages <n>]|archive [<report-path> [<selector>] [--scores <file>] [--audit <file>]]|check-cleanup <phase>>.",
      );
    }

    case "task": {
      requireCondition(rest.length === 1 && /^\d+$/.test(rest[0]!), "Usage: servo task <n>.");
      const taskNumber = Number(rest[0]!);
      printJson(runCommitAcceptCommand(root, token, argv, () => task(root, taskNumber)));
      return;
    }

    case "fix": {
      requireCondition(rest.length === 0, "Usage: servo fix.");
      printJson(runCommitAcceptCommand(root, token, argv, () => fix(root)));
      return;
    }

    case "note": {
      requireCondition(rest.length >= 1, "Usage: servo note <text>.");
      const text = rest.join(" ");
      printJson(runGuarded(root, token, argv, () => note(root, text)));
      return;
    }

    case "round": {
      const [kind, ...flags] = rest;
      requireCondition(
        kind === "plan" || kind === "ci" || kind === "review",
        "Usage: servo round <plan|ci|review> [--extra].",
      );
      let extra = false;
      for (const flag of flags) {
        requireCondition(flag === "--extra", "Usage: servo round <plan|ci|review> [--extra].");
        extra = true;
      }
      printJson(runGuarded(root, token, argv, () => round(root, kind as RoundKind, { extra })));
      return;
    }

    case "ci": {
      let whole = false;
      let once = false;
      for (const flag of rest) {
        if (flag === "--wait") {
          whole = true;
        } else if (flag === "--once") {
          once = true;
        } else {
          throw new Error("Usage: servo ci [--wait | --once].");
        }
      }
      requireCondition(!(once && whole), "Cannot combine --once and --wait.");
      const guard: WriteGuard = (operation) => withClaim(root, token, operation);
      try {
        withClaim(root, token, () => undefined);
        const outcome = await ci(root, { write: guard, bind: guard, whole, once });
        const meta =
          outcome.result === "passed" || outcome.result === "failed" ? undefined : { outcome };
        withClaim(root, token, () => remember(root, argv, meta));
        printJson(outcome);
        if (
          outcome.result !== "passed" &&
          outcome.result !== "review" &&
          !(once && outcome.result === "pending")
        ) {
          process.exitCode = 1;
        }
      } catch (error) {
        recordRefusal(root, token, argv, error);
        throw error;
      }
      return;
    }

    case "board": {
      const [sub, ...args] = rest;
      if (sub === "check") {
        const { card, key } = parseBoardCheckArgs(args);
        printJson(boardCheck(root, card, key !== undefined ? { key } : undefined));
        return;
      }
      if (sub === "sync") {
        const { card, statusKey, unblock } = parseBoardSyncArgs(args);
        printJson(boardSync(root, card, statusKey, { unblock }));
        return;
      }
      if (sub === "link-spec" && args.length === 2) {
        printJson(boardLinkSpec(root, args[0]!, args[1]!));
        return;
      }
      throw new Error(
        "Usage: servo board <check <card> [--key <card-key>]|sync <card> [--status <backlog|ready|in_progress|in_review|done>] [--unblock]|link-spec <component> <spec-path>>.",
      );
    }

    case "issue": {
      const [sub, ...args] = rest;
      if (sub === "create") {
        const parsed = parseIssueCreateArgs(args);
        printJson(issueCreate(root, parsed));
        return;
      }
      if (sub === "takeover" && args.length === 0) {
        const currentRun = load(root);
        requireCondition(currentRun !== null, "No delivery run exists for this workspace.");
        printJson(tickTakesOver(root, runTakesOver(root, currentRun)));
        return;
      }
      throw new Error(
        "Usage: servo issue <create <later|bug|enhancement> [--title <text>] [--body <text> | --body-file <path|->] [--item <text>]... [--slug <slug>] [--component <n>] [--dry-run]|takeover>.",
      );
    }

    case "context": {
      const { areas, noGithub } = parseContextArgs(rest);
      printJson(gatherContext(root, { areas, noGithub }));
      return;
    }

    case "item": {
      const [sub, ...args] = rest;
      if (sub === "bind" && args.length === 1) {
        printJson(runGuarded(root, token, argv, () => bindItem(root, args[0]!)));
        return;
      }
      throw new Error("Usage: servo item bind <id>.");
    }

    case "park": {
      const usage = "Usage: servo park --item <id> --why <text> [--rest | --flaky <issue>].";
      const [first, item, second, why, mode, issue, ...more] = rest;
      requireCondition(
        first === "--item" && item && second === "--why" && why && more.length === 0,
        usage,
      );
      requireCondition(
        mode === "--flaky" ? /^[1-9]\d*$/.test(issue ?? "") : issue === undefined,
        usage,
      );
      requireCondition(mode === undefined || mode === "--rest" || mode === "--flaky", usage);
      const flaky = mode === "--flaky" ? Number(issue) : undefined;
      const options = { item, why, rest: mode === "--rest", flaky };
      printJson(runGuarded(root, token, argv, () => park(root, options)));
      return;
    }

    case "unpark": {
      requireCondition(rest.length === 0, "Usage: servo unpark.");
      printJson(runGuarded(root, token, argv, () => unpark(root)));
      return;
    }

    case "next": {
      printJson(runNext(root, rest));
      return;
    }

    case "review": {
      requireCondition(rest.length === 1, "Usage: servo review <report.json>.");
      const reportPath = rest[0]!;
      const result = runGuarded(root, token, argv, () => {
        const report = readReviewReport(reportPath);
        return review(root, report);
      });
      printJson(result);
      return;
    }

    case "ready": {
      requireCondition(rest.length === 0, "Usage: servo ready.");
      const guard: WriteGuard = (operation) => withClaim(root, token, operation);
      try {
        withClaim(root, token, () => undefined);
        const result = await ready(root, { write: guard });
        withClaim(root, token, () => remember(root, argv));
        printJson(result);
      } catch (error) {
        recordRefusal(root, token, argv, error);
        throw error;
      }
      return;
    }

    case "update": {
      requireCondition(rest.length === 0, "Usage: servo update.");
      printJson(runGuarded(root, token, argv, () => update(root)));
      return;
    }

    case "land": {
      const [flag, itemId, ...more] = rest;
      if (flag === "--ask" && itemId === undefined) {
        printJson(landAsk(root));
        return;
      }
      requireCondition(
        flag === undefined || (flag === "--item" && itemId !== undefined && more.length === 0),
        "Usage: servo land [--ask | --item <id>].",
      );
      const landed = runGuarded(root, token, argv, () =>
        itemId ? landAnswer(root, itemId) : land(root),
      );
      printJson(load(root)?.done ? { ...landed, archived: archiveLanded(root, token) } : landed);
      return;
    }

    case "merge": {
      const [number, flag, itemId, ...more] = rest;
      requireCondition(
        /^[1-9]\d*$/.test(number ?? "") &&
          more.length === 0 &&
          (flag === "--ask" ? itemId === undefined : flag === "--item" && itemId !== undefined),
        "Usage: servo merge <pr> <--ask | --item <id>>.",
      );
      const pr = Number(number);
      printJson(itemId === undefined ? mergeAsk(root, pr) : mergeAnswer(root, pr, itemId));
      return;
    }

    case "fleet": {
      const { noGithub } = parseFleetArgs(rest);
      printJson(gatherFleet(root, { noGithub }));
      return;
    }

    default:
      throw new Error(`Unknown command "${command}".`);
  }
}

try {
  await main();
} catch (error) {
  process.stderr.write(`${formatError(error)}\n`);
  process.exitCode = 1;
}
