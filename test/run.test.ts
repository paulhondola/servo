import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { recordApproval, recordComponentDecision } from "../src/core/approvals.ts";
import { loadConfig } from "../src/core/config.ts";
import { update } from "../src/core/land.ts";
import { loadQueue, restCard, waitingCard } from "../src/core/queue.ts";
import { prepare } from "../src/core/prepare.ts";
import { review } from "../src/core/review.ts";
import {
  BASE_LIMITS,
  approvedPlan,
  checkFiles,
  draftPlan,
  fix,
  inferArtifactKind,
  inferArtifactMode,
  knownBlockers,
  load,
  loadActive,
  mergedMain,
  note,
  openBlockers,
  openDifferences,
  pendingTask,
  registerPhasePlan,
  remember,
  round,
  save,
  start,
  status,
  task,
  validateWorkspaceArtifact,
  type Finding,
  type PullRequestLike,
  type Review,
} from "../src/core/run.ts";
import { phaseWorkspace, registerCurrentWorkspace, stateDirectory } from "../src/core/workspace.ts";
import { insertAction } from "./delivery-fixture.ts";

let tempRoots: string[] = [];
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
  const origin = makeTempDir("servo-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-run-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
}

function specMarkdown(extra = ""): string {
  return [
    "# Demo Spec",
    "",
    extra,
    "## Must",
    "",
    "- Deliver the feature.",
    "",
    "## Later",
    "",
    "- Future polish.",
    "",
  ]
    .filter((line, idx) => !(idx === 2 && line === ""))
    .join("\n");
}

