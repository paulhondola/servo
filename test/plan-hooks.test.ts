import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runHooks, type HookContext } from "../src/adapters/hooks.ts";
import { cardKeys, extractTaskSection, parsePlan, parseSpec } from "../src/core/plan.ts";

const tempDirs: string[] = [];
const bunExe = JSON.stringify(process.execPath);

function makeTempDir(prefix = "servo-plan-hooks-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("cardKeys", () => {
  test("cardKeys reads numbered card lines of acceptance sections only", () => {
    const spec = [
      "# Shared",
      "## Design",
      "1. `score-sum`: a design note.",
      "## Acceptance: Must",
      "1. `card-a`: one.",
      "2. `Card-B`: two.",
      "3. `len(t) >= 100`: not a card.",
      "```",
      "4. `card-x`: an example.",
      "```",
      "## Acceptance: Later",
      "5. `card-a`: more.",
      "## Acceptance",
      "### Human-only",
      "6. `card-c`: a look.",
    ].join("\n");
    expect(cardKeys(spec)).toEqual(["card-a", "card-b", "card-c"]);
  });

  test("cardKeys reads numbered acceptance headings and every subsection below them", () => {
    const spec = [
      "## 5. Acceptance",
      "1. `card-a`: one.",
      "### 5.1 Second card",
      "2. `card-b`: two.",
      "## 6. Notes",
      "### Details",
      "3. `score-sum`: not a card.",
    ].join("\n");
    expect(cardKeys(spec)).toEqual(["card-a", "card-b"]);
  });
});

