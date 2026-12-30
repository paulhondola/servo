# Cards of a Shared Spec Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Servo finds a component spec linked by its GitHub URL, and every worker's brief names the one card it builds.

**Architecture:** The card registered with the workspace is pinned into the run at `servo start`, next to the spec it belongs to. `servo prepare` and `runCardNumber` read it from there. Card parsing stays in `src/adapters/board.ts`, and the scan for card keys goes next to the other spec parsing in `src/core/plan.ts`.

**Tech Stack:** Bun 1.5, strict TypeScript, `bun test`, real temporary git repositories, the fake `gh` of the existing tests.

**Spec:** [Work that continues while Paul is away](../specs/2026-12-30-work-while-away-design.md), §4 and §4.1, step 1 of §11. §4.2 (Groundly's documents) and §4.3 (#119) are steps 2 and 3 and get no task here.

## Global Constraints

- No runtime dependencies. Only Bun and `node:*` built-ins.
- `.ts` import extensions, `printWidth = 100`. Every commit passes `bun run format:check`, `bun run lint`, `bun run check` and `bun run build`.
- JSON on stdout. A refusal is one line on stderr with exit code `1` and names its cause.
- No mutating Orca command in `src/` or `bin/`.
- Tests use no network and never touch `~/.local/state/servo`. A guardrail is tested by its effect (the refused start, the text in the brief), not by what the caller passed.
- Prompts, skills and `bot/SOUL.md` contain nothing specific to Groundly and no `{{…}}`.
- Comments state intent, never history.
- A card is written `<key>, #<number>`.
- `servo` on this Mac runs from this checkout, so no Servo delivery may run here while the branch is being built.

## Review Focus

1. **A card on an ordinary spec.** Every tracked card is registered, so most briefs name one, but the items of a one-card spec carry no keys. The whole list then counts, instead of nothing. Task 3.
2. **A card without its number** (`--card bundle-fixes`) on a shared spec: `servo start` refuses and shows the full form, because the board and the PR need the number. Task 2.
3. **An ordinary list that looks like cards:** "1. `score-sum`: …" under a design heading, in a code block, or "1. `len(t) >= 100`: …" doesn't make a spec shared, so a normal spec still starts without a card. Task 2.
4. **The same card written differently:** ``**Card:** `agent-choice`, [#115](https://github.com/…/issues/115)`` in a plan equals `agent-choice, #115` in the workspace. Task 2.
5. **Two cards of one spec whose planners name the plan after the spec:** each plan is named after its branch, so the second card doesn't edit the first card's merged plan. Task 3.

---

### Task 1: Spec links by GitHub URL

**Files:**

- Modify: `src/adapters/board.ts` (`findSpecPathInTexts`, `extractSharedSpecPath`, their call in `boardCheck`)
- Test: `test/board.test.ts` (`describe("boardCheck")`)

**Interfaces:**

- Consumes: `resolveRepoSlug(root): { owner: string; name: string }` and `cfg.defaultBranch`, both already read in `boardCheck`.
- Produces: nothing for later tasks. `findSpecPathInTexts` and `extractSharedSpecPath` get one more parameter, `blobPrefix: string`, and stay private.

- [ ] **Step 1: Write the failing tests**

Take the setup of "strips trailing sentence punctuation from fallback prose spec paths in Component text" and move it into a helper `checkCardOfComponent(body: string)`. It returns `boardCheck(root, 72)` for a component with that body. The fake repository is `octocat/demo`, its default branch is `main`, and `docs/specs/real.md` exists there.

```ts
test("accepts a link to this repository's default branch as the Component's shared spec", () => {
  const url = "https://github.com/octocat/demo/blob/main/docs/specs/real.md";
  for (const body of [`Spec: [Real](${url})`, `Spec: ${url}.`, `<${url}>`, `[Must](${url}#must)`]) {
    expect(checkCardOfComponent(body).component?.specPath, body).toBe("docs/specs/real.md");
  }
});

