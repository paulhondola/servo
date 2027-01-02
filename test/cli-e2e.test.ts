import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { acquireClaim } from "../src/core/claim.ts";
import { CORE_REVIEWERS, FULL_REVIEWERS } from "../src/core/config.ts";
import { load, save, start, type Review } from "../src/core/run.ts";
import { runSetup } from "../src/core/setup.ts";
import { archiveDirectory, ensureWorkspace } from "../src/core/workspace.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const BIN_PATH = join(REPO_ROOT, "bin", "servo.ts");
const GROUNDLY_CONFIG_PATH = join(REPO_ROOT, "examples", "groundly.config.toml");
const SCHEMA_CLASH_HOOK_PATH = join(REPO_ROOT, "examples", "schema-clash.hook.ts");

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

interface FakePrState {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
  headRefOid: string;
  mergeable: string;
}

interface FakeCiRunState {
  databaseId: number;
  attempt: number;
  status: "queued" | "in_progress" | "completed";
  conclusion: "success" | "failure" | "";
  workflowName: string;
  headSha: string;
  jobs: { name: string; status: string; conclusion: string | null }[];
}

interface FakeGhState {
  pr: FakePrState | null;
  runs: FakeCiRunState[];
  mergeSetsMerged?: boolean;
}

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

function writeRel(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function commitFile(root: string, relPath: string, content: string, message: string): string {
  writeRel(root, relPath, content);
  git(root, "add", relPath);
  git(root, "commit", "-m", message);
  return head(root);
}

function createRepoWithOrigin(): { root: string; origin: string } {
  const origin = makeTempDir("servo-e2e-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-e2e-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
}

function installFakeGh(state: FakeGhState): {
  fakeBin: string;
  statePath: string;
  logPath: string;
  writeState: (next: FakeGhState) => void;
  readLog: () => string[][];
} {
  const fakeBin = makeTempDir("servo-e2e-gh-");
  const statePath = join(fakeBin, "gh-state.json");
  const logPath = join(fakeBin, "gh-log.jsonl");
  writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  writeFileSync(logPath, "", "utf8");

  const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};

appendFileSync(logPath, JSON.stringify(args) + "\\n");
const state = JSON.parse(readFileSync(statePath, "utf8"));

if (args[0] === "pr" && args[1] === "list") {
  const list = state.pr ? [state.pr] : [];
  process.stdout.write(JSON.stringify(list) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "view") {
  if (!state.pr) {
    process.stderr.write("no pull request found\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(state.pr) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "ready") {
  if (state.pr) {
    state.pr.isDraft = false;
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  }
  process.stdout.write("\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "merge") {
  if (state.pr && state.mergeSetsMerged !== false) {
    state.pr.state = "MERGED";
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  }
  process.stdout.write("\\n");
  process.exit(0);
}

if (args[0] === "run" && args[1] === "list") {
  const commitIdx = args.indexOf("--commit");
  const commit = commitIdx >= 0 ? args[commitIdx + 1] : undefined;
  const workflowIdx = args.indexOf("--workflow");
  const workflow = workflowIdx >= 0 ? args[workflowIdx + 1] : undefined;
  const filtered = (state.runs || []).filter((r) => {
    if (commit && r.headSha && r.headSha !== commit) return false;
    if (workflow && r.workflowName && r.workflowName !== workflow) return false;
    return true;
  });
  process.stdout.write(JSON.stringify(filtered) + "\\n");
  process.exit(0);
}

if (args[0] === "run" && args[1] === "view") {
  const id = Number(args[2]);
  const run = (state.runs || []).find((r) => r.databaseId === id);
  if (!run) {
    process.stderr.write("run not found\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ jobs: run.jobs || [] }) + "\\n");
  process.exit(0);
}

if (args[0] === "--version") {
  process.stdout.write("gh version 2.99.0 (fake)\\n");
  process.exit(0);
}

process.stderr.write("unexpected fake gh args: " + args.join(" ") + "\\n");
process.exit(1);
`;

  const ghPath = join(fakeBin, "gh");
  writeFileSync(ghPath, script, "utf8");
  chmodSync(ghPath, 0o755);

  return {
    fakeBin,
    statePath,
    logPath,
    writeState: (next) => writeFileSync(statePath, JSON.stringify(next, null, 2), "utf8"),
    readLog: () => {
      const content = readFileSync(logPath, "utf8").trim();
      if (!content) {
        return [];
      }
      return content.split("\n").map((line) => JSON.parse(line) as string[]);
    },
  };
}

function runCli(
  cwd: string,
  args: string[],
  options: {
    stateHome: string;
    fakeBin?: string;
    claim?: string;
    executable?: string;
    env?: Record<string, string>;
  },
): CliResult {
  const basePath = process.env.PATH ?? "/usr/bin:/bin";
  const pathValue = options.fakeBin ? `${options.fakeBin}${delimiter}${basePath}` : basePath;
  const cmd = options.executable ?? process.execPath;
  const cmdArgs = options.executable ? args : [BIN_PATH, ...args];
  const result = Bun.spawnSync([cmd, ...cmdArgs], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
    env: {
      ...process.env,
      PATH: pathValue,
      SERVO_STATE_HOME: options.stateHome,
      ...(options.claim !== undefined ? { SERVO_CLAIM: options.claim } : {}),
      ...options.env,
    },
  });
  return {
    status: result.exitCode ?? 1,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
}

function parseJsonStdout<T>(result: CliResult): T {
  if (result.status !== 0) {
    throw new Error(`CLI failed (exit ${result.status}): ${result.stderr || result.stdout}`);
  }
  return JSON.parse(result.stdout) as T;
}

function makePlan(done = false): string {
  const mark = done ? "x" : " ";
  return [
    "# Demo Plan",
    "",
    "### Task 1: Implement feature",
    "",
    `- [${mark}] Write implementation`,
    "",
  ].join("\n");
}

function makeSpec(): string {
  return [
    "# Groundly Phase Spec",
    "",
    "## Must",
    "",
    "- Bump schema version safely.",
    "",
    "## Later",
    "",
    "- Nothing else.",
    "",
  ].join("\n");
}

function makeReviewReport(revision: string, mergeBase: string, roles: readonly string[]): Review {
  return {
    head: revision,
    mergeBase,
    coverage: roles.map((role) => ({
      role,
      head: revision,
      status: "reviewed",
      evidence: `Reviewed ${role} at ${revision}`,
    })),
    findings: [],
  };
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-e2e-state-");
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

describe("servo setup, CLI entrypoint, and dual-repo E2E", () => {
  test("servo setup installs an executable Bun-pinned shim and symlinks skills into custom target dirs", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const tmpBin = makeTempDir("servo-e2e-bin-");
    const skillDirA = makeTempDir("servo-e2e-skills-a-");
    const skillDirB = makeTempDir("servo-e2e-skills-b-");
    const plainDir = makeTempDir("servo-e2e-plain-");
    const fakeGh = installFakeGh({ pr: null, runs: [], mergeSetsMerged: true });
    const { root } = createRepoWithOrigin();

    // Run `servo setup` from a plain non-git directory outside the servo repo.
    const setupRes = runCli(
      plainDir,
      ["setup", "--bin-dir", tmpBin, "--skill-dirs", `${skillDirA},${skillDirB}`],
      { stateHome, fakeBin: fakeGh.fakeBin },
    );
    const setupJson = parseJsonStdout<{
      shimPath: string;
      bunPath: string;
      linkedSkills: string[];
      tools: { bun: string; git: string; gh: string; orca: string | null };
    }>(setupRes);

    expect(setupJson.shimPath).toBe(join(tmpBin, "servo"));
    expect(setupJson.bunPath).toBe(process.execPath);
    expect(setupJson.tools.bun.length).toBeGreaterThan(0);
    expect(setupJson.tools.git.length).toBeGreaterThan(0);
    expect(setupJson.tools.gh).toContain("fake");

    const shimMode = statSync(setupJson.shimPath).mode;
    expect(shimMode & 0o111).not.toBe(0);
    const shimBody = readFileSync(setupJson.shimPath, "utf8");
    expect(shimBody).toContain("#!/bin/sh");
    expect(shimBody).toContain(`exec "${process.execPath}"`);
    expect(shimBody).toContain(BIN_PATH);

    // Invoke the installed shim with a minimal PATH excluding Bun's directory.
    const bunDir = dirname(process.execPath);
    const minimalPath = ["/usr/bin", "/bin", "/opt/homebrew/bin"]
      .filter((entry) => entry !== bunDir)
      .join(delimiter);
    const statusRes = runCli(root, ["status"], {
      stateHome,
      executable: setupJson.shimPath,
      env: { PATH: minimalPath },
    });
    expect(statusRes.status).toBe(0);
    expect(JSON.parse(statusRes.stdout)).toBeNull();

    // Verify skill symlinking in isolation against a fake repoRoot containing skills/<name>/SKILL.md.
    const fakeRepo = makeTempDir("servo-e2e-skill-repo-");
    mkdirSync(join(fakeRepo, "bin"), { recursive: true });
    writeFileSync(join(fakeRepo, "bin", "servo.ts"), "#!/usr/bin/env bun\n", "utf8");
    writeRel(fakeRepo, "skills/demo-skill/SKILL.md", "---\nname: demo-skill\n---\n");
    writeRel(fakeRepo, "skills/not-a-skill/README.md", "No SKILL.md here\n");

    const origPath = process.env.PATH;
    try {
      process.env.PATH = `${fakeGh.fakeBin}${delimiter}${origPath ?? ""}`;
      const skillSetup = runSetup({
        repoRoot: fakeRepo,
        binDir: makeTempDir("servo-e2e-bin-2-"),
        skillDirs: [skillDirA, skillDirB],
      });
      expect(skillSetup.linkedSkills).toEqual(["demo-skill"]);
      expect(readlinkSync(join(skillDirA, "demo-skill"))).toBe(
        join(fakeRepo, "skills", "demo-skill"),
      );
      expect(readlinkSync(join(skillDirB, "demo-skill"))).toBe(
        join(fakeRepo, "skills", "demo-skill"),
      );
      expect(existsSync(join(skillDirA, "not-a-skill"))).toBe(false);

      // Re-running setup is idempotent.
      const skillSetupAgain = runSetup({
        repoRoot: fakeRepo,
        binDir: makeTempDir("servo-e2e-bin-3-"),
        skillDirs: [skillDirA, skillDirB],
      });
      expect(skillSetupAgain.linkedSkills).toEqual(["demo-skill"]);
    } finally {
      process.env.PATH = origPath;
    }
  });

  test("a new workspace of an opted-in repo gets an index, and a failure only warns", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();
    commitFile(root, ".codegraph/.gitignore", "*\n!.gitignore\n", "opt in");
    git(root, "push");
    const wtHome = makeTempDir("servo-e2e-wthome-");
    const fakeBin = makeTempDir("servo-e2e-codegraph-");
    const log = join(fakeBin, "calls");
    const install = (body: string): void =>
      writeFileSync(join(fakeBin, "codegraph"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
    const works = `echo "$PWD $*" >> '${log}'`;
    const fails = "printf '┌  Initializing CodeGraph\\n■  Failed: disk full\\n'; exit 1";
    const registered = join(wtHome, "y");
    git(root, "worktree", "add", "-b", "feat/y", registered, "origin/main");

    for (const [cwd, args] of [
      [root, ["init", "feat/x", "--home", wtHome]],
      [registered, ["workspace", "register", "feat/y"]],
    ] as const) {
      install(works);
      const ready = parseJsonStdout<{ root: string; codegraph: string; warning?: string }>(
        runCli(cwd, [...args], { stateHome, fakeBin }),
      );
      expect(ready.codegraph).toBe("ready");
      expect(ready.warning).toBeUndefined();
      expect(readFileSync(log, "utf8")).toContain(`${ready.root} init\n`);

      install(fails);
      const missing = parseJsonStdout<{ phase: string; codegraph: string; warning: string }>(
        runCli(cwd, [...args], { stateHome, fakeBin }),
      );
      expect(missing.codegraph).toBe("missing");
      expect(missing.warning).toContain("disk full");
    }
  });

  test("zero-config repo fast-track E2E", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();
    const wtHome = makeTempDir("servo-e2e-wthome-");
    const fakeGh = installFakeGh({ pr: null, runs: [], mergeSetsMerged: true });

    const ws = parseJsonStdout<{ phase: string; branch: string; mode: string; root: string }>(
      runCli(root, ["init", "feat/quick", "--fast", "--home", wtHome], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      }),
    );
    expect(ws.phase).toBe("quick");
    expect(ws.branch).toBe("feat/quick");
    expect(ws.mode).toBe("fast");

    const phaseClaim = parseJsonStdout<{ token: string }>(
      runCli(ws.root, ["claim", "acquire", "phase", "s1"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );

    const planPath = "docs/plans/quick.md";
    commitFile(ws.root, planPath, makePlan(false), "add quick mini-plan");

    const checkRes = parseJsonStdout<{ tasks: { number: number; boxes: number }[] }>(
      runCli(ws.root, ["plan", "check", planPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: phaseClaim.token,
      }),
    );
    expect(checkRes.tasks).toHaveLength(1);
    expect(checkRes.tasks[0]?.boxes).toBe(1);

    parseJsonStdout(
      runCli(ws.root, ["claim", "release"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: phaseClaim.token,
      }),
    );

    // No option grants auto-merge without a terminal.
    const withYes = runCli(ws.root, ["greenflag", planPath, "--fast", "--yes"], { stateHome });
    expect(withYes.status).toBe(1);
    expect(withYes.stderr).toMatch(/--yes/);
    const refusedGreenflag = runCli(ws.root, ["greenflag", planPath, "--fast"], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
    });
    expect(refusedGreenflag.status).toBe(1);
    expect(refusedGreenflag.stderr).toMatch(/TTY/i);

    // Explicit --chat path succeeds and records autoMerge: false.
    const chatApproval = parseJsonStdout<{ autoMerge: boolean; source: string; mode: string }>(
      runCli(ws.root, ["greenflag", planPath, "--fast", "--chat"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      }),
    );
    expect(chatApproval.autoMerge).toBe(false);
    expect(chatApproval.source).toBe("chat");
    expect(chatApproval.mode).toBe("fast");

    // Record TTY approval granting auto-merge.
    const ttyApproval = recordApproval({
      root: ws.root,
      artifactPath: planPath,
      mode: "fast",
      autoMerge: true,
      source: "tty",
      isTty: true,
    });
    expect(ttyApproval.autoMerge).toBe(true);

    const deliverClaim = parseJsonStdout<{ token: string }>(
      runCli(ws.root, ["claim", "acquire", "deliver", "s2"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      }),
    );

    const started = parseJsonStdout<{ mode: string; plan: string; autoMerge: boolean }>(
      runCli(ws.root, ["start"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: deliverClaim.token,
      }),
    );
    expect(started.mode).toBe("fast");
    expect(started.plan).toBe(planPath);
    expect(started.autoMerge).toBe(true);

    // Complete Task 1.
    writeRel(ws.root, "src/quick.ts", "export const ok = true;\n");
    writeRel(ws.root, planPath, makePlan(true));
    git(ws.root, "add", "src/quick.ts", planPath);
    git(ws.root, "commit", "-m", "complete task 1");

    parseJsonStdout(
      runCli(ws.root, ["task", "1"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: deliverClaim.token,
      }),
    );

    const taskHead = head(ws.root);
    git(ws.root, "push", "-u", "origin", "feat/quick");
    fakeGh.writeState({
      pr: {
        number: 42,
        url: "https://github.com/example/demo/pull/42",
        state: "OPEN",
        isDraft: true,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: taskHead,
        mergeable: "MERGEABLE",
      },
      runs: [
        {
          databaseId: 1001,
          attempt: 1,
          status: "completed",
          conclusion: "success",
          workflowName: "ci.yml",
          headSha: taskHead,
          jobs: [{ name: "test", status: "completed", conclusion: "success" }],
        },
      ],
      mergeSetsMerged: true,
    });

    const ciOut = parseJsonStdout<{ result: string }>(
      runCli(ws.root, ["ci"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: deliverClaim.token,
      }),
    );
    expect(ciOut.result).toBe("passed");

    const mergeBase = git(ws.root, "merge-base", "origin/main", taskHead).trim();
    const reportPath = join(makeTempDir("servo-e2e-review-"), "review.json");
    writeFileSync(
      reportPath,
      JSON.stringify(makeReviewReport(taskHead, mergeBase, CORE_REVIEWERS), null, 2),
      "utf8",
    );

    const reviewOut = parseJsonStdout<{ blockers: unknown[]; advice: unknown[] }>(
      runCli(ws.root, ["review", reportPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: deliverClaim.token,
      }),
    );
    expect(reviewOut.blockers).toEqual([]);

    parseJsonStdout(
      runCli(ws.root, ["ready"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: deliverClaim.token,
      }),
    );

    const landStatus = parseJsonStdout<{ next: { step: string }; archived: { path: string } }>(
      runCli(ws.root, ["land"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: deliverClaim.token,
      }),
    );
    expect(landStatus.next.step).toBe("done");
    // The archive holds the merge itself.
    const landArchive = JSON.parse(readFileSync(landStatus.archived.path, "utf8"));
    expect(landArchive.report).toBeNull();
    expect(JSON.parse(landArchive.history.trim().split("\n").at(-1)).command).toEqual(["land"]);

    const mergeCalls = fakeGh.readLog().filter((args) => args[0] === "pr" && args[1] === "merge");
    expect(mergeCalls).toEqual([["pr", "merge", "42", "--merge", "--match-head-commit", taskHead]]);

    const finalStatus = parseJsonStdout<{ next: { step: string } }>(
      runCli(ws.root, ["status"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );
    expect(finalStatus.next.step).toBe("done");
  });

  test("a failed archive is a warning, and servo retro archive tries again", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root: main } = createRepoWithOrigin();
    const { root } = ensureWorkspace(main, "feat/warned", makeTempDir("servo-e2e-wthome-"), "fast");
    commitFile(root, "docs/plans/warned.md", makePlan(), "add plan");
    recordApproval({
      root,
      artifactPath: "docs/plans/warned.md",
      mode: "fast",
      autoMerge: false,
      source: "chat",
    });
    const run = start(root, "docs/plans/warned.md");
    const url = "https://github.com/example/demo/pull/43";
    save(root, {
      ...run,
      pr: { number: 43, url },
      landing: { reviewed: run.head, laps: 0, fixed: [] },
    });
    // The owner merged the PR on GitHub.
    const { fakeBin } = installFakeGh({
      pr: {
        number: 43,
        url,
        state: "MERGED",
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: run.head,
        mergeable: "UNKNOWN",
      },
      runs: [],
    });
    const { token: claim } = acquireClaim(root, "deliver", "s1");
    const options = { stateHome, fakeBin, claim };
    const archives = archiveDirectory(root);
    mkdirSync(dirname(archives), { recursive: true });
    symlinkSync(makeTempDir("servo-e2e-elsewhere-"), archives);

    const landed = runCli(root, ["land"], options);
    expect(landed.status).toBe(0);
    expect(JSON.parse(landed.stdout).next.step).toBe("done");
    expect(JSON.parse(landed.stdout).archived.warning).toContain("symlink");
    expect(load(root)?.done).toBe(true);

    rmSync(archives);
    for (const args of [
      ["--scores", "scores.json"],
      ["--audit", "audit.json"],
    ]) {
      const refused = runCli(root, ["retro", "archive", ...args], options);
      expect(refused.status).toBe(1);
      expect(refused.stderr).toContain("Usage: servo retro archive");
    }
    expect(runCli(root, ["retro", "archive"], { stateHome, fakeBin }).status).toBe(1);
    const archived = parseJsonStdout<{ report: null; pr: { number: number } }>(
      runCli(root, ["retro", "archive"], options),
    );
    expect(archived).toMatchObject({ report: null, pr: { number: 43 } });
    expect(readdirSync(archives)).toHaveLength(1);
  });

  test("Groundly-configured repo full Spec-level Green Flag + schema-clash hook E2E", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();
    const fakeGh = installFakeGh({ pr: null, runs: [], mergeSetsMerged: true });
    const skillRoot = makeTempDir("servo-e2e-groundly-skills-");
    for (const rel of [
      "superpowers/skills/test-driven-development/SKILL.md",
      "superpowers/skills/verification-before-completion/SKILL.md",
      "ponytail/SKILL.md",
      "ponytail-review/SKILL.md",
      "mattpocock/skills/tdd/SKILL.md",
    ]) {
      writeRel(skillRoot, rel, `# ${rel}\n`);
    }
    const skillEnv = { SERVO_SKILL_ROOTS: skillRoot };

    // Install Groundly config and schema-clash hook on main before creating the phase worktree.
    mkdirSync(join(root, ".servo", "hooks"), { recursive: true });
    copyFileSync(GROUNDLY_CONFIG_PATH, join(root, ".servo", "config.toml"));
    copyFileSync(SCHEMA_CLASH_HOOK_PATH, join(root, ".servo", "hooks", "schema-clash.ts"));
    chmodSync(join(root, ".servo", "hooks", "schema-clash.ts"), 0o755);
    writeRel(root, "app/db.py", "SCHEMA_VERSION = 1\n");
    git(root, "add", ".servo/config.toml", ".servo/hooks/schema-clash.ts", "app/db.py");
    git(root, "commit", "-m", "configure servo and initial schema version");
    git(root, "push", "origin", "main");

    // Register an Orca-style linked worktree via `servo workspace register`.
    const wtRoot = join(makeTempDir("servo-e2e-orca-"), "groundly-phase");
    git(root, "worktree", "add", "--no-track", "-b", "feat/groundly-phase", wtRoot, "origin/main");

    const ws = parseJsonStdout<{ phase: string; branch: string; mode: string }>(
      runCli(wtRoot, ["workspace", "register"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );
    expect(ws.phase).toBe("groundly-phase");
    expect(ws.branch).toBe("feat/groundly-phase");
    expect(ws.mode).toBe("full");

    const specPath = "docs/superpowers/specs/groundly-phase.md";
    commitFile(wtRoot, specPath, makeSpec(), "add groundly phase spec");

    // Grant TTY Spec-level Green Flag (mode: "full").
    const approval = recordApproval({
      root: wtRoot,
      artifactPath: specPath,
      mode: "full",
      autoMerge: true,
      source: "tty",
      isTty: true,
    });
    expect(approval.mode).toBe("full");
    expect(approval.autoMerge).toBe(true);

    const claim = parseJsonStdout<{ token: string }>(
      runCli(wtRoot, ["claim", "acquire", "deliver", "s1"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      }),
    );

    parseJsonStdout(
      runCli(wtRoot, ["start", specPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );
    const afterStart = parseJsonStdout<{ next: { step: string } }>(
      runCli(wtRoot, ["status"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );
    expect(afterStart.next.step).toBe("plan");

    const planPath = "docs/superpowers/plans/groundly-phase.md";
    const planSha = commitFile(wtRoot, planPath, makePlan(false), "add groundly phase plan");
    parseJsonStdout(
      runCli(wtRoot, ["plan", "check", planPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );
    parseJsonStdout(
      runCli(wtRoot, ["plan", "bind", planPath, planSha], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );

    // Complete Task 1 by bumping SCHEMA_VERSION = 2.
    writeRel(wtRoot, "app/db.py", "SCHEMA_VERSION = 2\n");
    writeRel(wtRoot, planPath, makePlan(true));
    git(wtRoot, "add", "app/db.py", planPath);
    git(
      wtRoot,
      "commit",
      "-m",
      [
        "bump schema version to 2",
        "",
        "Skill-Applied: superpowers:test-driven-development | applied | verified schema bump test coverage before commit",
        "Skill-Applied: ponytail | applied | kept db schema change minimal and single-line",
        "Skill-Applied: superpowers:verification-before-completion | applied | checked git diff and hook preconditions before task",
      ].join("\n"),
    );

    parseJsonStdout(
      runCli(wtRoot, ["task", "1"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: skillEnv,
      }),
    );

    const taskHead = head(wtRoot);
    git(wtRoot, "push", "-u", "origin", "feat/groundly-phase");
    fakeGh.writeState({
      pr: {
        number: 77,
        url: "https://github.com/paulhondola/groundly/pull/77",
        state: "OPEN",
        isDraft: true,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: taskHead,
        mergeable: "MERGEABLE",
      },
      runs: [
        {
          databaseId: 2001,
          attempt: 1,
          status: "completed",
          conclusion: "success",
          workflowName: "ci.yml",
          headSha: taskHead,
          jobs: [{ name: "test", status: "completed", conclusion: "success" }],
        },
      ],
      mergeSetsMerged: true,
    });

    const ciOut = parseJsonStdout<{ result: string }>(
      runCli(wtRoot, ["ci"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );
    expect(ciOut.result).toBe("passed");

    // Pass 10-role review (8 full preset roles + grounding + usability).
    const mergeBase = git(wtRoot, "merge-base", "origin/main", taskHead).trim();
    const tenRoles = [...FULL_REVIEWERS, "grounding", "usability"];
    const reportPath = join(makeTempDir("servo-e2e-review-10-"), "review.json");
    const reviewReport = makeReviewReport(taskHead, mergeBase, tenRoles);
    const groundlySkillsByRole: Partial<
      Record<string, NonNullable<Review["coverage"][number]["skills_applied"]>>
    > = {
      simplicity: [
        {
          name: "ponytail-review",
          status: "applied",
          evidence: "Confirmed single-line SCHEMA_VERSION bump has zero bloat",
        },
      ],
      testing: [
        {
          name: "mattpocock:tdd",
          status: "applied",
          evidence: "Checked test coverage covers schema version transition",
        },
        {
          name: "superpowers:test-driven-development",
          status: "applied",
          evidence: "Verified schema bump test assertions exercise new version",
        },
      ],
    };
    reviewReport.coverage = reviewReport.coverage.map((entry) =>
      groundlySkillsByRole[entry.role]
        ? { ...entry, skills_applied: groundlySkillsByRole[entry.role] }
        : entry,
    );
    writeFileSync(reportPath, JSON.stringify(reviewReport, null, 2), "utf8");
    const reviewOut = parseJsonStdout<{ blockers: unknown[] }>(
      runCli(wtRoot, ["review", reportPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: skillEnv,
      }),
    );
    expect(reviewOut.blockers).toEqual([]);

    parseJsonStdout(
      runCli(wtRoot, ["ready"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );

    // Advance main to also bump SCHEMA_VERSION = 2 in the same .py file.
    commitFile(root, "app/db.py", "SCHEMA_VERSION = 2\n", "main bumps schema version to 2");
    git(root, "push", "origin", "main");

    // First `servo land` detects clash via schema-clash hook and enters step: "resolve".
    const resolveStatus = parseJsonStdout<{
      next: { step: string; conflicts?: string[] };
    }>(
      runCli(wtRoot, ["land"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );
    expect(resolveStatus.next.step).toBe("resolve");
    expect(resolveStatus.next.conflicts).toContain("app/db.py");

    // Renumber to SCHEMA_VERSION = 3 and commit the merge with origin/main.
    const mergeResult = Bun.spawnSync(["git", "merge", "--no-commit", "--no-ff", "origin/main"], {
      cwd: wtRoot,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect([0, 1]).toContain(mergeResult.exitCode ?? -1);
    writeRel(wtRoot, "app/db.py", "SCHEMA_VERSION = 3\n");
    git(wtRoot, "add", "app/db.py");
    git(wtRoot, "commit", "--no-edit");

    // Second `servo land` accepts the resolved merge and places the PR on hold without merging.
    const acceptedLand = parseJsonStdout<{
      landing?: { hold?: string };
    }>(
      runCli(wtRoot, ["land"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );
    expect(acceptedLand.landing?.hold).toContain("pre-land hook");

    const mergeHead = head(wtRoot);
    git(wtRoot, "push", "origin", "feat/groundly-phase");
    fakeGh.writeState({
      pr: {
        number: 77,
        url: "https://github.com/paulhondola/groundly/pull/77",
        state: "OPEN",
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: mergeHead,
        mergeable: "MERGEABLE",
      },
      runs: [
        {
          databaseId: 2002,
          attempt: 1,
          status: "completed",
          conclusion: "success",
          workflowName: "ci.yml",
          headSha: mergeHead,
          jobs: [{ name: "test", status: "completed", conclusion: "success" }],
        },
      ],
      mergeSetsMerged: true,
    });

    parseJsonStdout(
      runCli(wtRoot, ["ci"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );

    const holdMergeBase = git(wtRoot, "merge-base", "origin/main", mergeHead).trim();
    const holdReportPath = join(makeTempDir("servo-e2e-review-hold-"), "review.json");
    const holdReport = makeReviewReport(mergeHead, holdMergeBase, [
      "correctness",
      "requirements",
      "testing",
    ]);
    holdReport.coverage = holdReport.coverage.map((entry) =>
      entry.role === "testing"
        ? {
            ...entry,
            skills_applied: [
              {
                name: "mattpocock:tdd",
                status: "applied",
                evidence: "Re-checked schema version 3 merge conflict resolution",
              },
              {
                name: "superpowers:test-driven-development",
                status: "applied",
                evidence: "Verified merged schema version matches expected test state",
              },
            ],
          }
        : entry,
    );
    writeFileSync(holdReportPath, JSON.stringify(holdReport, null, 2), "utf8");
    parseJsonStdout(
      runCli(wtRoot, ["review", holdReportPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: skillEnv,
      }),
    );

    const heldStatus = parseJsonStdout<{
      next: { step: string; reason?: string };
      archived?: unknown;
    }>(
      runCli(wtRoot, ["land"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );
    expect(heldStatus.next.step).toBe("held");
    expect(heldStatus.next.reason).toContain("app/db.py");
    expect(heldStatus.archived).toBeUndefined();

    const mergeCalls = fakeGh.readLog().filter((args) => args[0] === "pr" && args[1] === "merge");
    expect(mergeCalls).toEqual([]);
  }, 15_000);

  test("greenflag rejects malformed artifact paths and plan bind logs refusals and successes to JSONL", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();
    const fakeGh = installFakeGh({ pr: null, runs: [], mergeSetsMerged: true });

    const wtRoot = join(makeTempDir("servo-e2e-guard-"), "guard-phase");
    git(root, "worktree", "add", "--no-track", "-b", "feat/guard-phase", wtRoot, "origin/main");
    parseJsonStdout(
      runCli(wtRoot, ["workspace", "register"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );

    const specPath = "docs/specs/guard-phase.md";
    commitFile(wtRoot, specPath, makeSpec(), "add spec");

    for (const badPath of [
      "docs/specs//guard-phase.md",
      "docs/specs/.md",
      "docs/specs/./guard-phase.md",
      "docs\\specs\\guard-phase.md",
    ]) {
      const res = runCli(wtRoot, ["greenflag", badPath, "--chat"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      });
      expect(res.status).toBe(1);
      expect(res.stderr).toMatch(/Invalid spec path/i);
    }

    // Confirm phase.json was never bound to any malformed path.
    const wsAfterBadPaths = parseJsonStdout<{ spec?: string }>(
      runCli(wtRoot, ["workspace", "current"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );
    expect(wsAfterBadPaths.spec).toBeUndefined();

    // Grant approval and start a full-mode run so plan bind logs into <slug>.jsonl.
    recordApproval({
      root: wtRoot,
      artifactPath: specPath,
      mode: "full",
      autoMerge: true,
      source: "tty",
      isTty: true,
    });
    const claim = parseJsonStdout<{ token: string }>(
      runCli(wtRoot, ["claim", "acquire", "deliver", "s1"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      }),
    );
    parseJsonStdout(
      runCli(wtRoot, ["start", specPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );

    const planPath = "docs/plans/guard-phase.md";
    const firstPlanSha = commitFile(wtRoot, planPath, makePlan(false), "add plan v1");
    commitFile(wtRoot, planPath, `${makePlan(false)}\nExtra note.\n`, "edit plan after check");

    const refusedBind = runCli(wtRoot, ["plan", "bind", planPath, firstPlanSha], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
      claim: claim.token,
    });
    expect(refusedBind.status).toBe(1);

    const latestPlanSha = head(wtRoot);
    parseJsonStdout(
      runCli(wtRoot, ["plan", "bind", planPath, latestPlanSha], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
      }),
    );

    const wtGitDir = git(wtRoot, "rev-parse", "--absolute-git-dir").trim();
    const logPath = join(wtGitDir, "servo-delivery", "guard-phase.jsonl");
    expect(existsSync(logPath)).toBe(true);
    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { command: string[]; refused?: string });

    const bindEntries = entries.filter(
      (entry) => entry.command[0] === "plan" && entry.command[1] === "bind",
    );
    expect(bindEntries).toHaveLength(2);
    expect(bindEntries[0]?.refused).toMatch(/changed after the plan check/i);
    expect(bindEntries[1]?.refused).toBeUndefined();
  });

  test("two cards of one shared spec each get their own brief", () => {
    const stateHome = makeTempDir("servo-e2e-state-");
    const { root } = createRepoWithOrigin();
    const spec = "docs/specs/shared.md";
    commitFile(
      root,
      spec,
      "# Shared\n\n## Acceptance: Must\n\n1. `card-a`: one.\n2. `card-b`: two.\n",
      "add shared spec",
    );
    git(root, "push", "origin", "main");
    const openWorktree = (slug: string): string => {
      const wtRoot = join(makeTempDir("servo-e2e-card-"), slug);
      git(root, "worktree", "add", "--no-track", "-b", `feat/${slug}`, wtRoot, "origin/main");
      return wtRoot;
    };

    const briefs = ["card-a, #11", "card-b, #12"].map((card) => {
      const wt = openWorktree(card.split(",")[0]!);
      parseJsonStdout(
        runCli(wt, ["workspace", "register", "--spec", spec, "--card", card], { stateHome }),
      );
      parseJsonStdout(runCli(wt, ["greenflag", spec, "--chat"], { stateHome }));
      const { token } = parseJsonStdout<{ token: string }>(
        runCli(wt, ["claim", "acquire", "deliver", "s1"], { stateHome }),
      );
      parseJsonStdout(runCli(wt, ["start", spec], { stateHome, claim: token }));
      const { batches } = parseJsonStdout<{ batches: { specFile: string }[][] }>(
        runCli(wt, ["prepare", "plan"], { stateHome, claim: token }),
      );
      return readFileSync(batches[0]![0]!.specFile, "utf8");
    });
    expect(briefs[0]).toContain("- **Card:** card-a, #11\n");
    expect(briefs[1]).toContain("- **Card:** card-b, #12\n");
    expect(briefs[1]).not.toContain("card-a, #11");

    const third = openWorktree("card-c");
    parseJsonStdout(runCli(third, ["workspace", "register"], { stateHome }));
    const refused = runCli(third, ["greenflag", spec, "--chat"], { stateHome });
    expect(refused.status).toBe(1);
    expect(refused.stderr).toContain("Open this spec in its phase workspace");
  });

  test("servo skills check/resolve and servo prepare work end-to-end and audit prepared skill paths in <slug>.jsonl", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();
    const fakeGh = installFakeGh({ pr: null, runs: [], mergeSetsMerged: true });
    const skillRoot = makeTempDir("servo-e2e-skillroot-");
    const emptySkillRoot = makeTempDir("servo-e2e-skillroot-empty-");
    writeRel(skillRoot, "impeccable/SKILL.md", "# Impeccable UI skill\n");
    const impeccablePath = realpathSync(join(skillRoot, "impeccable", "SKILL.md"));

    writeRel(
      root,
      ".servo/config.toml",
      [
        "[skills.required]",
        'phase_ui_direction = ["impeccable"]',
        'implementer_ui = ["impeccable", "repo:fixture-check"]',
        "",
      ].join("\n"),
    );
    writeRel(root, ".servo/skills/fixture-check/SKILL.md", "# Fixture Repo Check\n");
    git(root, "add", ".servo/config.toml", ".servo/skills/fixture-check/SKILL.md");
    git(root, "commit", "-m", "configure skills fixture");
    git(root, "push", "origin", "main");

    // `servo skills check` exits 0 when all required skills resolve.
    const checkOkRes = runCli(root, ["skills", "check"], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
      env: { SERVO_SKILL_ROOTS: skillRoot },
    });
    const checkOk = parseJsonStdout<{
      ok: boolean;
      required: { name: string; path: string }[];
      missingRequired: unknown[];
    }>(checkOkRes);
    expect(checkOk.ok).toBe(true);
    expect(checkOk.missingRequired).toEqual([]);
    expect(checkOk.required.map((s) => s.name).sort()).toEqual([
      "impeccable",
      "repo:fixture-check",
    ]);

    // `servo skills check` exits 1 with JSON stdout and single-line stderr refusal when a required skill is missing.
    const checkFailRes = runCli(root, ["skills", "check"], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
      env: { SERVO_SKILL_ROOTS: emptySkillRoot },
    });
    expect(checkFailRes.status).toBe(1);
    const checkFail = JSON.parse(checkFailRes.stdout) as {
      ok: boolean;
      missingRequired: { name: string }[];
    };
    expect(checkFail.ok).toBe(false);
    expect(checkFail.missingRequired.map((m) => m.name)).toContain("impeccable");
    expect(checkFailRes.stderr.trim()).toContain("impeccable");
    expect(checkFailRes.stderr.trim().split("\n")).toHaveLength(1);

    // `servo skills resolve --role phase --ui` prints resolved skill paths.
    const resolveRes = parseJsonStdout<{
      role: string;
      isUi: boolean;
      required: { name: string; path: string }[];
    }>(
      runCli(root, ["skills", "resolve", "--role", "phase", "--ui"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        env: { SERVO_SKILL_ROOTS: skillRoot },
      }),
    );
    expect(resolveRes.role).toBe("phase");
    expect(resolveRes.isUi).toBe(true);
    expect(resolveRes.required).toEqual([
      expect.objectContaining({ name: "impeccable", path: impeccablePath }),
    ]);

    // Full-mode flow: greenflag -> start -> prepare plan -> draft plan -> prepare check-plan -> plan bind -> prepare task -> task 1.
    const wtRoot = join(makeTempDir("servo-e2e-prep-"), "skills-prepare-e2e");
    git(
      root,
      "worktree",
      "add",
      "--no-track",
      "-b",
      "feat/skills-prepare-e2e",
      wtRoot,
      "origin/main",
    );
    parseJsonStdout(
      runCli(wtRoot, ["workspace", "register"], { stateHome, fakeBin: fakeGh.fakeBin }),
    );

    const specPath = "docs/specs/skills-prepare-e2e.md";
    commitFile(wtRoot, specPath, makeSpec(), "add skills prepare spec");
    recordApproval({
      root: wtRoot,
      artifactPath: specPath,
      mode: "full",
      autoMerge: true,
      source: "tty",
      isTty: true,
    });

    const claim = parseJsonStdout<{ token: string }>(
      runCli(wtRoot, ["claim", "acquire", "deliver", "s1"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
      }),
    );
    const cliEnv = { SERVO_SKILL_ROOTS: skillRoot };

    parseJsonStdout(
      runCli(wtRoot, ["start", specPath], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: cliEnv,
      }),
    );

    const planManifest = parseJsonStdout<{
      step: string;
      batches: { role: string; specFile: string }[][];
    }>(
      runCli(wtRoot, ["prepare", "plan"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: cliEnv,
      }),
    );
    expect(planManifest.step).toBe("plan");
    expect(existsSync(planManifest.batches[0]![0]!.specFile)).toBe(true);

    const planPath = "docs/plans/skills-prepare-e2e.md";
    const uiPlan = (done: boolean) =>
      [
        "# Skills Prepare Plan",
        "",
        "### Task 1: Build UI banner",
        "",
        `Update \`src/ui/banner.tsx\` to render the banner.`,
        "",
        `- [${done ? "x" : " "}] Render UI banner`,
        "",
      ].join("\n");
    const planSha = commitFile(wtRoot, planPath, uiPlan(false), "draft UI plan");

    const checkPlanManifest = parseJsonStdout<{
      step: string;
      batches: { role: string; specFile: string }[][];
    }>(
      runCli(wtRoot, ["prepare", "check-plan"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: cliEnv,
      }),
    );
    expect(checkPlanManifest.step).toBe("check-plan");
    expect(checkPlanManifest.batches.flat()).toHaveLength(2);

    parseJsonStdout(
      runCli(wtRoot, ["plan", "bind", planPath, planSha], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: cliEnv,
      }),
    );

    const taskManifest = parseJsonStdout<{
      step: string;
      batches: {
        role: string;
        specFile: string;
        skills: { required: { name: string; path: string; source: string }[] };
      }[][];
    }>(
      runCli(wtRoot, ["prepare", "task"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: cliEnv,
      }),
    );
    expect(taskManifest.step).toBe("task");
    const taskDispatch = taskManifest.batches[0]![0]!;
    const reqSkills = taskDispatch.skills.required;
    expect(reqSkills.map((s) => s.name)).toEqual(["impeccable", "repo:fixture-check"]);
    const materializedRepoPath = reqSkills.find((s) => s.name === "repo:fixture-check")!.path;
    expect(materializedRepoPath).toContain(join("specs", "skills", "fixture-check.md"));
    const specFileBody = readFileSync(taskDispatch.specFile, "utf8");
    expect(specFileBody).toContain(impeccablePath);
    expect(specFileBody).toContain(materializedRepoPath);

    // Committing without Skill-Applied trailers fails `servo task 1`.
    writeRel(wtRoot, "src/ui/banner.tsx", "export const Banner = () => 'hi';\n");
    writeRel(wtRoot, planPath, uiPlan(true));
    git(wtRoot, "add", "src/ui/banner.tsx", planPath);
    git(wtRoot, "commit", "-m", "implement UI banner without trailers");

    const taskWithoutTrailers = runCli(wtRoot, ["task", "1"], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
      claim: claim.token,
      env: cliEnv,
    });
    expect(taskWithoutTrailers.status).toBe(1);
    expect(taskWithoutTrailers.stderr).toMatch(/impeccable/i);

    // Amending with valid Skill-Applied trailers passes `servo task 1`.
    git(
      wtRoot,
      "commit",
      "--amend",
      "-m",
      [
        "implement UI banner",
        "",
        "Skill-Applied: impeccable | applied | followed component layout and contrast rules on Banner",
        "Skill-Applied: repo:fixture-check | applied | verified fixture-check checklist against banner.tsx",
      ].join("\n"),
    );

    parseJsonStdout(
      runCli(wtRoot, ["task", "1"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        claim: claim.token,
        env: cliEnv,
      }),
    );

    const wtGitDir = git(wtRoot, "rev-parse", "--absolute-git-dir").trim();
    const logPath = join(wtGitDir, "servo-delivery", "skills-prepare-e2e.jsonl");
    expect(existsSync(logPath)).toBe(true);
    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map(
        (line) =>
          JSON.parse(line) as {
            command: string[];
            refused?: string;
            outcome?: {
              step?: string;
              dispatches?: { requiredSkills: { name: string; path: string }[] }[];
              skillsApplied?: { name: string; status: string; evidence: string }[];
            };
          },
      );

    const prepareTaskEntry = entries.find(
      (entry) => entry.command[0] === "prepare" && entry.outcome?.step === "task",
    );
    expect(prepareTaskEntry).toBeDefined();
    expect(prepareTaskEntry?.outcome?.dispatches?.[0]?.requiredSkills).toEqual([
      { name: "impeccable", path: impeccablePath },
      { name: "repo:fixture-check", path: materializedRepoPath },
    ]);

    const taskOkEntry = entries.find(
      (entry) => entry.command[0] === "task" && entry.refused === undefined,
    );
    expect(taskOkEntry?.outcome?.skillsApplied?.map((s) => s.name)).toEqual([
      "impeccable",
      "repo:fixture-check",
    ]);

    // Active run pins `skills check` and `skills resolve` to `run.base` rather than `origin/main` or dirty checkout edits.
    writeRel(wtRoot, ".servo/skills/fixture-check/SKILL.md", "# MUTATED UNTRUSTED\n");
    rmSync(join(root, ".servo", "skills", "fixture-check", "SKILL.md"));
    git(root, "add", "-u", ".servo/skills/fixture-check/SKILL.md");
    git(root, "commit", "-m", "remove fixture-check on main after run started");
    git(root, "push", "origin", "main");
    git(wtRoot, "fetch", "origin");

    const activeCheck = parseJsonStdout<{
      ok: boolean;
      required: { name: string }[];
      missingRequired: unknown[];
    }>(
      runCli(wtRoot, ["skills", "check"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        env: cliEnv,
      }),
    );
    expect(activeCheck.ok).toBe(true);
    expect(activeCheck.missingRequired).toEqual([]);
    expect(activeCheck.required.map((s) => s.name)).toContain("repo:fixture-check");

    const activeResolve = parseJsonStdout<{
      required: { name: string; path: string }[];
    }>(
      runCli(wtRoot, ["skills", "resolve", "--role", "implementer", "--ui"], {
        stateHome,
        fakeBin: fakeGh.fakeBin,
        env: cliEnv,
      }),
    );
    const activeRepoSkill = activeResolve.required.find((s) => s.name === "repo:fixture-check");
    expect(activeRepoSkill).toBeDefined();
    expect(activeRepoSkill!.path).toContain(join("specs", "skills", "fixture-check.md"));
    expect(readFileSync(activeRepoSkill!.path, "utf8")).toBe("# Fixture Repo Check");

    // Once the run is completed (`done: true`), `skills check` and `skills resolve` ignore its stale `base`
    // and fall back to `origin/main` (where `fixture-check` was removed).
    const completedRun = load(wtRoot);
    expect(completedRun).not.toBeNull();
    save(wtRoot, { ...completedRun!, done: true });

    const doneCheck = runCli(wtRoot, ["skills", "check"], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
      env: cliEnv,
    });
    expect(doneCheck.status).toBe(1);
    const doneCheckJson = JSON.parse(doneCheck.stdout) as {
      ok: boolean;
      missingRequired: { name: string }[];
    };
    expect(doneCheckJson.ok).toBe(false);
    expect(doneCheckJson.missingRequired.map((m) => m.name)).toContain("repo:fixture-check");

    const doneResolve = runCli(wtRoot, ["skills", "resolve", "--role", "implementer", "--ui"], {
      stateHome,
      fakeBin: fakeGh.fakeBin,
      env: cliEnv,
    });
    expect(doneResolve.status).toBe(1);
    expect(doneResolve.stderr).toContain("repo:fixture-check");
  }, 15_000);
});

describe("M3 CLI commands E2E", () => {
  function runCliWithInput(
    cwd: string,
    args: string[],
    options: {
      stateHome: string;
      fakeBin?: string;
      claim?: string;
      stdin?: string;
    },
  ): CliResult {
    const basePath = process.env.PATH ?? "/usr/bin:/bin";
    const pathValue = options.fakeBin ? `${options.fakeBin}${delimiter}${basePath}` : basePath;
    const result = Bun.spawnSync([process.execPath, BIN_PATH, ...args], {
      cwd,
      stdin: options.stdin !== undefined ? Buffer.from(options.stdin, "utf8") : "ignore",
      stdout: "pipe",
      stderr: "pipe",
      env: {
        ...process.env,
        PATH: pathValue,
        SERVO_STATE_HOME: options.stateHome,
        ...(options.claim !== undefined ? { SERVO_CLAIM: options.claim } : {}),
      },
    });
    return {
      status: result.exitCode ?? 1,
      stdout: result.stdout.toString("utf8"),
      stderr: result.stderr.toString("utf8"),
    };
  }

  function installM3Gh(state: {
    pr: FakePrState | null;
    runs: (FakeCiRunState & { url?: string })[];
    issues: Record<
      string,
      { number: number; title: string; state: string; url: string; body: string }
    >;
  }): string {
    const fakeBin = makeTempDir("servo-e2e-m3-gh-");
    const statePath = join(fakeBin, "gh-state.json");
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
    const script = `#!/usr/bin/env bun
import { readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
const stdin = args.includes("--body-file") && args[args.indexOf("--body-file") + 1] === "-"
  ? readFileSync(0, "utf8")
  : "";
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(readFileSync(statePath, "utf8"));
if (args[0] === "pr" && args[1] === "view") {
  process.stdout.write(JSON.stringify(state.pr) + "\\n");
  process.exit(0);
}
if (args[0] === "run" && args[1] === "list") {
  const wf = args.includes("--workflow") ? args[args.indexOf("--workflow") + 1] : undefined;
  const commit = args.includes("--commit") ? args[args.indexOf("--commit") + 1] : undefined;
  const filtered = (state.runs || []).filter((r) => {
    if (wf && r.workflowName !== wf) return false;
    if (commit && r.headSha !== commit) return false;
    return true;
  });
  process.stdout.write(JSON.stringify(filtered) + "\\n");
  process.exit(0);
}
if (args[0] === "run" && args[1] === "view") {
  const id = Number(args[2]);
  const run = (state.runs || []).find((r) => r.databaseId === id);
  process.stdout.write(JSON.stringify({ jobs: run?.jobs ?? [] }) + "\\n");
  process.exit(0);
}
if (args[0] === "issue" && args[1] === "list") {
  process.stdout.write(JSON.stringify(Object.values(state.issues || {})) + "\\n");
  process.exit(0);
}
if (args[0] === "issue" && args[1] === "view") {
  const issue = state.issues?.[args[2]];
  if (!issue) {
    process.stderr.write("not found\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(issue) + "\\n");
  process.exit(0);
}
if (args[0] === "issue" && args[1] === "edit") {
  const issue = state.issues?.[args[2]];
  if (issue) {
    issue.body = stdin;
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  }
  process.exit(0);
}
if (args[0] === "issue" && args[1] === "create") {
  process.stdout.write("https://github.com/example/demo/issues/101\\n");
  process.exit(0);
}
if (args[0] === "--version") {
  process.stdout.write("gh version 2.99.0 (fake)\\n");
  process.exit(0);
}
process.stderr.write("unexpected fake gh args: " + args.join(" ") + "\\n");
process.exit(1);
`;
    const ghPath = join(fakeBin, "gh");
    writeFileSync(ghPath, script, "utf8");
    chmodSync(ghPath, 0o755);
    return fakeBin;
  }

  test("exercises item bind, context, board disabled no-op, issue create/takeover, and ci --once", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();
    commitFile(
      root,
      ".servo/config.toml",
      [
        'name = "demo"',
        'default_branch = "main"',
        "",
        "[github]",
        "public_repo = true",
        "",
        "[ci]",
        'workflow = "ci.yml"',
        'fast_workflow = "fast.yml"',
        "",
      ].join("\n"),
      "add m3 config",
    );
    commitFile(root, "AGENTS.md", "# Rules\n", "add rules");
    git(root, "push", "origin", "main");
    const base = head(root);

    const wtRoot = join(makeTempDir("servo-e2e-m3-wt-"), "m3-cli");
    git(root, "worktree", "add", "--no-track", "-b", "feat/m3-cli", wtRoot, "origin/main");
    const specPath = "docs/specs/m3-cli.md";
    const planPath = "docs/plans/m3-cli.md";
    writeRel(wtRoot, specPath, "# M3 CLI Spec\n\n**Takes over:** #91: Add CLI wiring\n");
    writeRel(wtRoot, planPath, makePlan(true));
    git(wtRoot, "add", specPath, planPath);
    git(wtRoot, "commit", "-m", "add m3 cli artifacts");
    const revision = head(wtRoot);
    git(wtRoot, "push", "-u", "origin", "feat/m3-cli");

    save(wtRoot, {
      mode: "full",
      spec: specPath,
      specBlob: git(wtRoot, "rev-parse", `HEAD:${specPath}`).trim(),
      plan: planPath,
      planBlob: git(wtRoot, "rev-parse", `HEAD:${planPath}`).trim(),
      allowedRuleFiles: [],
      reviewPlan: false,
      planReviewed: true,
      autoMerge: false,
      branch: "feat/m3-cli",
      base,
      start: revision,
      head: revision,
      rounds: {
        plan: { heads: [], limit: 3 },
        ci: { heads: [], limit: 3 },
        review: { heads: [], limit: 2 },
      },
      notes: [],
      ci: null,
      review: null,
      done: false,
      pr: { url: "https://github.com/example/demo/pull/77", number: 77 },
    });

    const fakeBin = installM3Gh({
      pr: {
        number: 77,
        url: "https://github.com/example/demo/pull/77",
        state: "OPEN",
        isDraft: true,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: revision,
        mergeable: "MERGEABLE",
      },
      runs: [
        {
          databaseId: 5001,
          attempt: 1,
          status: "in_progress",
          conclusion: "",
          workflowName: "ci.yml",
          headSha: revision,
          url: "https://github.com/example/demo/actions/runs/5001",
          jobs: [{ name: "build", status: "in_progress", conclusion: null }],
        },
        {
          databaseId: 5002,
          attempt: 1,
          status: "in_progress",
          conclusion: "",
          workflowName: "fast.yml",
          headSha: revision,
          url: "https://github.com/example/demo/actions/runs/5002",
          jobs: [{ name: "lint", status: "in_progress", conclusion: null }],
        },
      ],
      issues: {
        "91": {
          number: 91,
          title: "m3-cli: later",
          state: "OPEN",
          url: "https://github.com/example/demo/issues/91",
          body: "- [ ] Add CLI wiring\n- [ ] Leave alone\n",
        },
      },
    });

    // 1. servo item bind requires SERVO_CLAIM in a registered phase workspace and persists itemId into status.
    parseJsonStdout(
      runCli(wtRoot, ["workspace", "register", "feat/m3-cli"], { stateHome, fakeBin }),
    );
    const bindNoClaim = runCliWithInput(wtRoot, ["item", "bind", "77"], { stateHome, fakeBin });
    expect(bindNoClaim.status).toBe(1);
    expect(bindNoClaim.stderr).toMatch(/claim/i);

    const claim = parseJsonStdout<{ token: string }>(
      runCli(wtRoot, ["claim", "acquire", "deliver", "m3-s1"], { stateHome, fakeBin }),
    );
    const bindWrongClaim = runCliWithInput(wtRoot, ["item", "bind", "77"], {
      stateHome,
      fakeBin,
      claim: "wrong-token",
    });
    expect(bindWrongClaim.status).toBe(1);
    const bound = parseJsonStdout<{ itemId: string }>(
      runCliWithInput(wtRoot, ["item", "bind", "77"], { stateHome, fakeBin, claim: claim.token }),
    );
    expect(bound.itemId).toBe("77");
    const currentStatus = parseJsonStdout<{ itemId?: string }>(
      runCli(wtRoot, ["status"], { stateHome, fakeBin }),
    );
    expect(currentStatus.itemId).toBe("77");

    // 2. servo context --no-github hydrates local rules offline.
    const ctx = parseJsonStdout<{ rules: string[]; issues: unknown[] }>(
      runCli(wtRoot, ["context", "--no-github"], { stateHome, fakeBin }),
    );
    expect(ctx.rules).toContain("AGENTS.md");
    expect(ctx.issues).toEqual([]);

    // 3. servo board check / sync / link-spec behave as disabled no-ops; sync validates CLI args.
    const boardCheckOut = parseJsonStdout<{ enabled: boolean; ok: boolean }>(
      runCli(wtRoot, ["board", "check", "42"], { stateHome, fakeBin }),
    );
    expect(boardCheckOut).toEqual({ enabled: false, ok: true });

    const syncMissingArgs = runCli(wtRoot, ["board", "sync", "42"], { stateHome, fakeBin });
    expect(syncMissingArgs.status).toBe(1);

    const syncBadStatus = runCli(wtRoot, ["board", "sync", "42", "--status", "bogus"], {
      stateHome,
      fakeBin,
    });
    expect(syncBadStatus.status).toBe(1);

    const boardSyncOut = parseJsonStdout<{ enabled: boolean; ok: boolean }>(
      runCli(wtRoot, ["board", "sync", "42", "--status", "in_review"], { stateHome, fakeBin }),
    );
    expect(boardSyncOut.enabled).toBe(false);
    expect(boardSyncOut.ok).toBe(true);

    // 4. servo issue create later --dry-run succeeds, secret fails closed, --body-file - reads stdin, symlink refused.
    const dryLater = parseJsonStdout<{ dryRun: boolean; title: string; addedItems: string[] }>(
      runCliWithInput(
        wtRoot,
        [
          "issue",
          "create",
          "later",
          "--slug",
          "m3-cli",
          "--item",
          "Follow-up note",
          "--body-file",
          "-",
          "--dry-run",
        ],
        { stateHome, fakeBin, stdin: "Context body from stdin\n" },
      ),
    );
    expect(dryLater.dryRun).toBe(true);
    expect(dryLater.title).toBe("m3-cli: later");
    expect(dryLater.addedItems).toEqual(["Follow-up note"]);

    const leakedSecret = `ghp_${"a".repeat(36)}`;
    const secretRefused = runCli(
      wtRoot,
      [
        "issue",
        "create",
        "later",
        "--slug",
        "m3-cli",
        "--body",
        `token ${leakedSecret}`,
        "--dry-run",
      ],
      { stateHome, fakeBin },
    );
    expect(secretRefused.status).toBe(1);
    expect(secretRefused.stderr).not.toContain(leakedSecret);

    const bodyDir = makeTempDir("servo-e2e-body-");
    const realBody = join(bodyDir, "real.md");
    const symBody = join(bodyDir, "sym.md");
    writeFileSync(realBody, "safe text\n", "utf8");
    symlinkSync(realBody, symBody);
    const symRefused = runCli(
      wtRoot,
      ["issue", "create", "later", "--slug", "m3-cli", "--body-file", symBody, "--dry-run"],
      { stateHome, fakeBin },
    );
    expect(symRefused.status).toBe(1);
    expect(symRefused.stderr).toMatch(/symlink/i);

    // 5. servo ci --once returns exit 0 on pending and exit 1 on --once --wait.
    const ciBoth = runCliWithInput(wtRoot, ["ci", "--once", "--wait"], {
      stateHome,
      fakeBin,
      claim: claim.token,
    });
    expect(ciBoth.status).toBe(1);

    const ciOnce = runCliWithInput(wtRoot, ["ci", "--once"], {
      stateHome,
      fakeBin,
      claim: claim.token,
    });
    expect(ciOnce.status).toBe(0);
    const ciOnceJson = JSON.parse(ciOnce.stdout) as {
      result: string;
      prRef?: string;
      runUrl?: string;
      fastRunUrl?: string;
    };
    expect(ciOnceJson.result).toBe("pending");
    expect(ciOnceJson.prRef).toBe("example/demo#77");
    expect(ciOnceJson.runUrl).toBe("https://github.com/example/demo/actions/runs/5001");
    expect(ciOnceJson.fastRunUrl).toBe("https://github.com/example/demo/actions/runs/5002");

    // 6. servo issue takeover works even on a completed (done: true) run.
    save(wtRoot, { ...load(wtRoot)!, done: true });
    const takeoverOut = parseJsonStdout<{
      updated: { number: number; url: string; ticked: string[] }[];
      warnings: string[];
    }>(runCli(wtRoot, ["issue", "takeover"], { stateHome, fakeBin }));
    expect(takeoverOut.updated).toEqual([
      {
        number: 91,
        url: "https://github.com/example/demo/issues/91",
        ticked: ["Add CLI wiring"],
      },
    ]);
  });

  test("M4 lease, failover, and fleet CLI commands end-to-end", () => {
    const stateHome = process.env.SERVO_STATE_HOME!;
    const { root } = createRepoWithOrigin();

    // Lease acquire (ports with --no-probe and exclusive surface), list, and release all.
    const portsLease = parseJsonStdout<{
      resource: string;
      acquired: boolean;
      ports: number[];
      env: Record<string, string>;
    }>(runCli(root, ["lease", "acquire", "ports", "--no-probe"], { stateHome }));
    expect(portsLease.resource).toBe("ports");
    expect(portsLease.acquired).toBe(true);
    expect(portsLease.ports.length).toBeGreaterThan(0);
    expect(portsLease.env.SERVO_PORT_BASE).toBe(String(portsLease.ports[0]));

    const benchLease = parseJsonStdout<{
      resource: string;
      kind: string;
      acquired: boolean;
    }>(runCli(root, ["lease", "acquire", "benchmark"], { stateHome }));
    expect(benchLease.resource).toBe("benchmark");
    expect(benchLease.kind).toBe("surface");
    expect(benchLease.acquired).toBe(true);

    const listOut = parseJsonStdout<{
      portBlocks: { basePort: number }[];
      exclusive: { resourceKey: string }[];
    }>(runCli(root, ["lease", "list"], { stateHome }));
    expect(listOut.portBlocks).toHaveLength(1);
    expect(listOut.exclusive.map((e) => e.resourceKey)).toEqual(["benchmark"]);

    // Failover set with --reason, status, and clear --all.
    const failoverSet = parseJsonStdout<{ provider: string; until: string; reason: string }>(
      runCli(
        root,
        ["failover", "set", "claude", "--until", "2099-01-01T00:00:00Z", "--reason", "quota"],
        { stateHome },
      ),
    );
    expect(failoverSet.provider).toBe("claude");
    expect(failoverSet.until).toBe("2099-01-01T00:00:00.000Z");
    expect(failoverSet.reason).toBe("quota");

    const failoverStat = parseJsonStdout<{
      active: { provider: string; reason: string }[];
      exhausted: boolean;
      wakeAt: string | null;
    }>(runCli(root, ["failover", "status"], { stateHome }));
    expect(failoverStat.active).toHaveLength(1);
    expect(failoverStat.active[0]?.provider).toBe("claude");
    expect(failoverStat.active[0]?.reason).toBe("quota");
    expect(failoverStat.exhausted).toBe(false);
    expect(failoverStat.wakeAt).toBe("2099-01-01T00:00:00.000Z");

    // Fleet --no-github returns full portfolio JSON shape including leases and failover.
    const fleetOut = parseJsonStdout<{
      maxConcurrent: number;
      activeDeliveries: number;
      availableSlots: number;
      workspaces: unknown[];
      leases: { portBlocks: unknown[]; exclusive: unknown[] };
      failover: { active: unknown[]; exhausted: boolean; wakeAt: string | null };
    }>(runCli(root, ["fleet", "--no-github"], { stateHome }));
    expect(typeof fleetOut.maxConcurrent).toBe("number");
    expect(fleetOut.activeDeliveries).toBe(0);
    expect(fleetOut.availableSlots).toBe(fleetOut.maxConcurrent);
    expect(Array.isArray(fleetOut.workspaces)).toBe(true);
    expect(fleetOut.leases.portBlocks).toHaveLength(1);
    expect(fleetOut.leases.exclusive).toHaveLength(1);
    expect(fleetOut.failover.active).toHaveLength(1);

    const clearAll = parseJsonStdout<{ cleared: number; provider: string | null }>(
      runCli(root, ["failover", "clear", "--all"], { stateHome }),
    );
    expect(clearAll).toEqual({ cleared: 1, provider: null });

    const releaseAll = parseJsonStdout<{ released: boolean; count: number; target: string }>(
      runCli(root, ["lease", "release", "all"], { stateHome }),
    );
    expect(releaseAll).toEqual({ released: true, count: 2, target: "all" });

    const listAfterRelease = parseJsonStdout<{ portBlocks: unknown[]; exclusive: unknown[] }>(
      runCli(root, ["lease", "list"], { stateHome }),
    );
    expect(listAfterRelease).toEqual({ portBlocks: [], exclusive: [] });
  });
});
