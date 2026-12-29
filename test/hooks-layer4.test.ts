import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { runHooks, type HookContext } from "../src/adapters/hooks.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const PONYTAIL_HOOK = join(REPO_ROOT, "examples", "ponytail-debt.hook.ts");
const UI_HOOK = join(REPO_ROOT, "examples", "ui-anti-slop.hook.ts");
const bunExe = JSON.stringify(process.execPath);

const tempDirs: string[] = [];

function makeTempDir(prefix = "servo-hooks-l4-"): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd,
    stdout: "pipe",
    stderr: "pipe",
  });
  if (result.exitCode !== 0) {
    throw new Error(
      `git ${args.join(" ")} failed: ${result.stderr.toString("utf8") || result.stdout.toString("utf8")}`,
    );
  }
  return result.stdout.toString("utf8").trim();
}

function writeRel(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function initRepo(baseFiles: Record<string, string>): { root: string; base: string } {
  const root = makeTempDir();
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");

  for (const [relPath, content] of Object.entries(baseFiles)) {
    writeRel(root, relPath, content);
  }
  git(root, "add", ".");
  git(root, "commit", "-m", "base commit");
  const base = git(root, "rev-parse", "HEAD");
  git(root, "checkout", "-b", "feat/work");
  return { root, base };
}

function commitChanges(root: string, files: Record<string, string>, message = "work"): string {
  for (const [relPath, content] of Object.entries(files)) {
    writeRel(root, relPath, content);
  }
  git(root, "add", ".");
  git(root, "commit", "-m", message);
  return git(root, "rev-parse", "HEAD");
}

function hookCommand(scriptPath: string): string {
  return `${bunExe} ${JSON.stringify(scriptPath)}`;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("ponytail-debt.hook.ts", () => {
  test("ponytail-debt hook passes clean code and emits warnings for well-formed shortcut:/ponytail: comments", () => {
    const { root, base } = initRepo({
      "src/legacy.ts": [
        "// TODO: pre-existing debt on base branch",
        "export const old = 1;",
        "",
      ].join("\n"),
    });

    const head = commitChanges(root, {
      "src/legacy.ts": [
        "// TODO: pre-existing debt on base branch",
        "export const old = 1;",
        "export const next = 2;",
        "",
      ].join("\n"),
      "src/cache.ts": [
        "// shortcut: cache in memory until worker count exceeds 20",
        "export const cache = new Map<string, string>();",
        "// ponytail: single-threaded queue avoids mutex overhead here",
        "export const queue: string[] = [];",
        "",
      ].join("\n"),
    });

    const ctx: HookContext = {
      root,
      branch: "feat/work",
      head,
      base,
      target: "main",
    };

    const result = runHooks(root, [hookCommand(PONYTAIL_HOOK)], ctx);
    expect(result.failures).toEqual([]);
    expect(result.conflicts).toEqual([]);
    expect(result.warnings.length).toBe(2);
    expect(result.warnings[0]).toContain("src/cache.ts:1:");
    expect(result.warnings[0]).toContain("shortcut:");
    expect(result.warnings[1]).toContain("src/cache.ts:3:");
    expect(result.warnings[1]).toContain("ponytail:");
  });

  test("ponytail-debt hook does not treat CSS custom properties starting with -- as comments", () => {
    const { root, base } = initRepo({
      "src/theme.css": ":root { color: black; }\n",
    });

    const head = commitChanges(root, {
      "src/theme.css": [":root {", "  --nav-shortcut: none;", "}", ""].join("\n"),
    });

    const result = runHooks(root, [hookCommand(PONYTAIL_HOOK)], {
      root,
      branch: "feat/work",
      head,
      base,
      target: "main",
    });

    expect(result).toEqual({ warnings: [], conflicts: [], failures: [] });
  });

  test("ponytail-debt hook fails closed on bare shortcut:, untracked TODO/FIXME/HACK, and unexplained @ts-ignore / eslint-disable", () => {
    const { root, base } = initRepo({
      "src/base.ts": "export const base = true;\n",
    });

    const head = commitChanges(root, {
      "src/bad.ts": [
        "// shortcut:",
        "// shortcut: too short",
        "// TODO: clean this up later",
        "// FIXME: broken edge case",
        "// HACK: quick patch",
        "// XXX: scary assumption",
        "// @ts-ignore",
        "// @ts-nocheck",
        "// eslint-disable-next-line no-console",
        "// TODO(#42): follow up",
        "// @ts-ignore -- third-party typedef mismatch",
        "// eslint-disable-next-line no-console // structured CLI output",
        "export const ok = 1;",
        "",
      ].join("\n"),
      "docs/notes.md": ["// TODO: ignored in markdown", "// shortcut:", "// @ts-ignore", ""].join(
        "\n",
      ),
      "test/foo.test.ts": [
        "// TODO: ignored in tests",
        "// FIXME: also ignored in tests",
        "// @ts-ignore",
        "",
      ].join("\n"),
    });

    const result = runHooks(root, [hookCommand(PONYTAIL_HOOK)], {
      root,
      branch: "feat/work",
      head,
      base,
      target: "main",
    });

    expect(result.failures).toEqual([]);
    expect(result.conflicts.length).toBe(9);
    for (let line = 1; line <= 9; line += 1) {
      expect(
        result.conflicts.some((entry) => entry.includes(`src/bad.ts:${line}:`)),
        `Expected conflict for src/bad.ts:${line}, got: ${JSON.stringify(result.conflicts)}`,
      ).toBe(true);
    }
    expect(result.conflicts.some((entry) => entry.includes("docs/notes.md"))).toBe(false);
    expect(result.conflicts.some((entry) => entry.includes("test/foo.test.ts"))).toBe(false);
    expect(result.conflicts.some((entry) => entry.includes("src/bad.ts:10:"))).toBe(false);
    expect(result.conflicts.some((entry) => entry.includes("src/bad.ts:11:"))).toBe(false);
    expect(result.conflicts.some((entry) => entry.includes("src/bad.ts:12:"))).toBe(false);
  });
});

describe("ui-anti-slop.hook.ts", () => {
  test("ui-anti-slop hook exits ok immediately when no UI files changed", () => {
    const { root, base } = initRepo({
      "src/app.ts": "export const x = 1;\n",
      "src/styles.css": ".old { outline: none; }\n",
    });

    const head = commitChanges(root, {
      "src/app.ts": "export const x = 2;\nexport const y = 'transition-all';\n",
    });

    const result = runHooks(root, [hookCommand(UI_HOOK)], {
      root,
      branch: "feat/work",
      head,
      base,
      target: "main",
    });

    expect(result).toEqual({ warnings: [], conflicts: [], failures: [] });
  });

  test("ui-anti-slop hook fails closed on outline: none, transition: all, transition-all, clickable <div> without role=, and raw 100vh without dvh/svh", () => {
    const { root, base } = initRepo({
      "web/base.css": [
        ".legacy-outline { outline: none; }",
        ".deleted-trap { height: 100vh; }",
        ".kept { color: black; }",
        "",
      ].join("\n"),
    });

    const head = commitChanges(root, {
      "web/base.css": [
        ".legacy-outline { outline: none; }",
        ".kept { color: blue; }",
        ".no-ring { outline: none; }",
        ".bad-anim { transition: all 200ms ease; }",
        ".trap { height: 100vh; }",
        ".safe-focus:focus-visible { outline: none; box-shadow: 0 0 0 2px currentColor; }",
        ".safe-vh { height: 100vh; height: 100dvh; }",
        "",
      ].join("\n"),
      "web/Card.tsx": [
        "export function Card() {",
        "  return (",
        '    <div className="transition-all" onClick={() => console.log("hi")}>',
        '      <div onClick={() => console.log("ok")} role="button">Accessible</div>',
        "      <span on:click={save}>Legacy click</span>",
        '      <button onClick={() => console.log("native")}>Native</button>',
        "    </div>",
        "  );",
        "}",
        "",
      ].join("\n"),
      "web/Card.test.tsx": [
        'export const fixture = <div className="transition-all" onClick={() => {}} />;',
        "",
      ].join("\n"),
      "web/Card.stories.tsx": [
        'export const Story = () => <div className="transition-all" onClick={() => {}} />;',
        "",
      ].join("\n"),
    });

    const result = runHooks(root, [hookCommand(UI_HOOK)], {
      root,
      branch: "feat/work",
      head,
      base,
      target: "main",
    });

    expect(result.failures).toEqual([]);
    expect(result.warnings).toEqual([]);
    // Unchanged base line and safe alternatives must be ignored
    expect(result.conflicts.some((c) => c.includes("web/base.css:1:"))).toBe(false);
    expect(result.conflicts.some((c) => c.includes("web/base.css:6:"))).toBe(false);
    expect(result.conflicts.some((c) => c.includes("web/base.css:7:"))).toBe(false);
    expect(result.conflicts.some((c) => c.includes("web/Card.tsx:4:"))).toBe(false);
    expect(result.conflicts.some((c) => c.includes("web/Card.tsx:6:"))).toBe(false);
    expect(result.conflicts.some((c) => c.includes("web/Card.test.tsx"))).toBe(false);
    expect(result.conflicts.some((c) => c.includes("web/Card.stories.tsx"))).toBe(false);

    // Exact violations
    expect(result.conflicts.some((c) => c.includes("web/base.css:3:"))).toBe(true);
    expect(result.conflicts.some((c) => c.includes("web/base.css:4:"))).toBe(true);
    expect(result.conflicts.some((c) => c.includes("web/base.css:5:"))).toBe(true);
    // Card.tsx line 3 violates both transition-all and clickable div without role=
    expect(result.conflicts.filter((c) => c.includes("web/Card.tsx:3:")).length).toBe(2);
    expect(result.conflicts.some((c) => c.includes("web/Card.tsx:5:"))).toBe(true);
  });

  test("ui-anti-slop hook downgrades findings to warnings when accompanied by servo-ui-ok: <reason>", () => {
    const { root, base } = initRepo({
      "web/panel.css": ".panel { display: block; }\n",
    });

    const head = commitChanges(root, {
      "web/panel.css": [
        ".panel { display: block; }",
        ".custom-focus { outline: none; } /* servo-ui-ok: custom ring drawn by parent container */",
        "/* servo-ui-ok: full-bleed desktop splash screen only */",
        ".splash { min-height: 100vh; }",
        "/* servo-ui-ok: short */",
        ".still-bad { transition: all 0.2s; }",
        "/* servo-ui-ok: a      b */",
        ".padded-short { outline: none; }",
        "",
      ].join("\n"),
    });

    const result = runHooks(root, [hookCommand(UI_HOOK)], {
      root,
      branch: "feat/work",
      head,
      base,
      target: "main",
    });

    expect(result.failures).toEqual([]);
    expect(result.warnings.length).toBe(2);
    expect(result.warnings.some((w) => w.includes("web/panel.css:2:"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("web/panel.css:4:"))).toBe(true);
    expect(result.conflicts.length).toBe(2);
    expect(result.conflicts.some((c) => c.includes("web/panel.css:6:"))).toBe(true);
    expect(result.conflicts.some((c) => c.includes("web/panel.css:8:"))).toBe(true);
  });
});
