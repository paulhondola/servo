import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { branchPrs, ci, ciRun, findPr, ready, type PullRequest } from "../src/adapters/github.ts";
import { git, head } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { CORE_REVIEWERS, FULL_REVIEWERS } from "../src/core/config.ts";
import { review } from "../src/core/review.ts";
import {
  fix,
  load,
  registerPhasePlan,
  save,
  start,
  status,
  task,
  type Finding,
  type Review,
} from "../src/core/run.ts";

const tempRoots: string[] = [];
let savedPath: string | undefined;
let savedStateHome: string | undefined;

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
  const origin = makeTempDir("servo-gh-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-gh-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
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
    "# Demo Spec",
    "",
    "## Must",
    "",
    "- Implement the feature cleanly.",
    "",
    "## Later",
    "",
    "- Nothing else.",
    "",
  ].join("\n");
}

function startFastRun(
  root: string,
  configToml = "",
  planPath = "docs/plans/demo.md",
): { startHead: string; doneHead: string; mergeBase: string } {
  if (configToml.length > 0) {
    commitFile(root, ".servo/config.toml", configToml, "add config");
    git(root, "push", "origin", "main");
  }
  git(root, "checkout", "-b", "feat/demo");
  const startHead = commitFile(root, planPath, makePlan(false), "add plan");
  const planBlob = git(root, "rev-parse", `HEAD:${planPath}`).trim();
  recordApproval({
    root,
    artifactPath: planPath,
    mode: "fast",
    autoMerge: true,
    reviewPlan: false,
    allowedRuleFiles: [],
    source: "tty",
    isTty: true,
    expectedBlob: planBlob,
  });
  start(root, planPath);

  commitFile(root, "src/feature.ts", "export const value = 1;\n", "implement feature");
  const doneHead = commitFile(root, planPath, makePlan(true), "tick task 1");
  task(root, 1);
  const mergeBase = git(root, "merge-base", "origin/main", doneHead).trim();
  return { startHead, doneHead, mergeBase };
}

function startFullRun(
  root: string,
  options?: { reviewPlan?: boolean; bindPlan?: boolean; finishTask?: boolean },
): { branch: string; head: string; specPath: string; planPath: string } {
  const specPath = "docs/specs/demo.md";
  const planPath = "docs/plans/demo.md";
  git(root, "checkout", "-b", "feat/full-demo");
  commitFile(root, specPath, makeSpec(), "add spec");
  const specBlob = git(root, "rev-parse", `HEAD:${specPath}`).trim();
  recordApproval({
    root,
    artifactPath: specPath,
    mode: "full",
    autoMerge: true,
    reviewPlan: options?.reviewPlan ?? false,
    allowedRuleFiles: [],
    source: "tty",
    isTty: true,
    expectedBlob: specBlob,
  });
  start(root, specPath);

  if (options?.bindPlan) {
    const planCommit = commitFile(root, planPath, makePlan(false), "add plan");
    registerPhasePlan(root, planPath, planCommit);
  }
  if (options?.finishTask && options?.bindPlan) {
    commitFile(root, "src/feature.ts", "export const value = 1;\n", "implement feature");
    commitFile(root, planPath, makePlan(true), "tick task 1");
    task(root, 1);
  }
  return { branch: "feat/full-demo", head: head(root), specPath, planPath };
}

function makePr(overrides?: Partial<PullRequest>): PullRequest {
  return {
    number: 12,
    url: "https://github.com/acme/demo/pull/12",
    state: "OPEN",
    isDraft: true,
    isCrossRepository: false,
    baseRefName: "main",
    headRefOid: "",
    mergeable: "MERGEABLE",
    ...overrides,
  };
}

function makeCoverage(roles: readonly string[], revision: string): Review["coverage"] {
  return roles.map((role) => ({
    role,
    head: revision,
    status: "reviewed",
    evidence: `Checked diff as ${role}.`,
  }));
}

