# History and Cleanup: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Every finished run leaves its record without a retrospective, and Sweep can remove a finished worktree by itself once nothing in it can be lost.

**Architecture:** `servo land` writes the archive and the telemetry row right after its own history entry, through the same code that `servo retro archive` uses. A retrospective later adds its report to that archive. The cleanup check ignores files that an install or a test run makes again, and still refuses every other ignored file. Sweep is an Orca bot outside this repository. Its settings change only after this PR is merged and live.

**Tech Stack:** Bun, TypeScript, `bun:sqlite`, `gh`.

**Spec:** `docs/specs/2027-01-01-audit-fixes-design.md` §5 (this plan covers only PR 2)

## Global Constraints

- No runtime dependencies. No mutating Orca command in `src/`. JSON on stdout, one refusal line on stderr with exit `1`.
- Tests run offline with real git repositories and SQLite files, and never touch `~/.local/state/servo`.
- A failed archive never undoes or hides a merge.
- Each task changes its documents in the same commit as its code.
- Comments say what must hold, never what changed.
- Work in this worktree. The running factory uses the primary checkout, so don't edit or switch branches there.

## Why now

Groundly has 10 worktrees of finished runs on 2 January:

- 8 of these runs have no archive: PRs 244, 245, 262, 265, 271, 273, 279 and 282.
- The check refuses all 10 worktrees. In 9 of them it would name only caches, and in `semantic-chunking` also `bench/results/`.
- Each worktree holds about 2 GB as `du` counts it.

## Additions to the approved design

These three need the owner's OK with this plan:

1. **`servo retro archive` without a report** archives the finished run of this worktree. The design says that a failed archive is reported as a warning, but names no way to try again. `servo land` can't do it, because the run is done. The same command archives the 8 runs above.
2. **`.svelte-kit` joins the list of ignored files.** Five of the 10 worktrees have `apps/ui/.svelte-kit/`, which every build of the page makes again. Without it, Sweep would ask about each of them.
3. **Sweep waits until the run's Item is done or canceled.** With this PR the check can pass minutes after a merge, while "Run a retrospective?" is still open. The report can be archived only from the original worktree.

## Decisions beyond the spec

- **The archive is written after the history entry of `servo land`.** That entry is written when the command has succeeded. An archive written inside `land` would miss the merge itself, and the cycle time would end too early.
- **No database migration.** `report_path` and `report_commit` are `NOT NULL` in existing databases, so a run without a report stores `''`. Rebuilding the table could delete the scores and audits that refer to it.
- **A name that was used once isn't used again.** Servo refuses to register a phase that has an archive, and now every finished fix has one. `bugs-220`, `bugs-232` and `bugs-259` delivered other bugs than the one in their name, and #220, #232 and #259 are still open. So a fix takes a branch name that no local branch and no archive has.
- **`dist/` still refuses.** In some repository it can hold a release. Only Servo's own worktrees have one, and Sweep asks about those.

## Review Focus

- A retrospective right after the merge: it reads the live run, not the archive, and its report lands in the same file.
- GitHub or the disk fails while the archive is written: the merge is reported as usual, and the cleanup check refuses that worktree.
- A folder that is only partly a cache, such as `bench/results/` beside `bench/__pycache__/`: it refuses and names the results.
- Old archives, which all have a report, still resolve, still refuse a second report and still count.
- A worktree that serves a second delivery on a new branch: the archive of the first doesn't let the check pass.

---

### Task 1: A finished run is archived without a retrospective

**Files:**

- Modify: `src/core/retro.ts`, `src/core/telemetry.ts`, `src/core/prepare.ts` (`formatRetroContext`), `bin/servo.ts` (`land`, `retro archive`), `src/core/cli-schema.ts`
- Documents: `docs/spec.md` §4.4 and §5 (state table, command table), `docs/specs/2026-12-30-milestone-5-design.md` §4.1, §4.3 and §5.3, `docs/specs/2027-01-01-audit-fixes-design.md` §5 (addition 1), `README.md`, `bot/SOUL.md` §5, `skills/servo-retro/SKILL.md` §1 and §6, `skills/servo-deliver/SKILL.md` (the `done` step)
- Test: `test/retro.test.ts`, `test/telemetry.test.ts`, `test/cli-e2e.test.ts`, `test/prompts-skills.test.ts`