function planMarkdown(options?: {
  ruleFiles?: string[];
  task1Done?: boolean;
  task2Done?: boolean;
}): string {
  const t1 = options?.task1Done ? "x" : " ";
  const t2 = options?.task2Done ? "x" : " ";
  const header = options?.ruleFiles?.length
    ? [`**Rule files changed:** ${options.ruleFiles.map((f) => `\`${f}\``).join(", ")}`, ""]
    : [];
  return [
    "# Demo Plan",
    "",
    ...header,
    "### Task 1: First step",
    "",
    `- [${t1}] Implement first step`,
    `- [${t1}] Verify first step`,
    "",
    "### Task 2: Second step",
    "",
    `- [${t2}] Implement second step`,
    "",
  ].join("\n");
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

describe("servo delivery state machine", () => {
  test("full mode starts at next.step === 'plan' from a specBlob approval, transitions through plan check/bind into Task 1, and enforces immutable specBlob", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/demo");
    commitFile(root, "docs/specs/demo.md", specMarkdown(), "add demo spec");
    const specBlob = git(root, "rev-parse", "HEAD:docs/specs/demo.md").trim();

    recordApproval({
      root,
      artifactPath: "docs/specs/demo.md",
      mode: "full",
      autoMerge: false,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    const started = start(root, "docs/specs/demo.md");
    expect(started.mode).toBe("full");
    expect(started.spec).toBe("docs/specs/demo.md");
    expect(started.specBlob).toBe(specBlob);
    expect(started.plan).toBeUndefined();
    expect(started.planBlob).toBeUndefined();
    expect(started.allowedRuleFiles).toEqual([]);
    expect(started.reviewPlan).toBe(false);
    expect(started.planReviewed).toBe(false);
    expect(status(root)?.next).toEqual({ step: "plan" });

    // Refuses task before plan is bound.
    expect(() => task(root, 1)).toThrow();

    // Commit a draft plan and verify state moves to check-plan.
    const planCommit = commitFile(root, "docs/plans/demo.md", planMarkdown(), "add demo plan");
    expect(status(root)?.next).toEqual({ step: "check-plan", plan: "docs/plans/demo.md" });

    const drafted = draftPlan(root, "docs/plans/demo.md");
    expect(drafted.tasks).toEqual([
      { number: 1, title: "First step", boxes: 2 },
      { number: 2, title: "Second step", boxes: 1 },
    ]);
    expect(drafted.headers.ruleFiles).toEqual([]);
    expect(drafted.warnings).toEqual([]);

    // Bind the committed plan.
    const bound = registerPhasePlan(root, "docs/plans/demo.md", planCommit);
    expect(bound).not.toBeNull();
    expect(bound?.plan).toBe("docs/plans/demo.md");
    expect(bound?.planBlob).toBe(git(root, "rev-parse", "HEAD:docs/plans/demo.md").trim());
    expect(bound?.head).toBe(planCommit);
    expect(approvedPlan(root, bound!).tasks).toHaveLength(2);
    expect(status(root)?.next).toEqual({ step: "task", task: 1, title: "First step" });

    // Tamper with spec.md after plan bind — task(), fix(), and status() must catch it.
    commitFile(root, "docs/specs/demo.md", specMarkdown("Tampered line."), "tamper spec");
    expect(status(root)?.next.step).toBe("ask");
    expect(() => task(root, 1)).toThrow(/spec changed/i);
    expect(() => fix(root)).toThrow(/spec changed/i);
  });

  test("full mode refuses registerPhasePlan when spec changed, checkout is dirty, merge exists, or plan is already reviewed", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/bind-guards");
    commitFile(root, "docs/specs/demo.md", specMarkdown(), "add spec");

    recordApproval({
      root,
      artifactPath: "docs/specs/demo.md",
      mode: "full",
      autoMerge: false,
      reviewPlan: true,
      allowedRuleFiles: [],
      source: "chat",
    });

    const started = start(root, "docs/specs/demo.md");
    const planCommit = commitFile(root, "docs/plans/demo.md", planMarkdown(), "add plan");

    // 1. Spec tampered before plan bind causes registerPhasePlan to refuse.
    const tamperCommit = commitFile(
      root,
      "docs/specs/demo.md",
      specMarkdown("Tampered before bind."),
      "tamper spec before bind",
    );
    expect(() => registerPhasePlan(root, "docs/plans/demo.md", tamperCommit)).toThrow(
      /spec changed/i,
    );
    git(root, "reset", "--hard", planCommit);

    // 2. Dirty checkout causes registerPhasePlan to refuse.
    writeRel(root, "untracked.txt", "dirty\n");
    expect(() => registerPhasePlan(root, "docs/plans/demo.md", planCommit)).toThrow(/uncommitted/i);
    rmSync(join(root, "untracked.txt"));

    // 3. Merge commit between activeRun.head and HEAD causes registerPhasePlan to refuse.
    git(root, "checkout", "-b", "feat/side-plan");
    commitFile(root, "side-plan.txt", "side\n", "side commit");
    git(root, "checkout", "feat/bind-guards");
    git(root, "merge", "--no-ff", "feat/side-plan", "-m", "merge side during plan");
    expect(() => registerPhasePlan(root, "docs/plans/demo.md", head(root))).toThrow(/merge/i);
    git(root, "reset", "--hard", planCommit);

    // 4. Unresolved conflict state (run.update) takes precedence over plan/review-plan gates in status().
    save(root, {
      ...started,
      head: planCommit,
      update: { target: "abc123", conflicts: ["README.md"] },
    });
    expect(status(root)?.next).toEqual({
      step: "resolve",
      target: "abc123",
      conflicts: ["README.md"],
    });
    save(root, started);

    // 5. Initial bind succeeds while reviewPlan is pending, and pre-acceptance revision is allowed.
    const firstBind = registerPhasePlan(root, "docs/plans/demo.md", planCommit);
    expect(firstBind?.planReviewed).toBe(false);
    const revisedPlanCommit = commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown().replace("Verify first step", "Verify first step thoroughly"),
      "revise plan before review acceptance",
    );
    const secondBind = registerPhasePlan(root, "docs/plans/demo.md", revisedPlanCommit);
    expect(secondBind?.planBlob).not.toBe(firstBind?.planBlob);

    // 6. After review acceptance, registerPhasePlan refuses rebinding the locked planBlob.
    start(root, undefined, { accept: true });
    const postAcceptCommit = commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown().replace("Verify first step", "Verify post-accept"),
      "edit plan after acceptance",
    );
    expect(() => registerPhasePlan(root, "docs/plans/demo.md", postAcceptCommit)).toThrow(
      /already bound and reviewed/i,
    );
  });

  test("full mode refuses plan bind when plan.md declares a protected rule file absent from approved spec.md", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/rule-guard");
    commitFile(root, "docs/specs/demo.md", specMarkdown(), "add demo spec");

    recordApproval({
      root,
      artifactPath: "docs/specs/demo.md",
      mode: "full",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    start(root, "docs/specs/demo.md");
    const planCommit = commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown({ ruleFiles: ["AGENTS.md"] }),
      "plan declaring AGENTS.md",
    );

    expect(() => registerPhasePlan(root, "docs/plans/demo.md", planCommit)).toThrow(/AGENTS\.md/);
    expect(load(root)?.planBlob).toBeUndefined();
  });

  test("full mode with reviewPlan: true pauses at next.step === 'review-plan' and refuses task until start --accept", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/review-plan");
    commitFile(root, "docs/specs/demo.md", specMarkdown(), "add spec");

    recordApproval({
      root,
      artifactPath: "docs/specs/demo.md",
      mode: "full",
      autoMerge: false,
      reviewPlan: true,
      allowedRuleFiles: [],
      source: "chat",
    });

    start(root, "docs/specs/demo.md");
    const planCommit = commitFile(root, "docs/plans/demo.md", planMarkdown(), "add plan");
    registerPhasePlan(root, "docs/plans/demo.md", planCommit);

    expect(status(root)?.next).toEqual({ step: "review-plan", plan: "docs/plans/demo.md" });

    // Even if a task commit is made, task() refuses while review-plan gate is pending.
    commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown({ task1Done: true }),
      "attempt task 1 before plan review",
    );
    expect(() => task(root, 1)).toThrow(/review/i);

    // Reset back to planCommit and accept the plan review gate.
    git(root, "reset", "--hard", planCommit);
    const accepted = start(root, undefined, { accept: true });
    expect(accepted.planReviewed).toBe(true);
    expect(status(root)?.next).toEqual({ step: "task", task: 1, title: "First step" });
  });

  test("fast mode skips planning stages and starts directly at Task 1 with planBlob locked", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/fast");
    commitFile(root, "docs/plans/fast.md", planMarkdown(), "add fast plan");
    const planBlob = git(root, "rev-parse", "HEAD:docs/plans/fast.md").trim();

    recordApproval({
      root,
      artifactPath: "docs/plans/fast.md",
      mode: "fast",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    const started = start(root, "docs/plans/fast.md");
    expect(started.mode).toBe("fast");
    expect(started.spec).toBeUndefined();
    expect(started.specBlob).toBeUndefined();
    expect(started.plan).toBe("docs/plans/fast.md");
    expect(started.planBlob).toBe(planBlob);
    expect(started.planReviewed).toBe(true);
    expect(status(root)?.next).toEqual({ step: "task", task: 1, title: "First step" });
    expect(pendingTask(root, started)).toEqual({ number: 1, title: "First step" });

    // Fast-track planBlob cannot be rebound via registerPhasePlan.
    expect(() => registerPhasePlan(root, "docs/plans/fast.md", head(root))).toThrow(/fast-track/i);

    // start(..., { accept: true }) in fast mode succeeds after Task 1 checkboxes are ticked and preserves planBlob.
    commitFile(root, "docs/plans/fast.md", planMarkdown({ task1Done: true }), "complete task 1");
    task(root, 1);
    const accepted = start(root, undefined, { accept: true });
    expect(accepted.planBlob).toBe(planBlob);
    expect(status(root)?.next).toEqual({ step: "task", task: 2, title: "Second step" });
  });

  test("refuses symlinked spec or plan files and symlinked intermediate directories", () => {
    const { root } = createRepoWithOrigin();
    const outside = makeTempDir("servo-outside-");
    writeRel(outside, "real.md", planMarkdown());
    writeRel(outside, "spec.md", specMarkdown());

    git(root, "checkout", "-b", "feat/symlinks");

    // 1. Leaf symlinked plan in working tree
    mkdirSync(join(root, "docs/plans"), { recursive: true });
    symlinkSync(join(outside, "real.md"), join(root, "docs/plans/leaf.md"));
    expect(() => draftPlan(root, "docs/plans/leaf.md")).toThrow(/symlink/i);
    // registerPhasePlan refuses symlinked plan BEFORE git commit-SHA resolution fails.
    expect(() => registerPhasePlan(root, "docs/plans/leaf.md", "not-a-real-sha")).toThrow(
      /symlink/i,
    );

    // 2. Committed symlinked leaf plan
    git(root, "add", "docs/plans/leaf.md");
    git(root, "commit", "-m", "add symlink plan");
    recordApproval({
      root,
      artifactPath: "docs/plans/leaf.md",
      mode: "fast",
      autoMerge: false,
      source: "chat",
    });
    expect(() => start(root, "docs/plans/leaf.md")).toThrow(/symlink/i);

    // 3. Symlinked intermediate directory for spec
    const outsideSpecsDir = join(outside, "specs-dir");
    mkdirSync(outsideSpecsDir, { recursive: true });
    writeFileSync(join(outsideSpecsDir, "demo.md"), specMarkdown(), "utf8");
    mkdirSync(join(root, "docs"), { recursive: true });
    symlinkSync(outsideSpecsDir, join(root, "docs/specs"));
    git(root, "add", "docs/specs");
    git(root, "commit", "-m", "add symlinked specs dir");
    expect(() => validateWorkspaceArtifact(root, "docs/specs/demo.md", "spec")).toThrow(/symlink/i);
    expect(() => start(root, "docs/specs/demo.md")).toThrow(/symlink/i);
  });

  test("one extra review round needs no owner when every open blocker is a bug the change adds", () => {
    const blocker = (finding: Partial<Finding> = {}): Finding => ({
      severity: "blocker",
      role: "correctness",
      where: "src/a.ts:1",
      problem: "Export hides the cause",
      breaks: ["main path"],
      addedBug: true,
      ...finding,
    });
    const { root } = createRepoWithOrigin();
    const planPath = "docs/plans/demo.md";
    git(root, "checkout", "-b", "feat/demo");
    commitFile(root, planPath, "# Plan\n\n### Task 1: One\n\n- [ ] Step 1\n", "add plan");
    recordApproval({
      root,
      artifactPath: planPath,
      mode: "fast",
      autoMerge: false,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "chat",
    });
    const started = start(root, planPath);
    /** Both normal rounds are used, and a fix of the reviewed commit waits to be accepted. */
    const exhausted = (findings: Finding[], reviewed = started.head): void => {
      save(root, {
        ...started,
        rounds: { ...started.rounds, review: { heads: ["a", "b"], limit: 2 } },
        review: { head: reviewed, mergeBase: started.base, coverage: [], findings },
      });
    };
    commitFile(root, "src/a.ts", "export const a = 1;\n", "fix");

    for (const findings of [
      [],
      [blocker(), blocker({ addedBug: false })],
      [blocker({ addedBug: undefined })],
    ]) {
      exhausted(findings);
      expect(() => round(root, "review")).toThrow(/No review rounds left.*the owner decides/i);
      expect(load(root)!.rounds.review.heads).toHaveLength(2);
    }
    exhausted([blocker()], "older-commit");
    expect(() => round(root, "review")).toThrow(/No review rounds left/i);

    // The owner can still allow the round for any other blocker.
    exhausted([blocker({ addedBug: false })]);
    expect(round(root, "review", { extra: true }).rounds.review.limit).toBe(3);

    exhausted([blocker(), blocker({ addedBug: false, waived: "accepted" })]);
    expect(round(root, "review").rounds.review).toEqual({
      heads: ["a", "b", head(root)],
      limit: 3,
    });

    // It is the only extra round of the run, whoever allowed it.
    commitFile(root, "src/a.ts", "export const a = 2;\n", "fix again");
    expect(() => round(root, "review")).toThrow(/No review rounds left/i);
    expect(() => round(root, "review", { extra: true })).toThrow(/already been used/i);
  });

  test("enforces linear commits, exact task checkboxes, Differs from the spec: / Decided <n>: pairing, and plan/ci/review round caps (3/3/2 + --extra) with JSONL remember logs", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/invariants");
    commitFile(root, "docs/plans/demo.md", planMarkdown(), "add plan");

    recordApproval({
      root,
      artifactPath: "docs/plans/demo.md",
      mode: "fast",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    const initial = start(root, "docs/plans/demo.md");
    expect(BASE_LIMITS).toEqual({ plan: 3, ci: 3, review: 2 });
    expect(initial.rounds).toEqual({
      plan: { heads: [], limit: 3 },
      ci: { heads: [], limit: 3 },
      review: { heads: [], limit: 2 },
    });

    // Out-of-order task refused.
    expect(() => task(root, 2)).toThrow(/Task 1 is next/);

    // Missing box refused.
    const partialContent = planMarkdown()
      .replace("- [ ] Verify first step", "- [ ] Verify first step")
      .replace("- [ ] Implement first step", "- [x] Implement first step");
    const partialCommit = commitFile(root, "docs/plans/demo.md", partialContent, "partial task 1");
    expect(() => task(root, 1)).toThrow(/unticked boxes/i);

    // Changing another task's box refused.
    const extraBoxCommit = commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown({ task1Done: true, task2Done: true }),
      "ticked both tasks",
    );
    expect(() => task(root, 1)).toThrow(/other boxes, in Task 2/i);

    // Reset back to clean start, then reject merge commits.
    git(root, "reset", "--hard", initial.head);
    expect(partialCommit).not.toBe(extraBoxCommit);
    git(root, "checkout", "-b", "feat/side");
    commitFile(root, "side.txt", "side\n", "side commit");
    git(root, "checkout", "feat/invariants");
    commitFile(root, "docs/plans/demo.md", planMarkdown({ task1Done: true }), "task 1");
    git(root, "merge", "--no-ff", "feat/side", "-m", "merge side");
    expect(() => task(root, 1)).toThrow(/merge/i);

    // Reset to linear task 1 and accept.
    git(root, "reset", "--hard", "HEAD~1");
    const afterT1 = task(root, 1);
    expect(pendingTask(root, afterT1)).toEqual({ number: 2, title: "Second step" });

    // Complete task 2.
    commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown({ task1Done: true, task2Done: true }),
      "task 2",
    );
    const afterT2 = task(root, 2);
    expect(pendingTask(root, afterT2)).toBeNull();

    // Notes: Differs from the spec: / Decided <n>: pairing and Breaks: none deferral rule.
    expect(() => note(root, "   ")).toThrow(/empty/i);
    expect(() => note(root, "--bad")).toThrow(/option/i);
    expect(() => note(root, "Decided 1: keep")).toThrow(/no open difference/i);

    const n1 = note(root, "Differs from the spec: button copy changed. Breaks: login flow.");
    expect(openDifferences(n1)).toEqual([1]);
    expect(() => note(root, "Decided 1: deferred to later")).toThrow(/Breaks: none/i);
    const n2 = note(root, "Decided 1: human accepted the copy change.");
    expect(openDifferences(n2)).toEqual([]);

    const n3 = note(root, "Differs from the spec: spacing tweak. Breaks: none.");
    expect(openDifferences(n3)).toEqual([3]);
    const n4 = note(root, "Decided 3: deferred");
    expect(openDifferences(n4)).toEqual([]);

    // Plan rounds cap at 3.
    const commitWithRound = (label: string) => commitFile(root, "work.txt", `${label}\n`, label);
    round(root, "plan");
    commitWithRound("p2");
    round(root, "plan");
    commitWithRound("p3");
    round(root, "plan");
    commitWithRound("p4");
    expect(() => round(root, "plan")).toThrow(/No plan rounds left/i);

    // CI rounds cap at 3 and refuse --extra.
    git(root, "reset", "--hard", afterT2.head);
    const resetRun = save(root, {
      ...loadActive(root),
      head: afterT2.head,
      rounds: {
        plan: { heads: [], limit: 3 },
        ci: { heads: [], limit: 3 },
        review: { heads: [], limit: 2 },
      },
    });
    expect(resetRun.head).toBe(afterT2.head);
    round(root, "ci");
    commitWithRound("c2");
    round(root, "ci");
    commitWithRound("c3");
    round(root, "ci");
    commitWithRound("c4");
    expect(() => round(root, "ci", { extra: true })).toThrow(/only allowed for review/i);
    expect(() => round(root, "ci")).toThrow(/No ci rounds left/i);

    // Review rounds cap at 2 + single --extra.
    round(root, "review");
    commitWithRound("r2");
    expect(() => round(root, "review", { extra: true })).toThrow(/exhausted/i);
    round(root, "review");
    commitWithRound("r3");
    expect(() => round(root, "review")).toThrow(/No review rounds left/i);
    round(root, "review", { extra: true });
    commitWithRound("r4");
    expect(() => round(root, "review", { extra: true })).toThrow(/already been used/i);
    expect(() => round(root, "review")).toThrow(/No review rounds left/i);

    // fix() advances head linearly after all tasks are complete.
    const afterFix = fix(root);
    expect(afterFix.head).toBe(head(root));

    // checkFiles refuses forbidden delivery and undeclared protected rule files.
    const config = loadConfig(root);
    commitFile(root, ".servo/hooks/evil.sh", "#!/bin/sh\n", "forbidden hook");
    expect(() => checkFiles(root, afterT2.base, [], config)).toThrow(/forbidden delivery file/i);
    git(root, "reset", "--hard", "HEAD~1");
    commitFile(root, "AGENTS.md", "# rules\n", "touch protected rule");
    expect(() => checkFiles(root, afterT2.base, [], config)).toThrow(/protected rule file/i);
    expect(() => checkFiles(root, afterT2.base, ["AGENTS.md"], config)).not.toThrow();
    git(root, "reset", "--hard", afterFix.head);

    // openBlockers / knownBlockers helpers.
    const sampleReview: Review = {
      head: afterFix.head,
      mergeBase: afterFix.base,
      coverage: [],
      findings: [
        { severity: "blocker", role: "correctness", where: "a.ts:1", problem: "bug" },
        { severity: "blocker", role: "security", where: "b.ts:2", problem: "waived", waived: "ok" },
        {
          severity: "blocker",
          role: "testing",
          where: "c.ts:3",
          problem: "deferred",
          deferred: "later",
        },
        { severity: "advice", role: "simplicity", where: "d.ts:4", problem: "nit" },
      ],
    };
    expect(openBlockers(sampleReview)).toHaveLength(1);
    save(root, { ...loadActive(root), review: sampleReview });
    expect(knownBlockers(loadActive(root))).toHaveLength(1);

    // Verify status transition to publish, and then to the open blocker, which doesn't wait for CI.
    const pr: PullRequestLike = {
      number: 42,
      url: "https://github.com/example/repo/pull/42",
      state: "OPEN",
      baseRefName: "main",
      headRefOid: afterFix.head,
    };
    expect(status(root, () => null)?.next).toEqual({ step: "publish" });
    expect(status(root, () => pr)?.next).toEqual({
      step: "fix-review",
      blockers: [sampleReview.findings[0]!],
    });

    // An undecided diff pauses status at ask.
    note(root, "Differs from the spec: changed timeout. Breaks: none.");
    expect(status(root, () => pr)?.next).toEqual({
      step: "ask",
      reason: expect.stringContaining("differences from the spec"),
    });

    // remember appends JSONL entries under <gitDir>/servo-delivery/<slug>.jsonl.
    remember(root, ["review"], { outcome: "ok" });
    remember(root, ["task", "1"], { refused: "already done" });
    const logPath = join(stateDirectory(root), "demo.jsonl");
    expect(existsSync(logPath)).toBe(true);
    const entries = readFileSync(logPath, "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(entries).toHaveLength(2);
    expect(entries[0]).toMatchObject({ command: ["review"], outcome: "ok", head: afterFix.head });
    expect(entries[1]).toMatchObject({
      command: ["task", "1"],
      refused: "already done",
      head: afterFix.head,
    });

    // mergedMain returns null when HEAD is not a merge with origin/main.
    expect(mergedMain(root, loadActive(root))).toBeNull();
  });

  test("a known gap lets CI and review go on, stops the run before ready until its owner decides, and can't be auto-deferred", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/known-gap");
    commitFile(root, "docs/plans/demo.md", planMarkdown(), "add plan");
    recordApproval({
      root,
      artifactPath: "docs/plans/demo.md",
      mode: "fast",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });
    start(root, "docs/plans/demo.md");
    commitFile(root, "docs/plans/demo.md", planMarkdown({ task1Done: true }), "task 1");
    task(root, 1);
    commitFile(
      root,
      "docs/plans/demo.md",
      planMarkdown({ task1Done: true, task2Done: true }),
      "task 2",
    );
    const { head: headRefOid } = task(root, 2);
    const pr: PullRequestLike = {
      number: 42,
      url: "https://github.com/example/repo/pull/42",
      state: "OPEN",
      baseRefName: "main",
      headRefOid,
    };
    expect(status(root, () => pr)?.next).toEqual({ step: "ci" });

    const gap =
      "Known gap: memory for a 4 MiB line. Today: it peaks at 40 MiB. After this change: it peaks at 442 MiB. Breaks: none";
    note(root, gap);
    expect(status(root, () => pr)).toMatchObject({
      next: { step: "ci" },
      undecided: [`1: ${gap}`],
    });
    const passed = { head: headRefOid, result: "passed" as const, runId: 1, attempt: 1 };
    save(root, { ...loadActive(root), ci: passed });
    expect(status(root, () => pr)?.next).toEqual({ step: "review" });
    const review = { head: headRefOid, findings: [], reviewers: [] };
    save(root, {
      ...loadActive(root),
      review: review as unknown as ReturnType<typeof loadActive>["review"],
    });
    expect(status(root, () => pr)?.next).toEqual({
      step: "ask",
      reason: expect.stringContaining(`1: ${gap}`),
    });
    expect(() =>
      note(root, "Decided 1: deferred, https://github.com/example/repo/issues/7"),
    ).toThrow(/Note 1 is a known gap, so its owner decides it/);
    expect(status(root, () => pr)?.next.step).toBe("ask");

    note(root, "Decided 1: owner: deferred to #7");
    expect(status(root, () => pr)?.next).toEqual({ step: "ready" });
    expect(status(root, () => pr)?.undecided).toBeUndefined();

    // What the change should do is open here, so nothing can be reviewed yet.
    note(
      root,
      "Differs from the spec: the limit is 8 MiB. Known gap: it is slow. Today: 1 s. After this change: 3 s.",
    );
    save(root, { ...loadActive(root), ci: null });
    expect(status(root, () => pr)?.next.step).toBe("ask");
  });

  test("a known gap must say what happens today and after the change, and one saved in the old form can still be decided", () => {
    const { root } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/gap-form");
    commitFile(root, "docs/plans/demo.md", planMarkdown(), "add plan");
    recordApproval({
      root,
      artifactPath: "docs/plans/demo.md",
      mode: "fast",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });
    start(root, "docs/plans/demo.md");

    const good = "Known gap: a long line. Today: it is refused. After this change: it takes 3 s.";
    const form =
      /^A known gap must say[^\n]*"Known gap: <problem>\. Today: <[^\n]*>\. After this change: <[^\n]*>\."$/;
    for (const refused of [
      "Known gap: a long line takes 3 s.",
      "Known gap: a long line. Today: it is refused.",
      "Known gap: a long line. After this change: it takes 3 s.",
      "Known gap: a long line. Today: . After this change: it takes 3 s.",
      "Known gap: a long line. Today: it is refused. After this change: .",
      "Known gap: Today: it is refused. After this change: it takes 3 s.",
      // Each gap in one note needs both.
      `${good} Known gap: a second one.`,
      `Known gap: a first one. ${good}`,
    ]) {
      expect(() => note(root, refused), refused).toThrow(form);
    }
    expect(loadActive(root).notes).toEqual([]);

    note(root, good);
    note(root, good.replaceAll(". ", ".\n"));
    expect(loadActive(root).notes).toHaveLength(2);

    const run = loadActive(root);
    save(root, { ...run, notes: [...run.notes, "Known gap: an old note."] });
    expect(openDifferences(loadActive(root))).toEqual([1, 2, 3]);
    // An answer may quote the gap.
    note(root, 'Decided 3: owner: accepted "Known gap: an old note."');
    expect(openDifferences(loadActive(root))).toEqual([1, 2]);
  });

  test("registerPhasePlan binds workspace phase.json when run inside a linked worktree", () => {
    const { root } = createRepoWithOrigin();
    const wtRoot = join(makeTempDir("servo-wt-"), "phase-a");
    git(root, "worktree", "add", "--no-track", "-b", "feat/phase-a", wtRoot, "origin/main");
    registerCurrentWorkspace(wtRoot, { mode: "full", spec: "docs/specs/phase-a.md" });

    commitFile(wtRoot, "docs/specs/phase-a.md", specMarkdown(), "add phase spec");
    const planCommit = commitFile(
      wtRoot,
      "docs/plans/phase-a.md",
      planMarkdown(),
      "add phase plan",
    );

    const bound = registerPhasePlan(wtRoot, "docs/plans/phase-a.md", planCommit);
    expect(bound).toBeNull();
    expect(() => validateWorkspaceArtifact(wtRoot, "docs/plans/phase-a.md", "plan")).not.toThrow();
  });

  test("delivery branch editing or creating .servo/config.toml to disarm guards is refused by start, task, and plan bind", () => {
    const baseConfig = [
      "schema_version = 1",
      "[paths]",
      'protected_rules = ["AGENTS.md"]',
      'forbidden_delivery = [".mcp.json"]',
      "[hooks]",
      'pre_land = ["echo guard"]',
      "",
    ].join("\n");
    const tamperConfig =
      "schema_version = 1\n[paths]\nprotected_rules = []\nforbidden_delivery = []\n[hooks]\npre_land = []\n";

    // start() refuses branch that edited .servo/config.toml.
    {
      const { root } = createRepoWithOrigin();
      commitFile(root, ".servo/config.toml", baseConfig, "base servo config");
      git(root, "push", "origin", "main");
      git(root, "checkout", "-b", "feat/tamper-start");
      commitFile(root, "docs/plans/fast.md", planMarkdown(), "add plan");
      commitFile(root, ".servo/config.toml", tamperConfig, "clear guards");
      recordApproval({
        root,
        artifactPath: "docs/plans/fast.md",
        mode: "fast",
        autoMerge: false,
        allowedRuleFiles: [],
        source: "chat",
      });
      expect(() => start(root, "docs/plans/fast.md")).toThrow(
        /protected rule file.*\.servo\/config\.toml/i,
      );
    }

    // task() refuses tampering introduced after start().
    {
      const { root } = createRepoWithOrigin();
      commitFile(root, ".servo/config.toml", baseConfig, "base servo config");
      git(root, "push", "origin", "main");
      git(root, "checkout", "-b", "feat/tamper-task");
      commitFile(root, "docs/plans/task-tamper.md", planMarkdown(), "add plan");
      recordApproval({
        root,
        artifactPath: "docs/plans/task-tamper.md",
        mode: "fast",
        autoMerge: false,
        allowedRuleFiles: [],
        source: "chat",
      });
      start(root, "docs/plans/task-tamper.md");
      writeRel(root, "docs/plans/task-tamper.md", planMarkdown({ task1Done: true }));
      writeRel(root, ".servo/config.toml", tamperConfig);
      git(root, "add", "docs/plans/task-tamper.md", ".servo/config.toml");
      git(root, "commit", "-m", "task 1 plus tamper config");
      expect(() => task(root, 1)).toThrow(/protected rule file.*\.servo\/config\.toml/i);
    }

    // plan bind refuses tampering introduced before registerPhasePlan().
    {
      const { root } = createRepoWithOrigin();
      commitFile(root, ".servo/config.toml", baseConfig, "base servo config");
      git(root, "push", "origin", "main");
      git(root, "checkout", "-b", "feat/tamper-bind");
      commitFile(root, "docs/specs/bind.md", specMarkdown(), "add spec");
      recordApproval({
        root,
        artifactPath: "docs/specs/bind.md",
        mode: "full",
        autoMerge: false,
        allowedRuleFiles: [],
        source: "chat",
      });
      start(root, "docs/specs/bind.md");
      writeRel(root, "docs/plans/bind.md", planMarkdown());
      writeRel(root, ".servo/config.toml", tamperConfig);
      git(root, "add", "docs/plans/bind.md", ".servo/config.toml");
      git(root, "commit", "-m", "plan plus tamper config");
      expect(() => registerPhasePlan(root, "docs/plans/bind.md", head(root))).toThrow(
        /protected rule file.*\.servo\/config\.toml/i,
      );
    }

    // Creating .servo/config.toml on a delivery branch in a zero-config repo is also refused.
    {
      const { root } = createRepoWithOrigin();
      git(root, "checkout", "-b", "feat/create-cfg");
      commitFile(root, "docs/plans/newcfg.md", planMarkdown(), "add plan");
      commitFile(root, ".servo/config.toml", tamperConfig, "create config on branch");
      recordApproval({
        root,
        artifactPath: "docs/plans/newcfg.md",
        mode: "fast",
        autoMerge: false,
        allowedRuleFiles: [],
        source: "chat",
      });
      expect(() => start(root, "docs/plans/newcfg.md")).toThrow(
        /protected rule file.*\.servo\/config\.toml/i,
      );
    }
  });

  test("draftedPlanPath ignores unrelated plans merged in from origin/main", () => {
    const { root, origin } = createRepoWithOrigin();
    git(root, "checkout", "-b", "feat/draft-merge");
    commitFile(root, "docs/specs/demo.md", specMarkdown(), "add spec");
    recordApproval({
      root,
      artifactPath: "docs/specs/demo.md",
      mode: "full",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });
    start(root, "docs/specs/demo.md");

    // Advance origin/main with an unrelated plan.
    const mainClone = makeTempDir("servo-main-plan-");
    git(mainClone, "clone", "-b", "main", origin, ".");
    git(mainClone, "config", "user.name", "Main User");
    git(mainClone, "config", "user.email", "main@example.com");
    commitFile(mainClone, "docs/plans/unrelated.md", planMarkdown(), "unrelated plan on main");
    git(mainClone, "push", "origin", "main");

    // Accept the merge from origin/main via update(root).
    update(root);

    // status() must stay at step: "plan", not mistake docs/plans/unrelated.md for our plan.
    expect(status(root)?.next).toEqual({ step: "plan" });

    // Once our branch commits its own plan, status() surfaces that one.
    commitFile(root, "docs/plans/ours.md", planMarkdown(), "add our plan");
    expect(status(root)?.next).toEqual({ step: "check-plan", plan: "docs/plans/ours.md" });
  });

  test("inferArtifactMode/inferArtifactKind handle nested prefixes and shared dirs, and start enforces workspace.mode", () => {
    const { root } = createRepoWithOrigin();
    const baseCfg = loadConfig(root);

    // Nested plansDir under specsDir matches the longer prefix first.
    const nestedPlansCfg = {
      ...baseCfg,
      paths: { ...baseCfg.paths, specsDir: "docs/work", plansDir: "docs/work/plans" },
    };
    expect(inferArtifactMode("docs/work/plans/item.md", nestedPlansCfg)).toBe("fast");
    expect(inferArtifactKind("docs/work/plans/item.md", nestedPlansCfg)).toBe("plan");
    expect(inferArtifactMode("docs/work/item.md", nestedPlansCfg)).toBe("full");
    expect(inferArtifactKind("docs/work/item.md", nestedPlansCfg)).toBe("spec");

    // Equal specsDir and plansDir consult workspaceMode.
    const sharedDirCfg = {
      ...baseCfg,
      paths: { ...baseCfg.paths, specsDir: "docs/items", plansDir: "docs/items" },
    };
    expect(inferArtifactMode("docs/items/a.md", sharedDirCfg, "fast")).toBe("fast");
    expect(inferArtifactKind("docs/items/a.md", sharedDirCfg, "fast")).toBe("plan");
    expect(inferArtifactMode("docs/items/a.md", sharedDirCfg, "full")).toBe("full");
    expect(inferArtifactKind("docs/items/a.md", sharedDirCfg, "full")).toBe("spec");
    expect(inferArtifactMode("docs/items/a.md", sharedDirCfg)).toBeNull();

    // start() refuses mismatched artifact mode for a registered workspace.
    const wtRoot = join(makeTempDir("servo-wt-mode-"), "mode-check");
    git(root, "worktree", "add", "--no-track", "-b", "feat/mode-check", wtRoot, "origin/main");
    registerCurrentWorkspace(wtRoot, { mode: "full" });
    commitFile(
      wtRoot,
      "docs/plans/wrong-mode.md",
      planMarkdown(),
      "add fast plan in full workspace",
    );
    recordApproval({
      root: wtRoot,
      artifactPath: "docs/plans/wrong-mode.md",
      mode: "fast",
      autoMerge: false,
      allowedRuleFiles: [],
      source: "chat",
    });
    expect(() => start(wtRoot, "docs/plans/wrong-mode.md")).toThrow(
      /registered for "full" mode, not "fast" mode/i,
    );
  });
});

describe("one card of a shared spec per run", () => {
  const SHARED = "docs/specs/shared.md";
  const SHARED_SPEC = [
    "# Shared Spec",
    "",
    "## Acceptance: Must",
    "",
    "1. `card-a`: one.",
    "2. `card-b`: two.",
    "",
  ].join("\n");

  function createRepoWithSpec(content = SHARED_SPEC): string {
    const { root } = createRepoWithOrigin();
    commitFile(root, SHARED, content, "add spec");
    git(root, "push", "origin", "main");
    return root;
  }

  function cardWorktree(root: string, key: string, card?: string): string {
    const wtRoot = join(makeTempDir("servo-card-"), key);
    git(root, "worktree", "add", "--no-track", "-b", `feat/${key}`, wtRoot, "origin/main");
    registerCurrentWorkspace(wtRoot, {
      mode: "full",
      spec: SHARED,
      ...(card !== undefined ? { card } : {}),
    });
    recordApproval({
      root: wtRoot,
      artifactPath: SHARED,
      mode: "full",
      autoMerge: false,
      source: "chat",
    });
    return wtRoot;
  }

  test("two cards of one shared spec run side by side", () => {
    const root = createRepoWithSpec();
    const a = cardWorktree(root, "card-a", "card-a, #11");
    start(a, SHARED);
    const b = cardWorktree(root, "card-b", "card-b, #12");
    start(b, SHARED);
    expect(load(a)?.card).toBe("card-a, #11");
    expect(load(b)?.card).toBe("card-b, #12");
  });

  test("a shared spec refuses to start without one of its cards", () => {
    const root = createRepoWithSpec();
    for (const [index, card] of [undefined, "card-a", "card-z, #19"].entries()) {
      const wt = cardWorktree(root, `try-${index}`, card);
      expect(() => start(wt, SHARED), String(card)).toThrow(
        /items for 2 cards \(card-a, card-b\).*--card "<key>, #<number>"/,
      );
      expect(load(wt)).toBeNull();
    }
  });

  function approveComponent(root: string, ruleFiles = ["AGENTS.md"]): void {
    recordComponentDecision(
      root,
      {
        component: 7,
        specPath: SHARED,
        specBlob: git(root, "rev-parse", `origin/main:${SHARED}`).trim(),
        cards: [{ number: 11, key: "card-a" }],
        ruleFiles,
      },
      { source: "tty", isTty: true },
    );
  }

  function unapprovedWorktree(root: string, key: string, card: string): string {
    const wt = join(makeTempDir("servo-card-"), key);
    git(root, "worktree", "add", "--no-track", "-b", `feat/${key}`, wt, "origin/main");
    registerCurrentWorkspace(wt, { mode: "full", spec: SHARED, card });
    return wt;
  }

  test("a component approval starts a listed card", () => {
    const root = createRepoWithSpec();
    approveComponent(root);
    const run = start(unapprovedWorktree(root, "card-a", "card-a, #11"), SHARED);
    expect(run.autoMerge).toBe(true);
    expect(run.allowedRuleFiles).toEqual(["AGENTS.md"]);

    const other = unapprovedWorktree(root, "card-b", "card-b, #12");
    expect(() => start(other, SHARED)).toThrow(/No green-flag approval covers/);
    expect(load(other)).toBeNull();
  });

  test("a run started from a reservation is Servo's own before its item is bound", () => {
    const root = createRepoWithSpec();
    approveComponent(root);
    const wt = unapprovedWorktree(root, "card-a", "card-a, #11");
    insertAction(root, { kind: "start", key: "start:#11", card: 11, at: new Date() });
    expect(start(wt, SHARED).queued).toBe(true);
    expect(loadQueue(root).actions[0]?.settledAt).toEqual(expect.any(String));
  });

  test("a run started without a reservation isn't marked, and forgets an older run's waiting", () => {
    const root = createRepoWithSpec();
    approveComponent(root);
    const wt = unapprovedWorktree(root, "card-a", "card-a, #11");
    restCard(wt, "7");
    expect(start(wt, SHARED).queued).toBeUndefined();
    expect(waitingCard(wt)).toBeNull();
  });

  test("a branch can't start on an older approved version", () => {
    const root = createRepoWithSpec();
    approveComponent(root);
    commitFile(root, SHARED, `${SHARED_SPEC}Newer.\n`, "newer spec");
    git(root, "push", "origin", "main");
    const wt = unapprovedWorktree(root, "card-a", "card-a, #11");
    expect(() => start(wt, SHARED)).toThrow(/No green-flag approval covers/);
    commitFile(wt, SHARED, SHARED_SPEC, "restore the approved version");
    expect(() => start(wt, SHARED)).toThrow(/differs from origin\/main/);
    expect(load(wt)).toBeNull();
  });

  /** Start card-a, bind its plan, and leave a newer spec version on origin/main. */
  function startedCardWithNewerSpec(): string {
    const root = createRepoWithSpec();
    const wt = cardWorktree(root, "card-a", "card-a, #11");
    start(wt, SHARED);
    registerPhasePlan(wt, CARD_PLAN, commitFile(wt, CARD_PLAN, planMarkdown(), "add plan"));
    commitFile(root, SHARED, `${SHARED_SPEC}3. \`card-b\`: three.\n`, "newer spec");
    git(root, "push", "origin", "main");
    return wt;
  }

  test("a card whose own commit changed an inherited spec is refused", () => {
    const wt = startedCardWithNewerSpec();
    commitFile(wt, SHARED, `${SHARED_SPEC}Mine.\n`, "edit spec");
    expect(() => task(wt, 1)).toThrow(/spec changed/i);
  });

  test("start --accept keeps the pinned version after main changed the spec", () => {
    const wt = startedCardWithNewerSpec();
    const pinned = load(wt)!.specBlob;
    git(wt, "fetch", "origin", "main");
    git(wt, "merge", "--no-edit", "origin/main");
    const run = start(wt, SHARED, { accept: true });
    expect(git(wt, "rev-parse", `HEAD:${SHARED}`).trim()).not.toBe(pinned!);
    expect(run.specBlob).toBe(pinned);
    expect(run.head).toBe(head(wt));
  });

  const CARD_PLAN = "docs/plans/card-a.md";

  function pushSpec(wt: string, content: string): void {
    const [main] = git(wt, "worktree", "list", "--porcelain").split("\n");
    const root = main!.replace("worktree ", "");
    commitFile(root, SHARED, content, "newer spec");
    git(root, "push", "origin", "main");
  }

  const takeSpec = (wt: string) => start(wt, SHARED, { accept: true, newSpec: true });

  test("a card takes a newer spec only once it is approved, and has its plan checked again", () => {
    const wt = startedCardWithNewerSpec();
    const pinned = load(wt)!.specBlob;
    expect(() => start(wt, SHARED, { newSpec: true })).toThrow(/--accept --new-spec/);
    expect(() => takeSpec(wt)).toThrow(/no newer version.*servo update/);

    update(wt);
    expect(() => takeSpec(wt)).toThrow(/No green-flag approval covers/);
    expect(load(wt)?.specBlob).toBe(pinned);

    approveComponent(wt);
    const run = takeSpec(wt);
    expect(run.specBlob).toBe(git(wt, "rev-parse", `origin/main:${SHARED}`).trim());
    expect(run.allowedRuleFiles).toEqual(["AGENTS.md"]);
    expect(status(wt)?.next).toEqual({ step: "check-plan", plan: CARD_PLAN });
    expect(() => task(wt, 1)).toThrow(/No plan has been bound/);

    // Accepting again is no plan check.
    start(wt, SHARED, { accept: true });
    expect(status(wt)?.next.step).toBe("check-plan");

    registerPhasePlan(wt, CARD_PLAN, head(wt));
    expect(status(wt)?.next).toEqual({ step: "task", task: 1, title: "First step" });
  });

  test("a card whose plan is only drafted can take a newer spec too", () => {
    const wt = cardWorktree(createRepoWithSpec(), "card-a", "card-a, #11");
    start(wt, SHARED);
    commitFile(wt, CARD_PLAN, planMarkdown(), "draft plan");
    pushSpec(wt, `${SHARED_SPEC}3. \`card-a\`: three.\n`);
    expect(() => update(wt)).toThrow(/hasn't accepted/);
    start(wt, SHARED, { accept: true });
    update(wt);
    approveComponent(wt);
    expect(takeSpec(wt).specBlob).toBe(git(wt, "rev-parse", `HEAD:${SHARED}`).trim());
    expect(status(wt)?.next).toEqual({ step: "check-plan", plan: CARD_PLAN });
  });

  test("a card that took a newer spec keeps it when main brings another one", () => {
    const wt = startedCardWithNewerSpec();
    update(wt);
    approveComponent(wt);
    const { specBlob } = takeSpec(wt);
    pushSpec(wt, `${SHARED_SPEC}3. \`card-b\`: four.\n`);

    update(wt);
    expect(load(wt)?.specBlob).toBe(specBlob);
    expect(status(wt)?.next.step).toBe("check-plan");
  });

  test("accepted tasks stay accepted under a newer spec, and no other box may be ticked", () => {
    const wt = startedCardWithNewerSpec();
    commitFile(wt, CARD_PLAN, planMarkdown({ task1Done: true }), "task 1");
    task(wt, 1);
    update(wt);
    approveComponent(wt);
    takeSpec(wt);

    const bind = (plan: string) =>
      registerPhasePlan(wt, CARD_PLAN, commitFile(wt, CARD_PLAN, plan, "correct plan"));
    expect(() => bind(planMarkdown({ task1Done: true, task2Done: true }))).toThrow(/Task 2/);
    expect(() =>
      bind(planMarkdown({ task1Done: true }).replace("Verify first", "Skip first")),
    ).toThrow(/Task 1/);
    expect(() => bind(planMarkdown())).toThrow(/Task 1/);

    bind(planMarkdown({ task1Done: true }).replace("Implement second", "Rebuild second"));
    expect(status(wt)?.next).toEqual({ step: "task", task: 2, title: "Second step" });
  });

  /** Task 1 is accepted, and the run took the newer spec. */
  function cardThatTookSpec(): string {
    const wt = startedCardWithNewerSpec();
    commitFile(wt, CARD_PLAN, planMarkdown({ task1Done: true }), "task 1");
    task(wt, 1);
    update(wt);
    approveComponent(wt);
    takeSpec(wt);
    return wt;
  }

  test("a plan that is checked again passes servo plan check with its accepted tasks", () => {
    const wt = cardThatTookSpec();
    expect(draftPlan(wt, CARD_PLAN).tasks).toHaveLength(2);
  });

  test("accepting commits doesn't accept boxes that no task check has seen", () => {
    const wt = cardThatTookSpec();
    const all = planMarkdown({ task1Done: true, task2Done: true });
    commitFile(wt, CARD_PLAN, all, "tick task 2");
    expect(() => start(wt, SHARED, { accept: true })).toThrow(/Task 2 is ticked/);
  });

  test("a newer spec isn't taken together with commits that no task check has seen", () => {
    const wt = startedCardWithNewerSpec();
    update(wt);
    approveComponent(wt);
    commitFile(wt, CARD_PLAN, planMarkdown({ task1Done: true }), "task 1");
    expect(() => takeSpec(wt)).toThrow(/hasn't accepted/);
  });

  test("status names the run's own plan when it is checked again", () => {
    const wt = startedCardWithNewerSpec();
    save(wt, { ...load(wt)!, plan: "docs/plans/other.md", planBlob: undefined });
    expect(status(wt)?.next).toEqual({ step: "check-plan", plan: "docs/plans/other.md" });
  });

  test("a conflict can be resolved before the plan is bound again", () => {
    const wt = cardThatTookSpec();
    const target = git(wt, "rev-parse", "origin/main").trim();
    save(wt, { ...load(wt)!, update: { target, conflicts: ["src/a.ts"] } });
    expect(status(wt)?.next.step).toBe("resolve");
    expect(prepare(wt, { step: "resolve" }).batches.flat()).toHaveLength(1);
  });

  test("a review of the older spec doesn't count for the newer one", () => {
    const wt = cardThatTookSpec();
    registerPhasePlan(wt, CARD_PLAN, head(wt));
    commitFile(wt, CARD_PLAN, planMarkdown({ task1Done: true, task2Done: true }), "task 2");
    const run = task(wt, 2);
    const pr = {
      number: 7,
      url: "https://github.com/o/r/pull/7",
      state: "OPEN",
      isDraft: true,
      isCrossRepository: false,
      baseRefName: "main",
      headRefOid: run.head,
      mergeable: "MERGEABLE",
    } as const;
    const report: Review = {
      head: run.head,
      mergeBase: git(wt, "merge-base", "origin/main", "HEAD").trim(),
      coverage: [],
      findings: [],
    };
    expect(() => review(wt, report, pr)).toThrow(/specBlob/);
    expect(() => review(wt, { ...report, specBlob: run.specBlob }, pr)).toThrow(/correctness/);
  });

  test("a newer spec voids the review and starts the plan's rounds over", () => {
    const wt = startedCardWithNewerSpec();
    update(wt);
    approveComponent(wt);
    const run = load(wt)!;
    save(wt, {
      ...run,
      review: { head: head(wt), findings: [], coverage: [] } as unknown as Review,
      rounds: { ...run.rounds, plan: { heads: ["a", "b", "c"], limit: BASE_LIMITS.plan } },
    });
    const taken = takeSpec(wt);
    expect(taken.review?.head).toBe("");
    expect(taken.rounds.plan.heads).toEqual([]);
  });

  test("a newer spec may drop a rule file that the plan still names, until the plan is bound", () => {
    const root = createRepoWithSpec();
    approveComponent(root);
    const wt = unapprovedWorktree(root, "card-a", "card-a, #11");
    start(wt, SHARED);
    const plan = planMarkdown({ ruleFiles: ["AGENTS.md"] });
    registerPhasePlan(wt, CARD_PLAN, commitFile(wt, CARD_PLAN, plan, "add plan"));
    pushSpec(wt, `${SHARED_SPEC}3. \`card-a\`: three.\n`);
    update(wt);
    approveComponent(wt, []);
    expect(takeSpec(wt).allowedRuleFiles).toEqual([]);
    expect(() => registerPhasePlan(wt, CARD_PLAN, head(wt))).toThrow(/AGENTS\.md/);
  });

  test("a card that is landing keeps its spec", () => {
    const wt = startedCardWithNewerSpec();
    update(wt);
    approveComponent(wt);
    save(wt, { ...load(wt)!, landing: { reviewed: head(wt), fixed: [] } as never });
    expect(() => takeSpec(wt)).toThrow(/landing/);
  });

  test("a spec for one card starts without a registered card", () => {
    const design = "## Design\n\n1. `score-sum`: add.\n2. `rank-sum`: rank.\n\n";
    const root = createRepoWithSpec(specMarkdown(design));
    const run = start(cardWorktree(root, "plain"), SHARED);
    expect(run.card).toBeUndefined();
  });

  test("a card in the header must be the workspace's card", () => {
    const root = createRepoWithSpec(specMarkdown("**Card:** card-a, #11\n"));
    expect(() => start(cardWorktree(root, "card-b", "card-b, #12"), SHARED)).toThrow(
      /names card "card-a, #11".*registered for "card-b, #12"/,
    );
    expect(start(cardWorktree(root, "card-a"), SHARED).card).toBe("card-a, #11");
  });

  test("plan bind refuses a plan for another card and leaves the workspace unbound", () => {
    const a = cardWorktree(createRepoWithSpec(), "card-a", "card-a, #11");
    start(a, SHARED);
    const planPath = "docs/plans/card-a.md";
    const wrong = planMarkdown().replace("# Demo Plan\n", "# Demo Plan\n\n**Card:** card-b, #12\n");
    const wrongCommit = commitFile(a, planPath, wrong, "add plan");
    expect(() => registerPhasePlan(a, planPath, wrongCommit)).toThrow(
      /names card "card-b, #12".*registered for "card-a, #11"/,
    );
    expect(phaseWorkspace(a)?.plan).toBeUndefined();

    const right = commitFile(
      a,
      planPath,
      wrong.replace("card-b, #12", "`card-a`, [#11](x)"),
      "fix",
    );
    expect(registerPhasePlan(a, planPath, right)?.card).toBe("card-a, #11");
  });

  test("plan bind takes the card from the plan when the run has none", () => {
    const wt = cardWorktree(createRepoWithSpec(specMarkdown()), "solo");
    start(wt, SHARED);
    const planPath = "docs/plans/solo.md";
    const plan = planMarkdown().replace("# Demo Plan\n", "# Demo Plan\n\n**Card:** solo, #13\n");
    registerPhasePlan(wt, planPath, commitFile(wt, planPath, plan, "add plan"));
    expect(load(wt)?.card).toBe("solo, #13");
  });

  test("a card registered without its number takes the number from the plan or a new registration", () => {
    const root = createRepoWithSpec(specMarkdown());
    const planPath = "docs/plans/solo.md";
    const plan = planMarkdown().replace("# Demo Plan\n", "# Demo Plan\n\n**Card:** solo, #13\n");
    const byPlan = cardWorktree(root, "by-plan", "solo");
    expect(start(byPlan, SHARED).card).toBe("solo");
    const commit = commitFile(byPlan, planPath, plan, "add plan");
    expect(registerPhasePlan(byPlan, planPath, commit)?.card).toBe("solo, #13");

    const byRegistration = cardWorktree(root, "by-registration", "solo");
    start(byRegistration, SHARED);
    registerCurrentWorkspace(byRegistration, { card: "solo, #13" });
    start(byRegistration);
    expect(load(byRegistration)?.card).toBe("solo, #13");
  });

  test("a run refuses to continue for another registered card", () => {
    const a = cardWorktree(createRepoWithSpec(), "card-a", "card-a, #11");
    start(a, SHARED);
    registerCurrentWorkspace(a, { card: "card-b, #12" });
    expect(() => start(a)).toThrow(/builds card "card-a, #11"/);
    expect(() => start(a, undefined, { accept: true })).toThrow(/builds card "card-a, #11"/);
  });
});