describe("parsePlan", () => {
  test("parses numbered tasks, ignores fenced checkboxes, normalizes body, and extracts all pre-Task-1 headers", () => {
    const planText = [
      "# Feature Plan",
      "",
      "**Rule files changed:** `AGENTS.md`, `.servo/config.toml`",
      "**Lands after:** `docs/plans/base.md`",
      "**Shared code:** `src/adapters/git.ts` helper",
      "**Card:** #42",
      "**Approved runs:** `bun test --e2e`",
      "**Takes over:** `#12 item 3`",
      "",
      "```markdown",
      "**Rule files changed:** `FENCED.md`",
      "**Card:** #999",
      "**Approved runs:** fenced run",
      "**Takes over:** fenced takeover",
      "- [ ] fenced pre-task box",
      "### Task 99: Fenced Fake Task",
      "- [x] fenced task box",
      "```",
      "",
      "- [ ] Stray box before task 1",
      "- [x] Stray ticked box before task 1",
      "",
      "### Task 1: First Task",
      "",
      "- [ ] Step one",
      "- [x] Step two",
      "  * [X] Substep three",
      "",
      "~~~ts",
      "- [x] inside tilde fence must stay untouched",
      "### Task 88: Inside Tilde Fence",
      "~~~",
      "",
      "````md",
      "```",
      "- [x] inside 4-backtick fence after 3-backtick line",
      "````",
      "",
      "Inline ```code``` should not open a fence.",
      "- [x] Real box after inline backticks",
      "",
      "### Task 2: Second Task",
      "",
      "**Rule files changed:** `IGNORED_AFTER_TASK_1.md`",
      "**Lands after:** `ignored-after-task-1`",
      "**Shared code:** ignored after task 1",
      "**Card:** #777",
      "**Approved runs:** ignored after task 1",
      "**Takes over:** ignored after task 1",
      "",
      "- [ ] Only step",
      "",
      "## Appendix",
      "",
      "- [ ] Stray box in appendix",
    ].join("\n");

    const parsed = parsePlan(planText);

    expect(parsed.headers).toEqual({
      ruleFiles: ["AGENTS.md", ".servo/config.toml"],
      landsAfter: ["docs/plans/base.md"],
      sharedCode: ["`src/adapters/git.ts` helper"],
      card: "#42",
      approvedRuns: ["`bun test --e2e`"],
      takesOver: ["`#12 item 3`"],
      fixes: [],
    });
    expect(parsed.stray).toBe(3);
    expect(parsed.tasks).toEqual([
      {
        number: 1,
        title: "First Task",
        marks: [false, true, true, true],
      },
      {
        number: 2,
        title: "Second Task",
        marks: [false],
      },
    ]);

    expect(parsed.body).toContain("- [ ] Stray box before task 1");
    expect(parsed.body).toContain("- [ ] Stray ticked box before task 1");
    expect(parsed.body).toContain("- [ ] Step two");
    expect(parsed.body).toContain("  * [ ] Substep three");
    expect(parsed.body).toContain("- [ ] Real box after inline backticks");
    // Fenced checkboxes must remain unchanged in body
    expect(parsed.body).toContain("- [x] fenced task box");
    expect(parsed.body).toContain("- [x] inside tilde fence must stay untouched");
    expect(parsed.body).toContain("- [x] inside 4-backtick fence after 3-backtick line");
  });

  test("a header that says none, with or without an explanation, lists nothing", () => {
    for (const none of ["none", "None.", "none (`safe-files` and `citations` are on `main`)"]) {
      const text = [
        "# Plan",
        "",
        `**Rule files changed:** ${none}`,
        `**Lands after:** ${none}`,
        `**Shared code:** ${none}`,
        `**Takes over:** ${none}`,
        "",
        "### Task 1: Only",
        "",
        "- [ ] Step",
      ].join("\n");
      const { headers } = parsePlan(text);
      expect(headers.ruleFiles, none).toEqual([]);
      expect(headers.landsAfter, none).toEqual([]);
      expect(headers.sharedCode, none).toEqual([]);
      expect(headers.takesOver, none).toEqual([]);
      expect(parseSpec(text).headers.landsAfter, none).toEqual([]);
    }
  });

  test("a dependency named beside the word none still blocks landing", () => {
    for (const value of [
      "none, except `safe-files`",
      "`none-such`, `safe-files`",
      "none (x), but `safe-files` (y)",
    ]) {
      expect(parsePlan(`**Lands after:** ${value}\n`).headers.landsAfter, value).toContain(
        "safe-files",
      );
    }
  });

  test("handles CRLF line endings, multi-line bulleted headers, and missing optional card", () => {
    const original = [
      "# Plan",
      "",
      "**Rule files changed:**",
      "- `AGENTS.md`",
      "- `CLAUDE.md`",
      "**Lands after:**",
      "- `docs/plans/a.md`",
      "**Shared code:**",
      "- src/core/a.ts: helperA",
      "**Approved runs:**",
      "- run benchmark once",
      "**Takes over:**",
      "- #12 item 1",
      "- #14 item 2",
      "",
      "### Task 1: Alpha",
      "- [ ] First",
      "- [ ] Second",
    ].join("\r\n");

    const ticked = original
      .replaceAll("\r\n", "\n")
      .replace("- [ ] First", "- [x] First")
      .replace("- [ ] Second", "- [X] Second");

    const parsedOriginal = parsePlan(original);
    const parsedTicked = parsePlan(ticked);

    expect(parsedOriginal.body).toBe(parsedTicked.body);
    expect(parsedOriginal.headers).toEqual({
      ruleFiles: ["AGENTS.md", "CLAUDE.md"],
      landsAfter: ["docs/plans/a.md"],
      sharedCode: ["- src/core/a.ts: helperA"],
      approvedRuns: ["- run benchmark once"],
      takesOver: ["- #12 item 1", "- #14 item 2"],
      fixes: [],
    });
    expect("card" in parsedOriginal.headers).toBe(false);
    expect(parsedOriginal.tasks[0]?.marks).toEqual([false, false]);
    expect(parsedTicked.tasks[0]?.marks).toEqual([true, true]);
  });
});

