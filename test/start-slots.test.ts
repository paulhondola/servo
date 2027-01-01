import { afterEach, beforeEach, expect, setDefaultTimeout, test } from "bun:test";
import { join, resolve } from "node:path";

import { git } from "../src/adapters/git.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { acquireClaim } from "../src/core/claim.ts";
import { park, unpark } from "../src/core/park.ts";
import { prepare } from "../src/core/prepare.ts";
import { waitingCard } from "../src/core/queue.ts";
import { load, save, start } from "../src/core/run.ts";
import {
  commitFile,
  createDelivery,
  createRepo,
  createWorktree,
  freshState,
  makeTempDir,
  markAnswered,
  minutesBefore,
  NOW,
  PLANNED,
  resetState,
  sharedSpec,
} from "./delivery-fixture.ts";
import { card, setup, SPEC } from "./next-fixture.ts";

const BIN = resolve(import.meta.dir, "../bin/servo.ts");

// Each start runs real git processes.
setDefaultTimeout(20_000);
beforeEach(freshState);
afterEach(resetState);

const open = (root: string, key: string, number: number): string =>
  createWorktree(root, key, `${key}, #${number}`);

test("a start without a free slot is queued, gets no workers and keeps its place", () => {
  const { root } = setup({ slots: 1 });
  createDelivery(root, "busy");
  const wt = open(root, "card-a", 11);
  expect(start(wt, SPEC).queued).toBeUndefined();
  const queued = waitingCard(wt);
  expect(queued).toMatchObject({ item: null, answeredAt: expect.any(String), rests: false });
  expect(queued?.why).toContain("servo unpark");
  expect(() => prepare(wt, { step: "plan" })).toThrow("waits for a free slot");
  start(wt);
  expect(waitingCard(wt)).toEqual(queued);
});

test("servo next continues it after a card that was answered earlier", () => {
  const { root, next } = setup({ slots: 1 });
  const busy = createDelivery(root, "busy");
  const earlier = createDelivery(root, "earlier", { card: "card-b, #12", item: "1" });
  park(earlier, { item: "1", why: "x", now: minutesBefore(30) });
  unpark(earlier, { now: minutesBefore(20) });
  const wt = open(root, "card-a", 11);
  start(wt, SPEC);
  save(busy, { ...load(busy)!, done: true });
  expect(next()).toMatchObject({ action: "resume", why: "answered", worktree: earlier });
  expect(unpark(earlier, { now: NOW }).resumed).toBe(true);
  save(earlier, { ...load(earlier)!, done: true });
  expect(next()).toMatchObject({ action: "resume", why: "answered", item: null, worktree: wt });
});

test("of two starts for one slot the second is queued, before the first has any history", () => {
  const { root } = setup({ slots: 1 });
  const [a, b] = [open(root, "card-a", 11), open(root, "card-b", 12)];
  start(a, SPEC);
  start(b, SPEC);
  expect(waitingCard(a)).toBeNull();
  expect(waitingCard(b)).not.toBeNull();
});

test("two processes never take the same slot", async () => {
  const { root } = setup({ slots: 1 });
  const servo = async (cwd: string, claim: string, ...args: string[]) => {
    const env = { ...process.env, SERVO_CLAIM: claim };
    const child = Bun.spawn(["bun", BIN, ...args], { cwd, env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    return { code: await child.exited, stdout, stderr };
  };
  const runs = [open(root, "card-a", 11), open(root, "card-b", 12)].map((worktree) => ({
    worktree,
    claim: acquireClaim(worktree, "deliver", "chat").token,
  }));
  const results = await Promise.all(
    runs.map(({ worktree, claim }) => servo(worktree, claim, "start", SPEC)),
  );
  expect(results.map(({ code }) => code)).toEqual([0, 0]);
  const outputs = results.map(({ stdout }) => JSON.parse(stdout) as { waiting?: unknown });
  expect(outputs.filter(({ waiting }) => waiting !== undefined)).toHaveLength(1);

  const { worktree, claim } = runs[0]!;
  const refused = await servo(worktree, claim, "start", "--now", "--accept");
  expect(refused.code).toBe(1);
  expect(refused.stderr).toContain("Usage: servo start");
});

test("a start that servo next reserved isn't queued", () => {
  const { root, next } = setup({ slots: 1 });
  expect(next("main", new Date())).toMatchObject({ action: "start", card: "card-a, #11" });
  createDelivery(root, "busy");
  const wt = open(root, "card-a", 11);
  expect(start(wt, SPEC).queued).toBe(true);
  expect(waitingCard(wt)).toBeNull();
});

test("--now skips the queue, also for a run that is already in it", () => {
  const { root } = setup({ slots: 1 });
  createDelivery(root, "busy");
  const [a, b] = [open(root, "card-a", 11), open(root, "card-b", 12)];
  start(a, SPEC, { skipQueue: true });
  expect(waitingCard(a)).toBeNull();
  start(b, SPEC);
  start(b, undefined, { skipQueue: true });
  expect(waitingCard(b)).toBeNull();
});

test.each([false, true])("--now never stands in for an answer (rest: %p)", (rest) => {
  const { root } = setup();
  const wt = createDelivery(root, "one");
  park(wt, { item: "7", why: "Which name?", rest });
  expect(() => start(wt, undefined, { skipQueue: true })).toThrow("waits for its owner");
  expect(waitingCard(wt)).not.toBeNull();
});

test("a start by hand doesn't take the slot of a card that makes its plan", () => {
  const { root } = setup({ slots: 1 });
  const planning = createDelivery(root, "planning", { item: "1", change: PLANNED });
  park(planning, { item: "1", why: "x" });
  markAnswered(planning);
  const wt = open(root, "card-a", 11);
  start(wt, SPEC);
  expect(waitingCard(wt)).not.toBeNull();
  expect(unpark(wt).resumed).toBe(false);
  expect(unpark(planning).resumed).toBe(true);
});

test("a refused --now leaves the run in the queue", () => {
  const { root } = setup({ slots: 1 });
  createDelivery(root, "busy");
  const wt = open(root, "card-a", 11);
  start(wt, SPEC);
  commitFile(wt, ".mcp.json", "{}\n");
  expect(() => start(wt, undefined, { skipQueue: true })).toThrow(".mcp.json");
  expect(waitingCard(wt)).not.toBeNull();
});

test("an unregistered worktree is refused and has no run", () => {
  const path = "docs/specs/one.md";
  const root = createRepo({ ".servo/config.toml": "[concurrency]\nmax_deliveries = 1\n" });
  const wt = join(makeTempDir("servo-plain-"), "plain");
  git(root, "worktree", "add", "-q", "-b", "feat/plain", wt, "main");
  commitFile(wt, path, sharedSpec("one"));
  recordApproval({
    root: wt,
    artifactPath: path,
    mode: "full",
    autoMerge: true,
    source: "tty",
    isTty: true,
  });
  createDelivery(root, "busy");
  expect(() => start(wt, path)).toThrow("servo workspace register");
  expect(load(wt)).toBeNull();
});

test("a queued start holds back no small fix", () => {
  const bug = { number: 22, title: "Bug 22", status: "Backlog", labels: ["bug"] };
  const { root, next } = setup({
    cards: [card(11, "card-a"), bug],
    config: "[fixes]\nmax_issues = 3\n",
  });
  const busy = [createDelivery(root, "one"), createDelivery(root, "two")];
  start(open(root, "card-a", 11), SPEC);
  busy.forEach((wt) => save(wt, { ...load(wt)!, done: true }));
  expect(next()).toMatchObject({ action: "resume" });
  expect(next()).toMatchObject({ action: "fix" });
});
