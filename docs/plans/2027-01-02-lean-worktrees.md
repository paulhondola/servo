# Lean Worktrees: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every worker in an opted-in repo starts with a fresh CodeGraph index, every Claude worker starts with about 21k tokens instead of 51k, and the retro shows who used CodeGraph.

**Architecture:** `servo prepare` is the only gate that every worker passes, so it refreshes the index, adds the lookup rule to each brief and writes the lean settings. Creating a workspace also builds the index, but only warns. The cleanup check learns which two ignored things Servo made itself.

**Tech Stack:** Bun, TypeScript, `codegraph` 1.1 CLI, Claude Code settings.

**Spec:** `docs/specs/2027-01-02-token-economy-design.md` §4 and §9 items 1 to 4 (the reviewers and the coordinator are in `2027-01-02-combined-reviewers.md`)

## Global Constraints

- No runtime dependencies. No mutating Orca command in `src/`. JSON on stdout, one refusal line on stderr with exit `1`.
- Only `src/adapters/` starts external processes. Tests run offline with real git repositories, never call the real `codegraph`, and never read or write `~/.local/state/servo` or `~/.claude`.
- Each task changes its documents in the same commit as its code. Comments say what must hold, never what changed.
- Start from `origin/main` at `200cb9a` or later. It has the cleanup check of PR #32, which Tasks 1 and 2 extend.
- Work in a worktree of its own. The running factory uses the checkout `~/Developer/servo`, so don't edit or switch branches there.

## Decisions beyond the spec

- **A repo has opted in if `HEAD` tracks `.codegraph` as a directory** (`git ls-tree HEAD -- .codegraph` starts with `040000`). A symlink or an untracked folder doesn't count.
- **The lookup rule is one text in `prepare.ts`, not a line in eight prompts.** It is needed only when there is an index, and prompts can't know that.
- **Each row of the audit gets `codegraph`, and the totals stand beside `summary`, not in it.** `summary` counts skills, and workers without skills stay out of `dispatchesAudited`.
- **The user's settings are read from `$CLAUDE_CONFIG_DIR`, else `~/.claude`,** as Claude Code does. Tests set the variable.

## Review Focus

- The index exists but `codegraph sync` fails: `prepare` refuses with codegraph's own message, and no brief is written. → Task 1
- Paul changes the settings file that Servo wrote: it is his from then on. `prepare` warns and cleanup refuses to lose it. → Task 2
- `~/.claude/settings.json` is missing or broken: missing means no plugins to turn off, broken means a warning and no file. → Task 2
- `.claude` in the worktree is a symlink: Servo writes nothing through it. → Task 2
- A transcript only mentions `codegraph explore` in a prompt or a tool result: that is not a call. → Task 3

---

### Task 1: No worker without an index

**Files:**

- Create: `src/adapters/codegraph.ts`, `test/codegraph.test.ts`
- Modify: `src/core/prepare.ts` (`PrepareOptions`, `prepare`, `renderSpecFile`), `bin/servo.ts` (`init`, `workspace register`), `src/core/workspace.ts` (`validateWorkspaceRemoval`, gate 4)
- Documents: `docs/spec.md` (§3 defaults, §4 worktrees, cleanup, file tree), `AGENTS.md` (module separation: add `codegraph`), `README.md`

**Interfaces:**

- Produces:

  ```ts
  /** `error` names the cause, such as a missing program, a timeout or codegraph's own message. */
  export type CodegraphRunner = (
    root: string,
    args: readonly string[],
  ) => { ok: true } | { ok: false; error: string };
  export function usesCodegraph(root: string): boolean;
  /** Bring the index up to date, or build it. Throws with the cause. */
  export function refreshIndex(root: string, runner?: CodegraphRunner): void;
  ```

  `PrepareOptions.codegraph?: CodegraphRunner`.

- [ ] **Step 1: Write the failing adapter tests** in `test/codegraph.test.ts`. `repo({ tracked })` makes a git repo and, if `tracked`, commits `.codegraph/.gitignore` with the lines `*` and `!.gitignore`.