describe("parseSpec", () => {
  test("extracts headers and Must/Later sections from a spec document while ignoring fenced blocks", () => {
    const specText = [
      "# Search Feature Spec",
      "",
      "**Card:** #108",
      "**Rule files changed:** `AGENTS.md`, `.servo/config.toml`",
      "**Lands after:** `feat/base-index`",
      "**Shared code:** `src/core/plan.ts` header parser",
      "**Approved runs:**",
      "- live browser check on localhost",
      "**Takes over:**",
      "- #55 old search bug",
      "",
      "```markdown",
      "**Card:** #999",
      "**Rule files changed:** `FENCED.md`",
      "## Must",
      "### Later",
      "```",
      "",
      "## Acceptance Criteria",
      "",
      "### Must",
      "1. Preserves data integrity on write.",
      "",
      "### Later",
      "1. Fuzzy ranking falls back to exact prefix match.",
    ].join("\n");

    const parsed = parseSpec(specText);

    expect(parsed.hasMustSection).toBe(true);
    expect(parsed.hasLaterSection).toBe(true);
    expect(parsed.headers).toEqual({
      card: "#108",
      ruleFiles: ["AGENTS.md", ".servo/config.toml"],
      landsAfter: ["feat/base-index"],
      sharedCode: ["`src/core/plan.ts` header parser"],
      approvedRuns: ["- live browser check on localhost"],
      takesOver: ["- #55 old search bug"],
      fixes: [],
    });
    expect(parsed.body).toBe(specText);

    const fencedOnly = [
      "# Minimal Spec",
      "",
      "~~~md",
      "## Must",
      "## Later",
      "**Card:** #1",
      "~~~",
      "",
      "## Context",
      "Nothing outside fences.",
    ].join("\n");

    const parsedFenced = parseSpec(fencedOnly);
    expect(parsedFenced.hasMustSection).toBe(false);
    expect(parsedFenced.hasLaterSection).toBe(false);
    expect(parsedFenced.headers).toEqual({
      ruleFiles: [],
      landsAfter: [],
      sharedCode: [],
      approvedRuns: [],
      takesOver: [],
      fixes: [],
    });

    const h2Spec = [
      "# Spec With H2 Sections",
      "",
      "## Must (Invariants)",
      "1. Must hold.",
      "",
      "## Later",
      "1. Deferred item.",
    ].join("\n");
    const parsedH2 = parseSpec(h2Spec);
    expect(parsedH2.hasMustSection).toBe(true);
    expect(parsedH2.hasLaterSection).toBe(true);
  });

  test("resets activeHeader on fenced code blocks in both parsePlan and parseSpec", () => {
    const planWithFenceAfterHeader = [
      "# Plan",
      "",
      "**Rule files changed:**",
      "```md",
      "- `SHOULD_NOT_BE_PARSED.md`",
      "```",
      "- `AFTER_FENCE.md`",
      "",
      "### Task 1: Alpha",
      "- [ ] Step",
    ].join("\n");
    const parsedPlan = parsePlan(planWithFenceAfterHeader);
    expect(parsedPlan.headers.ruleFiles).toEqual([]);

    const specWithFenceAfterHeader = [
      "# Spec",
      "",
      "**Shared code:**",
      "~~~md",
      "- ignored fenced entry",
      "~~~",
      "- post-fence bullet must not continue header",
      "",
      "## Must",
      "- Stay intact.",
    ].join("\n");
    const parsedSpec = parseSpec(specWithFenceAfterHeader);
    expect(parsedSpec.headers.sharedCode).toEqual([]);
  });
});

describe("extractTaskSection", () => {
  test("extractTaskSection isolates Task N markdown, extracts backticked relative paths, and detects UI hints while ignoring fences", () => {
    const task2Lines = [
      "### Task 2: Update App Shell",
      "",
      "- Modify `web/App.svelte` and re-run `bun test`.",
      "- Ignore flags `--flag`, URLs `https://example.com/a`, absolute `/etc/hosts`, traversal `../secret.ts`, and duplicate `web/App.svelte`.",
      "```md",
      "### Task 99: Fenced Fake Task",
      "- Do not extract `apps/fake.svelte`.",
      "**UI:** yes",
      "```",
      "- [ ] Verify rendering",
      "",
    ];

    const planText = [
      "# Feature Plan",
      "",
      "### Task 1: Core Helper",
      "",
      "- Edit `src/core/foo.ts`.",
      "",
      ...task2Lines,
      "### Task 3: Browser Smoke Check",
      "",
      "**Surfaces:** browser",
      "- Verify layout flow.",
      "",
      "## Appendix",
      "",
      "**UI:** yes",
    ].join("\n");

    const task2 = extractTaskSection(planText, 2);
    expect(task2).toEqual({
      number: 2,
      title: "Update App Shell",
      markdown: task2Lines.join("\n"),
      backtickPaths: ["web/App.svelte"],
      uiHint: false,
    });

    const task3 = extractTaskSection(planText, 3);
    expect(task3?.uiHint).toBe(true);
    expect(task3?.backtickPaths).toEqual([]);

    const taskWithExplicitUiYes = extractTaskSection(
      ["### Task 4: Theme Polish", "", "**UI:** yes", "- Adjust spacing."].join("\n"),
      4,
    );
    expect(taskWithExplicitUiYes?.uiHint).toBe(true);

    expect(extractTaskSection(planText, 99)).toBeNull();
  });
});

