import { componentScope, type ComponentScope } from "../adapters/board.ts";
import { fetchMain, git, requireCondition } from "../adapters/git.ts";
import type { OrcaRunner } from "../adapters/orca.ts";
import {
  componentCode,
  componentState,
  lastComponentApproval,
  recordComponentAsked,
  recordComponentDecision,
} from "./approvals.ts";
import { ownerAnswer, type Ask } from "./ask.ts";
import { loadBaseConfig } from "./config.ts";

const MAX_DIFF_LINES = 60;

const OPTIONS: Ask["options"] = [
  { label: "Approve", detail: "Servo builds and merges these cards when every check passes" },
  { label: "Not now", detail: "No card starts, and Servo won't ask again for this version" },
];

export interface ComponentDecision {
  component: number;
  code: string;
  decision: "approved" | "declined";
}

function currentScope(root: string, component: number): ComponentScope {
  fetchMain(root, loadBaseConfig(root).defaultBranch);
  return componentScope(root, component, loadBaseConfig(root));
}

function changesSinceApproval(root: string, scope: ComponentScope): string[] {
  const last = lastComponentApproval(root, scope.component, scope.specPath);
  if (!last) {
    return [];
  }
  const since = `the version approved on ${last.grantedAt.slice(0, 10)}`;
  if (last.specBlob === scope.specBlob) {
    return ["", `The spec is the same as in ${since}. The cards changed.`];
  }
  const lines = git(root, "diff", last.specBlob, scope.specBlob).trimEnd().split("\n").slice(4);
  const more = lines.length - MAX_DIFF_LINES;
  return [
    "",
    `Changed since ${since}:`,
    "",
    "~~~~~~~~diff",
    ...lines.slice(0, MAX_DIFF_LINES),
    "~~~~~~~~",
    ...(more > 0 ? [`and ${more} more lines`] : []),
  ];
}

function buildAsk(root: string, scope: ComponentScope): Ask {
  const code = componentCode(root, scope);
  return {
    code,
    comment: [
      `**${scope.title}** (#${scope.component})`,
      "",
      `Spec: ${scope.specUrl}`,
      "",
      "Cards that Servo may build and merge:",
      ...scope.cards.map(
        ({ number, key, done }) => `- \`${key}\`, #${number}${done ? " (done)" : ""}`,
      ),
      "",
      `Rule files they may change: ${scope.ruleFiles.join(", ") || "none"}`,
      ...changesSinceApproval(root, scope),
    ].join("\n"),
    question: `Approve component #${scope.component}, version ${code}?`,
    options: OPTIONS,
  };
}

/** Return the question about the component's current version, and record that it was asked. */
export function componentAsk(root: string, component: number): Ask {
  const scope = currentScope(root, component);
  const state = componentState(root, scope);
  requireCondition(state !== "approved", `Component #${component} is already approved as it is.`);
  requireCondition(
    state !== "declined",
    `The owner answered "Not now" to this version of component #${component}. They can still approve it in a terminal: servo greenflag --component ${component}.`,
  );
  const ask = buildAsk(root, scope);
  recordComponentAsked(root, scope);
  return ask;
}

/** Verify the owner's answer to the question about the current version, and record their decision. */
export function componentAnswer(
  root: string,
  component: number,
  itemId: string,
  options?: { runner?: OrcaRunner },
): ComponentDecision {
  const scope = currentScope(root, component);
  const ask = buildAsk(root, scope);
  const answer = ownerAnswer(itemId, ask, options);
  const approved = answer.label === OPTIONS[0]!.label;
  const decision = recordComponentDecision(root, scope, { source: "phone", approved, answer });
  return { component, code: ask.code, decision };
}

/** Show the current version in a terminal and record its approval once `confirm` agrees. */
export async function componentConfirm(
  root: string,
  component: number,
  confirm: (summary: string) => Promise<boolean>,
  options?: { isTty?: boolean },
): Promise<ComponentDecision> {
  requireCondition(
    options?.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    "Interactive TTY confirmation is required to grant auto-merge.",
  );
  const { code, comment, question } = buildAsk(root, currentScope(root, component));
  requireCondition(await confirm(`${comment}\n\n${question}`), "Green-flag approval cancelled.");
  const scope = currentScope(root, component);
  requireCondition(
    componentCode(root, scope) === code,
    `Component #${component} changed while waiting for approval.`,
  );
  const decision = recordComponentDecision(root, scope, { source: "tty", isTty: options?.isTty });
  return { component, code, decision };
}