```ts
const fake =
  (calls: string[][], result: ReturnType<CodegraphRunner> = { ok: true }): CodegraphRunner =>
  (_root, args) => (calls.push([...args]), result);

test("only a tracked folder opts a repo in", () => {
  expect(usesCodegraph(repo({ tracked: true }))).toBe(true);
  expect(usesCodegraph(repo({ tracked: false }))).toBe(false);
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

test("a failure names its cause", () => {
  const root = repo({ tracked: true });
  expect(() =>
    refreshIndex(root, fake([], { ok: false, error: "codegraph is not installed" })),
  ).toThrow("This repo needs a CodeGraph index, but codegraph is not installed.");
});
```

- [ ] **Step 2: Run** `bun test test/codegraph.test.ts`. Expected: FAIL, the module doesn't exist.

- [ ] **Step 3: Implement the adapter.** The default runner uses `Bun.spawnSync(["codegraph", ...args], { cwd: root, stdin: "ignore", timeout })` with 120 s for `init` and 60 s for `sync`. A program that isn't found gives `codegraph is not installed`, a timeout `codegraph <command> took longer than <n> s`, and an exit code other than 0 `codegraph <command> failed: <cause>`. The cause is the first line of stderr and then stdout that contains `Failed`, else the first line that isn't empty, without colors, leading symbols and trailing periods: `init` prints a banner before its error. Never pass `--quiet`, because then a failing `sync` prints nothing.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Write the failing tests for `prepare` and cleanup.** The `prepare` tests go into `test/prepare.test.ts` with its `initRepoWithOrigin`, whose `extraFiles` track `.codegraph/.gitignore`; the run is at step `plan`, as in the first `prepare` test. The cleanup test goes into `test/workspace-claim.test.ts`.

```ts
test("an opted-in repo gets a fresh index and a lookup rule, or no brief at all", () => {
  const broken = () =>
    prepare(root, { codegraph: () => ({ ok: false, error: "codegraph is not installed" }) });
  expect(broken).toThrow("codegraph is not installed");
  expect(existsSync(join(stateDirectory(root), "specs"))).toBe(false);

  const calls: string[][] = [];
  const manifest = prepare(root, {
    codegraph: (_r, args) => (calls.push([...args]), { ok: true }),
  });
  expect(calls).toEqual([["init"]]);
  const brief = readFileSync(manifest.batches[0]![0]!.specFile, "utf8");
  expect(brief).toContain("### Finding Code");
  expect(brief).toContain("codegraph_explore");
  expect(brief).toContain("codegraph explore");
});

test("another repo never calls codegraph and its briefs don't name it", () => {
  const manifest = prepare(plainRoot, {
    codegraph: () => {
      throw new Error("called");
    },
  });
  expect(readFileSync(manifest.batches[0]![0]!.specFile, "utf8")).not.toContain("codegraph");
});

test("the index doesn't block the removal of a worktree, other ignored files do", () => {
  // `main` tracks .codegraph/.gitignore and ignores *.log
  const ws = ensureWorkspace(main, "feat/indexed", customHome);
  writeFileSync(join(ws.root, ".codegraph", "codegraph.db"), "x");
  writeFileSync(join(ws.root, "run.log"), "x");
  expect(() => removeWorkspace(main, "indexed")).toThrow(/ignored untracked files \(run\.log\)/);
  rmSync(join(ws.root, "run.log"));
  removeWorkspace(main, "indexed");
  expect(existsSync(ws.root)).toBe(false);
});
```

- [ ] **Step 6: Run** `bun test test/prepare.test.ts test/workspace-claim.test.ts`. Expected: the two tests about an opted-in repo FAIL.

- [ ] **Step 7: Implement.**
  - `prepare` calls `usesCodegraph(root)` and `refreshIndex` after all refusals about the run's state and before the first draft. `servo prepare retro` stays as it is.
  - `renderSpecFile` takes the rule as an optional part between context and role brief. Its exact text:

    ```markdown
    ### Finding Code

    This checkout has a CodeGraph index. To find or understand code, ask it before you open or search source files:

    - Call the MCP tool `codegraph_explore` (`mcp__codegraph__codegraph_explore`; if it is deferred, load it with ToolSearch first). Without that tool, run `codegraph explore "<symbols or question>"` in the shell.
    - One call returns the current source of the symbols you name and who calls them. Name files and symbols from your brief, and ask again with better names before you fall back to `grep`.
    - Open a file yourself only for what the answer left out, for files that aren't code, and right before you edit it.
    ```

  - In `validateWorkspaceRemoval`, gate 4 also skips entries that start with `.codegraph/` if `usesCodegraph(resolvedTarget)`.
  - `servo init` and `servo workspace register` print the workspace as today. In an opted-in repo they add `codegraph: "ready"`, or `codegraph: "missing"` with `warning: "<cause>"`. The index is built after the phase lock is released, and a failure never changes the exit code.