test("a link to another repository, branch or commit is not a spec link", () => {
  for (const place of [
    "octocat/other/blob/main",
    "octocat/demo/blob/feat/x",
    "octocat/demo/blob/0a1b2c3",
  ]) {
    const body = `[Real](https://github.com/${place}/docs/specs/real.md)`;
    expect(() => checkCardOfComponent(body), place).toThrow(/no linked shared spec/);
  }
});
```

- [ ] **Step 2: Run them and see the first one fail**

Run: `bun test test/board.test.ts`
Expected: the first new test fails with "Multi-card component #172 has no linked shared spec in its body or comments." The second passes already and guards the change.

- [ ] **Step 3: Accept the URL in `findSpecPathInTexts`**

`boardCheck` passes `` `https://github.com/${slug.owner}/${slug.name}/blob/${cfg.defaultBranch}/` `` as `blobPrefix`. The fallback pattern gets the escaped prefix as an optional, uncaptured group directly before the captured path. `<` joins the characters allowed before a link, and `#` and `?` join those that end the path. `verifyOriginRegularFile` still checks the result, unchanged.

- [ ] **Step 4: Run the tests**

Run: `bun test test/board.test.ts`
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/adapters/board.ts test/board.test.ts
git commit -m "feat(board): accept a GitHub link to a component's shared spec"
```

---

### Task 2: One card per run

**Files:**

- Modify: `src/core/plan.ts` (new `cardKeys`), `src/adapters/board.ts` (`parseCardKey`, new `sameCard`), `src/core/workspace.ts` (`registerCurrentWorkspace`), `src/core/run.ts` (`Run`, `start`, `registerPhasePlan`, `runCardNumber`), `docs/spec.md` §4.1 stage 1
- Test: `test/plan-hooks.test.ts`, `test/board.test.ts`, `test/workspace-claim.test.ts`, `test/run.test.ts`, `test/issue.test.ts`

**Interfaces:**

- Consumes: `phaseWorkspace(root)?.card`, `DocumentHeaders.card`, and the private `updateFenceState` of `plan.ts`.
- Produces:
  - `Run.card?: string`, the pinned card as it was written. Runs started before this change have none and continue as they are.
  - `cardKeys(specText: string): string[]` in `plan.ts`: distinct lowercase keys in order of appearance.
  - `sameCard(a: string, b: string): boolean` in `board.ts`. `run.ts` may import it, because `board.ts` imports only `git.ts` and `config.ts`.

- [ ] **Step 1: Write the failing parser tests**

In `test/plan-hooks.test.ts`:

````ts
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
````

In `test/board.test.ts`, next to the card header parsers:

```ts
const linked = "`agent-choice`, [#115](https://github.com/octocat/demo/issues/115)";
expect(parseCardKey(linked)).toBe("agent-choice");
expect(sameCard(linked, "agent-choice, #115")).toBe(true);
expect(sameCard("#115", "agent-choice, #115")).toBe(true);
expect(sameCard("agent-choice, #115", "usage-limit, #115")).toBe(false);
expect(sameCard("agent-choice, #115", "agent-choice, #116")).toBe(false);
expect(sameCard("agent-choice", "usage-limit, #118")).toBe(false);
```

In `test/workspace-claim.test.ts`: `registerCurrentWorkspace(wsRoot, { card: "card-a, #11\n- **spec:** other" })` throws `/single line/`.

- [ ] **Step 2: Write the failing run tests**

In `test/run.test.ts`. The helper `cardWorktree(root, key, card?)` adds a linked worktree on `feat/<key>` from `origin/main`, registers it with `{ mode: "full", spec: "docs/specs/shared.md", card }`, records a chat approval for the spec, and returns its root. The shared spec has `card-a` and `card-b` under `## Acceptance: Must` and is on `origin/main`.