interface FakeGhResponse {
  status?: number;
  stdout?: string;
  stderr?: string;
}

interface FakeGhHandle {
  calls: () => string[][];
}

function installFakeGh(script: {
  responses: Record<string, FakeGhResponse[]>;
  fallback?: FakeGhResponse;
}): FakeGhHandle {
  const binDir = makeTempDir("servo-fake-gh-");
  const statePath = join(binDir, "state.json");
  const logPath = join(binDir, "calls.jsonl");
  writeFileSync(statePath, JSON.stringify({ ...script, indexes: {} }), "utf8");

  const ghPath = join(binDir, "gh");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify(args) + "\\n", "utf8");
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
const key = args.slice(0, 2).join(" ");
const queue = state.responses[key];
let chosen;
if (Array.isArray(queue) && queue.length > 0) {
  const idx = state.indexes[key] ?? 0;
  chosen = queue[Math.min(idx, queue.length - 1)];
  state.indexes[key] = idx + 1;
  writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(state), "utf8");
} else {
  chosen = state.fallback ?? { status: 1, stderr: "unexpected gh call: " + args.join(" ") };
}
if (chosen.stdout) process.stdout.write(chosen.stdout);
if (chosen.stderr) process.stderr.write(chosen.stderr);
process.exit(chosen.status ?? 0);
`,
    "utf8",
  );
  chmodSync(ghPath, 0o755);
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;

  return {
    calls: () => {
      if (!existsSync(logPath)) {
        return [];
      }
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]);
    },
  };
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("review gate", () => {
  test("review enforces Core 4 roles when preset is 'core' and Full 8 + extra roles when preset is 'full'", () => {
    const coreRepo = createRepoWithOrigin();
    const coreRun = startFastRun(coreRepo.root);
    const corePr = makePr({ headRefOid: coreRun.doneHead });

    expect(() =>
      review(
        coreRepo.root,
        {
          head: coreRun.doneHead,
          mergeBase: coreRun.mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS.slice(0, 3), coreRun.doneHead),
          findings: [],
        },
        corePr,
      ),
    ).toThrow(/missing required roles: testing/i);

    const coreOutcome = review(
      coreRepo.root,
      {
        head: coreRun.doneHead,
        mergeBase: coreRun.mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, coreRun.doneHead),
        findings: [],
      },
      corePr,
    );
    expect(coreOutcome.blockers).toEqual([]);
    expect(coreOutcome.advice).toEqual([]);

    const fullRepo = createRepoWithOrigin();
    const fullRun = startFastRun(
      fullRepo.root,
      ["[reviewers]", 'preset = "full"', 'extra = ["ux"]', ""].join("\n"),
    );
    const fullPr = makePr({ headRefOid: fullRun.doneHead });

    expect(() =>
      review(
        fullRepo.root,
        {
          head: fullRun.doneHead,
          mergeBase: fullRun.mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, fullRun.doneHead),
          findings: [],
        },
        fullPr,
      ),
    ).toThrow(/missing required roles:.*architecture.*ux/i);

    expect(() =>
      review(
        fullRepo.root,
        {
          head: fullRun.doneHead,
          mergeBase: fullRun.mergeBase,
          coverage: makeCoverage(FULL_REVIEWERS, fullRun.doneHead),
          findings: [],
        },
        fullPr,
      ),
    ).toThrow(/missing required roles: ux/i);

    const fullOutcome = review(
      fullRepo.root,
      {
        head: fullRun.doneHead,
        mergeBase: fullRun.mergeBase,
        coverage: makeCoverage([...FULL_REVIEWERS, "ux"], fullRun.doneHead),
        findings: [],
      },
      fullPr,
    );
    expect(fullOutcome.blockers).toEqual([]);
  });

  test("follow-up review requires follow_up_whole_pr plus open-blocker roles and preserves waived blockers even if re-filed unwaived as advice or deferred", async () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, mergeBase } = startFastRun(
      root,
      [
        "[reviewers]",
        'preset = "core"',
        'follow_up_whole_pr = ["requirements", "security"]',
        'hold_roles = ["correctness", "testing"]',
        "",
      ].join("\n"),
    );
    const prRound1 = makePr({ headRefOid: doneHead });

    const round1 = review(
      root,
      {
        head: doneHead,
        mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, doneHead),
        findings: [
          {
            severity: "blocker",
            addedBug: false,
            role: "testing",
            where: "src/feature.ts:1",
            problem: "Missing unit test for edge case",
            breaks: ["main path"],
          },
          {
            severity: "blocker",
            addedBug: false,
            role: "security",
            where: "src/feature.ts:2",
            problem: "Token logged in debug output",
            breaks: ["security"],
            waived: "accepted risk for milestone 1",
          },
          {
            severity: "blocker",
            addedBug: false,
            role: "correctness",
            where: "src/feature.ts:3",
            problem: "Truncates fractional cents",
            breaks: ["data integrity"],
            waived: "legacy rounding contract",
          },
          {
            severity: "blocker",
            addedBug: false,
            role: "requirements",
            where: "src/feature.ts:4",
            problem: "Missing CSV export option",
            breaks: ["main path"],
            waived: "split into follow-up spec",
          },
          {
            severity: "advice",
            addedBug: false,
            role: "testing",
            where: "src/feature.ts:1",
            problem: "Consider parameterized cases",
          },
        ],
      },
      prRound1,
    );
    expect(round1.blockers).toHaveLength(1);
    expect(round1.advice).toHaveLength(1);

    const fixHead = commitFile(
      root,
      "src/feature.ts",
      "export const value = 2;\n",
      "fix edge case",
    );
    fix(root);
    const prRound2 = makePr({ headRefOid: fixHead });

    // Missing open-blocker role ("testing").
    expect(() =>
      review(
        root,
        {
          head: fixHead,
          mergeBase,
          coverage: makeCoverage(["requirements", "security"], fixHead),
          findings: [],
        },
        prRound2,
      ),
    ).toThrow(/missing required roles: testing/i);

    // Open-blocker role cannot claim "no applicable change".
    expect(() =>
      review(
        root,
        {
          head: fixHead,
          mergeBase,
          coverage: [
            ...makeCoverage(["requirements", "security"], fixHead),
            {
              role: "testing",
              head: fixHead,
              status: "no applicable change",
              evidence: "Skipped.",
            },
          ],
          findings: [],
        },
        prRound2,
      ),
    ).toThrow(/cannot report "no applicable change"/i);

    // Follow-up review:
    // - omits the waived "security" blocker entirely
    // - re-files the waived "correctness" blocker unwaived as advice
    // - re-files the waived "requirements" blocker unwaived as deferred
    // - resolves the open "testing" blocker
    const round2 = review(
      root,
      {
        head: fixHead,
        mergeBase,
        coverage: makeCoverage(["requirements", "security", "testing"], fixHead),
        findings: [
          {
            severity: "advice",
            addedBug: false,
            role: "correctness",
            where: "src/feature.ts:3",
            problem: "Truncates fractional cents",
          },
          {
            severity: "blocker",
            addedBug: false,
            role: "requirements",
            where: "src/feature.ts:4",
            problem: "Missing CSV export option",
            breaks: ["none"],
            deferred: "https://github.com/acme/demo/issues/77",
          },
        ],
      },
      prRound2,
    );
    expect(round2.blockers).toEqual([]);

    const savedRun = load(root)!;
    const preservedWaivers = savedRun.review!.findings.filter(
      (f) => f.severity === "blocker" && Boolean(f.waived),
    );
    expect(preservedWaivers).toHaveLength(3);
    expect(preservedWaivers.find((f) => f.role === "security")?.waived).toBe(
      "accepted risk for milestone 1",
    );
    expect(preservedWaivers.find((f) => f.role === "correctness")?.waived).toBe(
      "legacy rounding contract",
    );
    expect(preservedWaivers.find((f) => f.role === "requirements")?.waived).toBe(
      "split into follow-up spec",
    );
    // Advice from round 1 is also carried forward alongside the new advice entry.
    expect(
      savedRun.review!.findings.some(
        (f) => f.severity === "advice" && f.problem === "Consider parameterized cases",
      ),
    ).toBe(true);

    // Ready must still hold the PR because preserved waivers remain in run.review.findings.
    save(root, {
      ...savedRun,
      ci: { head: fixHead, result: "passed", runId: 101, attempt: 1 },
    });
    const fakeGh = installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([prRound2]) }],
        "pr ready": [{ stdout: "" }],
        "pr view": [{ stdout: JSON.stringify({ ...prRound2, isDraft: false }) }],
      },
    });
    const readyOutcome = await ready(root, { wait: async () => {} });
    expect(readyOutcome.landing.hold).toBe("a blocker was waived");
    expect(fakeGh.calls().some((argv) => argv[0] === "pr" && argv[1] === "ready")).toBe(true);

    // Once held, review requires config.reviewers.holdRoles.
    const holdHead = commitFile(root, "src/feature.ts", "export const value = 3;\n", "hold fix");
    fix(root);
    const prHold = makePr({ headRefOid: holdHead, isDraft: false });
    expect(() =>
      review(
        root,
        {
          head: holdHead,
          mergeBase,
          coverage: makeCoverage(["correctness"], holdHead),
          findings: [],
        },
        prHold,
      ),
    ).toThrow(/missing required roles: testing/i);

    review(
      root,
      {
        head: holdHead,
        mergeBase,
        coverage: makeCoverage(["correctness", "testing"], holdHead),
        findings: [],
      },
      prHold,
    );
    expect(load(root)!.landing?.reviewed).toBe(holdHead);
  });

  test("review validates breaks against config.invariants and deferred URLs against the PR repo issues prefix", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, mergeBase } = startFastRun(
      root,
      'invariants = ["uptime", "tenant isolation"]\n',
    );
    const pr = makePr({ headRefOid: doneHead });

    expect(() =>
      review(
        root,
        {
          head: doneHead,
          mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, doneHead),
          findings: [
            {
              severity: "blocker",
              addedBug: false,
              role: "security",
              where: "src/a.ts:1",
              problem: "Unknown invariant",
              breaks: ["security"],
            },
          ],
        },
        pr,
      ),
    ).toThrow(/unknown invariant "security"/i);

    expect(() =>
      review(
        root,
        {
          head: doneHead,
          mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, doneHead),
          findings: [
            {
              severity: "blocker",
              addedBug: false,
              role: "security",
              where: "src/a.ts:1",
              problem: "Mixed none and invariant",
              breaks: ["none", "uptime"],
            },
          ],
        },
        pr,
      ),
    ).toThrow(/"none" in breaks cannot list other invariants/i);

    expect(() =>
      review(
        root,
        {
          head: doneHead,
          mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, doneHead),
          findings: [
            {
              severity: "blocker",
              addedBug: false,
              role: "testing",
              where: "src/a.ts:1",
              problem: "Deferred with wrong repo",
              breaks: ["none"],
              deferred: "https://github.com/other/repo/issues/9",
            },
          ],
        },
        pr,
      ),
    ).toThrow(/https:\/\/github\.com\/acme\/demo\/issues\/<number>/i);

    expect(() =>
      review(
        root,
        {
          head: doneHead,
          mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, doneHead),
          findings: [
            {
              severity: "blocker",
              addedBug: false,
              role: "testing",
              where: "src/a.ts:1",
              problem: "Deferred must break none",
              breaks: ["uptime"],
              deferred: "https://github.com/acme/demo/issues/9",
            },
          ],
        },
        pr,
      ),
    ).toThrow(/breaks: \["none"\]/i);

    const ok = review(
      root,
      {
        head: doneHead,
        mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, doneHead),
        findings: [
          {
            severity: "blocker",
            addedBug: false,
            role: "testing",
            where: "src/a.ts:1",
            problem: "Follow-up test cleanup",
            breaks: ["none"],
            deferred: "https://github.com/acme/demo/issues/42",
          },
          {
            severity: "blocker",
            addedBug: false,
            role: "security",
            where: "src/a.ts:2",
            problem: "Cross-tenant leak",
            breaks: ["tenant isolation"],
          },
        ],
      },
      pr,
    );
    expect(ok.blockers).toHaveLength(1);
    expect(ok.blockers[0]?.role).toBe("security");
  });

  test("a bug the change adds must be fixed: it can't be advice, deferred, or left unclassified", async () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, mergeBase } = startFastRun(root);
    const pr = makePr({ headRefOid: doneHead });
    const submit = (finding: Pick<Finding, "severity"> & Partial<Finding>) =>
      review(
        root,
        {
          head: doneHead,
          mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, doneHead),
          findings: [
            {
              role: "correctness",
              where: "src/a.ts:1",
              problem: "Export hides the cause",
              ...finding,
            },
          ],
        },
        pr,
      );

    expect(() => submit({ severity: "advice" })).toThrow(/addedBug/);
    expect(() => submit({ severity: "advice", addedBug: true })).toThrow(/must be a blocker/i);
    expect(() =>
      submit({
        severity: "blocker",
        breaks: ["none"],
        addedBug: true,
        deferred: "https://github.com/acme/demo/issues/9",
      }),
    ).toThrow(/can't be deferred/i);

    const result = submit({ severity: "blocker", breaks: ["none"], addedBug: true });
    expect(result.blockers).toHaveLength(1);
    expect(load(root)!.review?.findings[0]?.addedBug).toBe(true);
    save(root, {
      ...load(root)!,
      pr: { url: pr.url, number: pr.number },
      ci: { head: doneHead, result: "passed", runId: 1, attempt: 1 },
    });
    expect(status(root, () => pr)?.next.step).toBe("fix-review");

    expect(submit({ severity: "advice", addedBug: false }).blockers).toEqual([]);
  });

  test("null in an advice finding counts as not given, and a blocker still needs its breaks", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, mergeBase } = startFastRun(root);
    const submit = (finding: Record<string, unknown>) =>
      review(
        root,
        {
          head: doneHead,
          mergeBase,
          coverage: makeCoverage(CORE_REVIEWERS, doneHead),
          findings: [
            {
              role: "correctness",
              where: "src/a.ts:1",
              problem: "Name is unclear",
              addedBug: false,
              ...finding,
            } as unknown as Finding,
          ],
        },
        makePr({ headRefOid: doneHead }),
      );

    expect(() => submit({ severity: "blocker", breaks: null })).toThrow(/non-empty breaks array/i);
    expect(() => submit({ severity: "advice", breaks: "none" })).toThrow(/breaks field/i);
    expect(() => submit({ severity: "advice", addedBug: null })).toThrow(/addedBug/);

    submit({ severity: "advice", breaks: null, waived: null, deferred: null });
    expect(load(root)!.review?.findings).toEqual([
      {
        severity: "advice",
        role: "correctness",
        where: "src/a.ts:1",
        problem: "Name is unclear",
        addedBug: false,
      },
    ]);
  });

  test("review, ci, and ready require run.planBlob bound and planReviewed when reviewPlan is set", async () => {
    const unboundRepo = createRepoWithOrigin();
    const unbound = startFullRun(unboundRepo.root, { bindPlan: false });
    const unboundPr = makePr({ headRefOid: unbound.head });
    const mergeBaseUnbound = git(
      unboundRepo.root,
      "merge-base",
      "origin/main",
      unbound.head,
    ).trim();

    expect(() =>
      review(
        unboundRepo.root,
        {
          head: unbound.head,
          mergeBase: mergeBaseUnbound,
          coverage: makeCoverage(CORE_REVIEWERS, unbound.head),
          findings: [],
        },
        unboundPr,
      ),
    ).toThrow(/no plan has been bound/i);
    await expect(ci(unboundRepo.root, { wait: async () => {} })).rejects.toThrow(
      /no plan has been bound/i,
    );
    await expect(ready(unboundRepo.root, { wait: async () => {} })).rejects.toThrow(
      /no plan has been bound/i,
    );

    const unreviewedRepo = createRepoWithOrigin();
    const unreviewed = startFullRun(unreviewedRepo.root, {
      reviewPlan: true,
      bindPlan: true,
    });
    const unreviewedPr = makePr({ headRefOid: unreviewed.head });
    const mergeBaseUnreviewed = git(
      unreviewedRepo.root,
      "merge-base",
      "origin/main",
      unreviewed.head,
    ).trim();

    expect(() =>
      review(
        unreviewedRepo.root,
        {
          head: unreviewed.head,
          mergeBase: mergeBaseUnreviewed,
          coverage: makeCoverage(CORE_REVIEWERS, unreviewed.head),
          findings: [],
        },
        unreviewedPr,
      ),
    ).toThrow(/waiting for human review/i);
    await expect(ci(unreviewedRepo.root, { wait: async () => {} })).rejects.toThrow(
      /waiting for human review/i,
    );
    await expect(ready(unreviewedRepo.root, { wait: async () => {} })).rejects.toThrow(
      /waiting for human review/i,
    );
  });
});

describe("github adapter", () => {
  test("branchPrs, findPr, and ciRun parse gh JSON and pick the newest matching run", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead } = startFastRun(root);
    const openPr = makePr({
      number: 5,
      url: "https://github.com/acme/demo/pull/5",
      headRefOid: doneHead,
    });
    const forkPr = makePr({
      number: 6,
      url: "https://github.com/fork/demo/pull/6",
      isCrossRepository: true,
      headRefOid: doneHead,
    });

    const fakeGh = installFakeGh({
      responses: {
        "pr list": [
          { stdout: JSON.stringify([openPr, forkPr]) },
          { stdout: JSON.stringify([openPr, forkPr]) },
        ],
        "run list": [
          {
            stdout: JSON.stringify([
              {
                databaseId: 10,
                headSha: "deadbeef",
                status: "completed",
                conclusion: "success",
                attempt: 1,
              },
              {
                databaseId: 20,
                headSha: doneHead,
                status: "completed",
                conclusion: "failure",
                attempt: 1,
              },
              {
                databaseId: 20,
                headSha: doneHead,
                status: "completed",
                conclusion: "success",
                attempt: 2,
              },
            ]),
          },
        ],
      },
    });

    expect(branchPrs(root, "feat/demo")).toHaveLength(2);
    expect(findPr(root, load(root)!)?.number).toBe(5);
    expect(ciRun(root, doneHead, "ci.yml")).toEqual({
      databaseId: 20,
      headSha: doneHead,
      status: "completed",
      conclusion: "success",
      attempt: 2,
    });

    const calls = fakeGh.calls();
    expect(calls[0]).toEqual([
      "pr",
      "list",
      "--head",
      "feat/demo",
      "--state",
      "all",
      "--json",
      "number,url,state,isDraft,isCrossRepository,baseRefName,headRefOid,mergeable",
    ]);
    expect(calls[2]).toEqual([
      "run",
      "list",
      "--workflow",
      "ci.yml",
      "--commit",
      doneHead,
      "--json",
      "databaseId,headSha,status,conclusion,attempt,url",
      "--limit",
      "20",
    ]);
  });

  test("ci returns early { result: 'review' } once non-slow jobs finish, { result: 'failing' } on any failed job, and { result: 'conflicted' } when mergeable is CONFLICTING", async () => {
    // 1. Early review when short jobs pass while slow job is still running.
    const earlyRepo = createRepoWithOrigin();
    const earlyRun = startFastRun(
      earlyRepo.root,
      [
        "[ci]",
        'workflow = "custom.yml"',
        'slow_jobs = ["e2e-macos"]',
        "early_review_on_short_jobs = true",
        "",
      ].join("\n"),
    );
    const earlyPr = makePr({ headRefOid: earlyRun.doneHead });
    const earlyGh = installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([earlyPr]) }],
        "run list": [
          {
            stdout: JSON.stringify([
              {
                databaseId: 301,
                headSha: earlyRun.doneHead,
                status: "in_progress",
                conclusion: null,
                attempt: 1,
              },
            ]),
          },
        ],
        "run view": [
          {
            stdout: JSON.stringify({
              jobs: [
                { name: "typecheck", status: "completed", conclusion: "success" },
                { name: "unit", status: "completed", conclusion: "skipped" },
                { name: "e2e-macos", status: "in_progress", conclusion: null },
              ],
            }),
          },
        ],
      },
    });
    const earlyOutcome = await ci(earlyRepo.root, { wait: async () => {} });
    expect(earlyOutcome).toEqual({ result: "review", runId: 301, attempt: 1 });
    expect(load(earlyRepo.root)!.pr).toEqual({ url: earlyPr.url, number: earlyPr.number });
    expect(earlyGh.calls().some((argv) => argv.includes("custom.yml"))).toBe(true);

    // 2. Early failing on any failed job while workflow is still running, including known blockers.
    const failRepo = createRepoWithOrigin();
    const failRun = startFastRun(failRepo.root);
    const failPr = makePr({ headRefOid: failRun.doneHead });
    review(
      failRepo.root,
      {
        head: failRun.doneHead,
        mergeBase: failRun.mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, failRun.doneHead),
        findings: [
          {
            severity: "blocker",
            addedBug: false,
            role: "testing",
            where: "src/feature.ts:1",
            problem: "Broken assertion",
            breaks: ["main path"],
          },
        ],
      },
      failPr,
    );
    installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([failPr]) }],
        "run list": [
          {
            stdout: JSON.stringify([
              {
                databaseId: 302,
                headSha: failRun.doneHead,
                status: "in_progress",
                conclusion: null,
                attempt: 2,
              },
            ]),
          },
        ],
        "run view": [
          {
            stdout: JSON.stringify({
              jobs: [
                { name: "lint", status: "completed", conclusion: "failure" },
                { name: "unit", status: "in_progress", conclusion: null },
              ],
            }),
          },
        ],
      },
    });
    const failOutcome = await ci(failRepo.root, { wait: async () => {} });
    expect(failOutcome.result).toBe("failing");
    expect(failOutcome.runId).toBe(302);
    expect(failOutcome.attempt).toBe(2);
    expect(failOutcome.job).toBe("lint");
    expect(failOutcome.blockers).toHaveLength(1);

    // 3. Conflicted when no workflow run exists and PR mergeable is CONFLICTING.
    const conflictRepo = createRepoWithOrigin();
    const conflictRun = startFastRun(conflictRepo.root);
    const conflictPr = makePr({ headRefOid: conflictRun.doneHead, mergeable: "CONFLICTING" });
    installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([conflictPr]) }],
        "run list": [{ stdout: "[]" }],
        "pr view": [{ stdout: JSON.stringify(conflictPr) }],
      },
    });
    const conflictOutcome = await ci(conflictRepo.root, { wait: async () => {} });
    expect(conflictOutcome).toEqual({ result: "conflicted", runId: 0, attempt: 0 });
  });

  test("ready executes pre_ready hooks (failing closed on hook error), calls gh pr ready, undoes ready if headRefOid raced, and initializes run.landing", async () => {
    // 1. Failing pre_ready hook fails closed before calling gh pr ready.
    const hookFailRepo = createRepoWithOrigin();
    const hookFailRun = startFastRun(
      hookFailRepo.root,
      [
        "[hooks]",
        `pre_ready = ['printf "%s" "{\\"ok\\":false,\\"reason\\":\\"lint gate blocked\\"}"']`,
        "",
      ].join("\n"),
    );
    const hookFailPr = makePr({ headRefOid: hookFailRun.doneHead });
    review(
      hookFailRepo.root,
      {
        head: hookFailRun.doneHead,
        mergeBase: hookFailRun.mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, hookFailRun.doneHead),
        findings: [],
      },
      hookFailPr,
    );
    save(hookFailRepo.root, {
      ...load(hookFailRepo.root)!,
      ci: { head: hookFailRun.doneHead, result: "passed", runId: 400, attempt: 1 },
    });
    const hookFailGh = installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([hookFailPr]) }],
        "pr ready": [{ stdout: "" }],
      },
    });
    await expect(ready(hookFailRepo.root, { wait: async () => {} })).rejects.toThrow(
      /pre-ready hook failed: lint gate blocked/i,
    );
    expect(hookFailGh.calls().some((argv) => argv[0] === "pr" && argv[1] === "ready")).toBe(false);

    // 2. Race on headRefOid undoes ready and clears readyPending.
    const raceRepo = createRepoWithOrigin();
    const raceRun = startFastRun(raceRepo.root);
    const racePr = makePr({ headRefOid: raceRun.doneHead, isDraft: true });
    review(
      raceRepo.root,
      {
        head: raceRun.doneHead,
        mergeBase: raceRun.mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, raceRun.doneHead),
        findings: [],
      },
      racePr,
    );
    save(raceRepo.root, {
      ...load(raceRepo.root)!,
      ci: { head: raceRun.doneHead, result: "passed", runId: 401, attempt: 1 },
    });
    const raceGh = installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([racePr]) }],
        "pr ready": [{ stdout: "" }, { stdout: "" }],
        "pr view": [
          { stdout: JSON.stringify({ ...racePr, isDraft: false, headRefOid: "raced-commit" }) },
        ],
      },
    });
    await expect(ready(raceRepo.root, { wait: async () => {} })).rejects.toThrow(
      /ready was undone/i,
    );
    expect(raceGh.calls()).toContainEqual(["pr", "ready", "12"]);
    expect(raceGh.calls()).toContainEqual(["pr", "ready", "12", "--undo"]);
    expect(load(raceRepo.root)!.readyPending).toBeUndefined();
    expect(load(raceRepo.root)!.landing).toBeUndefined();

    // 3. Clean success with pre_ready warning initializes run.landing.
    const okRepo = createRepoWithOrigin();
    const okRun = startFastRun(
      okRepo.root,
      [
        "[hooks]",
        `pre_ready = ['printf "%s" "{\\"ok\\":true,\\"warnings\\":[\\"verify docs\\"]}"']`,
        "",
      ].join("\n"),
    );
    const okPr = makePr({ headRefOid: okRun.doneHead, isDraft: true });
    review(
      okRepo.root,
      {
        head: okRun.doneHead,
        mergeBase: okRun.mergeBase,
        coverage: makeCoverage(CORE_REVIEWERS, okRun.doneHead),
        findings: [],
      },
      okPr,
    );
    save(okRepo.root, {
      ...load(okRepo.root)!,
      ci: { head: okRun.doneHead, result: "passed", runId: 402, attempt: 1 },
    });
    const okGh = installFakeGh({
      responses: {
        "pr list": [{ stdout: JSON.stringify([okPr]) }],
        "pr ready": [{ stdout: "" }],
        "pr view": [{ stdout: JSON.stringify({ ...okPr, isDraft: false }) }],
      },
    });
    const result = await ready(okRepo.root, { wait: async () => {} });
    expect(result.warnings).toEqual(["verify docs"]);
    expect(result.landing).toEqual({
      reviewed: okRun.doneHead,
      laps: 0,
      fixed: [],
    });
    expect(load(okRepo.root)!.landing).toEqual(result.landing);
    expect(load(okRepo.root)!.readyPending).toBeUndefined();
    expect(okGh.calls()).toContainEqual(["pr", "ready", "12"]);
  });
});