- [ ] **Step 8: Check the CLI from outside.** Add one test to `test/cli-e2e.test.ts`: `servo init feat/x` in an opted-in repo, with a fake `codegraph` script first in `PATH` that appends its arguments to a file. Expect exit `0`, `codegraph: "ready"` and the line `init`. A second run with a script that exits `1` after printing `┌  Initializing CodeGraph` and `■  Failed: disk full` gives exit `0`, `codegraph: "missing"` and a `warning` that contains `disk full`. Repeat both cases with `servo workspace register feat/y` in a worktree made with `git worktree add`, because that is how Orca's worktrees arrive.

- [ ] **Step 9: Update the documents.** `docs/spec.md`: a repo opts in by tracking `.codegraph/`, what `init`, `register` and `prepare` do, the exception in the cleanup check, `codegraph.ts` in the tree. `AGENTS.md`: add `codegraph` to the process boundaries of `src/adapters/`. `README.md`: one paragraph on opting in (`codegraph init`, then commit `.codegraph/.gitignore`).

- [ ] **Step 10: Run** `bun run format:check && bun run lint && bun run check && bun run build` and `bun test`. Expected: all pass.

- [ ] **Step 11: Commit** as `feat: no worker starts without a CodeGraph index in a repo that has one`.

---

### Task 2: Lean settings for workers

**Files:**

- Create: `src/core/lean.ts`, `test/lean.test.ts`, `test/preload.ts`
- Modify: `src/core/config.ts` (`ServoAgentsConfig`, defaults, parsing), `src/core/prepare.ts` (`PrepareManifest`, `prepare`), `src/core/workspace.ts` (gate 4), `bunfig.toml`
- Documents: `docs/spec.md` (§3 defaults, `prepare`, cleanup, file tree), `AGENTS.md`, `README.md`, `skills/servo-deliver/SKILL.md`, `examples/groundly.config.toml`
- Test: also `test/config.test.ts`, `test/prepare.test.ts`, `test/workspace-claim.test.ts`

**Interfaces:**

- Consumes: gate 4 of `validateWorkspaceRemoval` as Task 1 left it.
- Produces:

  ```ts
  export const LEAN_SETTINGS_PATH = ".claude/settings.local.json";
  /** Write the worker settings. Returns why they weren't written, or `null`. Never throws for a file it can't use. */
  export function writeLeanSettings(root: string, stateDir: string): string | null;
  /** Whether the file in this worktree is byte for byte the one Servo wrote last. */
  export function isLeanSettings(root: string, stateDir: string): boolean;
  ```

  `ServoAgentsConfig.leanWorkers: boolean` (`[agents] lean_workers`, default `true`). `PrepareManifest.warnings: string[]`.
  `lean.ts` takes `stateDir` as a parameter because `workspace.ts` imports it.

- [ ] **Step 1: Write the failing tests** in `test/lean.test.ts`. `beforeEach` sets `CLAUDE_CONFIG_DIR` to a temporary folder whose `settings.json` is `{"enabledPlugins":{"a@x":true,"b@y":false}}` and `afterEach` restores it. `repo()` commits a `.gitignore` that contains `.claude/settings.local.json`. `stateDir` is a temporary folder.

