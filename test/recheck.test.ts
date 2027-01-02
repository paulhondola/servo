import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { mergedPrs } from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { prepare } from "../src/core/prepare.ts";
import {
  load,
  recordDispatch,
  registerPhasePlan,
  round,
  save,
  start,
  status,
  task,
} from "../src/core/run.ts";
import { commitFile, createRepo, freshState, makeTempDir, resetState } from "./delivery-fixture.ts";

const SPEC = "docs/specs/sample.md";
const PLAN = "docs/plans/sample.md";
const HOUR = 3_600_000;

// Each test runs dozens of git commands.
setDefaultTimeout(20_000);

let bin: string;

beforeEach(() => {
  freshState();
  bin = makeTempDir("servo-gh-");
  process.env.PATH = `${bin}:${process.env.PATH}`;
  gh("echo '[]'");
});

afterEach(resetState);

function gh(script: string): void {
  writeFileSync(join(bin, "gh"), `#!/bin/sh\n${script}\n`);
  chmodSync(join(bin, "gh"), 0o755);
}

const plan = (done: number, second = "Build on the other card") =>
  [
    "# Sample Plan",
    "",
    "**Lands after:** `backup`, `#8`",
    "",
    ...["First", second, "Third"].flatMap((title, i) => [
      `### Task ${i + 1}: Step ${i + 1}`,
      `- [${i < done ? "x" : " "}] ${title}`,
      "",
    ]),
  ].join("\n");

const next = (root: string) => status(root, undefined, mergedPrs)!.next;
const check = (root: string) => {
  const { batches, warnings } = prepare(root, { step: "check-plan", mergedPrs });
  const dispatches = batches.flat();
  return { dispatches, warnings, brief: readFileSync(dispatches[0]!.specFile, "utf8") };
};
const bind = (root: string) => registerPhasePlan(root, PLAN, head(root));
const accept = (root: string, number: number, second?: string) => {
  commitFile(root, PLAN, plan(number, second));
  task(root, number);
};

/** A run with a bound plan that lands after two other cards. */
function boundRun(reviewPlan = false): { root: string; merge: Merge } {
  const repo = createRepo();
  const root = join(makeTempDir("servo-recheck-"), "wt");
  git(repo, "worktree", "add", "-q", "-b", "feat/sample", root, "main");
  commitFile(root, SPEC, "# Sample Spec\n\n## Must\n\n- Works.\n");
  recordApproval({
    root,
    artifactPath: SPEC,
    mode: "full",
    reviewPlan,
    autoMerge: false,
    source: "chat",
  });
  start(root, SPEC);
  commitFile(root, PLAN, plan(0));
  bind(root);

  // Another computer merges, so this repository has the commit only once Servo fetches it.
  const other = makeTempDir("servo-other-");
  git(other, "clone", "-q", git(repo, "remote", "get-url", "origin"), ".");
  git(other, "config", "user.name", "Test User");
  git(other, "config", "user.email", "test@example.com");
  const merged: object[] = [];
  const merge: Merge = (number, branch, hours = 1) => {
    git(other, "checkout", "-q", "-b", branch);
    commitFile(other, `src/${number}.ts`, "export {};\n");
    git(other, "checkout", "-q", "main");
    git(other, "merge", "-q", "--no-ff", "--no-edit", branch);
    git(other, "push", "-q", "origin", "main");
    const mergedAt = new Date(Date.now() + hours * HOUR).toISOString();
    const commit = head(other);
    merged.unshift({ number, headRefName: branch, mergedAt, mergeCommit: { oid: commit } });
    gh(`cat <<'JSON'\n${JSON.stringify(merged)}\nJSON`);
    return commit;
  };
  return { root, merge };
}
type Merge = (number: number, branch: string, hours?: number) => string;

test("a dependency that merges after binding gets one narrowed check before the next task", () => {
  const { root, merge } = boundRun();
  expect(next(root).step).toBe("task");
  accept(root, 1);
  const commit = merge(7, "feat/backup");
  merge(9, "feat/unrelated");

  expect(next(root)).toEqual({ step: "check-plan", plan: PLAN, landed: [{ number: 7, commit }] });
  expect(() => prepare(root, { step: "task", mergedPrs })).toThrow(/at step "check-plan"/);
  const { dispatches, brief } = check(root);
  expect(dispatches).toHaveLength(1);
  expect(dispatches[0]).toMatchObject({ scope: "since", since: head(root), readOnly: true });
  const command = `git diff ${commit}^1 ${commit}`;
  expect(brief).toContain(`- **landed:** #7 (\`${command}\`)\n`);
  expect(git(root, ...command.split(" ").slice(1), "--name-only")).toBe("src/7.ts");

  // The open check doesn't depend on GitHub any more, and asking for it again changes nothing.
  gh("exit 1");
  const open = load(root);
  expect(check(root).brief).toBe(brief);
  expect(load(root)).toEqual(open);

  bind(root);
  merge(10, "feat/unrelated-2");
  expect(next(root)).toMatchObject({ step: "task", task: 2 });
  accept(root, 2);
  expect(next(root)).toMatchObject({ step: "task", task: 3 });
});

