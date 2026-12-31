import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { BASE_LIMITS, save, type Run } from "../src/core/run.ts";
import { registerCurrentWorkspace, stateDirectory } from "../src/core/workspace.ts";

export const NOW = new Date("2026-12-31T12:00:00.000Z");

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

export function makeTempDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempRoots.push(dir);
  return dir;
}

/** Point Servo at an empty state folder. Pair it with `resetState` in `afterEach`. */
export function freshState(): void {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
}

export function resetState(): void {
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