```ts
test("writes the measured settings and turns off every plugin of the user", () => {
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  const file = JSON.parse(readFileSync(join(root, LEAN_SETTINGS_PATH), "utf8"));
  expect(file).toEqual({
    enabledPlugins: { "a@x": false, "b@y": false },
    disableClaudeAiConnectors: true,
    disableBundledSkills: true,
    skillListingBudgetFraction: 0.0001,
    autoMemoryEnabled: false,
    env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" },
    permissions: {
      deny: [
        "Workflow", "Agent", "AskUserQuestion", "ScheduleWakeup", "ReportFindings", "ListAgents",
        "Artifact", "NotebookEdit", "EnterPlanMode", "ExitPlanMode", "EnterWorktree", "ExitWorktree",
        "CronCreate", "CronDelete", "CronList", "RemoteTrigger", "SavePlugin", "SendToProject",
        "SendToProjectContext", "PushNotification", "WebSearch",
      ],
    },
  });
  expect(isLeanSettings(root, stateDir)).toBe(true);
});

test("follows a changed plugin list, because the file is still Servo's", () => {
  writeLeanSettings(root, stateDir);
  writeUserSettings({ enabledPlugins: { "c@z": true } });
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  expect(read(root).enabledPlugins).toEqual({ "c@z": false });
});

test("never touches a file that it didn't write, or that was changed since", () => {
  const path = join(root, LEAN_SETTINGS_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}");
  expect(writeLeanSettings(root, stateDir)).toContain("isn't Servo's");
  expect(readFileSync(path, "utf8")).toBe("{}");
  expect(isLeanSettings(root, stateDir)).toBe(false);

  rmSync(path);
  writeLeanSettings(root, stateDir);
  appendFileSync(path, "\n");
  expect(writeLeanSettings(root, stateDir)).toContain("isn't Servo's");
  expect(isLeanSettings(root, stateDir)).toBe(false);
});

test.each(["not ignored", ".claude is a symlink", "broken user settings"])("%s: a warning and no file", (kase) => { … });

test("without user settings there are no plugins to turn off", () => {
  rmSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"));
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  expect(read(root).enabledPlugins).toEqual({});
});
```

The three cases of `test.each`: a repo without the ignore line and with `git config core.excludesFile /dev/null` (the message contains `git doesn't ignore`); `.claude` as a symlink to a temporary folder (`symlink`, and the folder stays empty); `settings.json` with the text `{` (`settings.json`). Each expects a string that contains the quoted words and no settings file.

- [ ] **Step 2: Run** `bun test test/lean.test.ts`. Expected: FAIL, the module doesn't exist.

- [ ] **Step 3: Implement `src/core/lean.ts`.** The SHA-256 of the last written text is stored in `<stateDir>/lean-settings.sha256`, before the settings file itself, so that an interrupted write leaves a file that counts as foreign and not one that is silently replaced. Use `git check-ignore -q` for the ignore test: it also says no for a tracked file. Each warning starts with `Workers start without lean settings: ` and names the path.

- [ ] **Step 4: Run** the same command. Expected: PASS.

- [ ] **Step 5: Write the failing tests for its callers.** Every fixture here commits a `.gitignore` with `.claude/settings.local.json` (in `workspace-claim.test.ts` on `main`, and pushed), because CI has no global ignore file. The `prepare` tests run in a linked worktree.

```ts
// test/prepare.test.ts
test("prepare writes lean settings, and warns when it leaves a file alone", () => {
  expect(prepare(root).warnings).toEqual([]);
  expect(existsSync(join(root, ".claude/settings.local.json"))).toBe(true);
  writeFileSync(join(root, ".claude/settings.local.json"), "{}");
  expect(prepare(root).warnings).toEqual([expect.stringContaining("isn't Servo's")]);
});
test("lean_workers = false writes nothing", …); // warnings [] and no file

// test/workspace-claim.test.ts
test("Servo's own settings file doesn't block a removal, a changed one does", () => {
  writeLeanSettings(ws.root, stateDirectory(ws.root));
  appendFileSync(join(ws.root, LEAN_SETTINGS_PATH), "\n");
  expect(() => removeWorkspace(main, "lean")).toThrow(/settings\.local\.json/);
  rmSync(join(ws.root, LEAN_SETTINGS_PATH));
  writeLeanSettings(ws.root, stateDirectory(ws.root));
  removeWorkspace(main, "lean");
  expect(existsSync(ws.root)).toBe(false);
});
```

One more `prepare` test: in the primary checkout nothing is written and `warnings` is `[]`.

