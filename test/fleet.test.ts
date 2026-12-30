import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { git } from "../src/adapters/git.ts";
import type { OrcaRunner } from "../src/adapters/orca.ts";
import { repoKey } from "../src/core/approvals.ts";
import { acquireClaim } from "../src/core/claim.ts";
import { setFailover } from "../src/core/failover.ts";
import { gatherFleet } from "../src/core/fleet.ts";
import { acquireLease, acquirePorts } from "../src/core/resources.ts";
import { BASE_LIMITS, save, type Run } from "../src/core/run.ts";
import { registerCurrentWorkspace, stateDirectory } from "../src/core/workspace.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createRepo(name: string): string {
  const parent = makeTempDir(`servo-fleet-${name}-`);
  const root = join(parent, name);
  mkdirSync(root, { recursive: true });
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(join(root, "README.md"), `# ${name}\n`, "utf8");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "init");
  // Set up local origin/main ref so run/status helpers can inspect merge-base without network.
  git(root, "update-ref", "refs/remotes/origin/main", "HEAD");
  return realpathSync(root);
}

function createWorktree(repo: string, slug: string, branchName: string): string {
  const wt = join(makeTempDir(`servo-wt-${slug}-`), slug);
  git(repo, "worktree", "add", "-b", branchName, wt, "main");
  return realpathSync(wt);
}

function commitFile(wt: string, relPath: string, content: string, message: string): string {
  const fullPath = join(wt, relPath);
  mkdirSync(join(fullPath, ".."), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
  git(wt, "add", relPath);
  git(wt, "commit", "-m", message);
  return git(wt, "rev-parse", "HEAD").trim();
}

function okOrca(
  workers: Array<{
    dispatchId: string;
    taskId?: string;
    state: string;
    liveness?: string;
    workspace?: string;
  }> = [],
  ports: number[] = [],
): OrcaRunner {
  return (args) => {
    if (args[0] === "ports") {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: { ports: ports.map((port) => ({ port })) },
        }),
        stderr: "",
      };
    }
    if (args[0] === "orchestration" && args[1] === "worker-list") {
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: { workers },
        }),
        stderr: "",
      };
    }
    return { ok: false, stdout: "", stderr: "unexpected command", error: "unexpected command" };
  };
}