| Test                                                                                                       | Assertion                                                                                                                     |
| ---------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- |
| "two cards of one shared spec run side by side"                                                            | `start` in the second worktree succeeds while the first exists; `load(b)?.card` is `card-b, #12`                              |
| "a shared spec refuses to start without one of its cards", for `undefined`, `"card-a"` and `"card-z, #19"` | throws a one-line message matching `/items for 2 cards \(card-a, card-b\).*--card "<key>, #<number>"/`, and `load` is `null`  |
| "a spec for one card starts without a registered card"                                                     | `specMarkdown()` with "1. `score-sum`: …" and "2. `rank-sum`: …" under `## Design` starts, and `card` is `undefined`          |
| "a card in the header must be the workspace's card"                                                        | spec header `card-a, #11`, workspace `card-b, #12`: `start` throws `/names card "card-a, #11".*registered for "card-b, #12"/` |
| "plan bind refuses a plan for another card and leaves the workspace unbound"                               | plan header `card-b, #12` on the `card-a` run throws the same message; `phaseWorkspace(a)?.plan` is `undefined`               |
| "plan bind takes the card from the plan when the run has none"                                             | after the bind, `load(root)?.card` is the plan's header                                                                       |
| "a run refuses to continue for another registered card"                                                    | register `card-b, #12` in the `card-a` worktree: `start(a)` throws `/builds card "card-a, #11"/`                              |

In `test/issue.test.ts`: `runCardNumber(root, { ...run, card: "board-sync, #42" })` is `42` when neither document has a card header.

- [ ] **Step 3: Run them and see them fail**

Run: `bun test test/plan-hooks.test.ts test/board.test.ts test/workspace-claim.test.ts test/run.test.ts test/issue.test.ts`
Expected: the files that import `cardKeys` or `sameCard` fail with "Export named … not found"; the new run and workspace tests fail because nothing refuses.

- [ ] **Step 4: Implement the parsers**

- `cardKeys`: a line counts when it is outside a code fence, matches ``/^\s*\d+\.\s+`([A-Za-z0-9][A-Za-z0-9._-]*)`:/``, and its nearest heading's text starts with `Acceptance`, `Must`, `Later` or `Human-only` (any case).
- `parseCardKey` also accepts backticks around the key and `[` before `#`.
- `sameCard`: when both name a number, the numbers must be equal, and the keys too if both have one. Otherwise the trimmed texts must be equal.
- `registerCurrentWorkspace` refuses a card with a line break: `Workspace card must be a single line.`

- [ ] **Step 5: Pin the card in `run.ts`**

A private `cardFor(kind: "spec" | "plan", path: string, content: string, registered: string | undefined): string | undefined` returns `registered`, or else the document's header. It refuses in two cases:

- The header names another card: `<path> names card "<header>", but this workspace is registered for "<registered>".`
- `kind` is `"spec"`, `cardKeys(content)` has more than one key, and the card's `parseCardKey` isn't one of them: `<path> has items for <n> cards (<keys>); run servo workspace register --spec <path> --card "<key>, #<number>" first.`

Where it is used:

- `start`, new run: call it with `phaseWorkspace(root)?.card` before `fetchMain`, and save `card` in both the full and the fast object when it is defined.
- `start`, unfinished run: when run and workspace both have a card and `sameCard` is false, refuse with `This run builds card "<run>", but the workspace is registered for "<workspace>".` before the `--accept` branch. That branch then calls `cardFor` with `current.card ?? workspace?.card` and saves the result.
- `registerPhasePlan`: call it right after `checkPlan(plan)`, before `bindWorkspacePlan`, with `activeRun?.card ?? workspace?.card`, and save the result with the run.
- `runCardNumber`: `run.card` is the last candidate after the two headers.

- [ ] **Step 6: Say so in `docs/spec.md` §4.1 stage 1**

Item 2 registers with `--spec` and `--card "<key>, #<number>"`. Item 6 says that `servo start` refuses a shared spec without one of its cards, and a header or plan that names another card.

- [ ] **Step 7: Run the tests**