describe("runHooks", () => {
  test("passes HookContext JSON on stdin and aggregates warnings and conflicts", () => {
    const root = makeTempDir();
    const capturedPath = join(root, "stdin.json");
    const pwdPath = join(root, "cwd.txt");
    const passScript = join(root, "pass.mjs");

    writeFileSync(
      passScript,
      [
        'import { readFileSync, writeFileSync } from "node:fs";',
        `writeFileSync(${JSON.stringify(capturedPath)}, readFileSync(0, "utf8"), "utf8");`,
        `writeFileSync(${JSON.stringify(pwdPath)}, process.cwd(), "utf8");`,
        'process.stdout.write(JSON.stringify({ ok: true, warnings: ["w1"] }));',
      ].join("\n"),
      "utf8",
    );

    const context: HookContext = {
      root,
      branch: "feat/test",
      head: "abc123",
      target: "origin/main",
      base: "def456",
      openBranches: ["feat/test", "feat/other"],
      ours: "111222",
      resolving: false,
    };

    const passCmd = `${bunExe} ${JSON.stringify(passScript)}`;
    const conflictCmd = `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: false, warnings: ["w2"], conflicts: ["db.py", "schema.py"], reason: "clash" })); process.exit(1);'`;

    const result = runHooks(root, [passCmd, conflictCmd], context);

    expect(result).toEqual({
      warnings: ["w1", "w2"],
      conflicts: ["db.py", "schema.py"],
      failures: [],
    });
    expect(JSON.parse(readFileSync(capturedPath, "utf8"))).toEqual(context);
    expect(realpathSync(readFileSync(pwdPath, "utf8"))).toBe(realpathSync(root));
  });

  test("fails closed on malformed JSON, empty error stdout, ok:false on exit 0, and timeout", () => {
    const root = makeTempDir();

    const cases: Array<{ name: string; command: string; timeoutMs?: number }> = [
      {
        name: "malformed JSON on exit 0",
        command: `${bunExe} -e 'process.stdout.write("not-json")'`,
      },
      {
        name: "empty stdout on exit 0",
        command: `${bunExe} -e 'process.exit(0)'`,
      },
      {
        name: "empty error stdout on non-zero exit",
        command: `${bunExe} -e 'process.stderr.write("boom"); process.exit(1)'`,
      },
      {
        name: "ok: false on exit 0 without conflicts",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: false, reason: "policy rejected" }))'`,
      },
      {
        name: "ok: false with empty conflicts array",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: false, conflicts: [] })); process.exit(1)'`,
      },
      {
        name: "missing boolean ok field",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ warnings: ["w"] }))'`,
      },
      {
        name: "non-array warnings",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: true, warnings: "bad" }))'`,
      },
      {
        name: "whitespace-only conflict entry",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: false, conflicts: ["   "] })); process.exit(1)'`,
      },
      {
        name: "non-zero exit despite ok: true",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: true })); process.exit(2)'`,
      },
      {
        name: "ok: true with non-empty conflicts",
        command: `${bunExe} -e 'process.stdout.write(JSON.stringify({ ok: true, conflicts: ["a.ts"] }))'`,
      },
      {
        name: "exceeds timeoutMs",
        command: "sleep 2",
        timeoutMs: 200,
      },
    ];

    for (const testCase of cases) {
      const result = runHooks(
        root,
        [testCase.command],
        { root, branch: "feat/x", head: "deadbeef" },
        testCase.timeoutMs !== undefined ? { timeoutMs: testCase.timeoutMs } : undefined,
      );
      expect(
        result.failures.length,
        `Expected 1 failure for case "${testCase.name}", got: ${JSON.stringify(result)}`,
      ).toBe(1);
      expect(result.failures[0]?.command).toBe(testCase.command);
      expect(result.failures[0]?.reason.length ?? 0).toBeGreaterThan(0);
      expect(result.conflicts).toEqual([]);
    }
  });
});