**Interfaces:**

- Produces in `src/core/retro.ts`:
  - `RetroArchive.report: { path: string; commit: string } | null`, and the same for `report` of the `archive` kind of `RetroResolution`
  - `archiveRun(root: string, options?: { now?: Date }): { path: string; archive: RetroArchive }`
- Produces in `src/core/telemetry.ts`: `RunTelemetryInput.report: { path: string; commit: string } | null` in place of `reportPath` and `reportCommit`; `StatsResult.runs.withRetro: number`
- Produces in the CLI:
  - `servo land` adds `archived: { path: string } | { warning: string }` when the run is done
  - `servo retro archive [<report-path> [<selector>] [--scores <file>] [--audit <file>]]`

- [ ] **Step 1: Write the failing tests** in `test/retro.test.ts`, with `setupMergedWorktreeRun`, `installFakeGh` and `writeHistoryLines`

```ts
test("a finished run is archived without a report, and its retrospective adds one", () => {
  const { main, wt, pr, run } = setupMergedWorktreeRun({ phase: "no-retro", prNumber: 510 });
  installFakeGh({ "510": pr });
  const { path, archive } = archiveRun(wt);
  expect(archive.report).toBeNull();
  expect(statSync(path).mode & 0o777).toBe(0o600);
  expect(queryStats().runs).toMatchObject({ total: 1, withRetro: 0 });
  expect(archiveRun(wt).archive).toEqual(archive);

  expect(resolveRetro(wt, undefined, { noOrca: true }).kind).toBe("live");
  expect(resolveRetro(main, "510", { noOrca: true }).kind).toBe("live");

  const reportPath = "docs/retros/2027-01-02-no-retro.md";
  git(wt, "checkout", "-b", "docs/retro-no-retro");
  const commit = commitFile(wt, reportPath, "# Retro\n", "docs: retro");
  expect(archiveRetro(wt, reportPath).report).toEqual({ path: reportPath, commit });
  expect(queryStats().runs).toMatchObject({ total: 1, withRetro: 1 });
  expect(resolveRetro(main, "510", { noOrca: true })).toMatchObject({
    kind: "archive",
    report: { path: reportPath },
  });

  // The report stays when the run is archived again.
  expect(archiveRun(wt).archive.report).toEqual({ path: reportPath, commit });
  expect(queryStats().runs.withRetro).toBe(1);
  expect(load(wt)?.start).toBe(run.start);
});

test("an archive of another run under the same PR is never replaced", () => {
  const { wt, pr, run } = setupMergedWorktreeRun({ phase: "other-run", prNumber: 511 });
  installFakeGh({ "511": pr });
  const { path } = archiveRun(wt);
  const saved = JSON.parse(readFileSync(path, "utf8"));
  writeFileSync(path, JSON.stringify({ ...saved, run: { ...run, start: "0".repeat(40) } }));
  expect(() => archiveRun(wt)).toThrow(/different run/i);
});

test("without its worktree, an archived run still resolves and has no report", () => {
  const { main, wt, pr } = setupMergedWorktreeRun({ phase: "swept", prNumber: 512 });
  installFakeGh({ "512": pr });
  archiveRun(wt);
  git(main, "worktree", "remove", "--force", wt);
  expect(resolveRetro(main, "512", { noOrca: true })).toMatchObject({
    kind: "archive",
    report: null,
  });
});
```

`archiveRun` also refuses a PR that isn't merged, and a symlink at the archive path, as `archiveRetro` does. Add both to the test that checks those refusals.

- [ ] **Step 2: Write the failing CLI tests** in `test/cli-e2e.test.ts`, whose `runCli` runs `bin/servo.ts` with a fake `gh`