function offlineOrca(message = "orca daemon unreachable"): OrcaRunner {
  return () => ({ ok: false, stdout: "", stderr: message, error: message });
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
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

describe("gatherFleet", () => {
  test("empty repo returns zero workspaces, default headroom, empty leases, and clean failover", () => {
    const repo = createRepo("empty-app");
    const now = new Date("2026-12-30T12:00:00.000Z");

    const overview = gatherFleet(repo, {
      noGithub: true,
      now,
      orcaRunner: okOrca(),
    });

    expect(overview.repoRoot).toBe(repoKey(repo));
    expect(overview.repoName).toBe("empty-app");
    expect(overview.maxConcurrent).toBe(3);
    expect(overview.activeDeliveries).toBe(0);
    expect(overview.availableSlots).toBe(3);
    expect(overview.workspaces).toEqual([]);
    expect(overview.leases).toEqual({ portBlocks: [], exclusive: [] });
    expect(overview.failover).toEqual({ active: [], exhausted: false, wakeAt: null });
    expect(overview.warnings).toEqual([]);
  });

  test("aggregates multi-worktree repo, leases, workers, failover, and redacts claim tokens", () => {
    const repo = createRepo("main-app");
    const otherRepo = createRepo("other-app");
    const now = new Date("2026-12-30T12:00:00.000Z");
    const futureIso = "2026-12-30T14:00:00.000Z";

    // wtA: active delivery with claim, port_blocks, benchmark lease, and **Lands after:**
    const wtA = createWorktree(repo, "alpha", "feat/alpha");
    registerCurrentWorkspace(wtA, {
      mode: "full",
      spec: "docs/specs/alpha.md",
      card: "#101",
    });
    const baseSha = git(wtA, "rev-parse", "main").trim();
    const specA = [
      "# Alpha",
      "",
      "**Lands after:** `#42`, `feat/base-auth`, `none`",
      "**Card:** #101",
      "",
      "## Must",
      "- Do alpha",
      "",
      "## Later",
      "- None",
      "",
    ].join("\n");
    const headA = commitFile(wtA, "docs/specs/alpha.md", specA, "add alpha spec");
    const specBlobA = git(wtA, "rev-parse", "HEAD:docs/specs/alpha.md").trim();
    const runA: Run = {
      mode: "full",
      spec: "docs/specs/alpha.md",
      specBlob: specBlobA,
      itemId: "item-alpha",
      allowedRuleFiles: [],
      reviewPlan: true,
      planReviewed: false,
      autoMerge: true,
      branch: "feat/alpha",
      base: baseSha,
      start: headA,
      head: headA,
      rounds: {
        plan: { heads: [], limit: BASE_LIMITS.plan },
        ci: { heads: [], limit: BASE_LIMITS.ci },
        review: { heads: [], limit: BASE_LIMITS.review },
      },
      notes: [],
      ci: null,
      review: null,
      done: false,
    };
    save(wtA, runA);
    const claimA = acquireClaim(wtA, "deliver", "session-alpha");
    const portsA = acquirePorts(wtA, { now, probe: false, orcaRunner: okOrca() });
    acquireLease(wtA, "benchmark", { now, orcaRunner: okOrca() });

    // wtB: planning-only workspace with phase claim, committed spec, and active Orca worker
    const wtB = createWorktree(repo, "beta", "feat/beta");
    registerCurrentWorkspace(wtB, {
      mode: "full",
      spec: "docs/specs/beta.md",
      card: "#202",
    });
    const specB = [
      "# Beta",
      "",
      "**Lands after:** `alpha`, `n/a`",
      "**Card:** #202",
      "",
      "## Must",
      "- Do beta",
      "",
      "## Later",
      "- None",
      "",
    ].join("\n");
    commitFile(wtB, "docs/specs/beta.md", specB, "add beta spec");
    const claimB = acquireClaim(wtB, "phase", "session-beta");

    // 3rd lease from an unrelated repo
    const otherWt = createWorktree(otherRepo, "gamma", "feat/gamma");
    acquireLease(otherWt, "land", { now, orcaRunner: okOrca() });

    // Active claude failover cooldown
    setFailover("claude", { until: futureIso, reason: "rate limit", now });

    const orca = okOrca([
      {
        dispatchId: "disp-beta-1",
        taskId: "task-beta-1",
        state: "running",
        liveness: "running",
        workspace: `repo-id::${wtB}`,
      },
      {
        dispatchId: "disp-beta-done",
        taskId: "task-beta-0",
        state: "succeeded",
        liveness: "exited",
        workspace: `repo-id::${wtB}`,
      },
    ]);

    let findPrCalled = false;
    const overview = gatherFleet(repo, {
      noGithub: true,
      now,
      orcaRunner: orca,
      findPr: () => {
        findPrCalled = true;
        return null;
      },
    });

    expect(findPrCalled).toBe(false);
    expect(overview.repoRoot).toBe(repoKey(repo));
    expect(overview.repoName).toBe("main-app");
    expect(overview.maxConcurrent).toBe(3);
    expect(overview.activeDeliveries).toBe(1);
    expect(overview.availableSlots).toBe(2);
    expect(overview.warnings).toEqual([]);

    const entryA = overview.workspaces.find((ws) => ws.phase === "alpha");
    const entryB = overview.workspaces.find((ws) => ws.phase === "beta");
    expect(entryA).toBeDefined();
    expect(entryB).toBeDefined();

    // wtA assertions
    expect(entryA?.active).toBe(true);
    expect(entryA?.done).toBe(false);
    expect(entryA?.dirty).toBe(false);
    expect(entryA?.nextStep).toBe("plan");
    expect(entryA?.itemId).toBe("item-alpha");
    expect(entryA?.card).toBe("#101");
    expect(entryA?.pr).toBeNull();
    expect(entryA?.landsAfter).toEqual(["#42", "feat/base-auth"]);
    expect(entryA?.claim).toEqual({
      owner: claimA.owner,
      activity: "deliver",
      session: "session-alpha",
    });
    expect(entryA?.portBlock?.basePort).toBe(portsA.basePort);
    expect(entryA?.leases.map((l) => l.resourceKey)).toEqual(["benchmark"]);
    expect(entryA?.activeWorkers).toEqual([]);
    expect(entryA?.error).toBeUndefined();

    // wtB assertions
    expect(entryB?.active).toBe(false);
    expect(entryB?.done).toBe(false);
    expect(entryB?.dirty).toBeNull();
    expect(entryB?.nextStep).toBeNull();
    expect(entryB?.itemId).toBeNull();
    expect(entryB?.card).toBe("#202");
    expect(entryB?.pr).toBeNull();
    expect(entryB?.landsAfter).toEqual(["alpha"]);
    expect(entryB?.claim).toEqual({
      owner: claimB.owner,
      activity: "phase",
      session: "session-beta",
    });
    expect(entryB?.portBlock).toBeNull();
    expect(entryB?.leases).toEqual([]);
    expect(entryB?.activeWorkers).toEqual([
      {
        dispatchId: "disp-beta-1",
        taskId: "task-beta-1",
        state: "running",
        liveness: "running",
      },
    ]);
    expect(entryB?.error).toBeUndefined();

    // Unrelated repo lease is present with sameRepo: false
    const otherLease = overview.leases.exclusive.find(
      (l) => l.resourceKey === `land:${repoKey(otherRepo)}`,
    );
    expect(otherLease).toBeDefined();
    expect(otherLease?.sameRepo).toBe(false);

    // Active failover cooldown
    expect(overview.failover.active).toHaveLength(1);
    expect(overview.failover.active[0]?.provider).toBe("claude");
    expect(overview.failover.active[0]?.until).toBe(futureIso);
    expect(overview.failover.exhausted).toBe(false);
    expect(overview.failover.wakeAt).toBe(futureIso);

    // Critical security invariant: claim tokens MUST never appear anywhere in output.
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain(claimA.token);
    expect(serialized).not.toContain(claimB.token);
  });

  test("degrades gracefully with a non-fatal warning when Orca is unreachable", () => {
    const repo = createRepo("offline-app");
    const wt = createWorktree(repo, "solo", "feat/solo");
    registerCurrentWorkspace(wt, { mode: "full" });

    const overview = gatherFleet(repo, {
      noGithub: true,
      orcaRunner: offlineOrca("connection refused"),
    });

    expect(overview.workspaces).toHaveLength(1);
    expect(overview.workspaces[0]?.activeWorkers).toEqual([]);
    expect(overview.warnings.length).toBeGreaterThanOrEqual(1);
    expect(overview.warnings.join(" ")).toContain("connection refused");
  });

  test("isolates per-worktree errors into entry.error without failing the whole snapshot", () => {
    const repo = createRepo("partial-app");
    const wtGood = createWorktree(repo, "good", "feat/good");
    const wtBad = createWorktree(repo, "bad", "feat/bad");
    registerCurrentWorkspace(wtGood, { mode: "full" });
    registerCurrentWorkspace(wtBad, { mode: "full" });

    // Corrupt wtBad's run.json so load() throws SyntaxError.
    const badStateDir = stateDirectory(wtBad);
    mkdirSync(badStateDir, { recursive: true });
    writeFileSync(join(badStateDir, "run.json"), "{ not valid json", "utf8");

    const overview = gatherFleet(repo, {
      noGithub: true,
      orcaRunner: okOrca(),
    });

    expect(overview.workspaces).toHaveLength(2);
    const goodEntry = overview.workspaces.find((ws) => ws.phase === "good");
    const badEntry = overview.workspaces.find((ws) => ws.phase === "bad");
    expect(goodEntry?.error).toBeUndefined();
    expect(badEntry?.error).toBeTruthy();
  });

  test("does not create writer.sqlite when inspecting an unclaimed workspace", () => {
    const repo = createRepo("readonly-app");
    const wt = createWorktree(repo, "unclaimed", "feat/unclaimed");
    registerCurrentWorkspace(wt, { mode: "full" });
    const writerDb = join(stateDirectory(wt), "writer.sqlite");
    expect(existsSync(writerDb)).toBe(false);

    const overview = gatherFleet(repo, {
      noGithub: true,
      orcaRunner: okOrca(),
    });

    expect(overview.workspaces).toHaveLength(1);
    expect(overview.workspaces[0]?.claim).toBeNull();
    expect(existsSync(writerDb)).toBe(false);
  });
});
