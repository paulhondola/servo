import { createHash } from "node:crypto";

import { requireCondition } from "../adapters/git.ts";
import { readOrcaItem, type OrcaRunner } from "../adapters/orca.ts";

/** A question for the owner's "Needs you" card, posted exactly as Servo wrote it. */
export interface Ask {
  code: string;
  comment: string;
  question: string;
  options: { label: string; detail: string }[];
}

export interface OwnerAnswer {
  label: string;
  item: string;
  questionEvent: string;
  answerEvent: string;
}

/** The SHA-256 of `parts`, to store what a question asks about. */
export function askDigest(parts: readonly unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** The first 8 characters of `askDigest`, short enough to show in the question. */
export function askCode(parts: readonly unknown[]): string {
  return askDigest(parts).slice(0, 8);
}

/**
 * Return the owner's last answer to exactly this question, or throw the reason it doesn't count.
 * An answer names an event, so an event that holds several questions can't be answered.
 */
export function ownerAnswer(
  itemId: string,
  ask: Ask,
  options?: { runner?: OrcaRunner },
): OwnerAnswer {
  const item = readOrcaItem(itemId, options);
  if (!item.available) {
    throw new Error(`The answer doesn't count, because Orca can't be read: ${item.warning}`);
  }
  const labels = JSON.stringify(ask.options.map((option) => option.label));
  const questions = new Set(
    item.events
      .filter(
        ({ questions: [question, ...more] }) =>
          question?.prompt === ask.question &&
          more.length === 0 &&
          JSON.stringify(question.labels) === labels,
      )
      .map((event) => event.id),
  );
  requireCondition(
    questions.size > 0,
    `Item ${itemId} has no question with code ${ask.code}. Ask again, because what it covers may have changed.`,
  );
  const answer = item.events.findLast(
    (event) => event.actor === "owner" && event.answers !== null && questions.has(event.answers),
  );
  if (!answer?.answers) {
    throw new Error(`Item ${itemId} has no answer from the owner to question ${ask.code}.`);
  }
  const chosen = ask.options.find((option) => option.label === answer.text);
  if (!chosen) {
    throw new Error(
      `The owner's last reply (${answer.id}) isn't one of the offered answers, so it approves nothing.`,
    );
  }
  return {
    label: chosen.label,
    item: itemId,
    questionEvent: answer.answers,
    answerEvent: answer.id,
  };
}
