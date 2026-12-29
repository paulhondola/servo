#!/usr/bin/env bun
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";

import { branch, git, head, isClean, requireCondition } from "../src/adapters/git.ts";
import { ci, findPr, ready } from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import {
  acquireClaim,
  releaseClaim,
  withClaim,
  type Activity,
  type WriteGuard,
} from "../src/core/claim.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import { land, update } from "../src/core/land.ts";
import { parsePlan, parseSpec } from "../src/core/plan.ts";
import { prepare, summarizePrepareOutcome } from "../src/core/prepare.ts";
import { review } from "../src/core/review.ts";
import {
  draftPlan,
  fix,
  inferArtifactKind,
  load,
  note,
  registerPhasePlan,
  remember,
  round,
  start,
  status,
  task,
  validateWorkspaceArtifact,
  type Review,
  type RoundKind,
} from "../src/core/run.ts";
import { runSetup } from "../src/core/setup.ts";
import { checkAllSkills, parseSkillTrailers, resolveSkillsForRole } from "../src/core/skills.ts";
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
} from "../src/core/workspace.ts";

const ACTIVITIES = new Set<Activity>(["phase", "deliver", "retro", "cleanup"]);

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
        "Usage: servo workspace register [<kind>/<phase>] [--fast] [--spec <path>] [--card <key>].",
      );
      spec = value;
      i += 1;
      continue;
    }
    if (arg === "--card") {
      const value = rest[i + 1];
      requireCondition(
        value !== undefined && value.length > 0 && !value.startsWith("--"),
        "Usage: servo workspace register [<kind>/<phase>] [--fast] [--spec <path>] [--card <key>].",
      );
      card = value;
      i += 1;
      continue;
    }
    requireCondition(!arg.startsWith("--"), `Unknown option for workspace register: ${arg}.`);
    requireCondition(
      target === undefined,
      "Usage: servo workspace register [<kind>/<phase>] [--fast] [--spec <path>] [--card <key>].",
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

function parsePrepareArgs(rest: string[]): { step?: string; agent?: string } {
  const usage = "Usage: servo prepare [step] [--agent <spec>].";
  let step: string | undefined;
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
    requireCondition(!arg.startsWith("--"), `Unknown option for prepare: ${arg}. ${usage}`);
    requireCondition(step === undefined, usage);
    step = arg;
  }
  return {
    ...(step !== undefined ? { step } : {}),
    ...(agent !== undefined ? { agent } : {}),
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

async function runGreenFlag(root: string, rest: string[]): Promise<unknown> {
  const { artifactPath, flags } = parseRequiredArtifactAndFlags(
    rest,
    ["--fast", "--review-plan", "--yes", "--chat"],
    "Usage: servo greenflag <spec-or-plan> [--fast] [--review-plan] [--yes] [--chat].",
  );
  const fast = flags.has("--fast");
  const mode: DeliveryMode = fast ? "fast" : "full";
  const kind: "spec" | "plan" = fast ? "plan" : "spec";
  const reviewPlan = flags.has("--review-plan");
  const chat = flags.has("--chat");
  const yes = flags.has("--yes");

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

  if (!yes) {
    process.stderr.write("Grant auto-merge green flag? [y/N] ");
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
    requireCondition(answer === "y" || answer === "yes", "Green-flag approval cancelled.");
  }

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

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  const [command, ...rest] = argv;
  requireCondition(
    command !== undefined && command.length > 0,
    "Usage: servo <setup|init|workspace|skills|claim|plan|greenflag|start|status|prepare|task|fix|note|round|ci|review|ready|update|land> [...].",
  );

  if (command === "setup") {
    const { binDir, skillDirs } = parseSetupArgs(rest);
    const repoRoot = resolve(import.meta.dir, "..");
    printJson(runSetup({ repoRoot, binDir, skillDirs }));
    return;
  }

  const token = process.env.SERVO_CLAIM ?? "";
  const root = git(process.cwd(), "rev-parse", "--show-toplevel").trim();

  switch (command) {
    case "init": {
      const { target, home, fast } = parseInitArgs(rest);
      printJson(ensureWorkspace(root, target, home, fast ? "fast" : undefined));
      return;
    }

    case "workspace": {
      const [sub, ...args] = rest;
      if (sub === "register") {
        const parsed = parseWorkspaceRegisterArgs(args);
        printJson(registerCurrentWorkspace(root, parsed));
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
        "Usage: servo workspace <register [<kind>/<phase>] [--fast] [--spec <path>] [--card <key>]|current|list|rename <phase>|remove <phase>>.",
      );
    }

    case "claim": {
      const [sub, ...args] = rest;
      if (sub === "acquire" && args.length === 2) {
        const activity = parseActivity(args[0]);
        printJson(acquireClaim(root, activity, args[1]!, undefined, token || undefined));
        return;
      }
      if (sub === "recover" && args.length === 3) {
        const activity = parseActivity(args[1]);
        printJson(acquireClaim(root, activity, args[2]!, args[0]!));
        return;
      }
      if (sub === "release" && args.length === 0) {
        releaseClaim(root, token);
        printJson({ ok: true });
        return;
      }
      throw new Error(
        "Usage: servo claim <acquire <activity> <session>|recover <owner> <activity> <session>|release>.",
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
      const { artifactPath, flags } = parseOptionalArtifactAndFlags(
        rest,
        ["--accept"],
        "Usage: servo start [<spec-or-plan>] [--accept].",
      );
      const result = runGuarded(root, token, argv, () => {
        if (artifactPath !== undefined) {
          const local = phaseWorkspace(root);
          const baseConfig = loadBaseConfig(root, load(root)?.base);
          const kind = inferArtifactKind(artifactPath, baseConfig, local?.mode);
          validateArtifactForCommand(root, artifactPath, kind);
        }
        const started = start(root, artifactPath, { accept: flags.has("--accept") });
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
      printJson(result);
      return;
    }

    case "status": {
      requireCondition(rest.length === 0, "Usage: servo status.");
      printJson(status(root, findPr));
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
      const { step, agent } = parsePrepareArgs(rest);
      try {
        const manifest = withClaim(root, token, () => {
          const prepared = prepare(root, {
            step,
            agent,
            findPr,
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
      for (const flag of rest) {
        requireCondition(flag === "--wait", "Usage: servo ci [--wait].");
        whole = true;
      }
      const guard: WriteGuard = (operation) => withClaim(root, token, operation);
      try {
        withClaim(root, token, () => undefined);
        const outcome = await ci(root, { write: guard, bind: guard, whole });
        const meta =
          outcome.result === "passed" || outcome.result === "failed" ? undefined : { outcome };
        withClaim(root, token, () => remember(root, argv, meta));
        printJson(outcome);
        if (outcome.result !== "passed" && outcome.result !== "review") {
          process.exitCode = 1;
        }
      } catch (error) {
        recordRefusal(root, token, argv, error);
        throw error;
      }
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
      requireCondition(rest.length === 0, "Usage: servo land.");
      printJson(runGuarded(root, token, argv, () => land(root)));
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
