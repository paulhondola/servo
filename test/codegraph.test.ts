import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { refreshIndex, usesCodegraph, type CodegraphRunner } from "../src/adapters/codegraph.ts";
import { git } from "../src/adapters/git.ts";

let tempRoots: string[] = [];
const savedPath = process.env.PATH;

afterEach(() => {
  process.env.PATH = savedPath;
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "servo-codegraph-"));
  tempRoots.push(dir);
  return dir;
}

function repo({ tracked }: { tracked: boolean }): string {
  const root = tempDir();
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(join(root, "README.md"), "# test\n");
  if (tracked) {
    mkdirSync(join(root, ".codegraph"));
    writeFileSync(join(root, ".codegraph", ".gitignore"), "*\n!.gitignore\n");
  }
  git(root, "add", ".");
  git(root, "commit", "-m", "init");
  return root;
}

const fake =
  (calls: string[][], result: ReturnType<CodegraphRunner> = { ok: true }): CodegraphRunner =>
  (_root, args) => {
    calls.push([...args]);
    return result;
  };

/** Put a `codegraph` with this shell body first in PATH. */
function installCodegraph(body: string): void {
  const bin = tempDir();
  writeFileSync(join(bin, "codegraph"), `#!/bin/sh\n${body}\n`, { mode: 0o755 });
  process.env.PATH = `${bin}:${savedPath}`;
}

test("only a tracked folder opts a repo in", () => {
  expect(usesCodegraph(repo({ tracked: true }))).toBe(true);

  const untracked = repo({ tracked: false });
  mkdirSync(join(untracked, ".codegraph"));
  writeFileSync(join(untracked, ".codegraph", "codegraph.db"), "x");
  expect(usesCodegraph(untracked)).toBe(false);

  const linked = repo({ tracked: false });
  symlinkSync("/tmp", join(linked, ".codegraph"));
  git(linked, "add", ".codegraph");
  git(linked, "commit", "-m", "link");
  expect(usesCodegraph(linked)).toBe(false);
});

test("a missing index is built, an existing one is refreshed", () => {
  const root = repo({ tracked: true });
  const calls: string[][] = [];
  refreshIndex(root, fake(calls));
  writeFileSync(join(root, ".codegraph", "codegraph.db"), "x");
  refreshIndex(root, fake(calls));
  expect(calls).toEqual([["init"], ["sync"]]);
});

test("codegraph never writes through a symlink", () => {
  const outside = join(tempDir(), "target");
  for (const name of ["codegraph.db", "codegraph.db-wal"]) {
    const root = repo({ tracked: true });
    symlinkSync(outside, join(root, ".codegraph", name));
    const calls: string[][] = [];
    expect(() => refreshIndex(root, fake(calls))).toThrow(`.codegraph/${name} is a symlink`);
    expect(calls).toEqual([]);
  }

  const swapped = repo({ tracked: true });
  rmSync(join(swapped, ".codegraph"), { recursive: true });
  symlinkSync(tempDir(), join(swapped, ".codegraph"));
  const calls: string[][] = [];
  expect(() => refreshIndex(swapped, fake(calls))).toThrow(".codegraph is a symlink");
  expect(calls).toEqual([]);
});

test("a failure names its cause", () => {
  const root = repo({ tracked: true });
  expect(() =>
    refreshIndex(root, fake([], { ok: false, error: "codegraph is not installed" })),
  ).toThrow("This repo needs a CodeGraph index, but codegraph is not installed.");
});

test("the cause comes from codegraph's own output, not from its banner", () => {
  const root = repo({ tracked: true });
  installCodegraph(
    `printf '┌  Initializing CodeGraph\\n│\\n\\033[31m■\\033[0m  Failed: disk full.\\n'; exit 1`,
  );
  expect(() => refreshIndex(root)).toThrow(
    "This repo needs a CodeGraph index, but codegraph init failed: disk full.",
  );

  installCodegraph(`echo '✗ no space' >&2; exit 1`);
  expect(() => refreshIndex(root)).toThrow("but codegraph init failed: no space.");
});

test("a program that isn't installed is named as such", () => {
  const root = repo({ tracked: true });
  // Git has to stay reachable, but nothing else.
  const bin = tempDir();
  symlinkSync(Bun.which("git")!, join(bin, "git"));
  process.env.PATH = bin;
  expect(() => refreshIndex(root)).toThrow("but codegraph is not installed.");
});
