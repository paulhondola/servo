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
import { ci, ready, type PullRequest } from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { CORE_REVIEWERS } from "../src/core/config.ts";
import { prepare } from "../src/core/prepare.ts";
import { review } from "../src/core/review.ts";
import {
  fix,
  load,
  round,
  save,
  start,
  status,
  task,
  type Finding,
  type Landing,
} from "../src/core/run.ts";

interface FakeGhResponse {
  status?: number;
  stdout?: string;
  stderr?: string;
}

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

function createRepoWithOrigin(): string {
  const origin = makeTempDir("servo-ci-once-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-ci-once-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  git(root, "push", "-u", "origin", "main");
  return root;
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

function startFastRun(root: string, configToml = ""): { doneHead: string } {
  if (configToml.length > 0) {
    commitFile(root, ".servo/config.toml", configToml, "add config");
    git(root, "push", "origin", "main");
  }
  const planPath = "docs/plans/demo.md";
  git(root, "checkout", "-b", "feat/demo");
  commitFile(root, planPath, makePlan(false), "add plan");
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
  return { doneHead };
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

function installFakeGh(
  responses: Record<string, FakeGhResponse[]>,
  fallback?: FakeGhResponse,
): { calls: () => string[][] } {
  const binDir = makeTempDir("servo-ci-once-gh-");
  const statePath = join(binDir, "state.json");
  const logPath = join(binDir, "calls.jsonl");
  writeFileSync(statePath, JSON.stringify({ responses, fallback, indexes: {} }), "utf8");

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
  process.env.SERVO_STATE_HOME = makeTempDir("servo-ci-once-state-");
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

describe("ci({ once: true })", () => {
  test("ci({ once: true }) returns pending immediately with prRef, runUrl, and zero wait calls", async () => {
    const root = createRepoWithOrigin();
    const { doneHead } = startFastRun(root);
    const runUrl = "https://github.com/acme/demo/actions/runs/501";

    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: doneHead })]) }],
      "run list": [
        {
          stdout: JSON.stringify([
            {
              databaseId: 501,
              headSha: doneHead,
              status: "in_progress",
              conclusion: null,
              attempt: 1,
              url: runUrl,
            },
          ]),
        },
      ],
      "run view": [
        {
          stdout: JSON.stringify({
            jobs: [{ name: "build", status: "in_progress", conclusion: null }],
          }),
        },
      ],
    });

    let waitCalls = 0;
    const outcome = await ci(root, {
      once: true,
      wait: async () => {
        waitCalls += 1;
      },
    });

    expect(waitCalls).toBe(0);
    expect(outcome).toEqual({
      result: "pending",
      runId: 501,
      attempt: 1,
      prRef: "acme/demo#12",
      runUrl,
    });
  });

  test("ci({ once: true }) says when quick jobs could still start an early review", async () => {
    const root = createRepoWithOrigin();
    const { doneHead } = startFastRun(root, '[ci]\nslow_jobs = ["e2e"]\n');
    const job = (name: string, done: boolean) => ({
      name,
      status: done ? "completed" : "in_progress",
      conclusion: done ? "success" : null,
    });
    const check = async (jobs: unknown[]) => {
      installFakeGh({
        "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: doneHead })]) }],
        "pr view": [{ stdout: JSON.stringify(makePr({ headRefOid: doneHead })) }],
        "run list": [
          {
            stdout: JSON.stringify([
              {
                databaseId: 502,
                headSha: doneHead,
                status: "in_progress",
                conclusion: null,
                attempt: 1,
              },
            ]),
          },
        ],
        "run view": [{ stdout: JSON.stringify({ jobs }) }],
      });
      return ci(root, { once: true });
    };

    expect(await check([job("unit", false), job("e2e", false)])).toMatchObject({
      result: "pending",
      earlyReview: true,
    });
    expect(await check([])).toMatchObject({ result: "pending", earlyReview: true });
    const skipped = { name: "docs", status: "completed", conclusion: "skipped" };
    expect((await check([job("unit", true), skipped, job("e2e", false)])).result).toBe("review");

    // Once this commit is reviewed, only the whole CI result is left to wait for.
    save(root, {
      ...load(root)!,
      review: { head: doneHead, mergeBase: doneHead, coverage: [], findings: [] },
    });
    const reviewed = await check([job("unit", false), job("e2e", false)]);
    expect(reviewed.result).toBe("pending");
    expect(reviewed.earlyReview).toBeUndefined();
  });

  for (const [name, config] of [
    ["quick jobs", '[ci]\nslow_jobs = ["e2e"]\n'],
    ["a fast workflow", '[ci]\nfast_workflow = "fast.yml"\n'],
  ] as const) {
    test(`while landing, only an unread change that holds the PR is a review (${name})`, async () => {
      const root = createRepoWithOrigin();
      const { doneHead } = startFastRun(root, config);
      const earlier = load(root)!.start;
      const job = (job: string, done: boolean) => ({
        name: job,
        status: done ? "completed" : "in_progress",
        conclusion: done ? "success" : null,
      });
      const workflow = (databaseId: number, done: boolean) => ({
        databaseId,
        headSha: doneHead,
        status: done ? "completed" : "in_progress",
        conclusion: done ? "success" : null,
        attempt: 1,
      });
      const check = (landing: Partial<Landing>) => {
        installFakeGh({
          "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: doneHead })]) }],
          "pr view": [{ stdout: JSON.stringify(makePr({ headRefOid: doneHead })) }],
          "run list": [
            { stdout: JSON.stringify([workflow(601, false)]) },
            { stdout: JSON.stringify([workflow(600, name === "a fast workflow")]) },
          ],
          "run view": [
            { stdout: JSON.stringify({ jobs: [job("unit", true), job("e2e", false)] }) },
          ],
        });
        save(root, {
          ...load(root)!,
          review: { head: earlier, mergeBase: earlier, coverage: [], findings: [] },
          landing: { reviewed: doneHead, laps: 1, fixed: [], ...landing },
        });
        return ci(root, { once: true });
      };

      const merged = await check({});
      expect(merged.result).toBe("pending");
      expect(merged.earlyReview).toBeUndefined();
      const hold = "conflict resolved by an agent";
      expect(await check({ hold, reviewed: earlier })).toMatchObject({
        result: "review",
        since: earlier,
      });
      expect((await check({ hold })).result).toBe("pending");
    });
  }

  for (const [name, config, options] of [
    ["servo ci --once", '[ci]\nslow_jobs = ["e2e"]\n', { once: true }],
    ["servo ci", '[ci]\nslow_jobs = ["e2e"]\n', { wait: async () => {} }],
    ["a fast workflow", '[ci]\nfast_workflow = "fast.yml"\n', { once: true }],
  ] as const) {
    test(`after a rerun, ${name} lets the review start once the quick jobs have passed`, async () => {
      const root = createRepoWithOrigin();
      const { doneHead } = startFastRun(root, config);
      const pr = makePr({ headRefOid: doneHead });
      const fast = name === "a fast workflow";
      const check = async (attempt: number, done: boolean, quick: "success" | null) => {
        const entry = (databaseId: number, conclusion: string | null, tries: number) => ({
          stdout: JSON.stringify([
            {
              databaseId,
              headSha: doneHead,
              status: conclusion ? "completed" : "in_progress",
              conclusion,
              attempt: tries,
            },
          ]),
        });
        installFakeGh({
          "pr list": [{ stdout: JSON.stringify([pr]) }],
          "pr view": [{ stdout: JSON.stringify(pr) }],
          "run list": [
            entry(700, done ? "failure" : null, attempt),
            ...(fast ? [entry(701, quick, 1)] : []),
            ...(fast ? [] : [entry(700, done ? "failure" : null, attempt)]),
          ],
          "run view": [
            {
              stdout: JSON.stringify({
                jobs: [
                  { name: "unit", status: quick ? "completed" : "queued", conclusion: quick },
                  { name: "e2e", status: "in_progress", conclusion: null },
                ],
              }),
            },
          ],
        });
        return (await ci(root, quick ? options : { once: true })).result;
      };
      const prepareReview = () => prepare(root, { step: "review", findPr: () => pr });
      const step = () => status(root, () => pr)?.next.step;

      expect(await check(1, true, "success")).toBe("failed");
      expect(prepareReview).toThrow(/at step "fix-ci"/);

      // GitHub may still list the failed attempt as running: that isn't a rerun.
      expect(await check(1, false, "success")).toBe("review");
      expect(prepareReview).toThrow(/at step "fix-ci"/);

      expect(await check(2, false, null)).toBe("pending");
      expect(prepareReview).toThrow(/at step "fix-ci"/);

      expect(await check(2, false, "success")).toBe("review");
      expect(step()).toBe("ci");
      expect(prepareReview().step).toBe("review");
      review(
        root,
        {
          head: doneHead,
          mergeBase: git(root, "merge-base", "origin/main", doneHead).trim(),
          coverage: CORE_REVIEWERS.map((role) => ({
            role,
            head: doneHead,
            status: "reviewed",
            evidence: "Read the whole change",
          })),
          findings: [],
        },
        pr,
      );
      expect(load(root)?.review?.head).toBe(doneHead);
      expect(step()).toBe("ci");

      // The result of the rerun still counts.
      expect(await check(2, true, "success")).toBe("failed");
      expect(step()).toBe("fix-ci");
    });
  }

  for (const [name, config, options] of [
    ["servo ci --once", "", { once: true }],
    ["servo ci", "", { wait: async () => {} }],
    ["a fast workflow", '[ci]\nfast_workflow = "fast.yml"\n', { once: true }],
  ] as const) {
    describe(`a job failed while others still run (${name})`, () => {
      const fast = name === "a fast workflow";
      const failing = (attempt = 1) => {
        const root = createRepoWithOrigin();
        const { doneHead } = startFastRun(root, config);
        const pr = makePr({ headRefOid: doneHead });
        const workflow = (databaseId: number, conclusion: string | null) => ({
          stdout: JSON.stringify([
            {
              databaseId,
              headSha: doneHead,
              status: conclusion ? "completed" : "in_progress",
              conclusion,
              attempt,
            },
          ]),
        });
        const jobs = [
          { name: "unit", status: "completed", conclusion: "failure" },
          { name: "macos", status: "in_progress", conclusion: null },
        ];
        const check = async () => {
          installFakeGh({
            "pr list": [{ stdout: JSON.stringify([pr]) }],
            "pr view": [{ stdout: JSON.stringify(pr) }],
            "run list": [workflow(800, null), ...(fast ? [workflow(801, "failure")] : [])],
            "run view": [{ stdout: JSON.stringify({ jobs }) }],
          });
          return (await ci(root, options)).result;
        };
        return { root, doneHead, pr, check, step: () => status(root, () => pr)?.next };
      };
      const blocker: Finding = {
        severity: "blocker",
        role: "testing",
        where: "src/feature.ts:1",
        problem: "Broken assertion",
        breaks: ["main path"],
      };
      const reviewed = (head: string) => ({
        head,
        mergeBase: head,
        coverage: [],
        findings: [blocker],
      });
      const runId = fast ? 801 : 800;

      test("the fix can start once the review is recorded, and not before", async () => {
        const { root, doneHead, pr, check, step } = failing(2);
        expect(await check()).toBe("failing");
        expect(step()).toEqual({ step: "ci" });
        expect(() => prepare(root, { step: "fix-ci", findPr: () => pr })).toThrow(/at step "ci"/);

        save(root, { ...load(root)!, review: reviewed(doneHead) });
        expect(await check()).toBe("failing");
        expect(step()).toEqual({ step: "fix-ci", runId, attempt: 2, blockers: [blocker] });
        expect(prepare(root, { step: "fix-ci", findPr: () => pr }).step).toBe("fix-ci");

        // The pushed fix starts over with its own CI run, and has used one round.
        round(root, "ci");
        const fixed = commitFile(root, "src/feature.ts", "export const value = 2;\n", "fix");
        fix(root);
        expect(load(root)!.rounds.ci.heads).toEqual([doneHead]);
        expect(status(root, () => ({ ...pr, headRefOid: fixed }))?.next).toEqual({ step: "ci" });
      });

      test("it takes back no recorded pass", async () => {
        const { root, doneHead, check } = failing();
        const passed = { head: doneHead, result: "passed", runId: 799, attempt: 1 } as const;
        save(root, { ...load(root)!, review: reviewed(doneHead), ci: passed });
        await check();
        expect(load(root)!.ci).toEqual(passed);
      });

      test("while landing, the fix counts as the one for CI", async () => {
        const { root, doneHead, check, step } = failing();
        const landing = { reviewed: doneHead, laps: 1, fixed: [] };
        save(root, { ...load(root)!, landing });
        await check();
        expect(step()).toEqual({ step: "fix-ci", runId, attempt: 1 });
        commitFile(root, "src/feature.ts", "export const value = 2;\n", "fix");
        expect(fix(root).landing?.fixed).toEqual(["ci"]);
      });
    });
  }

  for (const [name, config] of [
    ["one workflow", ""],
    ["a fast workflow", '[ci]\nfast_workflow = "fast.yml"\n'],
  ] as const) {
    describe(`a reviewed commit whose CI still runs (${name})`, () => {
      const blocker: Finding = {
        severity: "blocker",
        role: "testing",
        where: "src/feature.ts:1",
        problem: "Broken assertion",
        breaks: ["main path"],
        addedBug: true,
      };
      const pending = () => {
        const root = createRepoWithOrigin();
        const { doneHead } = startFastRun(root, config);
        const pr = makePr({ headRefOid: doneHead });
        const workflow = (databaseId: number, conclusion: string | null) => ({
          stdout: JSON.stringify([
            {
              databaseId,
              headSha: doneHead,
              status: conclusion ? "completed" : "in_progress",
              conclusion,
              attempt: 1,
            },
          ]),
        });
        const fakeGh = (unit: "success" | "failure") =>
          installFakeGh({
            "pr list": [{ stdout: JSON.stringify([pr]) }],
            "pr view": [{ stdout: JSON.stringify(pr) }],
            "run list": [workflow(900, null), ...(config ? [workflow(901, unit)] : [])],
            "run view": [
              {
                stdout: JSON.stringify({
                  jobs: [
                    { name: "unit", status: "completed", conclusion: unit },
                    { name: "macos", status: "in_progress", conclusion: null },
                  ],
                }),
              },
            ],
          });
        const check = (unit: "success" | "failure" = "success") => {
          fakeGh(unit);
          return ci(root, { once: true });
        };
        const report = (findings: Finding[], status = "reviewed") =>
          review(
            root,
            {
              head: doneHead,
              mergeBase: git(root, "merge-base", "origin/main", doneHead).trim(),
              coverage: CORE_REVIEWERS.map((role) => ({
                role,
                head: doneHead,
                status,
                evidence: "Read the whole change",
              })),
              findings,
            },
            pr,
          );
        const step = () => status(root, () => pr)?.next;
        const prepareFix = () => prepare(root, { step: "fix-review", findPr: () => pr }).step;
        return { root, doneHead, pr, fakeGh, check, report, step, prepareFix };
      };

      test("an open blocker is fixed without waiting, and nothing gets ready before CI", async () => {
        const { root, doneHead, pr, check, report, step, prepareFix } = pending();
        report([blocker]);
        const { review: saved } = load(root)!;
        expect(await check()).toMatchObject({ result: "pending", blockers: saved!.findings });
        expect(step()).toEqual({ step: "fix-review", blockers: saved!.findings });
        expect(prepareFix()).toBe("fix-review");
        await expect(ready(root)).rejects.toThrow("CI must pass for the current commit");

        // The fix uses a review round, and its own commit waits for its own CI and review.
        round(root, "review");
        const fixed = commitFile(root, "src/feature.ts", "export const value = 2;\n", "fix");
        fix(root);
        expect(load(root)!.rounds.review.heads).toEqual([doneHead]);
        const next = () => status(root, () => ({ ...pr, headRefOid: fixed }))?.next;
        expect(next()).toEqual({ step: "ci" });
        save(root, {
          ...load(root)!,
          ci: { head: fixed, result: "passed", runId: 902, attempt: 1 },
        });
        expect(next()).toEqual({ step: "review", since: doneHead });
      });

      test("without an open blocker it waits for CI", async () => {
        const { check, report, step, prepareFix } = pending();
        report([{ ...blocker, waived: "The owner accepts it" }]);
        const outcome = await check();
        expect(outcome.result).toBe("pending");
        expect(outcome.blockers).toBeUndefined();
        expect(step()).toEqual({ step: "ci" });
        expect(prepareFix).toThrow(/at step "ci"/);
      });

      test("an incomplete review starts no fix", async () => {
        const { check, report, step, prepareFix } = pending();
        expect(() => report([blocker], "failed")).toThrow("Review is incomplete");
        expect((await check()).blockers).toBeUndefined();
        expect(step()).toEqual({ step: "ci" });
        expect(prepareFix).toThrow(/at step "ci"/);
      });

      test("a job that failed before the review was recorded is fixed in the same push", async () => {
        const { root, check, report, step, prepareFix } = pending();
        expect((await check("failure")).result).toBe("failing");
        report([blocker]);
        expect((await check("failure")).result).toBe("failing");
        expect(step()).toMatchObject({ step: "fix-ci", blockers: load(root)!.review!.findings });
        expect(prepareFix).toThrow(/at step "fix-ci"/);
      });

      test("while landing, a blocker of the hold reviewers is fixed without waiting, but only once", async () => {
        const { root, doneHead, check, report, step } = pending();
        report([blocker]);
        const land = (landing: Partial<Landing>) =>
          save(root, {
            ...load(root)!,
            landing: { reviewed: doneHead, laps: 1, fixed: [], hold: "conflict", ...landing },
          });
        land({});
        expect(step()?.step).toBe("fix-review");
        expect((await check()).blockers).toHaveLength(1);
        for (const waits of [{ fixed: ["review" as const] }, { hold: undefined }]) {
          land(waits);
          expect(step()).toEqual({ step: "ci" });
          expect((await check()).blockers).toBeUndefined();
        }

        land({});
        commitFile(root, "src/feature.ts", "export const value = 2;\n", "fix");
        expect(fix(root).landing?.fixed).toEqual(["review"]);
      });

      if (!config) {
        test("servo ci stops waiting when a blocker is open, and --wait doesn't", async () => {
          const { root, fakeGh, report } = pending();
          report([blocker]);
          fakeGh("success");
          const wait = async () => {
            throw new Error("waited");
          };
          expect(await ci(root, { wait })).toMatchObject({
            result: "pending",
            blockers: [{ problem: blocker.problem }],
          });
          await expect(ci(root, { wait, whole: true })).rejects.toThrow("waited");
        });
      }
    });
  }

  test("servo ci --wait waits for the whole run when a job has failed, because only a finished run can be rerun", async () => {
    const root = createRepoWithOrigin();
    const { doneHead } = startFastRun(root);
    const entry = (conclusion: string | null) => ({
      stdout: JSON.stringify([
        {
          databaseId: 810,
          headSha: doneHead,
          status: conclusion ? "completed" : "in_progress",
          conclusion,
          attempt: 1,
        },
      ]),
    });
    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: doneHead })]) }],
      "run list": [entry(null), entry(null), entry("failure")],
      "run view": [
        {
          stdout: JSON.stringify({
            jobs: [
              { name: "unit", status: "completed", conclusion: "failure" },
              { name: "macos", status: "in_progress", conclusion: null },
            ],
          }),
        },
      ],
    });
    let waits = 0;
    const outcome = await ci(root, { whole: true, wait: async () => void waits++ });
    expect(outcome).toEqual({ result: "failed", runId: 810, attempt: 1 });
    expect(waits).toBe(2);
  });

  test("ci({ once: true }) records passed or failed when primary workflow completed", async () => {
    const passRoot = createRepoWithOrigin();
    const passHead = startFastRun(passRoot).doneHead;
    const passUrl = "https://github.com/acme/demo/actions/runs/601";

    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: passHead })]) }],
      "run list": [
        {
          stdout: JSON.stringify([
            {
              databaseId: 601,
              headSha: passHead,
              status: "completed",
              conclusion: "success",
              attempt: 2,
              url: passUrl,
            },
          ]),
        },
      ],
    });

    const passOutcome = await ci(passRoot, { once: true });
    expect(passOutcome).toEqual({
      result: "passed",
      runId: 601,
      attempt: 2,
      prRef: "acme/demo#12",
      runUrl: passUrl,
    });
    expect(load(passRoot)?.ci).toEqual({
      head: passHead,
      result: "passed",
      runId: 601,
      attempt: 2,
    });

    const failRoot = createRepoWithOrigin();
    const failHead = startFastRun(failRoot).doneHead;
    const failUrl = "https://github.com/acme/demo/actions/runs/602";

    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: failHead })]) }],
      "run list": [
        {
          stdout: JSON.stringify([
            {
              databaseId: 602,
              headSha: failHead,
              status: "completed",
              conclusion: "failure",
              attempt: 1,
              url: failUrl,
            },
          ]),
        },
      ],
    });

    const failOutcome = await ci(failRoot, { once: true });
    expect(failOutcome).toEqual({
      result: "failed",
      runId: 602,
      attempt: 1,
      prRef: "acme/demo#12",
      runUrl: failUrl,
    });
    expect(load(failRoot)?.ci).toEqual({
      head: failHead,
      result: "failed",
      runId: 602,
      attempt: 1,
    });
  });

  test("ci({ once: true }) checks fast_workflow: returns review when fast_workflow passed, failing when fast_workflow failed, and includes fastRunUrl when fast_workflow is still in progress", async () => {
    const configToml = `[ci]\nworkflow = "ci.yml"\nfast_workflow = "fast.yml"\n`;
    const primaryUrl = "https://github.com/acme/demo/actions/runs/700";
    const fastUrl = "https://github.com/acme/demo/actions/runs/701";

    // Case 1: fast_workflow passed -> review
    const reviewRoot = createRepoWithOrigin();
    const reviewHead = startFastRun(reviewRoot, configToml).doneHead;
    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: reviewHead })]) }],
      "run list": [
        {
          stdout: JSON.stringify([
            {
              databaseId: 700,
              headSha: reviewHead,
              status: "in_progress",
              conclusion: null,
              attempt: 1,
              url: primaryUrl,
            },
          ]),
        },
        {
          stdout: JSON.stringify([
            {
              databaseId: 701,
              headSha: reviewHead,
              status: "completed",
              conclusion: "success",
              attempt: 1,
              url: fastUrl,
            },
          ]),
        },
      ],
    });

    const reviewOutcome = await ci(reviewRoot, { once: true });
    expect(reviewOutcome).toEqual({
      result: "review",
      runId: 700,
      attempt: 1,
      prRef: "acme/demo#12",
      runUrl: primaryUrl,
      fastRunUrl: fastUrl,
      fastStatus: "completed",
    });

    // Case 2: fast_workflow failed -> failing
    const failingRoot = createRepoWithOrigin();
    const failingHead = startFastRun(failingRoot, configToml).doneHead;
    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: failingHead })]) }],
      "run list": [
        {
          stdout: JSON.stringify([
            {
              databaseId: 710,
              headSha: failingHead,
              status: "in_progress",
              conclusion: null,
              attempt: 1,
              url: primaryUrl,
            },
          ]),
        },
        {
          stdout: JSON.stringify([
            {
              databaseId: 711,
              headSha: failingHead,
              status: "completed",
              conclusion: "failure",
              attempt: 2,
              url: fastUrl,
            },
          ]),
        },
      ],
    });

    const failingOutcome = await ci(failingRoot, { once: true });
    expect(failingOutcome).toEqual({
      result: "failing",
      runId: 711,
      attempt: 2,
      job: "fast.yml",
      prRef: "acme/demo#12",
      runUrl: primaryUrl,
      fastRunUrl: fastUrl,
      fastStatus: "completed",
    });

    // Case 3: fast_workflow still in progress -> pending with fastRunUrl and fastStatus
    const pendingRoot = createRepoWithOrigin();
    const pendingHead = startFastRun(pendingRoot, configToml).doneHead;
    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: pendingHead })]) }],
      "run list": [
        {
          stdout: JSON.stringify([
            {
              databaseId: 720,
              headSha: pendingHead,
              status: "in_progress",
              conclusion: null,
              attempt: 1,
              url: primaryUrl,
            },
          ]),
        },
        {
          stdout: JSON.stringify([
            {
              databaseId: 721,
              headSha: pendingHead,
              status: "in_progress",
              conclusion: null,
              attempt: 1,
              url: fastUrl,
            },
          ]),
        },
      ],
      "run view": [{ stdout: JSON.stringify({ jobs: [] }) }],
    });

    const pendingOutcome = await ci(pendingRoot, { once: true });
    expect(pendingOutcome).toEqual({
      result: "pending",
      runId: 720,
      attempt: 1,
      prRef: "acme/demo#12",
      runUrl: primaryUrl,
      fastRunUrl: fastUrl,
      fastStatus: "in_progress",
    });
  });

  test("ci({ once: true }) returns conflicted when PR mergeable is CONFLICTING and missing when no workflow run exists", async () => {
    const conflictRoot = createRepoWithOrigin();
    const conflictHead = startFastRun(conflictRoot).doneHead;
    installFakeGh({
      "pr list": [
        {
          stdout: JSON.stringify([makePr({ headRefOid: conflictHead, mergeable: "CONFLICTING" })]),
        },
      ],
    });

    const conflictOutcome = await ci(conflictRoot, { once: true });
    expect(conflictOutcome).toEqual({
      result: "conflicted",
      runId: 0,
      attempt: 0,
      prRef: "acme/demo#12",
    });

    const missingRoot = createRepoWithOrigin();
    const missingHead = startFastRun(missingRoot).doneHead;
    installFakeGh({
      "pr list": [{ stdout: JSON.stringify([makePr({ headRefOid: missingHead })]) }],
      "run list": [{ stdout: "[]" }],
    });

    const missingOutcome = await ci(missingRoot, { once: true });
    expect(missingOutcome).toEqual({
      result: "missing",
      runId: 0,
      attempt: 0,
      prRef: "acme/demo#12",
    });
  });

  test("ci rejects once: true combined with whole: true", async () => {
    const root = createRepoWithOrigin();
    startFastRun(root);

    await expect(ci(root, { once: true, whole: true })).rejects.toThrow(
      "Cannot combine --once and --wait.",
    );
  });
});
