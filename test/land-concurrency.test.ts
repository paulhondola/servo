import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { CORE_REVIEWERS } from "../src/core/config.ts";
import { land } from "../src/core/land.ts";
import { acquireLease, listLeases } from "../src/core/resources.ts";
import { review } from "../src/core/review.ts";
import {
  load,
  registerPhasePlan,
  runLandsAfter,
  save,
  start,
  task,
  type Review,
} from "../src/core/run.ts";

let tempRoots: string[] = [];
let savedPath: string | undefined;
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
  headRefName?: string;
}

interface FakeGhConfig {
  prsByNumber: Record<string, FakePrState>;
  prsByBranch: Record<string, FakePrState>;
  mergedPrs: Array<{ number: number; headRefName: string; state: string; baseRefName?: string }>;
  failViewNumbers?: number[];
  failList?: boolean;
  logPath: string;
  statePath: string;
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

function createRepoWithWorktrees(): {
  origin: string;
  wtA: string;
  wtB: string;
} {
  const origin = makeTempDir("servo-landc-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const wtA = makeTempDir("servo-landc-wta-");
  git(wtA, "init", "-b", "main");
  git(wtA, "config", "user.name", "Test User");
  git(wtA, "config", "user.email", "test@example.com");
  git(wtA, "remote", "add", "origin", origin);
  commitFile(wtA, "README.md", "# Demo\n", "initial commit");
  git(wtA, "push", "-u", "origin", "main");

  const wtB = makeTempDir("servo-landc-wtb-");
  // Remove empty dir so git worktree add can create it cleanly.
  rmSync(wtB, { recursive: true, force: true });
  git(wtA, "worktree", "add", "-b", "feat/phase-b", wtB, "main");
  git(wtB, "config", "user.name", "Test User");
  git(wtB, "config", "user.email", "test@example.com");

  return { origin, wtA, wtB };
}

function advanceOriginMain(
  origin: string,
  relPath: string,
  content: string,
  message: string,
): string {
  const mainClone = makeTempDir("servo-landc-main-");
  git(mainClone, "clone", "-b", "main", origin, ".");
  git(mainClone, "config", "user.name", "Main User");
  git(mainClone, "config", "user.email", "main@example.com");
  const commit = commitFile(mainClone, relPath, content, message);
  git(mainClone, "push", "origin", "main");
  return commit;
}

function makePlan(done = false, options?: { title?: string; headerLines?: string[] }): string {
  const mark = done ? "x" : " ";
  const title = options?.title ?? "Demo Plan";
  const headers = options?.headerLines ?? [];
  return [
    `# ${title}`,
    ...(headers.length > 0 ? ["", ...headers] : []),
    "",
    "### Task 1: Implement feature",
    "",
    `- [${mark}] Write implementation`,
    "",
  ].join("\n");
}

function makeSpec(options?: { title?: string; headerLines?: string[] }): string {
  const title = options?.title ?? "Demo Spec";
  const headers = options?.headerLines ?? [];
  return [
    `# ${title}`,
    ...(headers.length > 0 ? ["", ...headers] : []),
    "",
    "## Must",
    "",
    "- Implement cleanly.",
    "",
    "## Later",
    "",
    "- Nothing else.",
    "",
  ].join("\n");
}

function makeReviewReport(
  revision: string,
  mergeBase: string,
  findings: Review["findings"] = [],
): Review {
  return {
    head: revision,
    mergeBase,
    coverage: CORE_REVIEWERS.map((role) => ({
      role,
      head: revision,
      status: "reviewed",
      evidence: `checked ${role} at ${revision.slice(0, 7)}`,
    })),
    findings,
  };
}

function installFakeGh(initial: Omit<FakeGhConfig, "logPath" | "statePath">): {
  readCalls: () => string[][];
  updateConfig: (updater: (config: FakeGhConfig) => void) => void;
} {
  const binDir = makeTempDir("servo-landc-ghbin-");
  const statePath = join(binDir, "state.json");
  const logPath = join(binDir, "calls.jsonl");
  const config: FakeGhConfig = { ...initial, logPath, statePath };
  writeFileSync(statePath, JSON.stringify(config, null, 2), "utf8");
  writeFileSync(logPath, "", "utf8");

  const scriptPath = join(binDir, "gh");
  const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const statePath = ${JSON.stringify(statePath)};
const config = JSON.parse(readFileSync(statePath, "utf8"));
appendFileSync(config.logPath, JSON.stringify(args) + "\\n");

function getFlag(name) {
  const idx = args.indexOf(name);
  return idx >= 0 && idx + 1 < args.length ? args[idx + 1] : undefined;
}

if (args[0] === "pr" && args[1] === "view") {
  const target = args[2] ?? "";
  if (/^\\d+$/.test(target)) {
    const num = Number(target);
    if ((config.failViewNumbers ?? []).includes(num)) {
      console.error("simulated gh pr view failure for #" + target);
      process.exit(1);
    }
    const pr = config.prsByNumber[target];
    if (!pr) {
      console.error("no pull request found for number " + target);
      process.exit(1);
    }
    console.log(JSON.stringify(pr));
    process.exit(0);
  }
  const byBranch = config.prsByBranch[target];
  if (!byBranch) {
    console.error("no pull request found for branch " + target);
    process.exit(1);
  }
  console.log(JSON.stringify(byBranch));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "list") {
  if (config.failList) {
    console.error("simulated gh pr list failure");
    process.exit(1);
  }
  const state = getFlag("--state");
  const base = getFlag("--base");
  const headFilter = getFlag("--head");
  if (state === "merged") {
    let matches = (config.mergedPrs ?? []).filter((pr) => {
      if (base && (pr.baseRefName ?? "main") !== base) return false;
      if (headFilter && pr.headRefName !== headFilter) return false;
      return true;
    });
    console.log(JSON.stringify(matches));
    process.exit(0);
  }
  const open = Object.values(config.prsByBranch).filter((pr) => {
    if (pr.state !== "OPEN") return false;
    if (base && pr.baseRefName !== base) return false;
    if (headFilter && pr.headRefName !== headFilter) return false;
    return true;
  });
  console.log(JSON.stringify(open));
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "merge") {
  const num = args[2] ?? "";
  const pr = config.prsByNumber[num];
  if (!pr) {
    console.error("cannot merge unknown PR " + num);
    process.exit(1);
  }
  pr.state = "MERGED";
  if (pr.headRefName && config.prsByBranch[pr.headRefName]) {
    config.prsByBranch[pr.headRefName].state = "MERGED";
  }
  writeFileSync(statePath, JSON.stringify(config, null, 2), "utf8");
  console.log("merged");
  process.exit(0);
}

console.error("Unexpected fake gh invocation: " + args.join(" "));
process.exit(1);
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;

  return {
    readCalls: () =>
      readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
    updateConfig: (updater: (cfg: FakeGhConfig) => void) => {
      const current = JSON.parse(readFileSync(statePath, "utf8")) as FakeGhConfig;
      updater(current);
      writeFileSync(statePath, JSON.stringify(current, null, 2), "utf8");
    },
  };
}

function setupFastPhase(
  root: string,
  options: {
    branch: string;
    planPath: string;
    featureFile: string;
    prNumber: number;
    headerLines?: string[];
    approvalSource?: "tty" | "chat";
    findings?: Review["findings"];
    createBranch?: boolean;
  },
): FakePrState {
  if (options.createBranch !== false) {
    git(root, "checkout", "-b", options.branch);
  }
  commitFile(
    root,
    options.planPath,
    makePlan(false, { title: options.branch, headerLines: options.headerLines }),
    `add plan for ${options.branch}`,
  );
  const source = options.approvalSource ?? "tty";
  recordApproval({
    root,
    artifactPath: options.planPath,
    mode: "fast",
    autoMerge: source === "tty",
    reviewPlan: false,
    allowedRuleFiles: [],
    source,
    isTty: source === "tty",
  });
  start(root, options.planPath);

  writeRel(root, options.featureFile, `export const phase = ${JSON.stringify(options.branch)};\n`);
  writeRel(
    root,
    options.planPath,
    makePlan(true, { title: options.branch, headerLines: options.headerLines }),
  );
  git(root, "add", options.featureFile, options.planPath);
  git(root, "commit", "-m", `complete ${options.branch}`);
  const doneHead = head(root);
  task(root, 1);

  const mergeBase = git(root, "merge-base", "origin/main", doneHead).trim();
  const pr: FakePrState = {
    number: options.prNumber,
    url: `https://github.com/org/repo/pull/${options.prNumber}`,
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    baseRefName: "main",
    headRefOid: doneHead,
    headRefName: options.branch,
    mergeable: "MERGEABLE",
  };

  const current = load(root)!;
  save(root, {
    ...current,
    pr: { url: pr.url, number: pr.number },
    ci: { head: doneHead, result: "passed", runId: options.prNumber * 10, attempt: 1 },
  });
  review(root, makeReviewReport(doneHead, mergeBase, options.findings ?? []), pr);

  const reviewed = load(root)!;
  save(root, {
    ...reviewed,
    landing: { reviewed: doneHead, laps: 0, fixed: [] },
  });
  return pr;
}

function landLeaseCount(root: string): number {
  return listLeases(root).exclusive.filter((lease) => lease.kind === "land").length;
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-landc-state-");
});

afterEach(() => {
  process.env.PATH = savedPath;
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

describe("runLandsAfter", () => {
  test("reads immutable specBlob/planBlob headers, filters none/n/a sentinels, and deduplicates preserving order", () => {
    const { wtA } = createRepoWithWorktrees();
    git(wtA, "checkout", "-b", "feat/full-deps");

    const specPath = "docs/specs/full-deps.md";
    const planPath = "docs/plans/full-deps.md";
    commitFile(
      wtA,
      specPath,
      makeSpec({
        headerLines: ["**Lands after:** `#42`, `none`, `N/A`, `feat/upstream`, `#42`"],
      }),
      "add spec",
    );
    recordApproval({
      root: wtA,
      artifactPath: specPath,
      mode: "full",
      autoMerge: true,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "tty",
      isTty: true,
    });
    start(wtA, specPath);

    const planCommit = commitFile(
      wtA,
      planPath,
      makePlan(false, {
        headerLines: ["**Lands after:** `feat/upstream`, `upstream-auth`, `None`"],
      }),
      "add plan",
    );
    registerPhasePlan(wtA, planPath, planCommit);

    // Mutate HEAD copy of spec and plan after blobs are bound; runLandsAfter must still use bound blobs.
    commitFile(
      wtA,
      specPath,
      makeSpec({ headerLines: ["**Lands after:** `#999`"] }),
      "tamper spec header",
    );
    commitFile(
      wtA,
      planPath,
      makePlan(false, { headerLines: ["**Lands after:** `should-not-appear`"] }),
      "tamper plan header",
    );

    const run = load(wtA)!;
    expect(runLandsAfter(wtA, run)).toEqual(["#42", "feat/upstream", "upstream-auth"]);
  });

  test("falls back to run.head when specBlob/planBlob are unbound", () => {
    const { wtA } = createRepoWithWorktrees();
    git(wtA, "checkout", "-b", "feat/unbound-deps");
    const planPath = "docs/plans/unbound.md";
    const planHead = commitFile(
      wtA,
      planPath,
      makePlan(false, { headerLines: ["**Lands after:** `#7`, `n/a`, `slug-one`"] }),
      "add plan",
    );
    const run = {
      mode: "fast" as const,
      plan: planPath,
      allowedRuleFiles: [],
      reviewPlan: false,
      planReviewed: true,
      autoMerge: true,
      branch: "feat/unbound-deps",
      base: planHead,
      start: planHead,
      head: planHead,
      rounds: {
        plan: { heads: [], limit: 3 },
        ci: { heads: [], limit: 3 },
        review: { heads: [], limit: 2 },
      },
      notes: [],
      ci: null,
      review: null,
      done: false,
    };
    expect(runLandsAfter(wtA, run)).toEqual(["#7", "slug-one"]);
  });
});

describe("Lands after verification before land lock", () => {
  test("fails closed on unmerged #42 without acquiring land:<repoRoot> or mutating run.json", () => {
    const { wtA } = createRepoWithWorktrees();
    const pr = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
      headerLines: ["**Lands after:** `#42`"],
    });
    const beforeRun = JSON.stringify(load(wtA));

    const fakeGh = installFakeGh({
      prsByNumber: {
        "101": pr,
        "42": {
          number: 42,
          url: "https://github.com/org/repo/pull/42",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          baseRefName: "main",
          headRefOid: "deadbeef",
          mergeable: "MERGEABLE",
        },
      },
      prsByBranch: { "feat/phase-a": pr },
      mergedPrs: [],
    });

    expect(() => land(wtA)).toThrow(/#42/);
    expect(landLeaseCount(wtA)).toBe(0);
    expect(JSON.stringify(load(wtA))).toBe(beforeRun);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("proceeds to land when #42 is MERGED into main", () => {
    const { wtA } = createRepoWithWorktrees();
    const pr = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
      headerLines: ["**Lands after:** `#42`"],
    });
    installFakeGh({
      prsByNumber: {
        "101": pr,
        "42": {
          number: 42,
          url: "https://github.com/org/repo/pull/42",
          state: "MERGED",
          isDraft: false,
          isCrossRepository: false,
          baseRefName: "main",
          headRefOid: "deadbeef",
          mergeable: "MERGEABLE",
        },
      },
      prsByBranch: { "feat/phase-a": pr },
      mergedPrs: [],
    });

    const res = land(wtA);
    expect(res.next.step).toBe("done");
    expect(landLeaseCount(wtA)).toBe(0);
  });

  test("fails closed when #42 is MERGED into a different base branch", () => {
    const { wtA } = createRepoWithWorktrees();
    const pr = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
      headerLines: ["**Lands after:** `#42`"],
    });
    installFakeGh({
      prsByNumber: {
        "101": pr,
        "42": {
          number: 42,
          url: "https://github.com/org/repo/pull/42",
          state: "MERGED",
          isDraft: false,
          isCrossRepository: false,
          baseRefName: "develop",
          headRefOid: "deadbeef",
          mergeable: "MERGEABLE",
        },
      },
      prsByBranch: { "feat/phase-a": pr },
      mergedPrs: [],
    });

    expect(() => land(wtA)).toThrow(/#42/);
    expect(landLeaseCount(wtA)).toBe(0);
  });

  test("branch dependency passes via merged PR or origin ancestry fallback and fails closed otherwise", () => {
    // 1. Fails closed when neither merged PR nor origin/feat/upstream ancestor exists.
    {
      const { wtA } = createRepoWithWorktrees();
      const pr = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        headerLines: ["**Lands after:** `feat/upstream`"],
      });
      installFakeGh({
        prsByNumber: { "101": pr },
        prsByBranch: { "feat/phase-a": pr },
        mergedPrs: [],
      });

      expect(() => land(wtA)).toThrow(/feat\/upstream/);
      expect(landLeaseCount(wtA)).toBe(0);
    }

    // 2. Passes when gh pr list --state merged --base main --head feat/upstream returns a merged PR.
    {
      const { wtA } = createRepoWithWorktrees();
      const pr = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        headerLines: ["**Lands after:** `feat/upstream`"],
      });
      installFakeGh({
        prsByNumber: { "101": pr },
        prsByBranch: { "feat/phase-a": pr },
        mergedPrs: [{ number: 55, headRefName: "feat/upstream", state: "MERGED" }],
      });

      expect(land(wtA).next.step).toBe("done");
    }

