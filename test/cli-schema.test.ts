import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  CLI_COMMANDS,
  getAgentContext,
  getHelpPayload,
  type AgentContextPayload,
  type CliCommandSchema,
} from "../src/core/cli-schema.ts";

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

function runCli(cwd: string, args: string[], stateHome: string): CliResult {
  const result = Bun.spawnSync([process.execPath, BIN_PATH, ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      SERVO_STATE_HOME: stateHome,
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
});