```ts
test("servo land archives the run with its own history entry", () => {
  // A ready run whose PR merges in this command.
  const landed = JSON.parse(runCli(root, ["land"], { ...env, claim: token }).stdout);
  expect(landed.next.step).toBe("done");
  const archive = JSON.parse(readFileSync(landed.archived.path, "utf8"));
  const commands = archive.history
    .trim()
    .split("\n")
    .map((line: string) => JSON.parse(line).command);
  expect(commands.at(-1)).toEqual(["land"]);
});

test("a failed archive is a warning, and the run stays done", () => {
  // The archive directory is a symlink, which every write refuses.
  const result = runCli(root, ["land"], { ...env, claim: token });
  expect(result.status).toBe(0);
  expect(JSON.parse(result.stdout).archived.warning).toContain("symlink");
  expect(load(root)?.done).toBe(true);
});

test("a land that doesn't finish the run archives nothing", () => {
  // The PR is held.
  expect(
    JSON.parse(runCli(root, ["land"], { ...env, claim: token }).stdout).archived,
  ).toBeUndefined();
});
```

Use the file's own set-up for a merge, a held PR and the claim. The first test also covers a PR that was merged on GitHub before `servo land` ran, as a second case.

- [ ] **Step 3: Run them to see them fail**

Run: `bun test test/retro.test.ts test/cli-e2e.test.ts --timeout 60000`
Expected: FAIL, `archiveRun` is not exported and `archived` is undefined

- [ ] **Step 4: Let telemetry store a run without a report**

- `recordRunTelemetry` stores `''` in both columns when `report` is `null`, and requires both values otherwise.
- On a conflict with an existing row, `null` keeps the stored report: the same pattern as `post_merge_fixes`.
- `queryStats` counts `withRetro` as the rows with `report_path <> ''`. `emptyStatsResult` has `withRetro: 0`.

- [ ] **Step 5: Split `archiveRetro` and add `archiveRun`** in `src/core/retro.ts`

- One private function writes an archive: the directory checks, the key, the temporary file with mode `0o600`, the rename and the telemetry row. Both callers use it.
- An archive with the same `run.start` and no report is replaced by the one with the report. Its history is read again from the worktree. One with a report keeps today's rule.
- An archive with another `run.start` is refused: `A different run already uses this archive key.`
- `archiveRun` resolves the run as `archiveRetro` does, and requires the run's own worktree. It works on any branch, because it reads no report.
- `loadArchiveEntries` accepts a missing or `null` report as `null`, and still skips an archive whose report is malformed.
- `resolveRetro` drops a matched archive without a report when its live run also matches.

- [ ] **Step 6: Call it from the CLI** in `bin/servo.ts`

- After `runGuarded` returns in `case "land"`, if the run is done: `withClaim(root, token, () => archiveRun(root))`. An error becomes `archived: { warning }` with its message, and exit code `0`.
- `retro archive` without arguments calls `archiveRun` under the claim. `--scores`, `--audit` or a selector without a report path print the usage.

- [ ] **Step 7: Run the tests and the static checks**

Run at the same time: `bun test test/retro.test.ts test/cli-e2e.test.ts test/land.test.ts test/telemetry.test.ts test/prompts-skills.test.ts --timeout 60000` and `bun run check && bun run lint && bun run format:check`
Expected: PASS

- [ ] **Step 8: Update the documents** listed above. They say:

- `servo land` archives each finished run. If its output has `archived.warning`, the chat reports it, and runs `servo retro archive` once the cause is gone.
- `servo-retro` §1 stops only at an archive **with a report**. An archive without one and without its worktree has no retrospective any more, and the chat says so.
- `servo stats` covers every finished run. `withRetro` says how many have a retrospective, and only those have reviewer and skill figures.

- [ ] **Step 9: Commit**

```bash
git add -A && git commit -m "feat: archive every finished run, with or without a retrospective"
```

---