No test may read the real `~/.claude`, and `prepare` runs in several files. So `bunfig.toml` gets `[test] preload = ["./test/preload.ts"]`, which sets `CLAUDE_CONFIG_DIR` to an empty temporary folder. `lean.test.ts` overrides it.

`test/config.test.ts`: the default is `true`, `lean_workers = false` is read, and a string is refused with `agents.lean_workers`.

- [ ] **Step 6: Run** `bun test test/prepare.test.ts test/workspace-claim.test.ts test/config.test.ts`. Expected: the new tests FAIL.

- [ ] **Step 7: Implement.** `prepare` calls `writeLeanSettings(root, stateDirectory(root))` right after the index, if `config.agents.leanWorkers` and `root` is a linked worktree (`gitDir(root) !== commonGitDir(root)`), so that Paul's chats in the primary checkout keep their plugins. It does so for every agent, because failover can change the agent later. Gate 4 skips `LEAN_SETTINGS_PATH` if `isLeanSettings` holds.

- [ ] **Step 8: Update the documents.** `docs/spec.md` gets the list of settings and the four rules (own file only, ignored only, no symlinks, never blocks). `skills/servo-deliver/SKILL.md`: tell the owner about `warnings` once and go on; in Worktree Chat mode, `AskUserQuestion`, `Agent` and the plugins are gone after the first `servo prepare`, so ask in plain text. `README.md` and `examples/groundly.config.toml`: `lean_workers`. `AGENTS.md`: Servo's only file in a worktree besides the index is this one, and it never replaces a file that it didn't write.

- [ ] **Step 9: Run** the full checks of Task 1, Step 10. Expected: all pass.

- [ ] **Step 10: Commit** as `feat: workers start with lean settings`.

---

### Task 3: The retro counts CodeGraph calls

**Files:**

- Modify: `src/core/retro.ts` (`RetroAuditResult`, `auditRetro`), `src/core/prepare.ts` (`formatRetroContext`), `prompts/retro.md`
- Documents: `docs/spec.md` (Layer 3 audit)
- Test: `test/retro.test.ts`

**Interfaces:**

