import { existsSync, lstatSync, readdirSync } from "node:fs";
import { join } from "node:path";

import { git, requireCondition } from "./git.ts";

/** `error` names the cause, such as a missing program, a timeout or codegraph's own message. */
export type CodegraphRunner = (
  root: string,
  args: readonly string[],
) => { ok: true } | { ok: false; error: string };

const INIT_TIMEOUT_MS = 120_000;
const SYNC_TIMEOUT_MS = 60_000;

/** The line that says what went wrong. `codegraph init` prints a banner before it. */
function failureLine(output: string): string {
  const lines = Bun.stripANSI(output)
    .split(/\r?\n/)
    .map((line) =>
      line
        .replace(/^[^\p{L}\p{N}]+/u, "")
        .trim()
        .replace(/\.+$/, ""),
    )
    .filter(Boolean);
  const line = lines.find((entry) => entry.includes("Failed")) ?? lines[0] ?? "no message";
  return line.replace(/^Failed: /, "");
}

const runCodegraph: CodegraphRunner = (root, args) => {
  const command = `codegraph ${args[0]}`;
  const timeout = args[0] === "init" ? INIT_TIMEOUT_MS : SYNC_TIMEOUT_MS;
  let result;
  try {
    result = Bun.spawnSync(["codegraph", ...args], {
      cwd: root,
      env: process.env,
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout,
    });
  } catch (error) {
    const missing = (error as NodeJS.ErrnoException).code === "ENOENT";
    return {
      ok: false,
      error: missing ? "codegraph is not installed" : `${command} failed: ${String(error)}`,
    };
  }
  if (result.exitedDueToTimeout) {
    return { ok: false, error: `${command} took longer than ${timeout / 1000} s` };
  }
  if (result.exitCode !== 0) {
    return {
      ok: false,
      error: `${command} failed: ${failureLine(`${result.stderr}\n${result.stdout}`)}`,
    };
  }
  return { ok: true };
};

/** A repo opts in by tracking `.codegraph` as a folder. A symlink there could lead anywhere. */
export function usesCodegraph(root: string): boolean {
  return git(root, "ls-tree", "HEAD", "--", ".codegraph").startsWith("040000 ");
}

/** A symlink in the index folder, which a branch can commit, and which codegraph would write through. */
function symlinkIn(root: string): string | null {
  const folder = join(root, ".codegraph");
  const stat = lstatSync(folder, { throwIfNoEntry: false });
  if (stat === undefined || stat.isSymbolicLink()) {
    return stat === undefined ? null : ".codegraph";
  }
  const link = readdirSync(folder, { withFileTypes: true }).find((entry) => entry.isSymbolicLink());
  return link === undefined ? null : `.codegraph/${link.name}`;
}

/** Bring the index of this checkout up to date, or build it. Throws with the cause. */
export function refreshIndex(root: string, runner: CodegraphRunner = runCodegraph): void {
  const link = symlinkIn(root);
  requireCondition(
    link === null,
    `This repo needs a CodeGraph index, but ${link} is a symlink, which codegraph would write through.`,
  );
  const exists = existsSync(join(root, ".codegraph", "codegraph.db"));
  // Without --quiet, because codegraph then keeps the reason of a failure to itself.
  const result = runner(root, [exists ? "sync" : "init"]);
  requireCondition(
    result.ok,
    `This repo needs a CodeGraph index, but ${result.ok ? "" : result.error}.`,
  );
}
