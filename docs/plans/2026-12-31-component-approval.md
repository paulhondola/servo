# Component Approval Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** One tap on Paul's phone approves every card of a component, or merges a PR that Servo held.

**Architecture:** Servo prints a question that ends in a code made from exactly what it asks about, and the bot posts it. When Paul answers, Servo reads the item from Orca itself, computes the question again and accepts only the owner's answer to that question. Component approvals live in their own table, and `findApproval` stays the only lookup. A running card keeps its pinned spec version when a newer one arrives from the default branch.

**Tech Stack:** Bun 1.5, strict TypeScript, `bun:sqlite`, `bun test`, real temporary git repositories, the fake `gh` of the existing tests, an injected fake Orca runner.

**Spec:** [Work that continues while Paul is away](../specs/2026-12-30-work-while-away-design.md), step 4 of §11: §5.1–§5.3, the second bullet of §5.4, the "held PR" paragraph of §6, and their rows in §9 and §10. Parking, `servo next`, a card taking a new spec version, and spec PRs merged by a tap are steps 5 and 6 and get no task here.

## Global Constraints

- No runtime dependencies. Only Bun and `node:*` built-ins.
- `.ts` import extensions, `printWidth = 100`. Every commit passes `bun run format:check`, `bun run lint`, `bun run check` and `bun run build`.
- JSON on stdout. A refusal is one line on stderr with exit code `1` and names its cause.
- `src/` and `bin/` call Orca only to read. The one new query is `orca bot item show <id> --json`.
- Tests use no network, no real Orca and never touch `~/.local/state/servo`. A guardrail is tested by its effect (the refused `start`, the `gh pr merge` that wasn't called).
- Prompts, skills and `bot/SOUL.md` contain nothing specific to Groundly and no `{{…}}`.
- Comments state intent, never history.
- Documents change in the same commit as the code they describe. Each task names its own.
- `servo` on this Mac runs from `~/Developer/servo`. Build in the worktree, and never run the branch's `servo` against the real state folder.

## Decisions

| Question                                     | Decision                                                                                                                                                                                                                         |
| -------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which cards are listed?                      | Sub-issues whose key has a numbered line in the spec, without the `github.later_label`. Servo's own `<key>: later` issues have the same key as the card they come from, so without this rule #183 would count as `bundle-fixes`. |
| Closed cards?                                | They stay in the list and are shown as done. Otherwise a card that merges between the question and the tap would change the code and waste the answer.                                                                           |
| What must match in an answer?                | The whole question text and both labels, not only the code. The question event must hold exactly one question, because an answer names the event and not the question.                                                           |
| Several answers?                             | The owner's last answer to that question counts.                                                                                                                                                                                 |
| `Not now`, then an approval in the terminal? | The approval counts. `Not now` never removes an approval.                                                                                                                                                                        |
| How long does an OK for a held PR last?      | Like `landing.reviewed`: it is tied to one commit, and only a clean merge of the default branch moves it on.                                                                                                                     |

## Review Focus

1. **An item with a long history.** Orca returns 50 events at a time, so the answer can be on the second page. Servo reads all pages, and an incomplete read counts as no answer. Task 2.
2. **An older approved spec version put back on a branch.** Its approval is still stored, so the card would start and undo the default branch's newer spec when it lands. `start` refuses. Task 3.
3. **A worker that opens the spec by its path** after a newer version was merged in would build the wrong version. The brief tells it how to read the pinned one. Task 1.
4. **A held PR whose reason is only in the status.** A `--chat` approval can be `held` without a stored `landing.hold`. `land --ask` still names the reason. Task 5.
5. **The default branch moves after the OK for a held PR.** CI runs again on the merge, then the PR lands without a second question. Task 5.

---

### Task 1: A running card keeps its spec version

**Files:**

- Modify: `src/core/run.ts` (`checkSpecUnchanged`, `needsAcceptance`, `start`, `runTakesOver`), `src/core/land.ts` (`verifyArtifactsUnchanged`, the last spec check in `land`), `src/core/prepare.ts` (`formatCommonContext`), `docs/spec.md` §2 and §4.1, `AGENTS.md` (immutable artifacts)
- Test: `test/run.test.ts`, `test/land.test.ts`, `test/prepare.test.ts`

**Interfaces:**

- Produces: `specStands(root: string, run: Run, defaultBranch: string): boolean`, exported from `run.ts`. It replaces every comparison of `HEAD`'s spec with `run.specBlob`.

The rule, where `base(x)` is `git merge-base origin/<defaultBranch> x`:

```text
inherited = blob(base(run.start), spec) == run.specBlob
inherited     → blob(HEAD, spec) == blob(base(HEAD), spec)
not inherited → blob(HEAD, spec) == run.specBlob
A missing file never stands.
```

Don't accept "equals either one": that would let a card put the old spec back over the default branch's newer one.

- [ ] **Step 1: Write the failing tests**

In `test/land.test.ts`, the first half of "land rejects landing merges that alter the approved spec or plan and resets HEAD" describes a spec that came from `main` and changed there. That is now allowed. Move its setup into a helper `setupInheritedLanding(root)`, with the same return value as `setupFullLanding`, and leave the plan half as it is.

```ts
test("a card lands on the spec version it started with when main brings a newer one", () => {
  const { root, origin } = createRepoWithOrigin();
  const { specPath, specBlob, pr } = setupInheritedLanding(root);
  advanceOriginMain(origin, specPath, makeSpec("- Upstream spec edit."), "edit spec on main");
  installFakeGh(pr);

  land(root);

  const merged = load(root)!;
  expect(merged.specBlob).toBe(specBlob);
  expect(git(root, "rev-parse", `HEAD:${specPath}`).trim()).not.toBe(specBlob);
  passCi(root);
  const gh = installFakeGh({ ...pr, headRefOid: merged.head });
  expect(land(root).next.step).toBe("done");
  expect(mergeCalls(gh)).toHaveLength(1);
});
```

`passCi(root)` saves a passed CI record for the run's current head. `mergeCalls(gh)` returns the recorded `gh pr merge` calls. Task 5 uses both again.

More tests, each with the setup named in its title:

- `test/land.test.ts`: "a card that puts the old spec back over main's newer one is refused". After the merge, a commit restores the old text and is saved as the run's head. `land` throws `/spec changed/i`, and there is no merge call.
- `test/run.test.ts`: "a card whose own commit changed an inherited spec is refused". `task(root, 1)` throws `/spec changed/i`.
- `test/run.test.ts`: "start --accept keeps the pinned version after main changed the spec". `specBlob` is unchanged, and no approval for the new version exists.
- `test/prepare.test.ts`: "a brief names the pinned spec when the checkout has a newer one". The rendered spec file contains `git cat-file blob <specBlob>`. Without a newer version, it doesn't.

Existing tests for a spec that exists only on the branch must pass unchanged.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/land.test.ts test/run.test.ts test/prepare.test.ts`
Expected: the first test fails with "changed the approved spec file", the `--accept` one with "No green-flag approval covers", and the brief lacks the command. The two refusals pass already and guard the change.

- [ ] **Step 3: Add `specStands` and use it**

- `checkSpecUnchanged` keeps its symlink check through `readCommittedFile` and reads the default branch from `loadBaseConfig(root, run.base, run.allowedRuleFiles)`, as `mergedMain` does.
- All refusal texts stay as they are.
- `start --accept` in full mode: if `specStands`, `targetBlob` is `current.specBlob` and `cardFor` reads that blob. Otherwise both come from `HEAD`, as today.
- `runTakesOver` reads the spec's headers from `run.specBlob`.
- `planCheckedSince` stays. After a newer version arrives it asks for a full check, which is safe.

- [ ] **Step 4: Name the pinned version in every brief**

When the spec at `dispatchHead` differs from `run.specBlob`, `formatCommonContext` adds after `specBlob`:

```text
- **specNote:** `<spec>` in this checkout is a newer version, which this card doesn't follow. Wherever you are told to read the spec, read `git cat-file blob <specBlob>` instead.
```

- [ ] **Step 5: Run the tests**

Run: `bun test test/land.test.ts test/land-concurrency.test.ts test/run.test.ts test/run-m3.test.ts test/prepare.test.ts`
Expected: all pass.

- [ ] **Step 6: Update the documents and commit**

`docs/spec.md` and `AGENTS.md` say: a run keeps the spec version it started with. A newer one may arrive from the default branch, but the card's own commits may not change the spec.

```bash
git add src/core test docs/spec.md AGENTS.md
git commit -m "feat(run): keep a card's spec version when the default branch changes the spec"
```

---

### Task 2: Verify the owner's answer

**Files:**

- Modify: `src/adapters/orca.ts`, `AGENTS.md` and `docs/spec.md` §2 (allowed read-only queries)
- Create: `src/core/ask.ts`
- Test: `test/orca-adapter.test.ts`, `test/ask.test.ts`

**Interfaces:**

- Consumes: `OrcaRunner`, `parseOrcaEnvelope`, `isRecord`, `nonEmptyString`.
- Produces in `orca.ts`:

```ts
export interface OrcaItemEvent {
  id: string;
  actor: string | null;
  text: string | null;
  answers: string | null;
  questions: { prompt: string; labels: string[] }[];
}
export function readOrcaItem(
  itemId: string,
  options?: { runner?: OrcaRunner },
): { available: true; events: OrcaItemEvent[] } | { available: false; warning: string };
```

- Produces in `ask.ts`:

```ts
export interface Ask {
  code: string;
  comment: string;
  question: string;
  options: { label: string; detail: string }[];
}
export interface OwnerAnswer {
  label: string;
  item: string;
  questionEvent: string;
  answerEvent: string;
}
/** The first 8 hex characters of the SHA-256 of `JSON.stringify(parts)`. */
export function askCode(parts: readonly unknown[]): string;
/** Return the owner's last answer to exactly this question, or throw the reason it doesn't count. */
export function ownerAnswer(
  itemId: string,
  ask: Ask,
  options?: { runner?: OrcaRunner },
): OwnerAnswer;
```

The real shape, from Orca 1.4.328, for the fixture:

```json
{
  "ok": true,
  "result": {
    "item": { "number": 3 },
    "nextCursor": "e81",
    "events": [
      {
        "id": "e35",
        "kind": "commented",
        "actor": { "kind": "bot", "botId": "b1", "chatId": "c1" },
        "data": {
          "text": "…",
          "ask": {
            "context": "…",
            "questions": [
              {
                "prompt": "Approve component #7, version 1a2b3c4d?",
                "options": [
                  { "label": "Approve", "detail": "…" },
                  { "label": "Not now", "detail": "…" }
                ]
              }
            ]
          }
        }
      },
      {
        "id": "e39",
        "kind": "commented",
        "actor": { "kind": "owner" },
        "data": { "text": "Approve", "requestId": "r1", "answers": "e35", "answeredText": "…" }
      }
    ]
  }
}
```

- [ ] **Step 1: Write the failing adapter tests**

- "readOrcaItem reads every page": the first page has `nextCursor: "e2"`, the second has `null`. The calls are `["bot","item","show","3","--json"]` and `["bot","item","show","3","--after","e2","--json"]`, and the events of both pages come back in order.
- "readOrcaItem is unavailable unless it read everything": a failing second page, a cursor that repeats, more than 100 pages, invalid JSON, `ok: false`, and `events` missing.
- "readOrcaItem refuses an item id that isn't a number": `"--help"`, `"3 4"` and `""`. The runner isn't called.

- [ ] **Step 2: Write the failing verifier tests**

`test/ask.test.ts` builds the fixture above with `item(events)`. "the owner's tap counts" expects `{ label: "Approve", item: "3", questionEvent: "e35", answerEvent: "e39" }`. "these don't count" is a table, and each row throws its own cause:

| Change to the fixture                                          | Message contains                   |
| -------------------------------------------------------------- | ---------------------------------- |
| The answer's actor is `bot`, or has no `kind`                  | `no answer from the owner`         |
| `answers` is missing, or names an event that isn't on the item | `no answer from the owner`         |
| The question has an older code                                 | `no question with code 1a2b3c4d`   |
| The question event holds two questions                         | `no question with code 1a2b3c4d`   |
| The labels are `Approve` and `Later`                           | `no question with code 1a2b3c4d`   |
| The text is `approve`, `Approve, but wait` or missing          | `isn't one of the offered answers` |
| `Approve`, then a later free-text answer to the same question  | `isn't one of the offered answers` |
| The runner fails                                               | `Orca can't be read`               |

- [ ] **Step 3: Run them and see them fail**

Run: `bun test test/orca-adapter.test.ts test/ask.test.ts`
Expected: FAIL, because `readOrcaItem` and `src/core/ask.ts` don't exist.

- [ ] **Step 4: Implement both, then run the tests**

An event without a usable field gets `null` or an empty list there and stays in the list. The refusal for free text doesn't repeat the text.

Run: `bun test test/orca-adapter.test.ts test/ask.test.ts`
Expected: all pass.

- [ ] **Step 5: Update the documents and commit**

`AGENTS.md` and `docs/spec.md` add `orca bot item show --json` to the read-only queries.

```bash
git add src/adapters/orca.ts src/core/ask.ts test AGENTS.md docs/spec.md
git commit -m "feat(ask): verify the owner's answer to a question Servo wrote"
```

---

### Task 3: Component approvals in the ledger

**Files:**

- Modify: `src/core/approvals.ts`, `src/core/run.ts` (`start`), `src/core/land.ts` (its `findApproval` call), `docs/spec.md` §2 and §5.1–§5.3, `AGENTS.md` (Green Flag)
- Test: `test/approvals.test.ts`, `test/run.test.ts`, `test/land.test.ts`

**Interfaces:**

- Consumes: `askCode`, `OwnerAnswer` (Task 2), `parseCardKey`, `parseCardNumber`.
- Produces in `approvals.ts`:

```ts
export interface ComponentPins {
  component: number;
  specPath: string;
  specBlob: string;
  cards: { number: number; key: string }[];
  ruleFiles: string[];
}
export interface ComponentApproval {
  component: number;
  specBlob: string;
  autoMerge: true;
  reviewPlan: false;
  allowedRuleFiles: string[];
  source: "tty" | "phone";
  grantedAt: string;
}
export function componentCode(root: string, pins: ComponentPins): string;
export function componentState(
  root: string,
  pins: ComponentPins,
): "asked" | "declined" | "approved" | null;
export function lastComponentApproval(
  root: string,
  component: number,
  specPath: string,
): ComponentApproval | null;
export function recordComponentAsked(root: string, pins: ComponentPins): void;
export function recordComponentDecision(
  root: string,
  pins: ComponentPins,
  decision:
    | { source: "tty"; isTty?: boolean }
    | { source: "phone"; approved: boolean; answer: OwnerAnswer },
): "declined" | "approved";
```

- `findApproval` and `requireApproval` take a last, optional `card?: string` and return `ApprovalRecord | ComponentApproval`.

- [ ] **Step 1: Write the failing ledger tests**

- "a component approval covers its listed cards and nothing else": `findApproval(root, "feat/a", spec, blob, "full", "card-a, #11")` returns `autoMerge: true` and the pinned rule files. Each of these returns `null`: `card-c, #13`, `card-a, #12`, `card-a` without a number, no card, another blob, another path, mode `fast`.
- "a version that was only asked or declined approves nothing".
- "Not now never removes an approval, and an approval replaces Not now".
- "asking again leaves a declined or an approved version as it is".
- "the branch's own approval comes first": with a `--chat` row for the branch, `autoMerge` is `false`.
- "a terminal approval of a component needs a terminal": `{ source: "tty", isTty: false }` throws "Interactive TTY confirmation is required", and nothing is stored.
- "a ledger from before component approvals still works": create the file with only today's `approvals` table and one row, using raw SQL in the test. The row is found, a component lookup returns `null`, and a component approval can then be recorded.
- "a ledger that holds only component approvals is read".
- "the code changes with each pinned value and not with the order of the cards".

- [ ] **Step 2: Write the failing effect tests**

- `test/run.test.ts`, next to "one card of a shared spec per run": "a component approval starts a listed card". The run has `autoMerge: true` and the pinned rule files. An unlisted card is refused with "No green-flag approval covers".
- `test/run.test.ts`: "a branch can't start on an older approved version". Version 1 is approved, `main` has version 2, and the branch commits version 1 back. `start` throws `/differs from origin\/main/`.
- `test/land.test.ts`: "a component approval merges a listed card", with one `gh pr merge` call and no row in `approvals`.

- [ ] **Step 3: Run them and see them fail**

Run: `bun test test/approvals.test.ts test/run.test.ts test/land.test.ts`
Expected: FAIL on the missing exports. The existing tests pass.

- [ ] **Step 4: Implement the table and the lookup**

```sql
CREATE TABLE IF NOT EXISTS component_approvals (
  repo_root TEXT NOT NULL,
  code TEXT NOT NULL,
  component INTEGER NOT NULL,
  spec_path TEXT NOT NULL,
  spec_blob TEXT NOT NULL,
  cards TEXT NOT NULL,
  rule_files TEXT NOT NULL,
  state TEXT NOT NULL,
  source TEXT,
  item TEXT,
  question_event TEXT,
  answer_event TEXT,
  decided_at TEXT,
  PRIMARY KEY (repo_root, code)
)
```

- `componentCode` is `askCode(["component", repoKey(root), component, specPath, specBlob, cards, ruleFiles])`, with the cards sorted by number and the rule files by name.
- `withReadableDb` checks for the table that the query needs, so either table may be missing.
- A stored `state` or `source` outside its known values is refused, as `toApprovalRecord` does.
- `start` passes the card it resolved with `cardFor`, on both of its paths. `land` passes `run.card`.
- After `start` found a component approval, on both paths, the spec at `HEAD` must equal the one at `git merge-base origin/<defaultBranch> HEAD`. Otherwise it refuses: `The approval of component #<n> covers ${path} from the default branch, and this branch's version differs from origin/${defaultBranch}.`

- [ ] **Step 5: Run the tests**

Run: `bun test test/approvals.test.ts test/run.test.ts test/land.test.ts`
Expected: all pass.

- [ ] **Step 6: Update the documents and commit**

- `docs/spec.md` describes the table and the lookup order.
- `AGENTS.md` renames "Tamper-proof Green Flag" to "Green Flag". Auto-merge needs a terminal approval, or an owner's answer in "Needs you" that Servo verified, for a branch or for a component's listed cards. `--chat` never grants it. The control stops accidents, not an agent that sets out to cheat, because every agent runs as the same user.
- The same sentence replaces "tamper-proof" in `docs/spec.md` (lines 94 and 314).

```bash
git add src/core test docs/spec.md AGENTS.md
git commit -m "feat(approvals): approve the listed cards of a component"
```

---

### Task 4: `servo greenflag --component`

**Files:**

- Modify: `src/adapters/board.ts`, `bin/servo.ts` (`runGreenFlag`), `src/core/cli-schema.ts`, `bot/SOUL.md` §1, §2 and §4, `skills/servo-cli/SKILL.md`, `skills/servo-phase/SKILL.md`, `skills/servo-fast/SKILL.md`, `README.md`, `docs/spec.md` §4.1 stage 2 and §5
- Create: `src/core/component.ts`
- Test: `test/board.test.ts`, `test/component.test.ts`, `test/cli-e2e.test.ts`, `test/cli-schema.test.ts`, `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: Tasks 2 and 3, `extractSharedSpecPath`, `verifyOriginRegularFile`, `deriveCardKey`, `cardKeys`, `parseSpec`, `fetchMain`.
- Produces:

```ts
// board.ts
export interface ComponentScope extends ComponentPins {
  title: string;
  specUrl: string;
  cards: { number: number; key: string; done: boolean }[];
}
export function componentScope(
  root: string,
  component: number,
  config: ServoConfig,
): ComponentScope;
// component.ts
export function componentAsk(root: string, component: number): Ask;
export function componentAnswer(
  root: string,
  component: number,
  itemId: string,
  options?: { runner?: OrcaRunner },
): { component: number; code: string; decision: "approved" | "declined" };
export function componentConfirm(
  root: string,
  component: number,
  confirm: (summary: string) => Promise<boolean>,
  options?: { isTty?: boolean },
): Promise<{ component: number; code: string; decision: "approved" }>;
```

`board.ts` imports `ComponentPins` with `import type`, because `approvals.ts` imports `board.ts`. `done` isn't part of the code.

- [ ] **Step 1: Write the failing scope tests**

Extend the fake `gh` of `test/board.test.ts` so that a component's sub-issues return `number title state body labels`. The fixture copies a real component, with invented text: a closed `card-a: …` (#11), open `card-b: …` (#12) and `card-c: …` (#13), `Later: …` (#14, label `later`), and `card-a: later` (#15, label `later`). The shared spec on `origin/main` has numbered lines for the three keys.

- "a component's cards are the ones its spec names": #11 (done), #12 and #13.
- "follow-up issues are never cards": #14 and #15 aren't listed, although #15 has the key of #11.
- Each of these throws its own cause: an issue without the component label, two unlabelled issues with one key (both are named), a spec without card keys ("approve its branch instead"), no open card left, more sub-issues than GitHub returned, the board disabled.

- [ ] **Step 2: Write the failing component tests**

- "the question names the component and the version": it is `Approve component #7, version <code>?` and shorter than 140 characters. The options are `Approve` and `Not now`. The state is `asked`.
- "the comment names the cards, the spec and the rule files": each card with its number, `done` beside #11, the spec's link at the commit of `origin/main`, and the rule files or `none`.
- "after a new version, the comment shows what changed": with version 1 approved, it contains the changed line as a diff.
- "a declined version isn't asked again": `componentAsk` throws and names the terminal command. An approved one throws "already approved".
- "a tap approves, and Not now is recorded": `approved`, then `declined` in a second repository.
- "an answer to an older version doesn't count": after the question was printed, a card is added, the spec changes or a rule file changes. Each throws `no question with code`, the state isn't `approved`, and `start` of a listed card stays refused.
- "a terminal approval is refused if the component changed while it waited": `confirm` pushes a new spec version before it returns `true`. Nothing is stored.

- [ ] **Step 3: Write the failing command tests**

- `greenflag <plan> --fast --yes` is refused as an unknown option.
- `greenflag --component 7` without a terminal is refused with "Interactive TTY confirmation is required".
- `greenflag --component 7 --ask` prints the `Ask` as JSON.
- `greenflag --component 7 --item 3` with `ORCA_CLI_COMMAND` pointing to a script that prints the fixture records the approval. A script that exits `1` leaves nothing stored.
- `--ask` with `--item`, `--component` with a path, and `--component 0` print the usage.

- [ ] **Step 4: Run them and see them fail**

Run: `bun test test/board.test.ts test/component.test.ts test/cli-e2e.test.ts`
Expected: FAIL on the missing exports and options.

- [ ] **Step 5: Implement**

- `componentScope` has its own GraphQL query. `ISSUE_QUERY` stays as it is. The part of `boardCheck` that finds the shared spec becomes a private function used by both.
- `component.ts` runs `fetchMain` first, and always computes the scope itself. `componentAnswer` computes, verifies and records in one call. `componentConfirm` computes again after `confirm` and compares the codes.
- The options' details are `Servo builds and merges these cards when every check passes` and `No card starts, and Servo won't ask again for this version`.
- The diff is `git diff <old blob> <new blob>`, cut after 60 lines with the number of lines left out.
- GitHub titles lose line breaks before they are printed.
- `runGreenFlag` stays thin. Its `y/N` reader becomes `confirmOnTty(prompt)`, used by both forms. `--yes` disappears from the parser, the usage and the schema.

- [ ] **Step 6: Update the playbook and the documents**

- `bot/SOUL.md` §1 replaces "Never run `servo greenflag --yes`" with: "The only forms of `servo greenflag` you run are `--component <n> --ask`, `--component <n> --item <id>` and `--chat`." The three skills say the same for agents, and the assertions in `test/prompts-skills.test.ts` follow.
- `bot/SOUL.md` §4 gets "Approve a component": run `--ask`, write `comment` to a file, post it with `--comment-file`, `--ask` and one `--option "<label> | <detail>"` per option, all copied unchanged and with one question in the card. After the answer, run `--item <id>`. If it is refused, report the reason and never record the approval another way.
- `skills/servo-phase` §5: with an approved component, a registered card goes straight to `servo start` and needs no Green Flag of its own.
- `README.md` and `docs/spec.md` list the three commands, and "tamper-proof" goes from `README.md`.

- [ ] **Step 7: Run the tests**

Run: `bun test test/board.test.ts test/component.test.ts test/cli-e2e.test.ts test/cli-schema.test.ts test/prompts-skills.test.ts`
Expected: all pass. `grep -rni "tamper-proof\|greenflag --yes" README.md AGENTS.md docs/spec.md bot skills src bin` prints nothing.

- [ ] **Step 8: Commit**

```bash
git add src bin test bot skills README.md docs/spec.md
git commit -m "feat(greenflag): approve a component from the terminal or the phone"
```

---

### Task 5: Merge a held PR with a tap

**Files:**

- Modify: `src/core/run.ts` (`Landing`, `nextAfterTasks`), `src/core/land.ts`, `bin/servo.ts` (`land`), `src/core/cli-schema.ts`, `bot/SOUL.md` §4, `skills/servo-deliver/SKILL.md` (`held`), `README.md`, `docs/spec.md` §4.1 stage 4 and §5, `AGENTS.md` (added bugs)
- Test: `test/land.test.ts`, `test/cli-e2e.test.ts`, `test/cli-schema.test.ts`

**Interfaces:**

- Consumes: `Ask`, `askCode`, `ownerAnswer` (Task 2), `passCi` and `mergeCalls` (Task 1).
- Produces:

```ts
// run.ts
interface Landing {
  /* … */ ok?: { head: string; item: string; questionEvent: string; answerEvent: string };
}
/** The owner's OK covers `revision`, and no blocker is open. */
export function ownerOk(run: Run, revision: string): boolean;
// land.ts
export function landAsk(root: string): Ask;
export function landAnswer(
  root: string,
  itemId: string,
  options?: { runner?: OrcaRunner },
): LandResult;
```

- [ ] **Step 1: Write the failing tests**

- "a tap merges a held PR": for a hold because of a waived blocker, a resolved conflict, and an approval without auto-merge. `landAsk` names the PR and the reason, also when `landing.hold` is empty. `landAnswer` returns `done`, with one merge call for the reviewed commit.
- "an OK survives a clean merge of main": `main` moves before the tap. `landAnswer` returns `ci` and doesn't merge. After `passCi`, `status` says `land`, and `land` merges.
- "an OK doesn't cover a later commit": the OK is saved, then a fix commit is accepted, reviewed and passes CI. `land` returns `held`, with no merge call. The same holds after a conflict that an agent resolved.
- "an answer for an earlier commit doesn't count": the question was printed before the fix. `landAnswer` throws `no question with code`.
- "Not now leaves the PR held", with no merge call and no `ok` saved.
- "an open blocker can't be answered away": `landAsk` and `landAnswer` both throw and name the number of open blockers.
- "land --ask refuses a PR that isn't held": with `next.step` `ci`.
- "an OK doesn't skip CI or the pre-land hook": with a failing hook, `land` refuses as it does today.
- `test/cli-e2e.test.ts`: `land --ask` works without `SERVO_CLAIM`, `land --item 3` needs it, and using both prints the usage.

- [ ] **Step 2: Run them and see them fail**

Run: `bun test test/land.test.ts test/cli-e2e.test.ts`
Expected: FAIL on the missing exports and options.

- [ ] **Step 3: Implement**

- Question: `Merge PR #<n>, version <code>?`. The code is `askCode(["land", repoKey(root), pr.number, run.head])`. The options are `Merge` (`Servo merges it now if every check still passes`) and `Not now` (`The PR stays open and held`). The comment has the PR's link, the hold reason, the reviewed commit and any waived blockers.
- Both functions start from `status()`: `next.step` must be `held`, and its reason is the one shown.
- `landAnswer` saves `ok` for `run.head` and then calls `land(root)`. `Not now` returns the status.
- `ownerOk` skips exactly three stops, in `land()` and in `nextAfterTasks`: the hold, `!run.autoMerge`, and the ledger lookup. Everything else in `land()` still applies.
- `acceptLandMerge` moves `ok.head` to the merge commit only when the merge was clean and `ok.head === run.head`. Nothing else changes `ok`.

- [ ] **Step 4: Update the playbook and the documents**

- `bot/SOUL.md` §4 and `skills/servo-deliver`: at `held` without open blockers, post `servo land --ask` as a card in the same way as a component's question, and run `servo land --item <id>` after the answer. With open blockers, report them as today.
- `AGENTS.md`: a waiver holds the PR until the owner merges it or answers `Merge` for that commit.
- `docs/spec.md` and `README.md` describe the two options.

- [ ] **Step 5: Run every check**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test --parallel=4`
Expected: all pass.

- [ ] **Step 6: Commit**

```bash
git add src bin test bot skills README.md docs/spec.md AGENTS.md
git commit -m "feat(land): merge a held PR after the owner's answer"
```

---

## After the tasks

The session that finishes the branch does these.

- [ ] Open the PR. Paul merges it. Then update `~/Developer/servo` to `main`, because `servo` and the bot's playbook run from there.
- [ ] In `~/Developer/groundly`, run `servo greenflag --component 102 --ask`. It lists `bundle-fixes` as done and four open cards (#120 to #123), and neither #77 nor #183. This records the version as asked.
- [ ] **Paul:** the Servo bot posts that question, Paul taps `Approve` on the phone, and the bot runs `--item <id>`. `servo` reports `approved`. This is step 4's "done when".
