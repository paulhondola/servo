import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { readyCards, type ReadyCard } from "../src/adapters/board.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import {
  BOARD_CONFIG,
  createRepo,
  freshState,
  installBoard,
  resetState,
  sharedSpec,
  type Board,
  type BoardCard,
} from "./delivery-fixture.ts";

const SPEC = "docs/specs/shared.md";
const LINK = `**Spec:** ${SPEC}`;

function setup(cards: BoardCard[], change: Partial<Board> = {}) {
  const root = createRepo({
    ".servo/config.toml": BOARD_CONFIG,
    [SPEC]: sharedSpec("card-a", "card-b", "card-c", "card-d"),
  });
  const board = { components: { 7: LINK }, cards, ...change };
  const gh = installBoard(board);
  const read = (also?: number[]): ReadyCard[] => readyCards(root, loadBaseConfig(root), also);
  return { read, gh, board };
}

const card = (number: number, key: string, change: Partial<BoardCard> = {}): BoardCard => ({
  number,
  title: `${key}: do it`,
  status: "Ready",
  parent: 7,
  ...change,
});

beforeEach(freshState);
afterEach(resetState);

describe("readyCards", () => {
  test("cards come by priority, then by number, and the project is read once", () => {
    const { read, gh } = setup([
      card(5, "card-d"),
      card(12, "card-b", { priority: "P1" }),
      card(30, "card-c", { priority: "P0" }),
      card(11, "card-a", { priority: "P1" }),
      card(40, "card-x", { status: "Backlog" }),
      card(41, "card-y", { closed: true }),
    ]);
    const cards = read();
    expect(cards.map((entry) => entry.number)).toEqual([30, 11, 12, 5]);
    expect(cards[0]).toMatchObject({ key: "card-c", priority: "P0", component: 7, skip: null });
    expect(cards[0]?.scope?.specPath).toBe(SPEC);
    expect(gh.calls().filter((call) => call === "project")).toHaveLength(1);
    expect(gh.calls().filter((call) => call === "7")).toHaveLength(1);
  });

  test("a refusal skips its own card only", () => {
    const { read } = setup(
      [
        card(11, "card-a", { blockedBy: [99] }),
        card(12, "card-b", { labels: ["page"] }),
        card(13, "card-c"),
        card(14, "card-z"),
        card(15, "alone", { parent: 8 }),
        { number: 16, title: "free: no component", status: "Ready" },
        card(20, "card-d", { status: "In progress", labels: ["page"] }),
      ],
      { components: { 7: LINK, 8: "no link" } },
    );
    const skips = Object.fromEntries(read().map((entry) => [entry.number, entry.skip]));
    expect(skips[11]).toMatch(/blocked by open issue\(s\): #99/);
    expect(skips[12]).toMatch(/conflicts with #20 on exclusive label "page"/);
    expect(skips[13]).toBeNull();
    for (const number of [14, 15, 16]) {
      expect(skips[number]).toMatch(/^needs planning/);
    }
    expect(Object.keys(skips)).toHaveLength(6);
  });

  test("a blocked card still shows what an approval of its component covers", () => {
    const { read } = setup([card(11, "card-a", { blockedBy: [99] })]);
    expect(read()[0]?.scope?.cards).toEqual([{ number: 11, key: "card-a", done: false }]);
  });

  test("a GitHub failure is thrown and never becomes a skip", () => {
    const { read, gh, board } = setup([card(11, "card-a"), card(12, "card-b")]);
    for (const fail of ["project", "12", "7"]) {
      gh.publish({ ...board, fail });
      expect(() => read()).toThrow(/HTTP 502/);
    }
  });

  test("a board with more pages than Servo reads is an error", () => {
    const cards = Array.from({ length: 6 }, (_, index) => card(11 + index, `k-${index}`));
    const { read } = setup(cards, { pageSize: 1 });
    expect(() => read()).toThrow(/more items than Servo reads/);
  });

  test("a card in In progress is read only when asked for", () => {
    const { read } = setup([card(11, "card-a", { status: "In progress" })]);
    expect(read()).toEqual([]);
    expect(read([11]).map((entry) => entry.skip)).toEqual([null]);
  });
});
