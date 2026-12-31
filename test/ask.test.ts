import { describe, expect, test } from "bun:test";

import type { OrcaRunner } from "../src/adapters/orca.ts";
import { askCode, ownerAnswer, type Ask } from "../src/core/ask.ts";

const ASK: Ask = {
  code: "1a2b3c4d",
  comment: "Two cards.",
  question: "Approve component #7, version 1a2b3c4d?",
  options: [
    { label: "Approve", detail: "Go" },
    { label: "Not now", detail: "Wait" },
  ],
};

interface Question {
  prompt: string;
  options: { label: string; detail?: string }[];
}

const QUESTION: Question = { prompt: ASK.question, options: ASK.options };

function asked(questions: Question[] = [QUESTION], id = "e35"): unknown {
  return {
    id,
    kind: "commented",
    actor: { kind: "bot", botId: "b1", chatId: "c1" },
    data: { text: "…", ask: { context: "…", questions } },
  };
}

function answered(data: object = {}, actor: object = { kind: "owner" }, id = "e39"): unknown {
  return {
    id,
    kind: "commented",
    actor,
    data: { text: "Approve", requestId: "r1", answers: "e35", answeredText: "…", ...data },
  };
}

function item(events: unknown[]): { runner: OrcaRunner } {
  const stdout = JSON.stringify({
    ok: true,
    result: { item: { number: 3 }, events, nextCursor: null },
  });
  return { runner: () => ({ ok: true, stdout, stderr: "" }) };
}

describe("ownerAnswer", () => {
  test("the owner's tap counts", () => {
    expect(ownerAnswer("3", ASK, item([asked(), answered()]))).toEqual({
      label: "Approve",
      item: "3",
      questionEvent: "e35",
      answerEvent: "e39",
    });
  });

  test("the last answer counts", () => {
    const events = [asked(), answered(), answered({ text: "Not now" }, { kind: "owner" }, "e40")];
    expect(ownerAnswer("3", ASK, item(events)).label).toBe("Not now");
  });

  const noAnswer = "no answer from the owner";
  const noQuestion = "no question with code 1a2b3c4d";
  const notOffered = "isn't one of the offered answers";
  const older = { ...QUESTION, prompt: "Approve component #7, version 99999999?" };
  const later = { ...QUESTION, options: [{ label: "Approve" }, { label: "Later" }] };
  const cases: [string, unknown[], string][] = [
    ["a bot's answer", [asked(), answered({}, { kind: "bot", botId: "b1" })], noAnswer],
    ["an actor without a kind", [asked(), answered({}, {})], noAnswer],
    ["an answer that names no question", [asked(), answered({ answers: undefined })], noAnswer],
    ["an answer to an unknown event", [asked(), answered({ answers: "e1" })], noAnswer],
    ["an answer to an older code", [asked([older]), answered()], noQuestion],
    ["two questions in one event", [asked([QUESTION, QUESTION]), answered()], noQuestion],
    ["other labels", [asked([later]), answered()], noQuestion],
    ["another case", [asked(), answered({ text: "approve" })], notOffered],
    ["free text", [asked(), answered({ text: "Approve, but wait" })], notOffered],
    ["a missing text", [asked(), answered({ text: undefined })], notOffered],
    [
      "free text after a tap",
      [asked(), answered(), answered({ text: "wait" }, { kind: "owner" }, "e40")],
      notOffered,
    ],
  ];
  for (const [name, events, message] of cases) {
    test(`doesn't count: ${name}`, () => {
      expect(() => ownerAnswer("3", ASK, item(events))).toThrow(message);
    });
  }

  test("doesn't count: Orca can't be reached", () => {
    const runner: OrcaRunner = () => ({ ok: false, stdout: "", stderr: "", error: "no socket" });
    expect(() => ownerAnswer("3", ASK, { runner })).toThrow("Orca can't be read");
  });
});

test("askCode is eight hex characters that depend on every part", () => {
  expect(askCode(["a", 1])).toMatch(/^[0-9a-f]{8}$/);
  expect(askCode(["a", 1])).toBe(askCode(["a", 1]));
  expect(askCode(["a", 1])).not.toBe(askCode(["a", 2]));
});