    // 3. Passes via origin/feat/upstream ancestry of origin/main when gh pr list returns [].
    {
      const { origin, wtA } = createRepoWithWorktrees();
      const pr = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        headerLines: ["**Lands after:** `feat/upstream`"],
      });

      const upstreamClone = makeTempDir("servo-landc-upstream-");
      git(upstreamClone, "clone", "-b", "main", origin, ".");
      git(upstreamClone, "config", "user.name", "Upstream User");
      git(upstreamClone, "config", "user.email", "upstream@example.com");
      git(upstreamClone, "checkout", "-b", "feat/upstream");
      commitFile(upstreamClone, "UPSTREAM.md", "upstream work\n", "upstream commit");
      git(upstreamClone, "push", "-u", "origin", "feat/upstream");
      git(upstreamClone, "checkout", "main");
      git(upstreamClone, "merge", "--no-ff", "--no-edit", "feat/upstream");
      git(upstreamClone, "push", "origin", "main");

      // Fetch origin/feat/upstream into wtA so the remote-tracking ref exists locally.
      git(wtA, "fetch", "origin", "feat/upstream");

      installFakeGh({
        prsByNumber: { "101": pr },
        prsByBranch: { "feat/phase-a": pr },
        mergedPrs: [],
      });

      // First lap merges updated origin/main (containing origin/feat/upstream) cleanly -> publish.
      const res = land(wtA);
      expect(res.next.step).toBe("publish");
      expect(landLeaseCount(wtA)).toBe(1);
    }
  });

  test("bare slug dependency checks merged PR list once across multiple slugs and fails closed when absent", () => {
    // Absent slug fails closed without taking lock.
    {
      const { wtA } = createRepoWithWorktrees();
      const pr = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        headerLines: ["**Lands after:** `upstream-auth`"],
      });
      installFakeGh({
        prsByNumber: { "101": pr },
        prsByBranch: { "feat/phase-a": pr },
        mergedPrs: [{ number: 60, headRefName: "feat/other", state: "MERGED" }],
      });

      expect(() => land(wtA)).toThrow(/upstream-auth/);
      expect(landLeaseCount(wtA)).toBe(0);
    }

    // Multiple slugs reuse a single gh pr list --state merged --base main --limit 100 call.
    {
      const { wtA } = createRepoWithWorktrees();
      const pr = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        headerLines: ["**Lands after:** `upstream-auth`, `billing-v2`"],
      });
      const fakeGh = installFakeGh({
        prsByNumber: { "101": pr },
        prsByBranch: { "feat/phase-a": pr },
        mergedPrs: [
          { number: 60, headRefName: "feat/upstream-auth", state: "MERGED" },
          { number: 61, headRefName: "fix/billing-v2", state: "MERGED" },
        ],
      });

      expect(land(wtA).next.step).toBe("done");
      const mergedListCalls = fakeGh
        .readCalls()
        .filter(
          (args) =>
            args[0] === "pr" &&
            args[1] === "list" &&
            args.includes("--state") &&
            args.includes("merged"),
        );
      expect(mergedListCalls.length).toBe(1);
    }
  });

  test("ignores none and N/A sentinels without calling gh for dependencies", () => {
    const { wtA } = createRepoWithWorktrees();
    const pr = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
      headerLines: ["**Lands after:** `none`, `N/A`"],
    });
    const fakeGh = installFakeGh({
      prsByNumber: { "101": pr },
      prsByBranch: { "feat/phase-a": pr },
      mergedPrs: [],
      failList: true,
    });

    expect(land(wtA).next.step).toBe("done");
    const depCalls = fakeGh
      .readCalls()
      .filter(
        (args) =>
          (args[0] === "pr" && args[1] === "list" && args.includes("merged")) ||
          (args[0] === "pr" &&
            args[1] === "view" &&
            /^\d+$/.test(args[2] ?? "") &&
            args[2] !== String(pr.number)),
      );
    expect(depCalls.length).toBe(0);
  });

  test("fails closed on gh error without taking land:<repoRoot> or mutating run.json", () => {
    const { wtA } = createRepoWithWorktrees();
    const pr = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
      headerLines: ["**Lands after:** `#42`"],
    });
    const beforeRun = JSON.stringify(load(wtA));
    installFakeGh({
      prsByNumber: { "101": pr },
      prsByBranch: { "feat/phase-a": pr },
      mergedPrs: [],
      failViewNumbers: [42],
    });

    expect(() => land(wtA)).toThrow(/#42|gh pr view/i);
    expect(landLeaseCount(wtA)).toBe(0);
    expect(JSON.stringify(load(wtA))).toBe(beforeRun);
  });
});