Run: the command of step 3.
Expected: all pass.

- [ ] **Step 8: Commit**

```bash
git add src test docs/spec.md
git commit -m "feat(run): pin one card of a shared spec to its run"
```

---

### Task 3: The card in every brief

**Files:**

- Modify: `src/core/prepare.ts` (`formatCommonContext`), `prompts/planner.md:17,28`, `prompts/plan-checker.md:13,22`, `prompts/implementer.md:11`, `prompts/review-protocol.md:52-62`, `prompts/reviewers/requirements.md:8`, `docs/spec.md` §4.1 stage 1
- Test: `test/prepare.test.ts`, `test/prompts-skills.test.ts`, `test/cli-e2e.test.ts`

**Interfaces:**

- Consumes: `Run.card` from Task 2.
- Produces: the line `- **Card:** <run.card>` under `## 2. Pinned Dispatch Context`, directly after `mode`. A run without a card has no such line.

- [ ] **Step 1: Write the failing tests**

- `test/prepare.test.ts`: a helper `expectCard(manifest)` checks that the pinned context of every dispatch in `manifest.batches.flat()` contains `- **Card:** search-box, #42`. Save the run with that `card` in the existing tests that prepare `plan`, `check-plan`, `task`, `review`, `fix-ci`, `fix-review` and `resolve`, and call the helper on each manifest. In the test that starts with "review fixes:", whose run has no card, the pinned context of `check-plan` contains no `**Card:**`.
- `test/prompts-skills.test.ts`: `planner.md`, `plan-checker.md`, `review-protocol.md` and `reviewers/requirements.md` each contain `pinned context names a card and the spec's acceptance items carry card keys`. The first three also contain `Otherwise the full list counts`. `planner.md` contains `YYYY-MM-DD-<slug>.md`.
- `test/cli-e2e.test.ts`: "two cards of one shared spec each get their own brief". Two linked worktrees run `workspace register --spec docs/specs/shared.md --card "card-a, #11"` (and `card-b, #12`), then `greenflag docs/specs/shared.md --chat`, `claim acquire deliver`, `start` and `prepare plan`. The second brief contains `- **Card:** card-b, #12` and not `card-a, #11`. A third worktree registered without `--spec` gets exit code `1` from `greenflag docs/specs/shared.md --chat`, with `Open this spec in its phase workspace` on stderr.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/prepare.test.ts test/prompts-skills.test.ts` and `bun test test/cli-e2e.test.ts -t "two cards"`
Expected: failures on the missing `**Card:**` line and the missing prompt text. Registering, approving and starting two cards already works, so only the brief assertions fail in the e2e test.

- [ ] **Step 3: Print the card and change the prompts**

- `formatCommonContext` adds the line when `run.card` is set. `formatHeadersSummary` stays as it is.
- The condition in the four prompts becomes "If the pinned context names a card and the spec's acceptance items carry card keys". The rules that follow it stay. `Otherwise the full list counts` ends the passage. `implementer.md:11` only changes "when `**Card:**` is set" to the same condition.
- `planner.md:28`: the plan's `**Card:**` header repeats the pinned card exactly.
- `planner.md`, where the plan is written: name it `YYYY-MM-DD-<slug>.md`, where `<slug>` is the branch without its `<kind>/`. Nothing names the file today, and `servo plan bind` accepts an edit of a plan that another card merged.
- `docs/spec.md` §4.1 stage 1 item 6: every brief names the card.

- [ ] **Step 4: Run the tests**

Run: the commands of step 2.
Expected: all pass.

- [ ] **Step 5: Commit**

```bash
git add src/core/prepare.ts prompts test docs/spec.md
git commit -m "feat(prepare): name the card in every brief"
```

---

### Task 4: Instructions and the bot's playbook

**Files:**

- Modify: `skills/servo-phase/SKILL.md` (§1 step 5, "Multi-Card Component Shortcut" step 2), `skills/servo-deliver/SKILL.md` (§1 step 3, `publish` row), `src/core/cli-schema.ts:77-79`, `bin/servo.ts` (three usage strings), `README.md` ("`servo` Orca Bot Setup"), `bot/SOUL.md`
- Test: `test/prompts-skills.test.ts`, `test/cli-schema.test.ts`

**Interfaces:**

- Consumes: the refusals of Task 2.
- Produces: nothing in code.

- [ ] **Step 1: Try the link on the live bot**

`bot/SOUL.md` is already on `main`, so this doesn't wait for the branch. Keep the 87-byte placeholder as `SOUL.md.orig`, run `ln -sf ~/Developer/servo/bot/SOUL.md ~/.orca/bots/servo/SOUL.md`, and ask the Servo bot in a new chat which three tiers it works under. If it can't name them, or Orca has replaced the link with a file, restore the placeholder. The README then keeps its copy instruction, the `ln -sf` assertion below goes away, and the report to Paul says so.

- [ ] **Step 2: Write the failing tests**

- `servo-phase/SKILL.md` contains `servo workspace register <kind>/<card-key> --spec <spec-path> --card "<card-key>, #<number>"`.
- `servo-deliver/SKILL.md` contains `only this card's items`.
- The schema's usage and flag for `workspace register` contain `--card "<key>, #<number>"`.
- `README.md` contains `ln -sf` and not `copy/sync`.
- `bot/SOUL.md` contains `never edit this file`.

