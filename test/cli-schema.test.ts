import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { git } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";

import {
  CLI_COMMANDS,
  getAgentContext,
  getHelpPayload,
  type AgentContextPayload,
  type CliCommandSchema,
} from "../src/core/cli-schema.ts";
import { acquireLease, listLeases } from "../src/core/resources.ts";
import { start } from "../src/core/run.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const BIN_PATH = join(REPO_ROOT, "bin", "servo.ts");

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

interface CliResult {
  status: number;
  stdout: string;
  stderr: string;
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function runCli(
  cwd: string,
  args: string[],
  stateHome: string,
  extraEnv?: Record<string, string>,
): CliResult {
  const result = Bun.spawnSync([process.execPath, BIN_PATH, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      SERVO_STATE_HOME: stateHome,
      ...extraEnv,
    },
  });
  return {
    status: result.exitCode ?? 1,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
}

function extractBinCommands(source: string): string[] {
  const commands = new Set<string>();
  const mainMatch = source.match(/async function main\(\)[\s\S]*$/);
  if (!mainMatch) {
    throw new Error("Could not find main() in bin/servo.ts");
  }
  const mainBody = mainMatch[0];

  // Extract top-level pre-git command handlers: `if (command === "...")` (excluding flags like `--help`).
  const preGitPattern = /if\s*\(\s*command\s*===\s*"([a-z][a-z0-9-]*)"/g;
  for (const match of mainBody.matchAll(preGitPattern)) {
    commands.add(match[1]!);
  }

  // Extract `switch (command) { ... }` case labels.
  const switchStart = mainBody.indexOf("switch (command)");
  if (switchStart === -1) {
    throw new Error("Could not find switch (command) in bin/servo.ts");
  }
  const switchSlice = mainBody.slice(switchStart);
  const casePattern = /^\s{4}case\s+"([a-z][a-z0-9-]*)":/gm;
  for (const match of switchSlice.matchAll(casePattern)) {
    commands.add(match[1]!);
  }

  return [...commands].sort();
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-cli-schema-state-");
});

afterEach(() => {
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("declarative CLI schema", () => {
  test("getAgentContext returns schemaVersion 1, contract, trust boundaries, and commands", () => {
    const context: AgentContextPayload = getAgentContext();
    expect(context.schemaVersion).toBe(1);
    expect(context.cliContract.stdout.length).toBeGreaterThan(0);
    expect(context.cliContract.stderr.length).toBeGreaterThan(0);
    expect(Object.keys(context.cliContract.exitCodes).length).toBeGreaterThan(0);
    expect(context.trustBoundaries.length).toBeGreaterThan(0);
    expect(context.commands.length).toBeGreaterThan(0);
    expect(context.commands).toEqual(CLI_COMMANDS);
  });

  test("CLI_COMMANDS has exact 1:1 parity with bin/servo.ts top-level commands", () => {
    const binSource = readFileSync(BIN_PATH, "utf8");
    const binCommands = extractBinCommands(binSource);
    const schemaCommands = CLI_COMMANDS.map((entry) => entry.name);
    const uniqueSchemaCommands = [...new Set(schemaCommands)].sort();

    // Ensure no duplicate command names in CLI_COMMANDS.
    expect(uniqueSchemaCommands.length).toBe(schemaCommands.length);
    expect(uniqueSchemaCommands).toEqual(binCommands);
  });

  test("getHelpPayload returns overview, single command, and throws on unknown command", () => {
    const overview = getHelpPayload();
    expect(overview.commands?.length).toBe(CLI_COMMANDS.length);
    expect(overview.command).toBeUndefined();
    expect(overview.usage).toContain("servo");

    const leaseHelp = getHelpPayload("lease");
    expect(leaseHelp.command?.name).toBe("lease");
    expect(leaseHelp.commands).toBeUndefined();
    expect(leaseHelp.usage).toContain("lease");

    expect(() => getHelpPayload("nonexistent")).toThrow(/nonexistent/i);

    const register = CLI_COMMANDS.find((c) => c.name === "workspace")!.subcommands!.find(
      (c) => c.name === "register",
    )!;
    expect(register.usage).toContain('--card "<key>, #<number>"');
    expect(register.flags).toContain('--card "<key>, #<number>"');
    expect(readFileSync(BIN_PATH, "utf8")).not.toContain("--card <key>");
  });

  test("no-arg servo exits 1 with usage on stderr", () => {
    const plainDir = makeTempDir("servo-cli-schema-nogit-");
    const res = runCli(plainDir, [], process.env.SERVO_STATE_HOME!);
    expect(res.status).toBe(1);
    expect(res.stdout).toBe("");
    expect(res.stderr.trim()).toMatch(/^Usage: servo /);
    expect(res.stderr.trim().split("\n")).toHaveLength(1);
  });

  test("repo-independent help, agent-context, failover, and lease list --all work outside a git repo", () => {
    const plainDir = makeTempDir("servo-cli-schema-plain-");
    const stateHome = process.env.SERVO_STATE_HOME!;

    const agentCtxRes = runCli(plainDir, ["agent-context"], stateHome);
    expect(agentCtxRes.status).toBe(0);
    const agentCtx = JSON.parse(agentCtxRes.stdout) as AgentContextPayload;
    expect(agentCtx.schemaVersion).toBe(1);
    expect(agentCtx.commands.map((c) => c.name).sort()).toEqual(
      CLI_COMMANDS.map((c) => c.name).sort(),
    );

    for (const args of [["--help"], ["-h"], ["help"]]) {
      const res = runCli(plainDir, args, stateHome);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as { commands: unknown[]; usage: string };
      expect(parsed.commands.length).toBe(CLI_COMMANDS.length);
      expect(parsed.usage.length).toBeGreaterThan(0);
    }

    for (const args of [
      ["help", "lease"],
      ["lease", "--help"],
      ["lease", "-h"],
    ]) {
      const res = runCli(plainDir, args, stateHome);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as { command: CliCommandSchema };
      expect(parsed.command.name).toBe("lease");
    }

    const unknownHelp = runCli(plainDir, ["help", "nonexistent"], stateHome);
    expect(unknownHelp.status).toBe(1);
    expect(unknownHelp.stdout).toBe("");
    expect(unknownHelp.stderr.trim().split("\n")).toHaveLength(1);
    expect(unknownHelp.stderr).toMatch(/nonexistent/i);

    const setRes = runCli(
      plainDir,
      ["failover", "set", "claude", "--until", "2099-01-01T00:00:00Z"],
      stateHome,
    );
    expect(setRes.status).toBe(0);
    const setJson = JSON.parse(setRes.stdout) as { provider: string; until: string };
    expect(setJson.provider).toBe("claude");
    expect(setJson.until).toBe("2099-01-01T00:00:00.000Z");

    const statusRes = runCli(plainDir, ["failover", "status"], stateHome);
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      active: { provider: string }[];
      exhausted: boolean;
      wakeAt: string | null;
    };
    expect(statusJson.active.map((a) => a.provider)).toEqual(["claude"]);
    expect(statusJson.exhausted).toBe(false);
    expect(statusJson.wakeAt).toBe("2099-01-01T00:00:00.000Z");

    const clearRes = runCli(plainDir, ["failover", "clear", "claude"], stateHome);
    expect(clearRes.status).toBe(0);
    const clearJson = JSON.parse(clearRes.stdout) as { cleared: number; provider: string | null };
    expect(clearJson).toEqual({ cleared: 1, provider: "claude" });

    const leaseListAll = runCli(plainDir, ["lease", "list", "--all"], stateHome);
    expect(leaseListAll.status).toBe(0);
    expect(JSON.parse(leaseListAll.stdout)).toEqual({ portBlocks: [], exclusive: [] });

    const leaseListNoAll = runCli(plainDir, ["lease", "list"], stateHome);
    expect(leaseListNoAll.status).toBe(1);
    expect(leaseListNoAll.stderr.trim().split("\n")).toHaveLength(1);
    expect(leaseListNoAll.stderr).toMatch(/--all/i);
  });

  test("repo-independent stats, watch, and help payloads for M5 commands work outside a git repo", () => {
    const plainDir = makeTempDir("servo-cli-schema-m5-plain-");
    const stateHome = process.env.SERVO_STATE_HOME!;

    // help payloads for M5 commands
    for (const cmd of ["retro", "dispatch", "stats", "watch"]) {
      const res = runCli(plainDir, ["help", cmd], stateHome);
      expect(res.status).toBe(0);
      const parsed = JSON.parse(res.stdout) as { command: CliCommandSchema; usage: string };
      expect(parsed.command.name).toBe(cmd);
      expect(parsed.usage).toContain(cmd);
    }

    // stats works outside a git repo before any telemetry.sqlite exists
    const statsRes = runCli(plainDir, ["stats", "--since", "30d", "--limit", "5"], stateHome);
    expect(statsRes.status).toBe(0);
    const statsJson = JSON.parse(statsRes.stdout) as {
      filters: { repo: string | null; since: string | null; limit: number };
      runs: { total: number };
    };
    expect(statsJson.filters.repo).toBeNull();
    expect(statsJson.filters.since).not.toBeNull();
    expect(statsJson.filters.limit).toBe(5);
    expect(statsJson.runs.total).toBe(0);

    // invalid stats option fails closed with single-line stderr
    const badStats = runCli(plainDir, ["stats", "--bogus"], stateHome);
    expect(badStats.status).toBe(1);
    expect(badStats.stdout).toBe("");
    expect(badStats.stderr.trim().split("\n")).toHaveLength(1);

    // watch list/add/bump/remove work outside a git repo
    const emptyList = runCli(plainDir, ["watch", "list"], stateHome);
    expect(emptyList.status).toBe(0);
    expect(JSON.parse(emptyList.stdout)).toEqual({ entries: [], warnings: [] });

    const added = runCli(
      plainDir,
      ["watch", "add", "Always check symlink guards", "--repo", "demo", "--area", "security"],
      stateHome,
    );
    expect(added.status).toBe(0);
    const addedJson = JSON.parse(added.stdout) as {
      entry: { id: string; lesson: string; repo: string; area: string; count: number };
      created: boolean;
      graduationEligible: boolean;
    };
    expect(addedJson.created).toBe(true);
    expect(addedJson.graduationEligible).toBe(false);
    expect(addedJson.entry.count).toBe(1);
    expect(addedJson.entry.repo).toBe("demo");
    expect(addedJson.entry.area).toBe("security");

    const bumped = runCli(plainDir, ["watch", "bump", addedJson.entry.id, "--by", "1"], stateHome);
    expect(bumped.status).toBe(0);
    const bumpedJson = JSON.parse(bumped.stdout) as {
      entry: { id: string; count: number };
      graduationEligible: boolean;
    };
    expect(bumpedJson.entry.count).toBe(2);
    expect(bumpedJson.graduationEligible).toBe(true);

    const readyList = runCli(
      plainDir,
      ["watch", "list", "--repo", "demo", "--area", "security", "--ready"],
      stateHome,
    );
    expect(readyList.status).toBe(0);
    const readyJson = JSON.parse(readyList.stdout) as { entries: Array<{ id: string }> };
    expect(readyJson.entries.map((entry) => entry.id)).toEqual([addedJson.entry.id]);

    const removed = runCli(plainDir, ["watch", "remove", addedJson.entry.id], stateHome);
    expect(removed.status).toBe(0);
    const removedJson = JSON.parse(removed.stdout) as { removed: { id: string } };
    expect(removedJson.removed.id).toBe(addedJson.entry.id);

    const afterRemove = runCli(plainDir, ["watch", "list"], stateHome);
    expect(afterRemove.status).toBe(0);
    expect(JSON.parse(afterRemove.stdout)).toEqual({ entries: [], warnings: [] });

    // unknown watch flag fails closed
    const badWatch = runCli(plainDir, ["watch", "list", "--unknown"], stateHome);
    expect(badWatch.status).toBe(1);
    expect(badWatch.stdout).toBe("");
    expect(badWatch.stderr.trim().split("\n")).toHaveLength(1);
  });

  test("servo lease recover --expired-only preserves live leases with 0 workers while reclaiming expired ones", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const repo = makeTempDir("servo-cli-recover-repo-");
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    writeFileSync(join(repo, "README.md"), "# test\n", "utf8");
    git(repo, "add", "README.md");
    git(repo, "commit", "-m", "init");

    const now = new Date();
    const expiredAt = new Date(now.getTime() - 120_000);
    acquireLease(repo, "benchmark", { now: expiredAt, ttlSeconds: 60 });
    acquireLease(repo, "ios-simulator", { now, ttlSeconds: 3600 });

    const fakeOrcaPath = join(makeTempDir("servo-cli-fake-orca-"), "orca");
    writeFileSync(
      fakeOrcaPath,
      '#!/bin/sh\nprintf \'{"ok":true,"result":{"workers":[]}}\\n\'\n',
      "utf8",
    );
    chmodSync(fakeOrcaPath, 0o755);

    const res = runCli(repo, ["lease", "recover", "all", "--expired-only"], stateHome, {
      ORCA_CLI_COMMAND: fakeOrcaPath,
    });
    expect(res.status).toBe(0);
    const parsed = JSON.parse(res.stdout) as { recovered: Array<{ key: string }> };
    expect(parsed.recovered.map((r) => r.key)).toEqual(["benchmark"]);
    expect(listLeases(repo, { all: true }).exclusive.map((l) => l.resourceKey)).toEqual([
      "ios-simulator",
    ]);
  });

  test("servo failover status honors allowedRuleFiles when .servo/config.toml is modified on the branch", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const remote = makeTempDir("servo-cli-failover-remote-");
    const repo = makeTempDir("servo-cli-failover-repo-");
    git(remote, "init", "--bare", "-b", "main");
    git(repo, "init", "-b", "main");
    git(repo, "config", "user.name", "Test User");
    git(repo, "config", "user.email", "test@example.com");
    git(repo, "remote", "add", "origin", remote);

    mkdirSync(dirname(join(repo, ".servo", "config.toml")), { recursive: true });
    writeFileSync(
      join(repo, ".servo", "config.toml"),
      [
        "schema_version = 1",
        "",
        "[agents]",
        'default = "claude:sonnet"',
        'failover = "codex"',
        "",
      ].join("\n"),
      "utf8",
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "initial commit");
    git(repo, "push", "-u", "origin", "main");

    git(repo, "checkout", "-b", "feat/config-failover");
    writeFileSync(
      join(repo, ".servo", "config.toml"),
      [
        "schema_version = 1",
        "",
        "[agents]",
        'default = "claude:sonnet"',
        'failover = "antigravity"',
        "",
      ].join("\n"),
      "utf8",
    );
    const planPath = "docs/plans/config-failover.md";
    mkdirSync(dirname(join(repo, planPath)), { recursive: true });
    writeFileSync(
      join(repo, planPath),
      [
        "# Update failover config",
        "",
        "**Rule files changed:** .servo/config.toml",
        "",
        "### Task 1: Switch backup provider",
        "",
        "- [ ] Update config",
        "",
      ].join("\n"),
      "utf8",
    );
    git(repo, "add", ".");
    git(repo, "commit", "-m", "switch failover to antigravity");

    recordApproval({
      root: repo,
      artifactPath: planPath,
      mode: "fast",
      autoMerge: false,
      reviewPlan: false,
      allowedRuleFiles: [".servo/config.toml"],
      source: "chat",
      isTty: false,
    });
    start(repo, planPath);

    // Put both claude (default) and antigravity (branch failover) in cooldown, leaving codex (base failover) free.
    const setClaude = runCli(
      repo,
      ["failover", "set", "claude", "--until", "2099-01-01T00:00:00Z"],
      stateHome,
    );
    expect(setClaude.status).toBe(0);
    const setAntigravity = runCli(
      repo,
      ["failover", "set", "antigravity", "--until", "2099-01-01T00:00:00Z"],
      stateHome,
    );
    expect(setAntigravity.status).toBe(0);

    const statusRes = runCli(repo, ["failover", "status"], stateHome);
    expect(statusRes.status).toBe(0);
    const statusJson = JSON.parse(statusRes.stdout) as {
      exhausted: boolean;
      wakeAt: string | null;
    };
    expect(statusJson.exhausted).toBe(true);
    expect(statusJson.wakeAt).toBe("2099-01-01T00:00:00.000Z");
  });
});
