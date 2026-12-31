import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { componentScope } from "../src/adapters/board.ts";
import type { OrcaRunner } from "../src/adapters/orca.ts";
import { recordComponentDecision, repoKey } from "../src/core/approvals.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import { setFailover } from "../src/core/failover.ts";
import { chooseNext, gatherFacts, type Action, type Job } from "../src/core/next.ts";
import { withWritableResourcesDb } from "../src/core/resources.ts";
import {
  BOARD_CONFIG,
  createRepo,
  installBoard,
  makeTempDir,
  minutesBefore,
  NOW,
  sharedSpec,
  type Board,
  type BoardCard,
} from "./delivery-fixture.ts";

export const SPEC = "docs/specs/shared.md";

export interface Orca {
  /** Worktrees with a live worker. */
  live: string[];
  /** Item to its events. */
  items: Record<string, unknown[]>;
  /** Every call fails, with this reason. */
  down?: boolean | string;
  scope?: string;
}

export function runnerFor(orca: Orca): OrcaRunner {
  return (args) => {
    const item = args[0] === "bot" ? args[3]! : null;
    if (orca.down || (item !== null && !orca.items[item])) {
      return {
        ok: false,
        stdout: "",
        stderr: "",
        error: typeof orca.down === "string" ? orca.down : "Orca is closed",
      };
    }
    const result =
      item === null
        ? {
            workers: orca.live.map((workspace, index) => ({
              dispatchId: `d${index}`,
              state: "running",
              liveness: "running",
              workspace,
            })),
            scope: { source: orca.scope ?? "all" },
          }
        : { events: orca.items[item] };
    return { ok: true, stdout: JSON.stringify({ ok: true, result }), stderr: "" };
  };
}

export function question(id: string, at: Date): unknown {
  const ask = { questions: [{ prompt: "Which name?", options: [{ label: "A" }] }] };
  return { id, at: at.getTime(), actor: { kind: "bot" }, data: { ask } };
}

export function answer(to: string, at: Date): unknown {
  return {
    id: `${to}-answer`,
    at: at.getTime(),
    actor: { kind: "owner" },
    data: { text: "A", answers: to },
  };
}

export function card(number: number, key: string, change: Partial<BoardCard> = {}): BoardCard {
  return { number, title: `${key}: do it`, status: "Ready", parent: 7, ...change };
}

export const FOUR = [
  card(11, "card-a"),
  card(12, "card-b"),
  card(13, "card-c"),
  card(14, "card-d"),
];

export function setup(
  options: { slots?: number; cards?: BoardCard[]; approved?: boolean; config?: string } = {},
) {
  const { slots = 2, cards = FOUR, approved = true, config = "" } = options;
  const root = createRepo({
    ".servo/config.toml": `${BOARD_CONFIG}\n[concurrency]\nmax_deliveries = ${slots}\n${config}`,
    [SPEC]: sharedSpec("card-a", "card-b", "card-c", "card-d"),
  });
  const link = `**Spec:** ${SPEC}`;
  const board: Board = { components: { 7: link, 8: link }, cards };
  const gh = installBoard(board);
  const scope = () => componentScope(root, 7, loadBaseConfig(root));
  const approve = () => recordComponentDecision(root, scope(), { source: "tty", isTty: true });
  if (approved && cards.some((entry) => entry.parent === 7)) {
    approve();
  }
  // The checks have run without a gap for a day.
  checks(root, 24 * 60, 0);
  const orca: Orca = { live: [], items: {} };
  const facts = (now = NOW) => gatherFacts(root, { now, runner: runnerFor(orca) });
  const next = (job: Job = "main", now = NOW, reserve = true): Action =>
    chooseNext(root, facts(now), { job, reserve }).action;
  const why = (number: number, now = NOW): string | undefined =>
    chooseNext(root, facts(now), { job: "main", reserve: false }).skipped.find((entry) =>
      entry.card.endsWith(`#${number}`),
    )?.why;
  return { root, board, gh, scope, approve, orca, facts, next, why };
}

export function checks(root: string, from: number, to: number, exhausted = 0): void {
  withWritableResourcesDb((db) => {
    const insert = db.prepare(
      "INSERT INTO next_checks VALUES (NULL, ?, 'main', ?, ?, 'nothing', NULL, ?)",
    );
    for (let minutes = from; minutes >= to; minutes -= 10) {
      const at = minutesBefore(minutes).toISOString();
      insert.run(repoKey(root), at, at, exhausted);
    }
  });
}

export const cooldown = (provider: string): unknown =>
  setFailover(provider, { until: minutesBefore(-120).toISOString(), now: NOW });

/** An `orca` executable without workers or items. */
export function orcaCommand(): string {
  const path = join(makeTempDir("servo-orca-"), "orca");
  const result = '{"ok":true,"result":{"workers":[],"scope":{"source":"all"}}}';
  writeFileSync(path, `#!/bin/sh\necho '${result}'\n`);
  chmodSync(path, 0o755);
  return path;
}
