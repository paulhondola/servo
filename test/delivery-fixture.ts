import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { repoKey } from "../src/core/approvals.ts";
import { withWritableResourcesDb } from "../src/core/resources.ts";
import { BASE_LIMITS, save, type Run } from "../src/core/run.ts";
import { registerCurrentWorkspace, stateDirectory } from "../src/core/workspace.ts";

export const NOW = new Date("2026-12-31T12:00:00.000Z");

let tempRoots: string[] = [];
let savedStateHome: string | undefined;
let savedPath: string | undefined;

export function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

/** Point Servo at an empty state folder. Pair it with `resetState` in `afterEach`. */
export function freshState(): void {
  savedStateHome = process.env.SERVO_STATE_HOME;
  savedPath = process.env.PATH;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
}

export function resetState(): void {
  process.env.PATH = savedPath;
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
}

export function minutesBefore(minutes: number, from: Date = NOW): Date {
  return new Date(from.getTime() - minutes * 60_000);
}

export function commitFile(root: string, path: string, content: string): string {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content, "utf8");
  git(root, "add", path);
  git(root, "commit", "-m", `write ${path}`);
  return head(root);
}

/** A repository with a bare origin and `files` on its default branch. */
export function createRepo(files: Record<string, string> = {}): string {
  const origin = makeTempDir("servo-origin-");
  git(origin, "init", "--bare", "-b", "main");
  const root = makeTempDir("servo-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  for (const [path, content] of Object.entries({ "README.md": "# Demo\n", ...files })) {
    commitFile(root, path, content);
  }
  git(root, "push", "-q", "-u", "origin", "main");
  return root;
}

/** A registered worktree without a run. */
export function createWorktree(repo: string, slug: string, card?: string): string {
  const worktree = join(makeTempDir(`servo-wt-${slug}-`), slug);
  git(repo, "worktree", "add", "-q", "-b", `feat/${slug}`, worktree, "main");
  registerCurrentWorkspace(worktree, { mode: "full", ...(card ? { card } : {}) });
  return realpathSync(worktree);
}

/** A worktree with an unfinished run whose newest history entry is from `lastEntry`. */
export function createDelivery(
  repo: string,
  slug: string,
  options: { card?: string; item?: string | null; lastEntry?: Date; change?: Partial<Run> } = {},
): string {
  const worktree = createWorktree(repo, slug, options.card);
  const { item = "7", lastEntry = NOW } = options;
  save(worktree, {
    mode: "full",
    spec: "docs/specs/shared.md",
    ...(item === null ? {} : { itemId: item }),
    ...(options.card ? { card: options.card } : {}),
    allowedRuleFiles: [],
    reviewPlan: false,
    planReviewed: false,
    autoMerge: true,
    branch: `feat/${slug}`,
    base: head(worktree),
    start: head(worktree),
    head: head(worktree),
    rounds: {
      plan: { heads: [], limit: BASE_LIMITS.plan },
      ci: { heads: [], limit: BASE_LIMITS.ci },
      review: { heads: [], limit: BASE_LIMITS.review },
    },
    notes: [],
    ci: null,
    review: null,
    done: false,
    historyFile: `${slug}.jsonl`,
    ...options.change,
  });
  writeHistory(worktree, slug, lastEntry);
  return worktree;
}

export function writeHistory(
  worktree: string,
  slug: string,
  at: Date,
  extra: { refused?: string } = {},
): void {
  const entry = { at: at.toISOString(), head: head(worktree), command: ["start"], ...extra };
  writeFileSync(
    join(stateDirectory(worktree), `${slug}.jsonl`),
    `${JSON.stringify(entry)}\n`,
    "utf8",
  );
}

/** A run whose planner was dispatched. */
export const PLANNED: Partial<Run> = {
  dispatches: [{ dispatchId: "d1", step: "plan", role: "planner", recordedAt: NOW.toISOString() }],
};

/** Mark a waiting card as `servo unpark` does while no slot is free. */
export function markAnswered(worktree: string, at: Date = NOW): void {
  withWritableResourcesDb((db) =>
    db
      .prepare("UPDATE waiting_cards SET answered_at = ? WHERE worktree_path = ?")
      .run(at.toISOString(), realpathSync(worktree)),
  );
}

/** Store a reservation of the main job as an earlier `servo next` would have. */
export function insertAction(
  repo: string,
  action: { kind: string; key?: string; card?: number; worktree?: string; at?: Date },
): void {
  withWritableResourcesDb((db) => {
    db.prepare(
      `INSERT INTO next_actions (repo_root, job, key, kind, mark, card, worktree_path, reserved_at)
       VALUES (?, 'main', ?, ?, '', ?, ?, ?)`,
    ).run(
      repoKey(repo),
      action.key ?? "key",
      action.kind,
      action.card ?? null,
      action.worktree ?? null,
      (action.at ?? NOW).toISOString(),
    );
  });
}

export interface BoardCard {
  number: number;
  title: string;
  status?: string;
  priority?: string;
  labels?: string[];
  closed?: boolean;
  blockedBy?: number[];
  /** The number of its component. */
  parent?: number;
  /** Who wrote the issue, if not the board's owner. */
  author?: string;
}

export interface Board {
  /** Component number to the text of its issue. */
  components: Record<number, string>;
  cards: BoardCard[];
  /** `gh` fails when a query is about this: "project", "bugs", "view", or an issue number. */
  fail?: string;
  /** What `gh issue view` prints when it fails. */
  error?: string;
  /** Issues that GitHub no longer has. */
  gone?: number[];
  pageSize?: number;
}