describe("serialized land:<repoRoot> lock lifecycle", () => {
  test("holds land:<repoRoot> across mergeMain -> publish, blocks sibling worktree, and auto-releases on done", () => {
    const { origin, wtA, wtB } = createRepoWithWorktrees();
    const prA = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
    });
    const prB = setupFastPhase(wtB, {
      branch: "feat/phase-b",
      planPath: "docs/plans/phase-b.md",
      featureFile: "src/phase-b.ts",
      prNumber: 102,
      createBranch: false,
    });

    // Advance origin/main so wtA performs a clean mergeMain -> publish lap.
    advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");

    const fakeGh = installFakeGh({
      prsByNumber: { "101": prA, "102": prB },
      prsByBranch: { "feat/phase-a": prA, "feat/phase-b": prB },
      mergedPrs: [],
    });

    const lap1 = land(wtA);
    const mergeHeadA = head(wtA);
    expect(lap1.next.step).toBe("publish");

    const leasesAfterLap1 = listLeases(wtA).exclusive.filter((l) => l.kind === "land");
    expect(leasesAfterLap1.length).toBe(1);
    expect(leasesAfterLap1[0]!.worktreePath).toBe(realpathSync(wtA));
    expect(leasesAfterLap1[0]!.branch).toBe("feat/phase-a");

    // wtB is blocked while wtA holds land:<repoRoot> without mutating wtB's git or run.json.
    const headBBefore = head(wtB);
    const runBBefore = JSON.stringify(load(wtB));
    let wtBError = "";
    try {
      land(wtB);
    } catch (error) {
      wtBError = (error as Error).message;
    }
    expect(wtBError).toContain("feat/phase-a");
    expect(wtBError).toContain(realpathSync(wtA));
    expect(head(wtB)).toBe(headBBefore);
    expect(JSON.stringify(load(wtB))).toBe(runBBefore);

    // Finish wtA -> done auto-releases land:<repoRoot>.
    fakeGh.updateConfig((cfg) => {
      cfg.prsByNumber["101"]!.headRefOid = mergeHeadA;
      cfg.prsByBranch["feat/phase-a"]!.headRefOid = mergeHeadA;
    });
    const runA = load(wtA)!;
    save(wtA, {
      ...runA,
      ci: { head: mergeHeadA, result: "passed", runId: 1011, attempt: 1 },
    });
    const doneA = land(wtA);
    expect(doneA.next.step).toBe("done");
    expect(landLeaseCount(wtA)).toBe(0);

    // wtB can now acquire land:<repoRoot> and proceed.
    const resB = land(wtB);
    expect(resB.next.step).toBe("publish");
    const leasesB = listLeases(wtB).exclusive.filter((l) => l.kind === "land");
    expect(leasesB.length).toBe(1);
    expect(leasesB[0]!.worktreePath).toBe(realpathSync(wtB));
  });

  test("auto-releases land:<repoRoot> when transitioning to held (autoMerge: false or waived blocker)", () => {
    // 1. --chat approval (autoMerge: false)
    {
      const { wtA, wtB } = createRepoWithWorktrees();
      const prA = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        approvalSource: "chat",
      });
      const prB = setupFastPhase(wtB, {
        branch: "feat/phase-b",
        planPath: "docs/plans/phase-b.md",
        featureFile: "src/phase-b.ts",
        prNumber: 102,
        createBranch: false,
      });
      installFakeGh({
        prsByNumber: { "101": prA, "102": prB },
        prsByBranch: { "feat/phase-a": prA, "feat/phase-b": prB },
        mergedPrs: [],
      });

      const heldA = land(wtA);
      expect(heldA.next.step).toBe("held");
      expect(landLeaseCount(wtA)).toBe(0);

      // wtB can land immediately without being blocked.
      expect(land(wtB).next.step).toBe("done");
    }

    // 2. Waived review blocker
    {
      const { wtA, wtB } = createRepoWithWorktrees();
      const prA = setupFastPhase(wtA, {
        branch: "feat/phase-a",
        planPath: "docs/plans/phase-a.md",
        featureFile: "src/phase-a.ts",
        prNumber: 101,
        findings: [
          {
            severity: "blocker",
            addedBug: false,
            role: "security",
            where: "src/phase-a.ts:1",
            problem: "needs sign-off",
            waived: "accepted for demo",
            breaks: ["none"],
          },
        ],
      });
      const prB = setupFastPhase(wtB, {
        branch: "feat/phase-b",
        planPath: "docs/plans/phase-b.md",
        featureFile: "src/phase-b.ts",
        prNumber: 102,
        createBranch: false,
      });
      installFakeGh({
        prsByNumber: { "101": prA, "102": prB },
        prsByBranch: { "feat/phase-a": prA, "feat/phase-b": prB },
        mergedPrs: [],
      });

      const heldA = land(wtA);
      expect(heldA.next.step).toBe("held");
      expect(landLeaseCount(wtA)).toBe(0);

      expect(land(wtB).next.step).toBe("done");
    }
  });

  test("auto-releases own land:<repoRoot> on closed/already-merged PR without disturbing sibling lock", () => {
    const { wtA, wtB } = createRepoWithWorktrees();
    const prA = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
    });
    const prB = setupFastPhase(wtB, {
      branch: "feat/phase-b",
      planPath: "docs/plans/phase-b.md",
      featureFile: "src/phase-b.ts",
      prNumber: 102,
      createBranch: false,
    });

    // wtA holds its own land lock, then its PR gets closed externally -> auto-released.
    acquireLease(wtA, "land", { branch: "feat/phase-a" });
    expect(landLeaseCount(wtA)).toBe(1);
    prA.state = "CLOSED";
    installFakeGh({
      prsByNumber: { "101": prA, "102": prB },
      prsByBranch: { "feat/phase-a": prA, "feat/phase-b": prB },
      mergedPrs: [],
    });
    const closedA = land(wtA);
    expect(closedA.next.step).toBe("ask");
    expect(landLeaseCount(wtA)).toBe(0);

    // wtA now holds the lock while wtB's PR is already merged -> wtA's lock stays untouched.
    acquireLease(wtA, "land", { branch: "feat/phase-a" });
    prB.state = "MERGED";
    installFakeGh({
      prsByNumber: { "101": prA, "102": prB },
      prsByBranch: { "feat/phase-a": prA, "feat/phase-b": prB },
      mergedPrs: [],
    });
    const mergedB = land(wtB);
    expect(mergedB.next.step).toBe("done");
    const remaining = listLeases(wtA).exclusive.filter((l) => l.kind === "land");
    expect(remaining.length).toBe(1);
    expect(remaining[0]!.worktreePath).toBe(realpathSync(wtA));
  });

  test("auto-releases land:<repoRoot> when returning next.step === 'ask' for an open spec difference", () => {
    const { wtA, wtB } = createRepoWithWorktrees();
    const prA = setupFastPhase(wtA, {
      branch: "feat/phase-a",
      planPath: "docs/plans/phase-a.md",
      featureFile: "src/phase-a.ts",
      prNumber: 101,
    });
    const prB = setupFastPhase(wtB, {
      branch: "feat/phase-b",
      planPath: "docs/plans/phase-b.md",
      featureFile: "src/phase-b.ts",
      prNumber: 102,
      createBranch: false,
    });

    const runA = load(wtA)!;
    save(wtA, {
      ...runA,
      notes: ["Differs from the spec: uses fallback format. Breaks: UI display"],
    });

    installFakeGh({
      prsByNumber: { "101": prA, "102": prB },
      prsByBranch: { "feat/phase-a": prA, "feat/phase-b": prB },
      mergedPrs: [],
    });

    const askA = land(wtA);
    expect(askA.next.step).toBe("ask");
    expect(landLeaseCount(wtA)).toBe(0);

    // Sibling PR can land immediately without being blocked by the PR waiting for an answer.
    expect(land(wtB).next.step).toBe("done");
  });
});
