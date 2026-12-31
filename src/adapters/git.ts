const TIMEOUT_MS = 120_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const SUBPROCESS_ENV_OVERRIDES = {
  GIT_TERMINAL_PROMPT: "0",
  GIT_OPTIONAL_LOCKS: "0",
  GH_PROMPT_DISABLED: "1",
} as const;

const LOCK_RACE_PATTERN = /\.lock|cannot lock ref|Another git process/i;

interface ExecOutcome {
  status: number;
  stdout: string;
  stderr: string;
}

function formatCommandError(command: string, args: readonly string[], detail: string): Error {
  const cleanDetail = detail.trim().replace(/\s+/g, " ");
  const suffix = cleanDetail.length > 0 ? `: ${cleanDetail}` : "";
  return new Error(`Command "${command} ${args.join(" ")}" failed${suffix}.`);
}

function runSubprocess(
  command: string,
  root: string,
  args: readonly string[],
  input?: string,
): ExecOutcome {
  const result = Bun.spawnSync([command, ...args], {
    cwd: root,
    stdin: input !== undefined ? Buffer.from(input, "utf8") : "ignore",
    stdout: "pipe",
    stderr: "pipe",
    timeout: TIMEOUT_MS,
    maxBuffer: MAX_BUFFER_BYTES,
    env: { ...process.env, ...SUBPROCESS_ENV_OVERRIDES },
  });
  if (result.exitCode === null) {
    const detail = result.signalCode
      ? `terminated by signal ${result.signalCode}`
      : `timed out after ${TIMEOUT_MS}ms`;
    throw formatCommandError(command, args, detail);
  }
  return {
    status: result.exitCode,
    stdout: result.stdout.toString("utf8"),
    stderr: result.stderr.toString("utf8"),
  };
}

/** Run a git command in `root` and return trimmed trailing-newline stdout. */
export function git(root: string, ...args: string[]): string {
  const outcome = runSubprocess("git", root, args);
  if (outcome.status !== 0) {
    throw formatCommandError("git", args, outcome.stderr || outcome.stdout);
  }
  return outcome.stdout.trimEnd();
}

/** Run a gh CLI command in `root` and return trimmed trailing-newline stdout. */
export function gh(root: string, ...args: string[]): string {
  const outcome = runSubprocess("gh", root, args);
  if (outcome.status !== 0) {
    throw formatCommandError("gh", args, outcome.stderr || outcome.stdout);
  }
  return outcome.stdout.trimEnd();
}

/** Run a gh CLI command in `root` with UTF-8 `input` piped to stdin and return trimmed stdout. */
export function ghWithInput(root: string, input: string, ...args: string[]): string {
  const outcome = runSubprocess("gh", root, args, input);
  if (outcome.status !== 0) {
    throw formatCommandError("gh", args, outcome.stderr || outcome.stdout);
  }
  return outcome.stdout.trimEnd();
}

/** Fetch `defaultBranch` from `origin`, retrying once on transient git lock races. */
export function fetchMain(root: string, defaultBranch = "main"): void {
  try {
    git(root, "fetch", "origin", defaultBranch);
  } catch (err: unknown) {
    if (err instanceof Error && LOCK_RACE_PATTERN.test(err.message)) {
      git(root, "fetch", "origin", defaultBranch);
      return;
    }
    throw err;
  }
}

/** Compute an in-memory merge tree SHA for `ours` and `theirs`, or `null` on conflict. */
export function ownMerge(root: string, ours: string, theirs: string): string | null {
  const outcome = runSubprocess("git", root, ["merge-tree", "--write-tree", ours, theirs]);
  if (outcome.status === 0) {
    const treeHash = outcome.stdout.split(/\r?\n/, 1)[0]?.trim() ?? "";
    requireCondition(treeHash.length > 0, "Git merge-tree returned an empty tree hash.");
    return treeHash;
  }
  if (outcome.status === 1) {
    return null;
  }
  throw formatCommandError(
    "git",
    ["merge-tree", "--write-tree", ours, theirs],
    outcome.stderr || outcome.stdout,
  );
}

/** The files that Git can't merge by itself, including those that one side deleted. */
export function mergeConflicts(root: string, ours: string, theirs: string): string[] {
  const args = ["merge-tree", "--write-tree", "--name-only", "--no-messages", "-z", ours, theirs];
  const outcome = runSubprocess("git", root, args);
  if (outcome.status !== 0 && outcome.status !== 1) {
    throw formatCommandError("git", args, outcome.stderr || outcome.stdout);
  }
  return outcome.stdout.split("\0").slice(1).filter(Boolean);
}

/** Return the current HEAD commit SHA in `root`. */
export function head(root: string): string {
  return git(root, "rev-parse", "HEAD").trim();
}

/** Return the current branch name (or `"HEAD"` when detached) in `root`. */
export function branch(root: string): string {
  return git(root, "rev-parse", "--abbrev-ref", "HEAD").trim();
}

/** Return true when the working tree and index in `root` have no changes or untracked files. */
export function isClean(root: string): boolean {
  return git(root, "status", "--porcelain").trim().length === 0;
}

/** Return true when `older` is an ancestor of `newer` in `root`. */
export function isAncestor(root: string, older: string, newer: string): boolean {
  const outcome = runSubprocess("git", root, ["merge-base", "--is-ancestor", older, newer]);
  if (outcome.status === 0) {
    return true;
  }
  if (outcome.status === 1) {
    return false;
  }
  throw formatCommandError(
    "git",
    ["merge-base", "--is-ancestor", older, newer],
    outcome.stderr || outcome.stdout,
  );
}

/** Assert an invariant condition or throw an Error with a plain-English refusal message. */
export function requireCondition(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(message);
  }
}
