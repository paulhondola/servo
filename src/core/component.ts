import { componentScope, type ComponentScope } from "../adapters/board.ts";
import { fetchMain, gh, git, ownMerge, requireCondition } from "../adapters/git.ts";
import { ciRun, viewPr, type PullRequest } from "../adapters/github.ts";
import type { OrcaRunner } from "../adapters/orca.ts";
import {
  componentCode,
  componentState,
  lastComponentApproval,
  recordComponentAsked,
  recordComponentDecision,
} from "./approvals.ts";
import { askCode, ownerAnswer, type Ask } from "./ask.ts";
import { loadBaseConfig, type ServoConfig } from "./config.ts";
import { acquireLease, releaseOwnLease } from "./resources.ts";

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

function requireNotDeclined(root: string, scope: ComponentScope): void {
  const { component } = scope;
  requireCondition(
    componentState(root, scope) !== "declined",
    `The owner answered "Not now" to this version of component #${component}. They can still approve it in a terminal: servo greenflag --component ${component}.`,
  );
}

/** Return the question about the component's current version, and record that it was asked. */
export function componentAsk(root: string, component: number): Ask {
  const scope = currentScope(root, component);
  requireCondition(
    componentState(root, scope) !== "approved",
    `Component #${component} is already approved as it is.`,
  );
  requireNotDeclined(root, scope);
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

/** A pull request that changes a component's spec, and what an approval covers once it is merged. */
interface SpecPr {
  pr: PullRequest;
  scope: ComponentScope;
  /** What merging it changes on the default branch. Empty once it is merged. */
  files: string[];
}

/** Return the files that differ between two trees, or refuse one that isn't a plain file of the specs folder. */
function specFiles(root: string, config: ServoConfig, from: string, to: string): string[] {
  const { specsDir, protectedRules, forbiddenDelivery } = config.paths;
  const inside = (file: string, dir: string): boolean =>
    file === dir || file.startsWith(`${dir.replace(/\/+$/, "")}/`);
  const options = ["--raw", "--no-renames", "--ignore-submodules=none", "-z"];
  // Each entry is ":<old mode> <new mode> …", NUL, its path, NUL.
  const entries = git(root, "diff", ...options, from, to).matchAll(
    /:\d+ (\d+) [^\0]*\0([^\0]+)\0/g,
  );
  return Array.from(entries, ([, newMode, file = ""]) => {
    requireCondition(
      inside(file, specsDir) &&
        ![...protectedRules, ...forbiddenDelivery].some((rule) => inside(file, rule)),
      `Servo merges only a PR that changes nothing outside ${specsDir}, and this one changes ${file}. The owner can merge it by hand.`,
    );
    requireCondition(
      newMode === "100644" || newMode === "000000",
      `${file} isn't a plain file (mode ${newMode}), so Servo doesn't merge this PR.`,
    );
    return file;
  });
}

function readSpecPr(root: string, component: number, number: number): SpecPr {
  fetchMain(root, loadBaseConfig(root).defaultBranch);
  const config = loadBaseConfig(root);
  const { defaultBranch } = config;
  const pr = viewPr(root, number);
  const { headRefOid: commit } = pr;
  requireCondition(!pr.isCrossRepository, `PR #${number} is from a fork.`);
  requireCondition(
    pr.baseRefName === defaultBranch,
    `PR #${number} doesn't target ${defaultBranch}.`,
  );
  requireCondition(pr.state !== "CLOSED", `PR #${number} is closed.`);
  if (pr.state === "MERGED") {
    return { pr, scope: componentScope(root, component, config), files: [] };
  }
  requireCondition(!pr.isDraft, `PR #${number} is a draft.`);

  git(root, "fetch", "origin", `refs/pull/${number}/head`);
  const main = git(root, "rev-parse", `origin/${defaultBranch}`).trim();
  const tree = ownMerge(root, main, commit);
  requireCondition(tree !== null, `PR #${number} has a conflict with ${defaultBranch}.`);
  const files = specFiles(root, config, main, tree);
  const scope = componentScope(root, component, config, { tree, commit });
  requireCondition(
    files.includes(scope.specPath),
    `PR #${number} doesn't change ${scope.specPath}, the spec of component #${component}.`,
  );
  const ci = ciRun(root, commit, config.ci.workflow);
  requireCondition(
    ci?.status === "completed" && ci.conclusion === "success",
    `CI hasn't passed for commit ${commit.slice(0, 8)} of PR #${number} (${ci ? (ci.conclusion ?? ci.status) : "no run yet"}).`,
  );
  return { pr, scope, files };
}

/** The code changes with the commit and with everything that the approval covers. */
function buildSpecPrAsk(root: string, { pr, scope, files }: SpecPr): Ask {
  const code = askCode(["spec-pr", componentCode(root, scope), pr.number, pr.headRefOid]);
  const others = files.filter((file) => file !== scope.specPath);
  return {
    code,
    comment: [
      `${pr.url} changes the spec of this component. "Approve" merges it and approves the new version.`,
      "",
      `Commit: ${pr.headRefOid.slice(0, 8)}`,
      ...(others.length > 0
        ? [`It also changes: ${others.map((file) => `\`${file}\``).join(", ")}`]
        : []),
      "",
      buildAsk(root, scope).comment,
    ].join("\n"),
    question: `Merge PR #${pr.number} and approve component #${scope.component}, version ${code}?`,
    options: [
      { label: "Approve", detail: "Servo merges the PR, then builds and merges these cards" },
      { label: "Not now", detail: "The PR stays open, and the cards keep the old version" },
    ],
  };
}

/**
 * Return the question about merging a spec PR and approving the version it brings. It isn't recorded
 * as asked: if the owner merges by hand instead, the version is still asked about as usual.
 */
export function specPrAsk(root: string, component: number, number: number): Ask {
  const change = readSpecPr(root, component, number);
  requireCondition(
    change.pr.state === "OPEN",
    `PR #${number} is already merged. Ask about the component: servo greenflag --component ${component} --ask.`,
  );
  requireNotDeclined(root, change.scope);
  return buildSpecPrAsk(root, change);
}

function mergeSpecPr(root: string, { number, headRefOid }: PullRequest): void {
  const lease = acquireLease(root, "land");
  try {
    gh(root, "pr", "merge", String(number), "--merge", "--match-head-commit", headRefOid);
  } finally {
    if (!lease.reused) {
      releaseOwnLease(root, "land");
    }
  }
  const { state } = viewPr(root, number);
  requireCondition(state === "MERGED", `GitHub didn't report PR #${number} as merged.`);
}

/**
 * Verify the owner's answer about the PR's current commit. On "Approve", merge it and approve the
 * version that is then on the default branch. Running it again finishes what a stop left undone.
 */
export function specPrAnswer(
  root: string,
  component: number,
  number: number,
  itemId: string,
  options?: { runner?: OrcaRunner },
): ComponentDecision {
  const change = readSpecPr(root, component, number);
  const ask = buildSpecPrAsk(root, change);
  const answer = ownerAnswer(itemId, ask, options);
  const approved = answer.label === ask.options[0]!.label;
  if (approved && change.pr.state === "OPEN") {
    mergeSpecPr(root, change.pr);
    requireCondition(
      componentCode(root, currentScope(root, component)) === componentCode(root, change.scope),
      `PR #${number} is merged, but component #${component} changed meanwhile, so its new version isn't approved. Ask again: servo greenflag --component ${component} --ask.`,
    );
  }
  const decision = recordComponentDecision(root, change.scope, {
    source: "phone",
    approved,
    answer,
  });
  return { component, code: ask.code, decision };
}