### Task 2: The cleanup check ignores what comes back by itself

**Files:**

- Modify: `src/core/workspace.ts` (`validateWorkspaceRemoval`, new `isBranchTaken`), `src/core/next.ts` (`fixOf`), `src/core/cli-schema.ts`
- Documents: `docs/spec.md` §4.4, `docs/specs/2026-12-30-milestone-5-design.md` §4.4, `docs/specs/2026-12-31-small-fixes-design.md` §4, `docs/specs/2027-01-01-audit-fixes-design.md` §5 (additions 2 and 3), `README.md`, `bot/SOUL.md` §5, `skills/servo-retro/SKILL.md` §8 and Hard Rules, `skills/servo-phase/SKILL.md` line 131
- Test: `test/retro.test.ts`, `test/fixes.test.ts`, `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: archives without a report from Task 1
- Produces: `isBranchTaken(root: string, name: string, branchKinds: readonly string[]): boolean` in `src/core/workspace.ts`, true if a local branch has the name or its phase has an archive
- Changes: `nextAction` is `orca worktree rm --worktree path:<worktreePath>`. The form printed today is refused by Orca, which needs `--worktree`.

- [ ] **Step 1: Write the failing tests**

In `test/retro.test.ts`:

```ts
test("the cleanup check ignores what an install or a test run makes again, and nothing else", () => {
  const { main, wt, pr } = setupMergedWorktreeRun({ phase: "caches", prNumber: 520 });
  installFakeGh({ "520": pr });
  commitFile(
    wt,
    ".gitignore",
    ".venv/\nnode_modules/\n__pycache__/\n.pytest_cache/\n.ruff_cache/\n.import_linter_cache/\n.svelte-kit/\n.DS_Store\nbench/results/\n.env\n",
    "ignore",
  );
  archiveRun(wt);
  for (const path of [
    ".venv/bin/python",
    "apps/ui/node_modules/a/index.js",
    "bench/__pycache__/a.pyc",
    ".pytest_cache/x",
    ".ruff_cache/x",
    ".import_linter_cache/.gitignore",
    ".import_linter_cache/a.json",
    "apps/ui/.svelte-kit/x",
    "docs/.DS_Store",
  ]) {
    writeRel(wt, path, "x\n");
  }
  expect(checkCleanup(main, "caches")).toMatchObject({
    ok: true,
    nextAction: `orca worktree rm --worktree path:${realpathSync(wt)}`,
  });

  writeRel(wt, "bench/results/run.json", "{}\n");
  expect(() => checkCleanup(main, "caches")).toThrow("(bench/results/)");
  rmSync(join(wt, "bench/results"), { recursive: true });
  writeRel(wt, ".env", "SECRET=1\n");
  expect(() => checkCleanup(main, "caches")).toThrow("(.env)");
});

test("a finished run without an archive is still refused", () => {
  const { main } = setupMergedWorktreeRun({ phase: "unsaved", prNumber: 521 });
  expect(() => checkCleanup(main, "unsaved")).toThrow(/unarchived/);
});
```

In `test/fixes.test.ts`:

```ts
test("a fix never gets a branch name that a branch or an archived run has", () => {
  const { root, next } = setup({ cards: [bug(22)], config: ON });
  archivePhase(root, "bugs-22"); // writes an archive file for `feat/bugs-22`
  git(root, "branch", "feat/bugs-22-2");
  expect(next()).toMatchObject({ branch: "feat/bugs-22-3", bugs: [{ number: 22 }] });
});