- [ ] **Step 3: Run them and see them fail**

Run: `bun test test/prompts-skills.test.ts test/cli-schema.test.ts`
Expected: the new assertions fail.

- [ ] **Step 4: Change the texts**

- `servo-phase` §1 step 5: a tracked card is registered with `--card "<key>, #<number>"`. Shortcut step 2: a child card needs no spec of its own. It gets a worktree registered with the command above, then goes straight to §6. `--spec` is required there, because other cards hold the same spec.
- `servo-deliver` §1 step 3: when `servo start` says that a spec has items for several cards, register the card and start again. `publish` row: `Later` and `Human-Only` tiers count only this card's items when the run has a card and the items carry card keys.
- `cli-schema.ts` and the usage strings in `bin/servo.ts`: `--card "<key>, #<number>"`.
- `README.md`: replace "copy/sync" with a link, so that the bot always reads the current playbook:

  ```sh
  ln -sf <botSoulPath> ~/.orca/bots/servo/SOUL.md
  ```

- `bot/SOUL.md` §1: Orca tells every bot to update its `SOUL.md` when its owner changes how it works. Through the link, that would edit this repository. One line says: "This playbook is a tracked file of the servo repository: never edit this file from a Bot chat. Propose the change to the owner as a pull request."

- [ ] **Step 5: Run every check**

Run: `bun run format:check && bun run lint && bun run check && bun run build`, then `bun test`
Expected: all pass. The full test run takes over three minutes, so start it in the background.

- [ ] **Step 6: Commit**

```bash
git add skills src/core/cli-schema.ts bin/servo.ts README.md bot/SOUL.md test
git commit -m "docs: register cards of a shared spec and link the bot's playbook"
```

---

## After the tasks

These need the real repositories and Orca, so the session that finishes the branch does them, not a task's worker.

- [ ] In `~/Developer/groundly`, `servo board check 119` returns `"ok": true` and `component.specPath` is `docs/superpowers/specs/2026-12-26-v2-backup-and-sharing-design.md`. Also check #111, #116 and #120: none may be refused for a missing spec link, though another reason, such as an open blocker, is fine. The command only reads.
- [ ] The planner's brief names one card: prepare one for `bundle-fixes, #119` in a throwaway clone of Groundly with its own `SERVO_STATE_HOME`, then delete both.
- [ ] Open the PR. Paul merges it.
- [ ] Put this checkout back on an updated `main`. Both `servo` and the bot's playbook read whatever is checked out here.
