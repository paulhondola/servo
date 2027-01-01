import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import type { OrcaRunner } from "../src/adapters/orca.ts";
import { acquireClaim, currentClaim } from "../src/core/claim.ts";
import { gatherFleet } from "../src/core/fleet.ts";
import { park, unpark } from "../src/core/park.ts";
import { waitingCard } from "../src/core/queue.ts";
import {
  acquireLease,
  acquirePorts,
  listLeases,
  withWritableResourcesDb,
} from "../src/core/resources.ts";
import { load, save } from "../src/core/run.ts";
import {
  createDelivery,
  createRepo,
  freshState,
  insertAction,
  markAnswered,
  minutesBefore,
  NOW,
  PLANNED,
  resetState,
} from "./delivery-fixture.ts";

const orca: OrcaRunner = () => ({
  ok: true,
  stdout: JSON.stringify({ ok: true, result: { ports: [], workers: [] } }),
  stderr: "",
});

function repoWithSlots(slots: number): string {
  return createRepo({ ".servo/config.toml": `[concurrency]\nmax_deliveries = ${slots}\n` });
}

function freeSlots(repo: string, now = NOW): number {
  return gatherFleet(repo, { noGithub: true, now, orcaRunner: orca }).availableSlots;
}

beforeEach(freshState);
afterEach(resetState);

describe("park", () => {
  test("a parked card releases its ports, surfaces and landing lock, and keeps its claim", () => {
    const wt = createDelivery(repoWithSlots(1), "one");
    const claim = acquireClaim(wt, "deliver", "chat");
    acquirePorts(wt, { probe: false, orcaRunner: orca });
    acquireLease(wt, "benchmark", { orcaRunner: orca });
    acquireLease(wt, "land", { orcaRunner: orca });

    park(wt, { item: "7", why: "Which name?" });

    expect(listLeases(wt, { all: true })).toEqual({ portBlocks: [], exclusive: [] });
    expect(currentClaim(wt)?.owner).toBe(claim.owner);
  });

  test("a parked card uses no slot", () => {
    const repo = repoWithSlots(1);
    const wt = createDelivery(repo, "one");
    expect(freeSlots(repo)).toBe(0);
    park(wt, { item: "7", why: "Which name?", now: NOW });
    const fleet = gatherFleet(repo, { noGithub: true, now: NOW, orcaRunner: orca });
    expect(fleet.availableSlots).toBe(1);
    expect(fleet.workspaces[0]?.waiting).toMatchObject({ item: "7", why: "Which name?" });
  });

  test("park binds the item of a run that has none", () => {
    const wt = createDelivery(repoWithSlots(1), "one", { item: null });
    park(wt, { item: "9", why: "Which name?" });
    expect(load(wt)?.itemId).toBe("9");
  });

  test("park refuses another item, an empty reason, and a finished run", () => {
    const wt = createDelivery(repoWithSlots(1), "one");
    expect(() => park(wt, { item: "8", why: "x" })).toThrow(/belongs to item 7/);
    expect(() => park(wt, { item: "7", why: " \n " })).toThrow(/--why/);
    save(wt, { ...load(wt)!, done: true });
    expect(() => park(wt, { item: "7", why: "x" })).toThrow(/No delivery run is in progress/);
    expect(waitingCard(wt)).toBeNull();
  });
});

describe("unpark", () => {
  test("continues when a slot is free", () => {
    const wt = createDelivery(repoWithSlots(1), "one");
    park(wt, { item: "7", why: "x", now: NOW });
    expect(unpark(wt, { now: NOW })).toEqual({ resumed: true });
    expect(waitingCard(wt)).toBeNull();
    expect(() => unpark(wt)).toThrow(/doesn't wait/);
  });

  test("marks the card as answered while no slot is free", () => {
    const repo = repoWithSlots(1);
    const wt = createDelivery(repo, "one");
    park(wt, { item: "7", why: "x", now: minutesBefore(20) });
    createDelivery(repo, "two");

    const first = unpark(wt, { now: minutesBefore(10) });
    expect(first).toMatchObject({ resumed: false, why: expect.stringContaining("1 slots") });
    unpark(wt, { now: NOW });
    expect(waitingCard(wt)).toMatchObject({
      parkedAt: minutesBefore(20).toISOString(),
      answeredAt: minutesBefore(10).toISOString(),
    });
  });

  test("a card's own reservation doesn't block it, and another card's does", () => {
    const repo = repoWithSlots(1);
    const wt = createDelivery(repo, "one");
    park(wt, { item: "7", why: "x", now: NOW });
    insertAction(repo, { kind: "start", card: 12 });
    expect(unpark(wt, { now: NOW }).resumed).toBe(false);
    expect(unpark(wt, { now: minutesBefore(-31) }).resumed).toBe(true);

    park(wt, { item: "7", why: "x", now: NOW });
    withWritableResourcesDb((db) => db.exec("DELETE FROM next_actions"));
    insertAction(repo, { kind: "resume", worktree: wt });
    expect(freeSlots(repo)).toBe(0);
    expect(unpark(wt, { now: NOW }).resumed).toBe(true);
  });
});

describe("planning without a slot", () => {
  test("an answered card goes on planning without a slot until its plan is bound", () => {
    const repo = repoWithSlots(1);
    const wt = createDelivery(repo, "one", { change: PLANNED });
    park(wt, { item: "7", why: "x", now: minutesBefore(20) });
    const other = createDelivery(repo, "two");
    expect(unpark(wt, { now: minutesBefore(10) })).toMatchObject({
      resumed: false,
      planning: true,
    });
    expect(freeSlots(repo)).toBe(0);
    save(wt, { ...load(wt)!, plan: "docs/plans/one.md", planBlob: "abc" });
    expect(unpark(wt, { now: NOW })).not.toHaveProperty("planning");
    expect(waitingCard(wt)?.answeredAt).toBe(minutesBefore(10).toISOString());
    save(other, { ...load(other)!, done: true });
    expect(unpark(wt, { now: NOW })).toEqual({ resumed: true });
  });

  test("a card whose planning hasn't begun doesn't plan without a slot", () => {
    const repo = repoWithSlots(1);
    const wt = createDelivery(repo, "one");
    park(wt, { item: "7", why: "x" });
    createDelivery(repo, "two");
    expect(unpark(wt)).not.toHaveProperty("planning");
  });

  test("servo fleet shows which cards plan without a slot", () => {
    const repo = repoWithSlots(3);
    const answered = createDelivery(repo, "answered", { change: PLANNED });
    const unanswered = createDelivery(repo, "unanswered", { change: PLANNED });
    const running = createDelivery(repo, "running", { change: PLANNED });
    park(answered, { item: "7", why: "x" });
    park(unanswered, { item: "7", why: "x" });
    markAnswered(answered);
    const { workspaces } = gatherFleet(repo, { noGithub: true, now: NOW, orcaRunner: orca });
    expect(new Map(workspaces.map(({ root, planning }) => [root, planning]))).toEqual(
      new Map([
        [answered, true],
        [unanswered, false],
        [running, false],
      ]),
    );
  });
});

describe("slots", () => {
  test("a run started by hand holds a slot for 60 minutes after its last entry", () => {
    const repo = repoWithSlots(2);
    createDelivery(repo, "hand", { item: null, lastEntry: minutesBefore(59) });
    createDelivery(repo, "own", { lastEntry: minutesBefore(600) });
    expect(freeSlots(repo)).toBe(0);
    expect(freeSlots(repo, minutesBefore(-2))).toBe(1);
  });
});
