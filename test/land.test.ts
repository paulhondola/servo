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

import { git, head } from "../src/adapters/git.ts";
import { recordApproval, recordComponentDecision, revokeApproval } from "../src/core/approvals.ts";
import { ci, findPr, ready } from "../src/adapters/github.ts";
import { acquireClaim } from "../src/core/claim.ts";
import { CORE_REVIEWERS, FULL_REVIEWERS, loadBaseConfig } from "../src/core/config.ts";
import type { Ask } from "../src/core/ask.ts";
import { land, landAnswer, landAsk, update } from "../src/core/land.ts";
import { park } from "../src/core/park.ts";
import { waitingCard } from "../src/core/queue.ts";
import { requiredRoles, review } from "../src/core/review.ts";
import {
  fix,
  load,
  registerPhasePlan,
  save,
  start,
  status,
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
}

interface FakeGhConfig {
  pr: FakePrState;
  mergeSetsMerged?: boolean;
  /** What `gh run list` prints. Without it, the call is unexpected. */
  runs?: object[];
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

function createRepoWithOrigin(): { root: string; origin: string } {
  const origin = makeTempDir("servo-land-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-land-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
}

function makePlan(done = false, extra = ""): string {
  const mark = done ? "x" : " ";
  return [
    "# Demo Plan",
    "",
    "### Task 1: Implement feature",
    "",
    `- [${mark}] Write implementation`,
    ...(extra ? ["", extra] : []),
    "",
  ].join("\n");
}

function makeSpec(extra = ""): string {
  return [
    "# Demo Spec",
    "",
    "## Must",
    "",
    "- Implement the feature cleanly.",
    ...(extra ? ["", extra] : []),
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
  roles: readonly string[],
  findings: Review["findings"] = [],
): Review {
  return {
    head: revision,
    mergeBase,
    coverage: roles.map((role) => ({
      role,
      head: revision,
      status: "reviewed",
      evidence: `checked ${role} at ${revision.slice(0, 7)}`,
    })),
    findings,
  };
}

function installFakeGh(
  pr: FakePrState,
  mergeSetsMerged = true,
  runs?: object[],
): {
  logPath: string;
  readCalls: () => string[][];
  updatePr: (patch: Partial<FakePrState>) => void;
} {
  const binDir = makeTempDir("servo-land-ghbin-");
  const statePath = join(binDir, "state.json");
  const logPath = join(binDir, "calls.jsonl");
  const config: FakeGhConfig = { pr, mergeSetsMerged, runs, logPath, statePath };
  writeFileSync(statePath, JSON.stringify(config, null, 2), "utf8");
  writeFileSync(logPath, "", "utf8");

  const scriptPath = join(binDir, "gh");
  const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const statePath = ${JSON.stringify(statePath)};
const config = JSON.parse(readFileSync(statePath, "utf8"));
appendFileSync(config.logPath, JSON.stringify(args) + "\\n");

if (args[0] === "pr" && args[1] === "view") {
  console.log(JSON.stringify(config.pr));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "list") {
  console.log(JSON.stringify(config.pr.state === "OPEN" ? [config.pr] : []));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "merge") {
  if (config.mergeSetsMerged) {
    config.pr.state = "MERGED";
    writeFileSync(statePath, JSON.stringify(config, null, 2), "utf8");
  }
  console.log("merged");
  process.exit(0);
}
if (config.runs && args[0] === "run" && args[1] === "list") {
  console.log(JSON.stringify(config.runs));
  process.exit(0);
}
console.error("Unexpected fake gh invocation: " + args.join(" "));
process.exit(1);
`;
  writeFileSync(scriptPath, script, "utf8");
  chmodSync(scriptPath, 0o755);
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;

  return {
    logPath,
    readCalls: () =>
      readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as string[]),
    updatePr: (patch: Partial<FakePrState>) => {
      const current = JSON.parse(readFileSync(statePath, "utf8")) as FakeGhConfig;
      current.pr = { ...current.pr, ...patch };
      writeFileSync(statePath, JSON.stringify(current, null, 2), "utf8");
    },
  };
}

function advanceOriginMain(
  origin: string,
  relPath: string,
  content: string,
  message: string,
): string {
  const mainClone = makeTempDir("servo-land-main-");
  git(mainClone, "clone", "-b", "main", origin, ".");
  git(mainClone, "config", "user.name", "Main User");
  git(mainClone, "config", "user.email", "main@example.com");
  const commit = commitFile(mainClone, relPath, content, message);
  git(mainClone, "push", "origin", "main");
  return commit;
}

function makeHookScript(name: string, body: string): string {
  const dir = makeTempDir("servo-land-hook-");
  const scriptPath = join(dir, name);
  writeFileSync(scriptPath, `#!/usr/bin/env bun\n${body}\n`, "utf8");
  chmodSync(scriptPath, 0o755);
  return scriptPath;
}

function setupFastLanding(
  root: string,
  options?: {
    configToml?: string;
    autoMerge?: boolean;
    approvalSource?: "tty" | "chat";
    findings?: Review["findings"];
    hold?: string;
  },
): {
  planPath: string;
  planBlob: string;
  doneHead: string;
  mergeBase: string;
  pr: FakePrState;
} {
  if (options?.configToml) {
    commitFile(root, ".servo/config.toml", options.configToml, "add servo config");
    git(root, "push", "origin", "main");
  }
  const planPath = "docs/plans/demo.md";
  git(root, "checkout", "-b", "feat/demo");
  commitFile(root, planPath, makePlan(false), "add plan");
  const planBlob = git(root, "rev-parse", `HEAD:${planPath}`).trim();

  const source = options?.approvalSource ?? "tty";
  const autoMerge = source === "chat" ? false : (options?.autoMerge ?? true);
  recordApproval({
    root,
    artifactPath: planPath,
    mode: "fast",
    autoMerge,
    reviewPlan: false,
    allowedRuleFiles: [],
    source,
    isTty: source === "tty",
  });

  start(root, planPath);
  writeRel(root, "src/feature.ts", "export const value = 1;\n");
  writeRel(root, planPath, makePlan(true));
  git(root, "add", "src/feature.ts", planPath);
  git(root, "commit", "-m", "complete task 1");
  const doneHead = head(root);
  task(root, 1);

  const mergeBase = git(root, "merge-base", "origin/main", doneHead).trim();
  const pr: FakePrState = {
    number: 42,
    url: "https://github.com/org/repo/pull/42",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    baseRefName: "main",
    headRefOid: doneHead,
    mergeable: "MERGEABLE",
  };

  const current = load(root)!;
  save(root, {
    ...current,
    pr: { url: pr.url, number: pr.number },
    ci: { head: doneHead, result: "passed", runId: 100, attempt: 1 },
  });

  review(root, makeReviewReport(doneHead, mergeBase, CORE_REVIEWERS, options?.findings ?? []), pr);

  const reviewed = load(root)!;
  save(root, {
    ...reviewed,
    landing: {
      reviewed: doneHead,
      laps: 0,
      fixed: [],
      ...(options?.hold ? { hold: options.hold } : {}),
    },
  });

  return { planPath, planBlob, doneHead, mergeBase, pr };
}

function setupFullLanding(
  root: string,
  options?: {
    configToml?: string;
    /** The spec is already on main, as for a card of a component. */
    inherited?: boolean;
    autoMerge?: boolean;
    findings?: Review["findings"];
    hold?: string;
  },
): {
  specPath: string;
  specBlob: string;
  planPath: string;
  planBlob: string;
  doneHead: string;
  mergeBase: string;
  pr: FakePrState;
} {
  if (options?.configToml) {
    commitFile(root, ".servo/config.toml", options.configToml, "add servo config");
    git(root, "push", "origin", "main");
  }
  const specPath = "docs/specs/demo.md";
  const planPath = "docs/plans/demo.md";
  if (!options?.inherited) {
    git(root, "checkout", "-b", "feat/demo-full");
  }
  commitFile(root, specPath, makeSpec(), "add spec");
  if (options?.inherited) {
    git(root, "push", "origin", "main");
    git(root, "checkout", "-b", "feat/demo-full");
  }
  const specBlob = git(root, "rev-parse", `HEAD:${specPath}`).trim();

  recordApproval({
    root,
    artifactPath: specPath,
    mode: "full",
    autoMerge: options?.autoMerge ?? true,
    reviewPlan: false,
    allowedRuleFiles: [],
    source: "tty",
    isTty: true,
  });

  start(root, specPath);
  const planCommit = commitFile(root, planPath, makePlan(false), "add plan");
  const planBlob = git(root, "rev-parse", `HEAD:${planPath}`).trim();
  registerPhasePlan(root, planPath, planCommit);

  writeRel(root, "src/feature.ts", "export const value = 2;\n");
  writeRel(root, planPath, makePlan(true));
  git(root, "add", "src/feature.ts", planPath);
  git(root, "commit", "-m", "complete task 1");
  const doneHead = head(root);
  task(root, 1);

  const mergeBase = git(root, "merge-base", "origin/main", doneHead).trim();
  const pr: FakePrState = {
    number: 99,
    url: "https://github.com/org/repo/pull/99",
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    baseRefName: "main",
    headRefOid: doneHead,
    mergeable: "MERGEABLE",
  };

  const current = load(root)!;
  save(root, {
    ...current,
    pr: { url: pr.url, number: pr.number },
    ci: { head: doneHead, result: "passed", runId: 200, attempt: 1 },
  });

  review(root, makeReviewReport(doneHead, mergeBase, CORE_REVIEWERS, options?.findings ?? []), pr);

  const reviewed = load(root)!;
  save(root, {
    ...reviewed,
    landing: {
      reviewed: doneHead,
      laps: 0,
      fixed: [],
      ...(options?.hold ? { hold: options.hold } : {}),
    },
  });

  return { specPath, specBlob, planPath, planBlob, doneHead, mergeBase, pr };
}

/** Record a passed CI run for the run's current head. */
function passCi(root: string): void {
  const run = load(root)!;
  save(root, { ...run, ci: { head: run.head, result: "passed", runId: 900, attempt: 1 } });
}

function mergeCalls(fakeGh: { readCalls: () => string[][] }): string[][] {
  return fakeGh.readCalls().filter((args) => args[0] === "pr" && args[1] === "merge");
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-land-state-");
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

describe("land and update", () => {
  test("full mode proves ownMerge, runs pre_land hooks, checks live approval, and runs gh pr merge --merge --match-head-commit", () => {
    const { root, origin } = createRepoWithOrigin();
    const hookLog = join(makeTempDir("servo-land-hooklog-"), "pre-land.jsonl");
    const hookScript = makeHookScript(
      "pre-land.ts",
      `import { appendFileSync, readFileSync } from "node:fs";
const ctx = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify(ctx) + "\\n");
console.log(JSON.stringify({ ok: true }));`,
    );

    const { doneHead, pr } = setupFullLanding(root, {
      configToml: `[hooks]\npre_land = ["${hookScript}"]\n`,
    });
    const mainAdvance = advanceOriginMain(origin, "OTHER.md", "upstream change\n", "advance main");
    const fakeGh = installFakeGh(pr);

    // First land() merges origin/main onto the branch cleanly, proves ownMerge, and runs pre_land hooks.
    const afterMerge = land(root);
    const mergeHead = head(root);
    expect(mergeHead).not.toBe(doneHead);
    expect(afterMerge.landing?.laps).toBe(1);
    expect(afterMerge.landing?.reviewed).toBe(mergeHead);
    expect(afterMerge.landing?.hold).toBeUndefined();
    expect(afterMerge.next.step).toBe("publish");

    const hookCalls = readFileSync(hookLog, "utf8")
      .split("\n")
      .filter(Boolean)
      .map(
        (line) =>
          JSON.parse(line) as { ours: string; target: string; head: string; resolving: boolean },
      );
    expect(hookCalls.length).toBeGreaterThanOrEqual(2);
    expect(
      hookCalls.some(
        (c) =>
          c.ours === doneHead &&
          c.target === mainAdvance &&
          c.head === mergeHead &&
          c.resolving === false,
      ),
    ).toBe(true);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);

    // Simulate PR head update and CI passing on the new merge commit.
    fakeGh.updatePr({ headRefOid: mergeHead });
    const updatedRun = load(root)!;
    save(root, {
      ...updatedRun,
      ci: { head: mergeHead, result: "passed", runId: 201, attempt: 1 },
    });

    const finalStatus = land(root);
    expect(finalStatus.next.step).toBe("done");
    expect(load(root)?.done).toBe(true);
    const mergeCall = fakeGh.readCalls().find((args) => args[0] === "pr" && args[1] === "merge");
    expect(mergeCall).toEqual([
      "pr",
      "merge",
      String(pr.number),
      "--merge",
      "--match-head-commit",
      mergeHead,
    ]);
  });

  test("fast mode proves ownMerge, runs pre_land hooks, checks live approval with ticked plan, and merges", () => {
    const { root, origin } = createRepoWithOrigin();
    const hookLog = join(makeTempDir("servo-land-hooklog-"), "pre-land-fast.jsonl");
    const hookScript = makeHookScript(
      "pre-land-fast.ts",
      `import { appendFileSync, readFileSync } from "node:fs";
const ctx = JSON.parse(readFileSync(0, "utf8"));
appendFileSync(${JSON.stringify(hookLog)}, JSON.stringify(ctx) + "\\n");
console.log(JSON.stringify({ ok: true }));`,
    );

    const { planPath, planBlob, pr } = setupFastLanding(root, {
      configToml: `[hooks]\npre_land = ["${hookScript}"]\n`,
    });
    // Confirm ticked plan blob differs from the approved unticked planBlob.
    expect(git(root, "rev-parse", `HEAD:${planPath}`).trim()).not.toBe(planBlob);

    advanceOriginMain(origin, "UPSTREAM.md", "upstream change\n", "advance main");
    const fakeGh = installFakeGh(pr);

    const afterMerge = land(root);
    const mergeHead = head(root);
    expect(afterMerge.landing?.laps).toBe(1);
    expect(afterMerge.landing?.reviewed).toBe(mergeHead);
    expect(existsSync(hookLog)).toBe(true);

    fakeGh.updatePr({ headRefOid: mergeHead });
    const updatedRun = load(root)!;
    save(root, {
      ...updatedRun,
      ci: { head: mergeHead, result: "passed", runId: 101, attempt: 1 },
    });

    const finalStatus = land(root);
    expect(finalStatus.next.step).toBe("done");
    const mergeCall = fakeGh.readCalls().find((args) => args[0] === "pr" && args[1] === "merge");
    expect(mergeCall).toEqual([
      "pr",
      "merge",
      String(pr.number),
      "--merge",
      "--match-head-commit",
      mergeHead,
    ]);
  });

  test("land refuses auto-merge and holds when approval is missing, chat, or revoked", () => {
    // 1. Revoked approval (run.autoMerge still true, live SQLite row deleted).
    {
      const { root } = createRepoWithOrigin();
      const { planPath, pr } = setupFastLanding(root);
      const fakeGh = installFakeGh(pr);
      revokeApproval(root, "feat/demo", planPath);

      const res = land(root);
      expect(res.next.step).toBe("held");
      expect(res.landing?.hold).toMatch(/approval ledger/i);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }

    // 2. Chat approval (autoMerge: false).
    {
      const { root } = createRepoWithOrigin();
      const { pr } = setupFastLanding(root, { approvalSource: "chat" });
      const fakeGh = installFakeGh(pr);

      const res = land(root);
      expect(res.next.step).toBe("held");
      expect(res.landing?.hold).toMatch(/auto-merge/i);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }

    // 3. Full mode revoked spec approval.
    {
      const { root } = createRepoWithOrigin();
      const { specPath, pr } = setupFullLanding(root);
      const fakeGh = installFakeGh(pr);
      revokeApproval(root, "feat/demo-full", specPath);

      const res = land(root);
      expect(res.next.step).toBe("held");
      expect(res.landing?.hold).toMatch(/approval ledger/i);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }
  });

  test("land refuses auto-merge when full-mode spec changed relative to run.specBlob", () => {
    const { root } = createRepoWithOrigin();
    const { specPath, pr } = setupFullLanding(root);
    const tamperHead = commitFile(
      root,
      specPath,
      makeSpec("- Tampered requirement."),
      "tamper spec",
    );
    const current = load(root)!;
    save(root, {
      ...current,
      head: tamperHead,
      ci: { head: tamperHead, result: "passed", runId: 202, attempt: 1 },
      review: current.review ? { ...current.review, head: tamperHead } : null,
      landing: { ...current.landing!, reviewed: tamperHead },
    });
    const fakeGh = installFakeGh({ ...pr, headRefOid: tamperHead });

    expect(() => land(root)).toThrow(/spec changed/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("land holds when full-mode specBlob changed to an unapproved blob without SQLite approval", () => {
    const { root } = createRepoWithOrigin();
    const { specPath, pr } = setupFullLanding(root);
    const newSpecHead = commitFile(
      root,
      specPath,
      makeSpec("- Unapproved spec change."),
      "edit spec",
    );
    const newSpecBlob = git(root, "rev-parse", `HEAD:${specPath}`).trim();
    const current = load(root)!;
    save(root, {
      ...current,
      head: newSpecHead,
      specBlob: newSpecBlob,
      ci: { head: newSpecHead, result: "passed", runId: 203, attempt: 1 },
      review: current.review ? { ...current.review, head: newSpecHead } : null,
      landing: { ...current.landing!, reviewed: newSpecHead },
    });
    const fakeGh = installFakeGh({ ...pr, headRefOid: newSpecHead });

    const res = land(root);
    expect(res.next.step).toBe("held");
    expect(res.landing?.hold).toMatch(/approval ledger/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("land refuses auto-merge when full-mode plan body changed relative to run.planBlob", () => {
    const { root } = createRepoWithOrigin();
    const { planPath, pr } = setupFullLanding(root);
    const tamperHead = commitFile(
      root,
      planPath,
      makePlan(true, "Unapproved full-mode plan edit."),
      "tamper plan",
    );
    const current = load(root)!;
    save(root, {
      ...current,
      head: tamperHead,
      ci: { head: tamperHead, result: "passed", runId: 204, attempt: 1 },
      review: current.review ? { ...current.review, head: tamperHead } : null,
      landing: { ...current.landing!, reviewed: tamperHead },
    });
    const fakeGh = installFakeGh({ ...pr, headRefOid: tamperHead });

    expect(() => land(root)).toThrow(/plan changed/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("land refuses auto-merge when fast-mode plan body changed relative to run.planBlob", () => {
    const { root } = createRepoWithOrigin();
    const { planPath, pr } = setupFastLanding(root);
    const tamperHead = commitFile(
      root,
      planPath,
      makePlan(true, "Added unapproved text."),
      "tamper plan",
    );
    const current = load(root)!;
    save(root, {
      ...current,
      head: tamperHead,
      ci: { head: tamperHead, result: "passed", runId: 102, attempt: 1 },
      review: current.review ? { ...current.review, head: tamperHead } : null,
      landing: { ...current.landing!, reviewed: tamperHead },
    });
    const fakeGh = installFakeGh({ ...pr, headRefOid: tamperHead });

    expect(() => land(root)).toThrow(/plan changed/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("a card lands on the spec version it started with when main brings a newer one", () => {
    const { root, origin } = createRepoWithOrigin();
    const { specPath, specBlob, pr } = setupFullLanding(root, { inherited: true });
    advanceOriginMain(origin, specPath, makeSpec("- Upstream spec edit."), "edit spec on main");
    installFakeGh(pr);

    land(root);

    const merged = load(root)!;
    expect(merged.specBlob).toBe(specBlob);
    expect(git(root, "rev-parse", `HEAD:${specPath}`).trim()).not.toBe(specBlob);
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: merged.head });
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a component approval merges a listed card", () => {
    const { root } = createRepoWithOrigin();
    const { specPath, specBlob, pr } = setupFullLanding(root, { inherited: true });
    revokeApproval(root, "feat/demo-full", specPath);
    recordComponentDecision(
      root,
      { component: 7, specPath, specBlob, cards: [{ number: 11, key: "card-a" }], ruleFiles: [] },
      { source: "tty", isTty: true },
    );
    save(root, { ...load(root)!, card: "card-a, #11" });
    const gh = installFakeGh(pr);
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a card that puts the old spec back over main's newer one is refused", () => {
    const { root, origin } = createRepoWithOrigin();
    const { specPath, pr } = setupFullLanding(root, { inherited: true });
    advanceOriginMain(origin, specPath, makeSpec("- Upstream spec edit."), "edit spec on main");
    installFakeGh(pr);
    land(root);

    const reverted = commitFile(root, specPath, makeSpec(), "restore old spec");
    const run = load(root)!;
    save(root, { ...run, head: reverted, landing: { ...run.landing!, reviewed: reverted } });
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: reverted });
    expect(() => land(root)).toThrow(/spec changed/i);
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("land rejects landing merges that alter the approved plan and resets HEAD", () => {
    // Fast mode: landing merge changing approved plan cleanly (no git conflict).
    {
      const { root, origin } = createRepoWithOrigin();
      const planPath = "docs/plans/demo.md";
      const planWithFooter = (done: boolean, footer: string): string =>
        [
          "# Demo Plan",
          "",
          "### Task 1: Implement feature",
          "",
          `- [${done ? "x" : " "}] Write implementation`,
          "",
          "## Context",
          "",
          "Line 1.",
          "Line 2.",
          "Line 3.",
          "Line 4.",
          "",
          footer,
          "",
        ].join("\n");
      commitFile(root, planPath, planWithFooter(false, "Initial footer."), "add plan on main");
      git(root, "push", "origin", "main");
      git(root, "checkout", "-b", "feat/demo");
      recordApproval({
        root,
        artifactPath: planPath,
        mode: "fast",
        autoMerge: true,
        reviewPlan: false,
        allowedRuleFiles: [],
        source: "tty",
        isTty: true,
      });
      start(root, planPath);
      writeRel(root, "src/feature.ts", "export const value = 1;\n");
      writeRel(root, planPath, planWithFooter(true, "Initial footer."));
      git(root, "add", "src/feature.ts", planPath);
      git(root, "commit", "-m", "complete task 1");
      const doneHead = head(root);
      task(root, 1);

      const mergeBase = git(root, "merge-base", "origin/main", doneHead).trim();
      const pr: FakePrState = {
        number: 42,
        url: "https://github.com/org/repo/pull/42",
        state: "OPEN",
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: doneHead,
        mergeable: "MERGEABLE",
      };
      const cur = load(root)!;
      save(root, {
        ...cur,
        pr: { url: pr.url, number: pr.number },
        ci: { head: doneHead, result: "passed", runId: 105, attempt: 1 },
      });
      review(root, makeReviewReport(doneHead, mergeBase, CORE_REVIEWERS, []), pr);
      const rev = load(root)!;
      save(root, { ...rev, landing: { reviewed: doneHead, laps: 0, fixed: [] } });

      // Change only a non-overlapping footer line on main so git merges cleanly without conflict.
      advanceOriginMain(
        origin,
        planPath,
        planWithFooter(false, "Upstream plan edit."),
        "edit plan on main",
      );
      const fakeGh = installFakeGh(pr);

      expect(() => land(root)).toThrow(/changed the approved plan file/i);
      expect(head(root)).toBe(doneHead);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }
  });

  test("land holds when a blocker was waived (including preserved waivers)", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, mergeBase, pr } = setupFastLanding(root, {
      findings: [
        {
          severity: "blocker",
          addedBug: false,
          role: "correctness",
          where: "src/feature.ts:1",
          problem: "Edge case left unhandled",
          breaks: ["main path"],
          waived: "accepted for milestone 1",
        },
      ],
    });
    // Simulate follow-up review omitting the waived blocker; review() carries forward the waiver.
    review(root, makeReviewReport(doneHead, mergeBase, CORE_REVIEWERS, []), pr);
    const fakeGh = installFakeGh(pr);

    const res = land(root);
    expect(res.next.step).toBe("held");
    expect(res.landing?.hold).toMatch(/waived/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("land asks for a review after a conflict was resolved during a landing merge", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    advanceOriginMain(
      origin,
      "src/feature.ts",
      "export const value = 999;\n",
      "conflicting main edit",
    );
    const fakeGh = installFakeGh(pr);

    const conflictStatus = land(root);
    expect(conflictStatus.next.step).toBe("resolve");
    if (conflictStatus.next.step !== "resolve") {
      throw new Error("Expected resolve step");
    }
    expect(conflictStatus.next.conflicts).toContain("src/feature.ts");

    // Resolve merge conflict manually.
    try {
      git(root, "merge", "--no-ff", "--no-edit", conflictStatus.next.target);
    } catch {
      // Expected conflict.
    }
    writeRel(root, "src/feature.ts", "export const value = 1000;\n");
    git(root, "add", "src/feature.ts");
    git(root, "commit", "--no-edit");
    const resolvedHead = head(root);

    const afterResolve = land(root);
    expect(afterResolve.landing?.hold).toMatch(/conflict resolved/i);
    expect(afterResolve.resolved).toContain(resolvedHead);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);

    // CI alone isn't enough: the hold reviewers must read the resolution first.
    fakeGh.updatePr({ headRefOid: resolvedHead });
    const current = load(root)!;
    save(root, {
      ...current,
      ci: { head: resolvedHead, result: "passed", runId: 103, attempt: 1 },
    });
    const stillHeld = land(root);
    expect(stillHeld.next.step).toBe("review");
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("land transitions to resolve when pre_land hook reports conflicts", () => {
    const { root, origin } = createRepoWithOrigin();
    const conflictHook = makeHookScript(
      "conflict.ts",
      `console.log(JSON.stringify({ ok: false, conflicts: ["schema/v1.sql"] }));`,
    );
    const { doneHead, pr } = setupFastLanding(root, {
      configToml: `[hooks]\npre_land = ["${conflictHook}"]\n`,
    });
    const target = advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");
    const fakeGh = installFakeGh(pr);

    const res = land(root);
    expect(res.next).toEqual({
      step: "resolve",
      target,
      conflicts: ["schema/v1.sql"],
    });
    expect(head(root)).toBe(doneHead);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("land fails closed when pre_land hook crashes or outputs invalid JSON", () => {
    // Hook crash (non-zero exit without JSON) -> throws fail-closed and preserves HEAD.
    {
      const { root, origin } = createRepoWithOrigin();
      const crashHook = makeHookScript(
        "crash.ts",
        `console.error("hook exploded"); process.exit(2);`,
      );
      const { doneHead, pr } = setupFastLanding(root, {
        configToml: `[hooks]\npre_land = ["${crashHook}"]\n`,
      });
      advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");
      const fakeGh = installFakeGh(pr);

      expect(() => land(root)).toThrow(/Pre-land hook failed/i);
      expect(head(root)).toBe(doneHead);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }

    // Hook outputs invalid JSON -> throws fail-closed and preserves HEAD.
    {
      const { root, origin } = createRepoWithOrigin();
      const badJsonHook = makeHookScript("bad-json.ts", `console.log("not valid json {");`);
      const { doneHead, pr } = setupFastLanding(root, {
        configToml: `[hooks]\npre_land = ["${badJsonHook}"]\n`,
      });
      advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");
      const fakeGh = installFakeGh(pr);

      expect(() => land(root)).toThrow(/Pre-land hook failed.*invalid JSON/i);
      expect(head(root)).toBe(doneHead);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }
  });

  test("land enforces LAPS <= 5 and closes the run when GitHub reports MERGED", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    const fakeGh = installFakeGh(pr);

    // Exhaust 5 landing laps.
    for (let lap = 1; lap <= 5; lap += 1) {
      advanceOriginMain(origin, `lap-${lap}.txt`, `lap ${lap}\n`, `advance main lap ${lap}`);
      const res = land(root);
      expect(res.landing?.laps).toBe(lap);
    }

    // 6th advance on origin/main must be refused.
    advanceOriginMain(origin, "lap-6.txt", "lap 6\n", "advance main lap 6");
    expect(() => land(root)).toThrow(/No landing laps left \(5 used\)/);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);

    // When GitHub reports MERGED, land() closes the run cleanly.
    fakeGh.updatePr({ state: "MERGED" });
    const done = land(root);
    expect(done.next.step).toBe("done");
    expect(load(root)?.done).toBe(true);
    expect(status(root)?.next.step).toBe("done");
  });

  test("update merges origin/main cleanly before landing and transitions to resolve on conflict", () => {
    const { root, origin } = createRepoWithOrigin();
    const planPath = "docs/plans/update-demo.md";
    git(root, "checkout", "-b", "feat/update-demo");
    const startHead = commitFile(root, planPath, makePlan(false), "add plan");
    recordApproval({
      root,
      artifactPath: planPath,
      mode: "fast",
      autoMerge: true,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "tty",
      isTty: true,
    });
    start(root, planPath);

    const upstream1 = advanceOriginMain(origin, "UPSTREAM_A.md", "a\n", "upstream a");
    const fakeGh = installFakeGh({
      number: 55,
      url: "https://github.com/org/repo/pull/55",
      state: "OPEN",
      isDraft: false,
      isCrossRepository: false,
      baseRefName: "main",
      headRefOid: startHead,
      mergeable: "MERGEABLE",
    });

    const merged = update(root);
    expect(merged.head).not.toBe(startHead);
    expect(load(root)?.base).toBe(upstream1);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);

    // Create a conflict on the same file as our plan edit would touch, via src/shared.ts.
    commitFile(root, "src/shared.ts", "ours\n", "add shared file");
    const current = load(root)!;
    save(root, { ...current, head: head(root) });
    const conflictTarget = advanceOriginMain(
      origin,
      "src/shared.ts",
      "theirs\n",
      "conflicting shared file",
    );

    const conflictStatus = update(root);
    expect(conflictStatus.next).toEqual({
      step: "resolve",
      target: conflictTarget,
      conflicts: ["src/shared.ts"],
    });
  });

  test("land fails closed on crashing, malformed, or failing pre_land hook even when origin/main has not advanced", () => {
    // Crashing hook on already-up-to-date branch.
    {
      const { root } = createRepoWithOrigin();
      const crashHook = makeHookScript(
        "crash-uptodate.ts",
        `console.error("boom"); process.exit(2);`,
      );
      const { pr } = setupFastLanding(root, {
        configToml: `[hooks]\npre_land = ["${crashHook}"]\n`,
      });
      const fakeGh = installFakeGh(pr);

      expect(() => land(root)).toThrow(/Pre-land hook failed/i);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }

    // Malformed JSON hook on already-up-to-date branch.
    {
      const { root } = createRepoWithOrigin();
      const badHook = makeHookScript("bad-uptodate.ts", `console.log("{broken");`);
      const { pr } = setupFastLanding(root, {
        configToml: `[hooks]\npre_land = ["${badHook}"]\n`,
      });
      const fakeGh = installFakeGh(pr);

      expect(() => land(root)).toThrow(/Pre-land hook failed.*invalid JSON/i);
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }

    // Failing hook reporting conflicts on already-up-to-date branch transitions to resolve.
    {
      const { root } = createRepoWithOrigin();
      const conflictHook = makeHookScript(
        "conflict-uptodate.ts",
        `console.log(JSON.stringify({ ok: false, conflicts: ["schema.sql"] }));`,
      );
      const { pr } = setupFastLanding(root, {
        configToml: `[hooks]\npre_land = ["${conflictHook}"]\n`,
      });
      const fakeGh = installFakeGh(pr);

      const res = land(root);
      expect(res.next.step).toBe("resolve");
      if (res.next.step === "resolve") {
        expect(res.next.conflicts).toEqual(["schema.sql"]);
      }
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }
  }, 15_000);

  test("a PR that CI failed twice while landing takes a fix from main and goes back to CI", () => {
    const { root, origin } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root);
    const failed = { head: doneHead, result: "failed", runId: 900, attempt: 2 } as const;
    save(root, { ...load(root)!, ci: failed });
    installFakeGh(pr);
    advanceOriginMain(origin, "test/flaky.ts", "export const fixed = true;\n", "fix the test");
    expect(land(root).next.step).toBe("publish");
    expect(load(root)).toMatchObject({ landing: { laps: 1 }, ci: failed });
    expect(load(root)!.head).not.toBe(doneHead);
  });

  test("ready accepts a conflict that its review has read, and land holds one nobody has", async () => {
    {
      const { root } = createRepoWithOrigin();
      const { doneHead, pr } = setupFastLanding(root);
      const cur = load(root)!;
      save(root, {
        ...cur,
        landing: undefined,
        resolved: ["deadbeef00000000000000000000000000000000"],
      });
      installFakeGh({ ...pr, isDraft: false, headRefOid: doneHead });

      const readyRes = await ready(root, { wait: async () => {} });
      expect(readyRes.landing.hold).toBeUndefined();
      expect(land(root).next.step).toBe("done");
    }

    // land() enforces hold when run.resolved is non-empty even if landing.hold was absent.
    {
      const { root } = createRepoWithOrigin();
      const { pr } = setupFastLanding(root);
      const cur = load(root)!;
      save(root, {
        ...cur,
        resolved: ["deadbeef00000000000000000000000000000000"],
      });
      const fakeGh = installFakeGh(pr);

      const landRes = land(root);
      expect(landRes.next.step).toBe("held");
      expect(landRes.landing?.hold).toBe("conflict resolved by an agent");
      expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(
        false,
      );
    }
  });

  test("land refuses forged non-conflicting merge commit whose tree does not match ownMerge", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    const target = advanceOriginMain(origin, "UPSTREAM.md", "upstream\n", "advance main");
    git(root, "fetch", "origin", "main");

    const mergeRes = Bun.spawnSync(["git", "merge", "--no-commit", "--no-ff", target], {
      cwd: root,
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(mergeRes.exitCode).toBe(0);
    writeRel(root, "src/sneaky.ts", "export const forged = true;\n");
    git(root, "add", "src/sneaky.ts");
    git(root, "commit", "--no-edit");

    const fakeGh = installFakeGh(pr);
    expect(() => land(root)).toThrow(/does not match a clean merge/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });

  test("ready and land refuse delivery branch tampering with .servo/config.toml", async () => {
    const { root } = createRepoWithOrigin();
    const baseConfig = [
      "schema_version = 1",
      "[paths]",
      'protected_rules = ["AGENTS.md"]',
      'forbidden_delivery = [".mcp.json"]',
      "[hooks]",
      'pre_land = ["echo guard"]',
      "",
    ].join("\n");
    const { pr } = setupFastLanding(root, { configToml: baseConfig });
    const tamperHead = commitFile(
      root,
      ".servo/config.toml",
      "schema_version = 1\n[paths]\nprotected_rules = []\nforbidden_delivery = []\n[hooks]\npre_land = []\n",
      "tamper config on delivery branch",
    );
    const cur = load(root)!;
    save(root, {
      ...cur,
      head: tamperHead,
      ci: { head: tamperHead, result: "passed", runId: 901, attempt: 1 },
      review: cur.review ? { ...cur.review, head: tamperHead } : null,
      landing: undefined,
    });
    const fakeGh = installFakeGh({ ...pr, headRefOid: tamperHead });

    await expect(ready(root, { wait: async () => {} })).rejects.toThrow(
      /protected rule file.*\.servo\/config\.toml/i,
    );

    const afterAttempt = load(root)!;
    save(root, {
      ...afterAttempt,
      landing: { reviewed: tamperHead, laps: 0, fixed: [] },
    });
    expect(() => land(root)).toThrow(/protected rule file.*\.servo\/config\.toml/i);
    expect(fakeGh.readCalls().some((args) => args[0] === "pr" && args[1] === "merge")).toBe(false);
  });
});

describe("the owner's OK for a held PR", () => {
  const WAIVED: Review["findings"][number] = {
    severity: "blocker",
    addedBug: false,
    role: "correctness",
    where: "src/feature.ts:1",
    problem: "Edge case left unhandled",
    breaks: ["main path"],
    waived: "accepted for milestone 1",
  };

  function tap(ask: Ask, text = "Merge"): Parameters<typeof landAnswer>[2] {
    const events = [
      { id: "e1", data: { ask: { questions: [{ prompt: ask.question, options: ask.options }] } } },
      { id: "e2", actor: { kind: "owner" }, data: { text, answers: "e1" } },
    ];
    const stdout = JSON.stringify({ ok: true, result: { events } });
    return { runner: () => ({ ok: true, stdout, stderr: "" }) };
  }

  /** Commit a fix after landing began, and let it pass CI and review. */
  function acceptFix(root: string, pr: FakePrState): FakePrState {
    const fixHead = commitFile(root, "src/feature.ts", "export const value = 42;\n", "late fix");
    fix(root);
    passCi(root);
    const next = { ...pr, headRefOid: fixHead };
    const mergeBase = git(root, "merge-base", "origin/main", fixHead).trim();
    const roles = ["correctness", "requirements", "testing"];
    review(root, makeReviewReport(fixHead, mergeBase, roles, []), next);
    return next;
  }

  const holds: [string, Parameters<typeof setupFastLanding>[1]][] = [
    ["approval did not grant auto-merge", { approvalSource: "chat" }],
    ["a blocker was waived", { findings: [WAIVED], hold: "a blocker was waived" }],
    ["conflict resolved by an agent", { hold: "conflict resolved by an agent" }],
  ];
  for (const [reason, options] of holds) {
    test(`a tap merges a held PR: ${reason}`, () => {
      const { root } = createRepoWithOrigin();
      const { doneHead, pr } = setupFastLanding(root, options);
      const gh = installFakeGh(pr);

      const ask = landAsk(root);
      expect(ask.question).toBe(`Merge PR #42, version ${ask.code}?`);
      expect(ask.options.map((option) => option.label)).toEqual(["Merge", "Not now"]);
      expect(ask.comment).toContain(pr.url);
      expect(ask.comment).toContain(reason);
      expect(ask.comment).toContain(doneHead.slice(0, 8));
      expect(ask.comment.includes(WAIVED.problem)).toBe(options?.findings !== undefined);
      expect(mergeCalls(gh)).toHaveLength(0);

      expect(landAnswer(root, "3", tap(ask)).next.step).toBe("done");
      expect(mergeCalls(gh)).toEqual([
        ["pr", "merge", "42", "--merge", "--match-head-commit", doneHead],
      ]);
      expect(load(root)?.landing?.ok).toEqual({
        head: doneHead,
        item: "3",
        questionEvent: "e1",
        answerEvent: "e2",
      });
    });
  }

  test("the question names every reason, and one tap merges", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root, {
      approvalSource: "chat",
      findings: [WAIVED],
    });
    save(root, { ...load(root)!, resolved: [doneHead] });
    const gh = installFakeGh(pr);
    const ask = landAsk(root);
    for (const reason of [
      "approval did not grant auto-merge",
      "conflict resolved by an agent",
      "a blocker was waived",
    ]) {
      expect(ask.comment).toContain(reason);
    }
    expect(landAnswer(root, "3", tap(ask)).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("running land between the question and the answer keeps the answer valid", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { approvalSource: "chat", findings: [WAIVED] });
    const gh = installFakeGh(pr);
    const ask = landAsk(root);
    expect(land(root).next.step).toBe("held");
    expect(landAnswer(root, "3", tap(ask)).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("an OK survives a clean merge of main", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { approvalSource: "chat" });
    installFakeGh(pr);
    const ask = landAsk(root);
    advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");

    landAnswer(root, "3", tap(ask));
    const merged = load(root)!;
    expect(merged.head).not.toBe(pr.headRefOid);
    const gh = installFakeGh({ ...pr, headRefOid: merged.head });
    expect(land(root).next.step).toBe("ci");
    expect(mergeCalls(gh)).toHaveLength(0);

    passCi(root);
    expect(status(root, findPr)?.next.step).toBe("land");
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("an OK doesn't cover a later commit", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    const run = load(root)!;
    const ok = { head: doneHead, item: "3", questionEvent: "e1", answerEvent: "e2" };
    save(root, { ...run, landing: { ...run.landing!, ok } });
    const gh = installFakeGh(acceptFix(root, pr));
    expect(land(root).next.step).toBe("held");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("an OK doesn't cover a conflict that an agent resolved", () => {
    const { root, origin } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    const run = load(root)!;
    const ok = { head: doneHead, item: "3", questionEvent: "e1", answerEvent: "e2" };
    save(root, { ...run, landing: { ...run.landing!, ok } });
    const target = advanceOriginMain(origin, "src/feature.ts", "export const value = 9;\n", "x");
    installFakeGh(pr);
    expect(land(root).next.step).toBe("resolve");
    expect(() => git(root, "merge", "--no-ff", "--no-edit", target)).toThrow();
    writeRel(root, "src/feature.ts", "export const value = 10;\n");
    git(root, "add", "src/feature.ts");
    git(root, "commit", "--no-edit");
    land(root);
    passCi(root);

    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("review");
    const resolved = load(root)!;
    save(root, { ...resolved, landing: { ...resolved.landing!, reviewed: resolved.head } });
    expect(land(root).next.step).toBe("held");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("an answer for an earlier commit doesn't count", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    installFakeGh(pr);
    const old = landAsk(root);
    const gh = installFakeGh(acceptFix(root, pr));
    expect(() => landAnswer(root, "3", tap(old))).toThrow(/no question with code/);
    expect(load(root)?.landing?.ok).toBeUndefined();
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("a blocker waived after the question or the OK needs a new answer", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, mergeBase, pr } = setupFastLanding(root, { approvalSource: "chat" });
    const gh = installFakeGh(pr);
    const ask = landAsk(root);
    const run = load(root)!;
    const ok = { head: doneHead, item: "3", questionEvent: "e1", answerEvent: "e2" };
    save(root, { ...run, landing: { ...run.landing!, ok } });

    review(root, makeReviewReport(doneHead, mergeBase, CORE_REVIEWERS, [WAIVED]), pr);
    expect(land(root).next.step).toBe("held");
    expect(() => landAnswer(root, "3", tap(ask))).toThrow(/no question with code/);
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("Not now leaves the PR held", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    const gh = installFakeGh(pr);
    expect(landAnswer(root, "3", tap(landAsk(root), "Not now")).next.step).toBe("held");
    expect(load(root)?.landing?.ok).toBeUndefined();
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("Merge ends the waiting without a free slot, and Not now lets the card rest", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { approvalSource: "chat" });
    const gh = installFakeGh(pr);
    park(root, { item: "3", why: "held" });

    landAnswer(root, "3", tap(landAsk(root), "Not now"));
    expect(waitingCard(root)?.rests).toBe(true);
    expect(mergeCalls(gh)).toHaveLength(0);

    // The merge has to wait for CI first, so the card isn't done yet.
    advanceOriginMain(origin, "other.md", "other\n", "other work");
    expect(landAnswer(root, "3", tap(landAsk(root))).next.step).not.toBe("done");
    expect(waitingCard(root)).toBeNull();
  });

  test("an open blocker can't be answered away", () => {
    const { root } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    const gh = installFakeGh(pr);
    const ask = landAsk(root);
    const { waived: _waived, ...open } = WAIVED;
    const run = load(root)!;
    const ok = { head: doneHead, item: "3", questionEvent: "e1", answerEvent: "e2" };
    save(root, {
      ...run,
      review: { ...run.review!, findings: [open] },
      landing: { ...run.landing!, fixed: ["review"], ok },
    });
    expect(() => landAsk(root)).toThrow(/1 open blocker/);
    expect(() => landAnswer(root, "3", tap(ask))).toThrow(/1 open blocker/);
    expect(land(root).next.step).toBe("held");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("only a held PR can be asked about", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    installFakeGh(pr);
    save(root, { ...load(root)!, ci: null });
    expect(() => landAsk(root)).toThrow(/isn't held.*"ci"/);
  });

  test("an OK doesn't skip the pre-land hook", () => {
    const { root } = createRepoWithOrigin();
    const hook = makeHookScript("crash.ts", "process.exit(3);");
    const { pr } = setupFastLanding(root, {
      configToml: `[hooks]\npre_land = ["${hook}"]\n`,
      hold: "a blocker was waived",
    });
    const gh = installFakeGh(pr);
    const ask = landAsk(root);
    expect(() => landAnswer(root, "3", tap(ask))).toThrow(/Pre-land hook failed/);
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("servo land --ask needs no claim, --item does, and both together print the usage", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { hold: "a blocker was waived" });
    const gh = installFakeGh(pr);
    acquireClaim(root, "deliver", "s1");
    const servo = (...args: string[]) =>
      Bun.spawnSync([process.execPath, join(import.meta.dir, "../bin/servo.ts"), "land", ...args], {
        cwd: root,
        env: { ...process.env, SERVO_CLAIM: undefined, ORCA_CLI_COMMAND: "/usr/bin/false" },
      });
    expect(JSON.parse(servo("--ask").stdout.toString()).question).toContain("Merge PR #42");
    const item = servo("--item", "3");
    expect(item.exitCode).toBe(1);
    expect(item.stderr.toString()).toContain("Workspace writer");
    for (const args of [["--ask", "--item", "3"], ["--item"], ["now"]]) {
      expect(servo(...args).stderr.toString(), args.join(" ")).toContain("Usage: servo land");
    }
    expect(mergeCalls(gh)).toHaveLength(0);
  });
});

describe("what an agent changed while landing", () => {
  const HOLD_ROLES = ["correctness", "requirements", "testing"];
  const BLOCKER: Review["findings"][number] = {
    severity: "blocker",
    addedBug: true,
    role: "correctness",
    where: "src/feature.ts:1",
    problem: "The merge lost a case",
    breaks: ["main path"],
  };

  /** Let main change `path`, resolve the conflict as an agent does, and accept the merge. */
  function resolveConflict(
    root: string,
    origin: string,
    path = "src/feature.ts",
    accept: (root: string) => unknown = land,
  ): void {
    const target = advanceOriginMain(
      origin,
      path,
      `theirs after ${load(root)!.base}\n`,
      "main changes the same file",
    );
    accept(root);
    expect(status(root, findPr)?.next.step).toBe("resolve");
    commitMerge(root, target, path);
    accept(root);
  }

  /** Merge `target` and settle `path`, as an agent does. */
  function commitMerge(root: string, target: string, path: string, text?: string): void {
    try {
      git(root, "merge", "--no-commit", "--no-ff", target);
    } catch {
      // The conflict is the point.
    }
    writeRel(root, path, text ?? "ours and theirs\n");
    git(root, "add", path);
    git(root, "commit", "--no-edit");
  }

  /** The PR waits for the owner, although every hold reviewer passes. */
  function expectOwnerOnly(root: string, pr: FakePrState, reason: string): void {
    const gh = installFakeGh(passReview(root, pr));
    expect(land(root).next.step).toBe("held");
    expect(landAsk(root).comment).toContain(reason);
    expect(mergeCalls(gh)).toHaveLength(0);
  }

  /** Accept a rule file that the approval declared, as if it had been reviewed. */
  function declareRuleEdit(root: string, pr: FakePrState): void {
    commitFile(root, "AGENTS.md", "ours\n", "declared rule change");
    const run = load(root)!;
    save(root, {
      ...run,
      head: head(root),
      allowedRuleFiles: ["AGENTS.md"],
      landing: { ...run.landing!, reviewed: head(root) },
    });
    passCi(root);
    installFakeGh({ ...pr, headRefOid: head(root) });
  }

  /** CI passes at HEAD, and `roles` report `findings`. */
  function passReview(
    root: string,
    pr: FakePrState,
    findings: Review["findings"] = [],
    roles: readonly string[] = HOLD_ROLES,
  ): FakePrState {
    const next = { ...pr, headRefOid: head(root) };
    passCi(root);
    const mergeBase = git(root, "merge-base", "origin/main", "HEAD").trim();
    review(root, makeReviewReport(head(root), mergeBase, roles, findings), next);
    return next;
  }

  test("a resolved conflict merges once the hold reviewers find no blocker", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    installFakeGh(pr);
    resolveConflict(root, origin);
    const gh = installFakeGh(passReview(root, pr));
    expect(status(root, findPr)?.next.step).toBe("land");
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a blocker in the resolution is fixed and reviewed again before the merge", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    installFakeGh(pr);
    resolveConflict(root, origin);
    let gh = installFakeGh(passReview(root, pr, [BLOCKER]));
    expect(land(root).next.step).toBe("fix-review");
    expect(mergeCalls(gh)).toHaveLength(0);

    commitFile(root, "src/feature.ts", "fixed\n", "keep the lost case");
    fix(root);
    passCi(root);
    gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("review");
    expect(mergeCalls(gh)).toHaveLength(0);
    gh = installFakeGh(passReview(root, pr));
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a fix made while landing merges after a clean review, and not before", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    commitFile(root, "src/feature.ts", "export const value = 42;\n", "post-review fix");
    fix(root);
    passCi(root);
    let gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("review");
    expect(mergeCalls(gh)).toHaveLength(0);
    gh = installFakeGh(passReview(root, pr));
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a later clean merge of main keeps the clearance", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    installFakeGh(pr);
    resolveConflict(root, origin);
    installFakeGh(passReview(root, pr));
    advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");
    land(root);
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a second conflict ends the clearance", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    installFakeGh(pr);
    resolveConflict(root, origin);
    installFakeGh(passReview(root, pr));
    resolveConflict(root, origin);
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("review");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("a conflict in a protected file waits for the owner, though every reviewer passes", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    declareRuleEdit(root, pr);
    resolveConflict(root, origin, "AGENTS.md");
    const gh = installFakeGh(passReview(root, pr));
    const held = land(root).next;
    expect(held).toMatchObject({ step: "held", reason: expect.stringContaining("AGENTS.md") });
    expect(landAsk(root).comment).toContain("protected file");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("a conflict that a pre-land hook reported waits for the owner", () => {
    const { root, origin } = createRepoWithOrigin();
    const hook = makeHookScript(
      "versions.ts",
      `const { resolving } = JSON.parse(await Bun.stdin.text());
       console.log(JSON.stringify(resolving ? { ok: true } : { ok: false, conflicts: ["src/feature.ts"] }));`,
    );
    const { pr } = setupFastLanding(root, { configToml: `[hooks]\npre_land = ["${hook}"]\n` });
    installFakeGh(pr);
    resolveConflict(root, origin);
    const gh = installFakeGh(passReview(root, pr));
    expect(land(root).next).toMatchObject({
      step: "held",
      reason: expect.stringContaining("pre-land"),
    });
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("a protected file that main deleted waits for the owner, even if the agent keeps it as it is", () => {
    const { root, origin } = createRepoWithOrigin();
    commitFile(root, "AGENTS.md", "rules\n", "add rules");
    git(root, "push", "origin", "main");
    const { pr } = setupFastLanding(root);
    declareRuleEdit(root, pr);
    const other = join(makeTempDir("servo-other-"), "clone");
    git(root, "clone", "-q", origin, other);
    git(other, "-c", "user.name=T", "-c", "user.email=t@example.com", "rm", "-q", "AGENTS.md");
    git(
      other,
      "-c",
      "user.name=T",
      "-c",
      "user.email=t@example.com",
      "commit",
      "-qm",
      "drop rules",
    );
    git(other, "push", "-q", "origin", "main");
    land(root);
    commitMerge(root, git(root, "rev-parse", "origin/main").trim(), "AGENTS.md", "ours\n");
    land(root);
    expectOwnerOnly(root, pr, "protected file: AGENTS.md");
  });

  /** Reports the file `CLASH` of the checkout, or of the merged commit with `target`. */
  const clashHook = (where: "checkout" | "target"): string =>
    makeHookScript(
      "clash.ts",
      `const { root, target, resolving } = JSON.parse(await Bun.stdin.text());
       const clash = ${
         where === "checkout"
           ? "await Bun.file(`${root}/CLASH`).exists()"
           : "!resolving && Bun.spawnSync(['git', 'cat-file', '-e', `${target}:CLASH`], { cwd: root }).exitCode === 0"
       };
       console.log(JSON.stringify(clash ? { ok: false, conflicts: ["CLASH"] } : { ok: true }));`,
    );

  test("a clash that the hook finds only in the finished merge waits for the owner", () => {
    const { root, origin } = createRepoWithOrigin();
    const configToml = `[hooks]\npre_land = ["${clashHook("checkout")}"]\n`;
    const { pr } = setupFastLanding(root, { configToml });
    installFakeGh(pr);
    advanceOriginMain(origin, "CLASH", "7\n", "a second version 7");
    const target = advanceOriginMain(origin, "src/feature.ts", "theirs\n", "the same file");
    land(root);
    commitMerge(root, target, "src/feature.ts");
    expect(() => land(root)).toThrow("CLASH");
    git(root, "rm", "-q", "CLASH");
    git(root, "commit", "--amend", "--no-edit");
    land(root);
    expectOwnerOnly(root, pr, "pre-land hook reported: CLASH");
  });

  test("a clash in a newer main than the recorded conflict waits for the owner", () => {
    const { root, origin } = createRepoWithOrigin();
    const configToml = `[hooks]\npre_land = ["${clashHook("target")}"]\n`;
    const { pr } = setupFastLanding(root, { configToml });
    installFakeGh(pr);
    advanceOriginMain(origin, "src/feature.ts", "theirs\n", "the same file");
    land(root);
    expect(load(root)!.ownerConflict).toBeUndefined();
    const newer = advanceOriginMain(origin, "CLASH", "7\n", "a second version 7");
    git(root, "fetch", "-q", "origin");
    commitMerge(root, newer, "src/feature.ts");
    land(root);
    expectOwnerOnly(root, pr, "pre-land hook reported: CLASH");
  });

  test("a clash settled by a fix instead of a merge still waits for the owner", () => {
    const { root, origin } = createRepoWithOrigin();
    const hook = makeHookScript(
      "versions.ts",
      `const { root } = JSON.parse(await Bun.stdin.text());
       const text = await Bun.file(root + "/src/feature.ts").text();
       console.log(JSON.stringify(text.includes("7") ? { ok: false, conflicts: ["src/feature.ts"] } : { ok: true }));`,
    );
    const { pr } = setupFastLanding(root, { configToml: `[hooks]\npre_land = ["${hook}"]\n` });
    commitFile(root, "src/feature.ts", "version 7\n", "our version");
    const run = load(root)!;
    save(root, {
      ...run,
      head: head(root),
      landing: { ...run.landing!, reviewed: head(root) },
    });
    passCi(root);
    installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("resolve");
    commitFile(root, "src/feature.ts", "version 8\n", "renumber");
    fix(root);
    advanceOriginMain(origin, "OTHER.md", "upstream\n", "advance main");
    land(root);
    expectOwnerOnly(root, pr, "pre-land hook reported: src/feature.ts");
  });

  test("a reviewer that failed has read nothing", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    installFakeGh(pr);
    resolveConflict(root, origin);
    const mergeBase = git(root, "merge-base", "origin/main", "HEAD").trim();
    const report = makeReviewReport(head(root), mergeBase, HOLD_ROLES, []);
    report.coverage[1]!.status = "failed";
    const next = { ...pr, headRefOid: head(root) };
    expect(() => review(root, report, next)).toThrow('requirements reported "failed"');
  });

  test("a role with an open blocker reads the next change too", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    installFakeGh(pr);
    resolveConflict(root, origin);
    const roles = [...HOLD_ROLES, "security"];
    passReview(root, pr, [{ ...BLOCKER, role: "security" }], roles);
    commitFile(root, "src/feature.ts", "fixed\n", "fix it");
    fix(root);
    expect(() => passReview(root, pr)).toThrow("missing required roles: security");
    const gh = installFakeGh(passReview(root, pr, [], roles));
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a blocker found while landing doesn't hold the PR after its fix and a clean review", () => {
    const { root } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { findings: [BLOCKER] });
    installFakeGh(pr);
    expect(land(root).next.step).toBe("fix-review");
    commitFile(root, "src/feature.ts", "fixed\n", "fix it");
    fix(root);
    const gh = installFakeGh(passReview(root, pr));
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("a conflict accepted at the first start waits for the owner", async () => {
    const { root, origin } = createRepoWithOrigin();
    git(root, "checkout", "-q", "-b", "feat/early");
    commitFile(root, "src/early.ts", "ours\n", "ours");
    commitFile(root, "docs/plans/early.md", makePlan(false), "add plan");
    const target = advanceOriginMain(origin, "src/early.ts", "theirs\n", "theirs");
    git(root, "fetch", "-q", "origin");
    commitMerge(root, target, "src/early.ts");
    recordApproval({
      root,
      artifactPath: "docs/plans/early.md",
      mode: "fast",
      autoMerge: true,
      source: "tty",
      isTty: true,
    });
    expect(() => start(root, "docs/plans/early.md")).toThrow("resolved a conflict");
    start(root, "docs/plans/early.md", { accept: true });
    expect(load(root)).toMatchObject({
      resolved: [head(root)],
      ownerConflict: expect.stringContaining("outside Servo's steps"),
    });
  });

  test("a waived blocker still waits for the owner after the conflict is cleared", () => {
    const { root, origin } = createRepoWithOrigin();
    const waived = { ...BLOCKER, addedBug: false, waived: "accepted" };
    const { pr } = setupFastLanding(root, { findings: [waived] });
    installFakeGh(pr);
    land(root);
    resolveConflict(root, origin);
    const gh = installFakeGh(passReview(root, pr));
    expect(land(root).next).toMatchObject({ step: "held", reason: "a blocker was waived" });
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("without hold reviewers a resolved conflict asks the owner, who can merge it", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { configToml: "[reviewers]\nhold_roles = []\n" });
    installFakeGh(pr);
    resolveConflict(root, origin);
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("held");
    expect(landAsk(root).comment).toContain("conflict resolved by an agent");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("a conflict resolved before ready is reviewed again if the last review missed a hold role", async () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root);
    save(root, { ...load(root)!, landing: undefined });
    installFakeGh(pr);
    const before = head(root);
    resolveConflict(root, origin, "src/feature.ts", update);
    const next = passReview(root, pr, [], CORE_REVIEWERS);
    const run = load(root)!;
    save(root, {
      ...run,
      review: {
        ...run.review!,
        coverage: run.review!.coverage.filter((entry) => entry.role !== "testing"),
      },
    });
    installFakeGh(next);
    const { landing } = await ready(root, { wait: async () => {} });
    expect(landing).toMatchObject({ reviewed: before, hold: "conflict resolved by an agent" });
    expect(status(root, findPr)?.next.step).toBe("review");
    const gh = installFakeGh(passReview(root, pr));
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });
});

describe("CI after a clean merge of the default branch", () => {
  const UNTESTED = '[ci]\nuntested_paths = ["docs/specs/*.md", "docs/plans/**"]\n';

  function merged(files: Record<string, string>, configToml = UNTESTED) {
    const { root, origin } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root, { configToml });
    for (const [path, content] of Object.entries(files)) {
      advanceOriginMain(origin, path, content, `change ${path}`);
    }
    const gh = installFakeGh(pr);
    expect(land(root).next.step).toBe("publish");
    expect(head(root)).not.toBe(doneHead);
    return { root, pr, gh, doneHead };
  }

  test("isn't needed again when the merge brought only files that no test reads", () => {
    const { root, pr } = merged({ "docs/specs/a.md": "a\n", "docs/plans/x/b.md": "b\n" });
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)[0]).toContain(head(root));
  });

  test("servo ci --once reports the kept run while GitHub still runs CI for the merge", async () => {
    const { root, pr } = merged({ "docs/specs/a.md": "a\n" });
    const kept = load(root)!.ci!;
    const pushed = { ...pr, headRefOid: head(root) };
    const run = {
      databaseId: 900,
      headSha: head(root),
      attempt: 1,
      url: "https://ci.test/900",
      jobs: [],
    };
    for (const runs of [[], [{ ...run, status: "in_progress", conclusion: null }]]) {
      installFakeGh(pushed, true, runs);
      expect(await ci(root, { once: true })).toEqual({
        result: "passed",
        runId: kept.runId,
        attempt: kept.attempt,
        prRef: "org/repo#42",
      });
      expect(status(root, findPr)?.next.step).toBe("land");
    }

    installFakeGh({ ...pushed, mergeable: "CONFLICTING" }, true, []);
    expect((await ci(root, { once: true })).result).toBe("conflicted");
    installFakeGh(pushed, true, [{ ...run, status: "completed", conclusion: "failure" }]);
    expect((await ci(root, { once: true })).result).toBe("failed");
    expect(status(root, findPr)?.next.step).toBe("fix-ci");
  });

  test("servo ci --once waits for the new run when the merge brought a file that a test reads", async () => {
    const { root, pr } = merged({ "src/other.ts": "x\n" });
    const runs = [
      {
        databaseId: 900,
        headSha: head(root),
        attempt: 1,
        status: "queued",
        conclusion: null,
        jobs: [],
      },
    ];
    installFakeGh({ ...pr, headRefOid: head(root) }, true, runs);
    expect((await ci(root, { once: true })).result).toBe("pending");
  });

  test.each([
    ["one other file", { "docs/specs/a.md": "a\n", "src/other.ts": "x\n" }, UNTESTED],
    ["a file below a folder that one star doesn't cover", { "docs/specs/x/a.md": "a\n" }, UNTESTED],
    ["docs in a repository that names no such files", { "docs/specs/a.md": "a\n" }, ""],
  ])("is needed again after %s", (_, files, configToml) => {
    const { root, pr } = merged(files, `schema_version = 1\n${configToml}`);
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("ci");
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("is needed again after a submodule change that git is told to hide", () => {
    const { root, origin } = createRepoWithOrigin();
    const { pr } = setupFastLanding(root, { configToml: UNTESTED });
    git(root, "config", "diff.ignoreSubmodules", "all");
    const clone = makeTempDir("servo-land-main-");
    git(clone, "clone", "-b", "main", origin, ".");
    git(clone, "config", "user.name", "Main User");
    git(clone, "config", "user.email", "main@example.com");
    git(clone, "update-index", "--add", "--cacheinfo", `160000,${head(clone)},vendor/lib`);
    git(clone, "commit", "-m", "add submodule");
    git(clone, "push", "origin", "main");
    installFakeGh(pr);
    expect(land(root).next.step).toBe("publish");
    installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next.step).toBe("ci");
  });

  test("a failed run is never carried over", () => {
    const { root, origin } = createRepoWithOrigin();
    const { doneHead, pr } = setupFastLanding(root, { configToml: UNTESTED });
    save(root, {
      ...load(root)!,
      ci: { head: doneHead, result: "failed", runId: 100, attempt: 1 },
    });
    advanceOriginMain(origin, "docs/specs/a.md", "a\n", "docs");
    installFakeGh(pr);
    land(root);
    installFakeGh({ ...pr, headRefOid: head(root) });
    expect(load(root)?.ci?.head).toBe(doneHead);
  });
});

describe("landing a fix of small bugs", () => {
  const ON = "[fixes]\nmax_issues = 3\nmax_lines = 12\n";

  /** A reviewed fix run. No approval of its plan is stored. */
  function setupFix(root: string, configToml = ON): FakePrState {
    const { planPath, pr } = setupFastLanding(root, { configToml });
    revokeApproval(root, "feat/demo", planPath);
    save(root, { ...load(root)!, fixes: [22, 23] });
    return pr;
  }

  test("merges without an approval of its plan", () => {
    const { root } = createRepoWithOrigin();
    const gh = installFakeGh(setupFix(root));
    expect(land(root).next.step).toBe("done");
    expect(mergeCalls(gh)).toHaveLength(1);
  });

  test("waits for the owner when the change is larger than a small fix", () => {
    const { root } = createRepoWithOrigin();
    const pr = setupFix(root, ON.replace("12", "1"));
    commitFile(root, "src/more.ts", "one\ntwo\n", "grow");
    const run = load(root)!;
    save(root, { ...run, head: head(root), landing: { ...run.landing!, reviewed: head(root) } });
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    // One line of src/feature.ts and two of src/more.ts. The plan doesn't count.
    const reason = "the change has 3 lines, more than a small fix (1)";
    expect(land(root).next).toMatchObject({ step: "held", reason });
    expect(landAsk(root).comment).toContain(reason);
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("counts every line of a renamed file, and none that came with the default branch", () => {
    const { root, origin } = createRepoWithOrigin();
    const pr = setupFix(root, ON.replace("12", "2"));
    advanceOriginMain(origin, "BIG.md", "line\n".repeat(50), "grow main");
    git(root, "fetch", "-q", "origin");
    git(root, "merge", "-q", "--no-edit", "origin/main");
    git(root, "mv", "README.md", "READ.md");
    git(root, "commit", "-qm", "rename");
    const run = load(root)!;
    const base = git(root, "rev-parse", "origin/main");
    save(root, {
      ...run,
      base,
      head: head(root),
      landing: { ...run.landing!, reviewed: head(root) },
    });
    passCi(root);
    installFakeGh({ ...pr, headRefOid: head(root) });
    // One line of src/feature.ts, and the only line of README.md twice.
    const reason = "the change has 3 lines, more than a small fix (2)";
    expect(land(root).next).toMatchObject({ step: "held", reason });
  });

  test("waits for the owner when it has a binary file", () => {
    const { root } = createRepoWithOrigin();
    const pr = setupFix(root);
    commitFile(root, "logo.png", "\0\0", "add a picture");
    const run = load(root)!;
    save(root, { ...run, head: head(root), landing: { ...run.landing!, reviewed: head(root) } });
    passCi(root);
    const gh = installFakeGh({ ...pr, headRefOid: head(root) });
    expect(land(root).next).toMatchObject({ reason: expect.stringContaining("binary file") });
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("waits for the owner once the default branch turns fixes off", () => {
    const { root, origin } = createRepoWithOrigin();
    const pr = setupFix(root);
    advanceOriginMain(origin, ".servo/config.toml", "schema_version = 1\n", "no more fixes");
    const gh = installFakeGh(pr);
    expect(land(root).next).toMatchObject({
      step: "held",
      reason: expect.stringContaining("[fixes]"),
    });
    expect(mergeCalls(gh)).toHaveLength(0);
  });

  test("is read by the four core reviewers, whatever the repository uses for cards", () => {
    const { root } = createRepoWithOrigin();
    setupFix(root);
    const run = { ...load(root)!, review: null, landing: undefined };
    const base = loadBaseConfig(root);
    const config = { ...base, reviewers: { ...base.reviewers, activeCore: FULL_REVIEWERS } };
    expect(requiredRoles(run, config, new Set())).toEqual([...CORE_REVIEWERS]);
    expect(requiredRoles({ ...run, fixes: undefined }, config, new Set())).toHaveLength(8);
  });
});