test("a dependency that merged before binding causes no check", () => {
  const { root, merge } = boundRun();
  merge(7, "feat/backup", -1);
  expect(next(root)).toMatchObject({ step: "task", task: 1 });
});

test("a run that was bound before Servo saved the time goes on", () => {
  const { root, merge } = boundRun();
  save(root, { ...load(root)!, planBoundAt: undefined });
  merge(7, "feat/backup");
  expect(next(root).step).toBe("task");
});

test("two dependencies share a check, and one that merges during a check gets its own", () => {
  const both = boundRun();
  both.merge(7, "feat/backup");
  both.merge(8, "feat/other");
  expect(check(both.root).brief).toMatch(/\*\*landed:\*\* #8 .*, #7 /);
  bind(both.root);
  expect(next(both.root).step).toBe("task");

  const { root, merge } = boundRun();
  merge(7, "feat/backup");
  check(root);
  const commit = merge(8, "feat/other");
  expect(check(root).brief).not.toContain("#8 (");
  bind(root);
  expect(next(root)).toMatchObject({ step: "check-plan", landed: [{ number: 8, commit }] });
  check(root);
  bind(root);
  expect(next(root).step).toBe("task");
});

test("a defect goes back to the planner with three new rounds, and accepted tasks stay accepted", () => {
  const { root, merge } = boundRun();
  const used = ["a", "b", "c"];
  const run = load(root)!;
  save(root, { ...run, rounds: { ...run.rounds, plan: { heads: used, limit: 3 } } });
  accept(root, 1);
  merge(7, "feat/backup");
  check(root);
  const checked = head(root);
  round(root, "plan");
  expect(load(root)!.rounds.plan).toEqual({ heads: [...used, checked], limit: 6 });

  commitFile(root, PLAN, plan(1, "Build on what the other card became"));
  const { dispatches, brief } = check(root);
  expect(dispatches.map(({ since }) => since)).toEqual([checked]);
  expect(brief).toContain("- **landed:** #7 ");
  bind(root);
  expect(next(root)).toMatchObject({ step: "task", task: 2 });
  accept(root, 2, "Build on what the other card became");
});

test("a worker that has started its task finishes it first", () => {
  const { root, merge } = boundRun();
  recordDispatch(root, { dispatchId: "d1", step: "task", role: "implementer" });
  merge(7, "feat/backup");
  expect(next(root)).toMatchObject({ step: "task", task: 1 });
  commitFile(root, PLAN, plan(1));
  expect(next(root)).toMatchObject({ step: "check-task", task: 1 });
  task(root, 1);
  expect(next(root).step).toBe("check-plan");
});

test("after the last task a merged dependency causes no check", () => {
  const { root, merge } = boundRun();
  for (const number of [1, 2, 3]) {
    accept(root, number);
  }
  merge(7, "feat/backup");
  expect(next(root).step).toBe("publish");
});

test("the owner reviews the plan again only if it changed", () => {
  const { root, merge } = boundRun(true);
  start(root, SPEC, { accept: true });
  accept(root, 1);
  merge(7, "feat/backup");
  check(root);
  bind(root);
  expect(next(root).step).toBe("task");

  merge(8, "feat/other");
  check(root);
  commitFile(root, PLAN, plan(1, "Something else"));
  bind(root);
  expect(next(root).step).toBe("review-plan");
});

test("without GitHub the run goes on and says so, and checks later", () => {
  const { root, merge } = boundRun();
  merge(7, "feat/backup");
  const answer = readFileSync(join(bin, "gh"), "utf8");
  gh("echo 'error connecting to api.github.com' >&2; exit 1");
  const current = status(root, undefined, mergedPrs)!;
  expect(current.next.step).toBe("task");
  expect(current.warnings).toEqual([expect.stringMatching(/Lands after.*error connecting/)]);
  expect(prepare(root, { mergedPrs })).toMatchObject({
    step: "task",
    warnings: expect.arrayContaining(current.warnings!),
  });
  writeFileSync(join(bin, "gh"), answer);
  expect(next(root).step).toBe("check-plan");
});