export const BOARD_CONFIG = [
  "[github.board]",
  "enabled = true",
  "project_number = 6",
  'owner = "octocat"',
  'exclusive_labels = ["page"]',
  "",
].join("\n");

const FAKE_GH = `#!/usr/bin/env bun
import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
const dir = dirname(import.meta.path);
const args = process.argv.slice(2);
if (args[0] === "repo") {
  console.log('{"owner":{"login":"octocat"},"name":"demo"}');
  process.exit(0);
}
const board = JSON.parse(readFileSync(join(dir, "board.json"), "utf8"));
if (args[0] === "issue" && args[1] === "view") {
  if (board.fail === "view") {
    console.error(board.error ?? "HTTP 502: Bad Gateway");
    process.exit(1);
  }
  const found = board.cards.find((card) => card.number === Number(args[2]));
  if (!found || board.gone?.includes(found.number)) {
    console.error("GraphQL: Could not resolve to an issue or pull request with the number of " + args[2] + ". (repository.issue)");
    process.exit(1);
  }
  const { closed } = found;
  console.log(JSON.stringify({ state: closed ? "CLOSED" : "OPEN", closedAt: closed ? "2026-12-31T11:59:00Z" : null }));
  process.exit(0);
}
if (args[0] === "issue") {
  appendFileSync(join(dir, "calls.log"), "bugs\\n");
  if (board.fail === "bugs") {
    console.error("HTTP 502: Bad Gateway");
    process.exit(1);
  }
  const label = args[args.indexOf("--label") + 1];
  console.log(JSON.stringify(board.cards
    .filter((card) => !card.closed && card.labels?.includes(label))
    .map(({ number, title, labels, author, parent, blockedBy }) => ({
      number, title, body: "", parent: parent ? { number: parent } : null,
      blockedBy: { nodes: (blockedBy ?? []).map((number) => ({ number, state: "OPEN" })) }, labels: labels.map((name) => ({ name })), author: { login: author ?? "octocat" },
    }))));
  process.exit(0);
}
const vars = Object.fromEntries(args.filter((a) => a.includes("=")).map((a) => {
  const i = a.indexOf("=");
  return [a.slice(0, i), a.slice(i + 1)];
}));
const about = vars.query.includes("projectV2(") ? "project" : vars.number;
appendFileSync(join(dir, "calls.log"), about + "\\n");
if (board.fail === about) {
  console.error("HTTP 502: Bad Gateway");
  process.exit(1);
}
const names = (list) => ({ nodes: (list ?? []).map((name) => ({ name })) });
const node = (card) => ({
  id: "I" + card.number, number: card.number, title: card.title, body: "", url: "https://example.test/" + card.number,
  state: card.closed ? "CLOSED" : "OPEN", labels: names(card.labels), comments: { nodes: [] },
  blockedBy: { nodes: (card.blockedBy ?? []).map((number) => ({ number, state: "OPEN", url: "" })) },
  blocking: { nodes: [] },
});
const component = (number) => {
  const children = board.cards.filter((card) => card.parent === Number(number)).map(node);
  return {
    id: "C" + number, number: Number(number), title: "Component " + number, state: "OPEN",
    body: board.components[number], labels: names(["component"]), comments: { nodes: [] },
    subIssues: { totalCount: children.length, nodes: children },
  };
};
let data;
if (about === "project") {
  const size = board.pageSize ?? 100;
  const from = Number(vars.cursor ?? 0);
  const all = board.cards;
  const field = (name, value) => (value ? [{ name: value, field: { name } }] : []);
  data = { user: { projectV2: {
    id: "P", fields: { nodes: [{ id: "F", name: "Status", options: [] }] },
    items: {
      pageInfo: { hasNextPage: from + size < all.length, endCursor: String(from + size) },
      nodes: all.slice(from, from + size).map((card) => ({
        id: "T" + card.number,
        fieldValues: { nodes: [...field("Status", card.status), ...field("Priority", card.priority)] },
        content: { ...node(card), repository: { owner: { login: "octocat" }, name: "demo" } },
      })),
    },
  } } };
} else {
  const card = board.cards.find((entry) => entry.number === Number(about));
  if (board.gone?.includes(Number(about))) {
    console.error("gh: Could not resolve to an Issue with the number of " + about + ".");
    process.exit(1);
  }
  const issue = card
    ? { ...node(card), subIssues: { totalCount: 0, nodes: [] }, parent: card.parent ? component(card.parent) : null }
    : component(about);
  data = { repository: { issue } };
}
console.log(JSON.stringify({ data }));
`;

/** Put a `gh` first on the PATH that answers from the board last passed to `publish`. */
export function installBoard(board: Board): {
  publish: (next: Board) => void;
  calls: () => string[];
} {
  const bin = makeTempDir("servo-gh-");
  const publish = (next: Board): void =>
    writeFileSync(join(bin, "board.json"), JSON.stringify(next));
  publish(board);
  writeFileSync(join(bin, "gh"), FAKE_GH);
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${process.env.PATH ?? ""}`;
  const log = join(bin, "calls.log");
  return {
    publish,
    calls: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

/** A shared spec that names one card for each key. */
export function sharedSpec(...keys: string[]): string {
  const items = keys.map((key, index) => `${index + 1}. \`${key}\`: works.`);
  return [
    "# Shared Spec",
    "",
    "**Rule files changed:** none",
    "",
    "## Must",
    "",
    ...items,
    "",
  ].join("\n");
}