test("another bug's free name comes before a number", () => {
  const { root, next } = setup({ cards: [bug(22), bug(23)], config: ON });
  archivePhase(root, "bugs-22");
  expect(next()).toMatchObject({ branch: "feat/bugs-23", card: "fixes, #22" });
});
```

- [ ] **Step 2: Run them to see them fail**

Run: `bun test test/retro.test.ts test/fixes.test.ts --timeout 60000`
Expected: FAIL with `has ignored untracked files` and `feat/bugs-22`

- [ ] **Step 3: Filter the ignored files** in `validateWorkspaceRemoval`

An entry of `git ls-files` is left out if any part of its path is one of `.venv`, `node_modules`, `__pycache__`, `.pytest_cache`, `.ruff_cache`, `.import_linter_cache`, `.svelte-kit` or `.DS_Store`. The comment on the list says that a name belongs there only if an install, a build or a test run makes it again.

- [ ] **Step 4: Choose a free branch name** in `fixOf`

The first bug whose `<prefix>/bugs-<number>` isn't taken gives the name. If all are taken, it is the first bug's name with the lowest free number from `-2` on. `left` keeps its branch as today.

- [ ] **Step 5: Run the tests and the static checks**

Run at the same time: `bun test test/retro.test.ts test/fixes.test.ts test/next.test.ts test/workspace-claim.test.ts test/prompts-skills.test.ts --timeout 60000` and `bun run check && bun run lint && bun run format:check`
Expected: PASS

- [ ] **Step 6: Update the documents**

- Everywhere: `orca worktree rm --worktree <selector>`.
- `servo-retro` and `bot/SOUL.md`: Servo's chats still remove a worktree only after the owner's approval. A cleanup bot that the owner set up may remove one by its own rules, and a chat that finds its worktree gone reports that instead of an error.
- The design's §5 gets additions 2 and 3.

- [ ] **Step 7: Commit**

```bash
git add -A && git commit -m "feat: let the cleanup check pass over caches, and give each fix a new branch name"
```

- [ ] **Step 8: Check the whole branch**

Run: `bun run build`, then `bun test --parallel=5 --timeout 60000`
Expected: PASS. Then one fresh reviewer reads the whole branch before the PR opens.

---

## After the merge

Nothing here is part of the PR. The owner merges it while no delivery runs, and the primary checkout is brought up to date.

- [ ] **1. Archive the finished runs that have no archive.** In each of their worktrees: `servo claim acquire retro <session-id>`, `servo retro archive`, `servo claim release`. `cleanup-page` and `cleanup-agents` have one from their retrospectives. Check: `servo stats --repo groundly` counts each of them.

- [ ] **2. Change Sweep's settings together,** so that no text still forbids what another one orders.

  - Schedule of `5d754660-9758-4ec9-bfc0-cb8bf18b9c5c`: from Fridays to `0 16 * * *`. Its prompt names both repositories.
  - `SOUL.md` and `skills/workspace-hygiene/SKILL.md` get these rules in place of "removes only the ones you pick" and "I start by reading and reporting only":

    **Remove a worktree without asking** only if all of these hold, checked right before the removal:
    1. Its PR is merged, and its `HEAD` is that PR's last commit or is on `origin/main` after a fetch.
    2. `servo retro check-cleanup <phase>` passes, run from the repository's main checkout. `<phase>` is the branch name after the slash, not the folder's name.
    3. `servo fleet` shows no active run and no worker there, and the Item that it names for this worktree (`orca bot item show <id>`) is done or canceled.
    4. No agent, terminal or chat is open in it.

    Then: `orca worktree rm --worktree path:<path> --delete-branch`, which deletes the branch only if Orca can prove that it is merged. Never `--force`.

    **Delete a local branch without asking** only if its tip is on `origin/main` after a fetch and no worktree has it checked out. Never `main` or `v1`. Never a branch on GitHub.

    **Ask about the rest** in one question, and only if something in it wasn't in the last one. Say per worktree which rule it fails. With nothing to ask, post only what was removed.

    If a check can't be read, the worktree stays.

- [ ] **3. The owner reads the first run.** Sweep first lists what it would remove by itself and removes nothing. After the owner's OK, the daily schedule goes live.

Expected after the first run: the finished worktrees in Groundly whose Items are done are gone. `engine-choice`, `backup-hourly-page` and the worktrees of cards that still wait stay, because they have no merged PR. `salp` in Servo is asked about, because its commits exist nowhere else.
