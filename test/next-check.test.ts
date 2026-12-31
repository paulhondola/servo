import { afterEach, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { repoKey } from "../src/core/approvals.ts";
import { checkNext, nextAction, queueHealth } from "../src/core/check.ts";
import { gatherFleet } from "../src/core/fleet.ts";
import { settlePosted, type Action, type Job } from "../src/core/next.ts";
import { loadQueue } from "../src/core/queue.ts";
import { withWritableResourcesDb } from "../src/core/resources.ts";
import { createDelivery, freshState, minutesBefore, NOW, resetState } from "./delivery-fixture.ts";
import { card, checks, cooldown, orcaCommand, runnerFor, setup } from "./next-fixture.ts";

const BIN = resolve(import.meta.dir, "../bin/servo.ts");
const later = (minutes: number): Date => minutesBefore(-minutes);

function prepare(cards = [card(11, "card-a")]) {
  const made = setup({ cards });
  const runner = runnerFor(made.orca);
  const check = (minutes: number, job: Job = "main") =>
    checkNext(made.root, { job, now: later(minutes), runner });
  const next = (minutes: number, job: Job = "main"): Action =>
    nextAction(made.root, { job, now: later(minutes), runner });
  const fail = (about: string | undefined): void => made.gh.publish({ ...made.board, fail: about });
  return { ...made, runner, check, next, fail };
}

// Each check starts real git and gh processes.
setDefaultTimeout(20_000);
beforeEach(freshState);
afterEach(resetState);

describe("servo next --check", () => {
  test("nothing to do exits 1, an action exits 0, and neither reserves", () => {
    const { root, gh, board } = prepare();
    const env = { ...process.env, ORCA_CLI_COMMAND: orcaCommand() };
    const run = (...args: string[]) => {
      const result = Bun.spawnSync(["bun", BIN, "next", ...args], { cwd: root, env });
      return { code: result.exitCode, out: JSON.parse(result.stdout.toString()) as unknown };
    };
    expect(run("--check")).toEqual({ code: 0, out: { needed: true, result: "action" } });
    expect(run("--check", "--backup")).toEqual({
      code: 1,
      out: { needed: false, result: "nothing" },
    });
    gh.publish({ ...board, cards: [] });
    expect(run("--check")).toEqual({ code: 1, out: { needed: false, result: "nothing" } });
    expect(loadQueue(root).actions).toEqual([]);
  });

  test("a failing gh is recorded and never looks like nothing", () => {
    const { root, check, next, fail } = prepare();
    fail("project");
    for (const minutes of [10, 20, 30]) {
      expect(check(minutes)).toEqual({ needed: false, result: "failed" });
      if (minutes < 30) {
        expect(() => next(minutes)).toThrow(/HTTP 502/);
      }
    }
    expect(check(40)).toEqual({ needed: true, result: "failed" });
    expect(next(41)).toMatchObject({
      action: "error",
      id: expect.any(Number),
      why: expect.stringContaining("HTTP 502"),
    });
    expect(queueHealth(root, later(41)).lastChecks.main).toMatchObject({
      result: "failed",
      error: expect.stringContaining("HTTP 502"),
    });
  });

  test("a check that never finished counts as failed", () => {
    const { root, check, fail } = prepare();
    const unfinished = (...minutes: number[]): void =>
      withWritableResourcesDb((db) => {
        for (const at of minutes) {
          db.prepare(
            "INSERT INTO next_checks VALUES (NULL, ?, 'main', ?, NULL, NULL, NULL, 0)",
          ).run(repoKey(root), later(at).toISOString());
        }
      });
    unfinished(10, 20);
    fail("project");
    expect(check(30).needed).toBe(false);
    expect(check(40).needed).toBe(true);
    // Checks that always run into the time limit can't report it, so the next one doesn't try.
    fail(undefined);
    expect(check(50)).toEqual({ needed: true, result: "action" });
    unfinished(60, 70, 80);
    expect(check(90)).toEqual({ needed: true, result: "failed" });
  });

  test("a check that is still running isn't a failure", () => {
    const { root, check, fail } = prepare();
    fail("project");
    check(10);
    check(20);
    withWritableResourcesDb((db) => {
      db.prepare("INSERT INTO next_checks VALUES (NULL, ?, 'main', ?, NULL, NULL, NULL, 0)").run(
        repoKey(root),
        later(29).toISOString(),
      );
    });
    expect(check(30).needed).toBe(false);
  });

  test("the same error is raised once", () => {
    const { root, orca, check, next, fail } = prepare();
    fail("project");
    [10, 20, 30, 40].forEach((minutes) => check(minutes));
    const raised = next(41) as { id: number };
    // Another chat is about to post it.
    expect(check(50).needed).toBe(false);
    settlePosted(root, raised.id);
    expect(check(90).needed).toBe(false);
    expect(() => next(91)).toThrow(/HTTP 502/);

    orca.down = true;
    expect(check(100).needed).toBe(true);
    orca.down = false;

    fail(undefined);
    expect(check(110).result).toBe("action");
    fail("project");
    expect([120, 130, 140].map((minutes) => check(minutes).needed)).toEqual([false, false, false]);
    expect(check(150).needed).toBe(true);
  });

  test("numbers in the text don't make it a different error", () => {
    const { root, board, gh, check, next } = prepare([card(11, "card-a"), card(12, "card-b")]);
    gh.publish({ ...board, fail: "11" });
    [10, 20, 30, 40].forEach((minutes) => check(minutes));
    settlePosted(root, (next(41) as { id: number }).id);
    gh.publish({ ...board, fail: "12" });
    expect(check(80).needed).toBe(false);
  });

  test("a request id doesn't make it a different error", () => {
    const { root, orca, check, next } = prepare();
    orca.down = "HTTP 502 (request 9A3F:C0DE:1b2c)";
    [10, 20, 30, 40].forEach((minutes) => check(minutes));
    settlePosted(root, (next(41) as { id: number }).id);
    orca.down = "HTTP 502 (request 77BE:F00D:9e8d)";
    expect(check(80).needed).toBe(false);
  });

  test("an error whose chat died before it posted is raised again", () => {
    const { check, next, fail } = prepare();
    fail("project");
    [10, 20, 30, 40].forEach((minutes) => check(minutes));
    next(41);
    expect(check(60).needed).toBe(false);
    expect(check(72).needed).toBe(true);
    expect(next(73)).toMatchObject({ action: "error", try: 2 });
    expect(check(104).needed).toBe(true);
  });

  test("a state folder that can't be written exits 0", () => {
    const { next, check } = prepare();
    const home = process.env.SERVO_STATE_HOME!;
    writeFileSync(join(home, "file"), "");
    process.env.SERVO_STATE_HOME = join(home, "file");
    expect(check(10)).toEqual({ needed: true, result: "failed" });
    expect(next(11)).toMatchObject({ action: "error", id: null });
    process.env.SERVO_STATE_HOME = home;
    chmodSync(join(home, "resources.sqlite"), 0o400);
    expect(check(20)).toEqual({ needed: true, result: "failed" });
    chmodSync(join(home, "resources.sqlite"), 0o600);
  });

  test("the other job's checks don't hide or add to a job's failures", () => {
    const { check, fail } = prepare();
    fail("project");
    check(10);
    check(15, "backup");
    check(20);
    check(25, "backup");
    expect(check(30).needed).toBe(false);
    expect(check(35, "backup").needed).toBe(false);
    fail(undefined);
    check(36, "backup");
    fail("project");
    expect(check(40).needed).toBe(true);
    expect(check(45, "backup").needed).toBe(false);
  });

  test("a check records a cooldown of both agents and forgets old checks", () => {
    const { root, check } = prepare();
    checks(root, 9 * 24 * 60, 9 * 24 * 60);
    cooldown("claude");
    cooldown("antigravity");
    expect(check(10)).toEqual({ needed: false, result: "nothing" });
    const rows = withWritableResourcesDb(
      (db) =>
        db.prepare("SELECT started_at, exhausted FROM next_checks ORDER BY started_at").all() as {
          started_at: string;
          exhausted: number;
        }[],
    );
    expect(rows[0]!.started_at).toBe(minutesBefore(24 * 60).toISOString());
    expect(rows.at(-1)!.exhausted).toBe(1);
  });
});

test("fleet shows the last checks, gaps over an hour, and failed tries", () => {
  const { root, runner, next } = prepare();
  withWritableResourcesDb((db) => db.exec("DELETE FROM next_checks"));
  checks(root, 30 * 60, 26 * 60);
  checks(root, 20 * 60, 10 * 60);
  checks(root, 560, 100);
  next(-50);
  createDelivery(root, "one");
  const { queue } = gatherFleet(root, { noGithub: true, now: NOW, orcaRunner: runner });
  const at = (minutes: number): string => minutesBefore(minutes).toISOString();
  expect(queue).toEqual({
    absentJobs: [],
    lastChecks: { main: { at: at(100), result: "nothing", error: null }, backup: null },
    gaps: [
      { from: at(26 * 60), to: at(20 * 60) },
      { from: at(100), to: at(0) },
    ],
    failedTries: [{ key: "start:#11", at: at(50) }],
  });
});