- Produces: in `RetroAuditResult`, each dispatch gets `codegraph: { mcp: number; shell: number } | null` (`null`: the transcript couldn't be read in full), and the result gets `codegraph: { used: number; unused: number; unknown: number }`, counted in workers of the steps `task`, `check-plan` and `review`, for which the design sets its limit of one half.

- [ ] **Step 1: Write the failing tests** in the `describe("auditRetro claim matching")` block of `test/retro.test.ts`. Extend `auditHistory` with an optional `transcripts: Record<dispatchId, object[]>` that replaces a worker's rows, and `prepared` with an optional list of required skills.

```ts
test("counts CodeGraph calls per worker, also for workers without skills", () => {
  const call = (name: string, input: object) => ({
    role: "assistant",
    blocks: [{ type: "tool-call", name, input }],
  });
  // three briefs without skills at three heads, all recorded: d-mcp, d-shell, d-none
  const result = auditHistory(build, [], {
    "d-mcp": [
      call("mcp__codegraph__codegraph_explore", { query: "a" }),
      call("mcp__codegraph__codegraph_explore", { query: "b" }),
    ],
    "d-shell": [call("Bash", { command: "cd /x && codegraph explore 'start'" })],
    "d-none": [
      { role: "user", text: 'Call codegraph_explore or run codegraph explore "x".' },
      {
        role: "assistant",
        blocks: [
          {
            type: "tool-result",
            output: '{"name":"mcp__codegraph__codegraph_explore","input":{}}',
          },
        ],
      },
      call("Bash", { command: "codegraph sync" }),
      call("ToolSearch", { query: "codegraph explore" }),
    ],
  });
  expect(result.dispatches.map((d) => [d.dispatchId, d.codegraph])).toEqual([
    ["d-mcp", { mcp: 2, shell: 0 }],
    ["d-shell", { mcp: 0, shell: 1 }],
    ["d-none", { mcp: 0, shell: 0 }],
  ]);
  expect(result.codegraph).toEqual({ used: 2, unused: 1, unknown: 0 });
  expect(result.summary.dispatchesAudited).toBe(0);
});
```

More tests: an Antigravity worker with the local line `{"tool_calls":[{"name":"call_mcp_tool","args":{"ServerName":"\"codegraph\"","ToolName":"\"codegraph_explore\"","Arguments":"{}"}}]}` has `mcp: 1`; a `ci-fixer` has its own count but isn't in the totals; a worker without a recorded dispatch has `codegraph: null` and counts as `unknown`; and the existing test of a truncated transcript whose full text comes from the local session (`resolves full local transcript via orca search`) also gets one local line `{"type":"assistant","message":{"role":"assistant","content":[{"type":"tool_use","name":"mcp__codegraph__codegraph_explore","input":{"query":"x"}}]}}` and expects `mcp: 1`. When no local session exists there, it expects `null`.

- [ ] **Step 2: Run** `bun test test/retro.test.ts`. Expected: the new assertions FAIL.

- [ ] **Step 3: Implement.** A helper `countCodegraphCalls(entries: readonly OrcaTranscriptEntry[]): { mcp: number; shell: number }` parses each `raw` as JSON and walks it for tool calls: objects with a string `name` and an object `input`, `args` or `arguments`. It doesn't parse strings inside, so quoted calls in tool results don't count. `mcp` is a name that ends in `codegraph_explore`, or `call_mcp_tool` whose `ToolName` contains it. `shell` is a call whose `command` or `CommandLine` matches `/\bcodegraph explore\b/`. An entry whose `raw` isn't JSON has no calls. Entries with a role in `NON_EVIDENCE_ROLES` are skipped. In `auditRetro`, rows without skills no longer end the loop early. They are read and reported with `skills: []`, but stay out of `dispatchesAudited`.

- [ ] **Step 4: Show it to the retro worker.** `formatRetroContext` prints `codegraph` under the audit summary. `prompts/retro.md` gets one line: report how many workers called CodeGraph, and name the roles that didn't. Extend the existing test `embeds auditRetro() Layer 3 summary counts` by the printed counts.

- [ ] **Step 5: Run** the full checks of Task 1, Step 10. Expected: all pass.

- [ ] **Step 6: Commit** as `feat: the retro audit counts CodeGraph calls`.

---

### Task 4: Check it with a real worker, before the merge

This needs Orca and costs one short Claude session. It changes nothing in Servo unless it fails.

- [ ] **Step 1: Create a throwaway worktree:** `orca worktree create --repo name:groundly --name lean-check --branch chore/lean-check --setup skip --no-parent --json`. Keep its path.

- [ ] **Step 2: Prepare it with this branch's code,** because a whole run needs an approval: a temporary `bun` script outside the repo that imports `refreshIndex` and `writeLeanSettings` from this worktree and calls both for that path, with `stateDirectory(path)`. Expected: no warning, `.codegraph/codegraph.db` exists, `git status --short` prints nothing.

- [ ] **Step 3: Start a worker** with `orca orchestration worker-start --environment local --worktree path:<path> --agent claude --model sonnet --spec-file <file>`. Its spec contains the text of "Finding Code" and asks it to: read the `SKILL.md` of `superpowers:test-driven-development` by the absolute path that `servo skills resolve --role implementer` prints, explain with CodeGraph who calls one named Groundly function, list its tools, and change no file.

- [ ] **Step 4: Read its session file** under `~/.claude/projects/` and compare:

  | Expected                                                                     | Otherwise                                         |
  | ---------------------------------------------------------------------------- | ------------------------------------------------- |
  | first request: `input + cache_read + cache_creation` at most 25,000 tokens   | find what is still loaded, and fix Task 2         |
  | no `advisor` among its tools, and no `advisor_message` in `usage.iterations` | fix the setting                                   |
  | it read the skill's file, and called `mcp__codegraph__codegraph_explore`     | fix the rule's text or the setting that blocks it |

- [ ] **Step 5: Clean up.** `git status --short` and `git log origin/main..` in the throwaway worktree must be empty. Then `orca worktree rm --worktree path:<path>` and delete its branch.

- [ ] **Step 6: Write the numbers into the PR's description,** without local paths, and open the PR. Ask Paul before it merges, because it changes `AGENTS.md`.
