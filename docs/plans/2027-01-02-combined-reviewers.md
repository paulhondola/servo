# Combined Reviewers: Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** A full review of Groundly runs its ten roles in five workers, late plan rechecks use one checker, and the coordinator moves to Sonnet.

**Architecture:** Only `servo prepare` and the audit learn that one worker can hold several roles. A combined worker's role is its roles joined by `:`, such as `requirements:testing`, and `rolesOf` splits it again. `servo review`, its gates, the scores and the telemetry keep seeing single roles and don't change.

**Tech Stack:** Bun, TypeScript.

**Spec:** `docs/specs/2027-01-02-token-economy-design.md` §5 to §7 and §9 items 5 and 6

## Global Constraints

- No runtime dependencies. No mutating Orca command in `src/`. JSON on stdout, one refusal line on stderr with exit `1`.
- Tests run offline with real git repositories and never touch `~/.local/state/servo` or `~/.claude`.
- Each task changes its documents in the same commit as its code. Comments say what must hold, never what changed.
- Start from `origin/main` after the PR of `2027-01-02-lean-worktrees.md` is merged: both change `prepare.ts` and the audit.
- No change in `src/core/review.ts` may weaken a check. A missing role must still refuse the report.

## Decisions beyond the spec

- **The joined name needs no new field.** `:` is allowed in `servo dispatch record --role`, and no role's name can contain it. Its limit there is 64 characters, so config loading refuses a longer group.
- **Groundly's `max_parallel` goes from 4 to 5.** Otherwise the fifth worker waits for the first four, and each review takes twice as long.
- **Order:** workers come in the order in which their first role is due today. Inside a worker, roles follow the order of the group.
- **`servo-review`, the standalone review of a PR, keeps one worker per role.** It doesn't use `servo prepare`, and deliveries don't use it.

## Review Focus

- A group whose roles have different scopes, such as `requirements` (whole PR) and `testing` (since): two workers, each with its own base. → Task 1
- One role of a group runs on another model: two workers. → Task 1
- Both roles of a worker need the same skill, and one marks it `not_applicable`: the audit counts it as applied. → Task 2
- A run that started before the update continues: its old single-role dispatches are still matched. → Task 2
- The planner's correction is prepared twice at the same head: still the same number of checkers. → Task 3

---

### Task 1: Roles of one group share a worker

**Files:**

- Modify: `src/core/config.ts` (`ServoReviewersConfig`, defaults, parsing), `src/core/review.ts` (`rolesOf`), `src/core/prepare.ts` (step `review`, `formatSkillsSection`, `formatGuardrailsSection`, drafts)
- Prompts and documents: `prompts/review-protocol.md`, `skills/servo-deliver/SKILL.md`, `docs/spec.md` (§3 defaults and example, §4 review), `README.md`, `examples/groundly.config.toml`
- Test: `test/config.test.ts`, `test/prepare.test.ts`, `test/prompts-skills.test.ts`

**Interfaces:**

- Produces:

  ```ts
  // config.ts
  reviewers.groups: readonly (readonly string[])[]; // [reviewers] groups
  // review.ts
  /** The reviewer roles of a worker, whose role is their names joined by ":". */
  export function rolesOf(role: string): string[];
  ```

  `PreparedDispatch.role` of a combined worker is the joined name. `PreparedDispatch.skills` holds each skill once. A skill that one role requires isn't also listed as recommended.

- [ ] **Step 1: Write the failing config tests.**

```ts
test("reviewer groups", () => {
  expect(load("").reviewers.groups).toEqual([
    ["requirements", "testing"],
    ["correctness", "reliability"],
    ["simplicity", "architecture"],
    ["security", "performance"],
  ]);
  expect(load("[reviewers]\ngroups = []").reviewers.groups).toEqual([]);
  expect(() => load('[reviewers]\ngroups = [["testing", "security"], ["testing"]]')).toThrow(
    'Config field "reviewers.groups" lists "testing" twice.',
  );
  expect(() => load('[reviewers]\ngroups = ["testing"]')).toThrow("reviewers.groups[0]");
  expect(() => load(`[reviewers]\ngroups = [["${"a".repeat(40)}", "${"b".repeat(40)}"]]`)).toThrow(
    "64",
  );
});
```

`load` writes the text to `.servo/config.toml` of a temporary repo, as the other tests in that file do.

- [ ] **Step 2: Write the failing `prepare` tests.** In the existing test `prepare review batches by maxParallel …`, change the expectations: the first review gives the roles `["correctness:reliability", "simplicity:architecture", "security:performance", "requirements:testing", "custom"]` in batches `[4, 1]`; the follow-up still gives `performance`, `requirements` and `security` apart, with today's scopes; the hold gives `["correctness", "requirements:testing", "performance"]`. Build the coverage of `prevReview` with `flatMap((d) => rolesOf(d.role))`. Then add:

```ts
test("a combined brief holds the protocol once, and each role's brief, skills and blockers", () => {
  // [skills.required] reviewer_testing and [skills.recommended] reviewer_requirements = ["ponytail-review"]; initial review
  const both = dispatchFor("requirements:testing");
  const brief = readFileSync(both.specFile, "utf8");
  expect(brief.split("# Review Protocol")).toHaveLength(2);
  expect(brief).toContain("- **reviewerRoles:** `requirements`, `testing`");
  expect(brief).toContain("You review as several roles: `requirements`, `testing`.");
  expect(brief.indexOf("# Requirements")).toBeLessThan(brief.indexOf("# Testing")); // use the briefs' real titles
  expect(brief).toMatch(/`ponytail-review`.* — for `testing`/);
  expect(both.skills.required.map((s) => s.name)).toEqual(["ponytail-review"]);
  expect(both.skills.recommended.map((s) => s.name)).not.toContain("ponytail-review");
});

test("a role alone keeps its brief as it is", () => {
  const brief = readFileSync(dispatchFor("custom").specFile, "utf8");
  expect(brief).toContain("- **reviewerRoles:** `custom`");
  expect(brief).not.toContain("You review as several roles");
});

test("roles of a group with different agents run apart", () => {
  // [agents.roles] testing = "claude:sonnet", reviewer = "claude:opus"
  expect(roles()).toContain("requirements");
  expect(roles()).toContain("testing");
});

test("open blockers of a combined worker stand under their own role", () => {
  // same head reviewed before, so both roles are due again at scope "full"; one open blocker of `testing`; `ci: null`, or the next step is fix-review
  expect(readFileSync(dispatchFor("requirements:testing").specFile, "utf8")).toContain(
    "Prior Open Blockers for `testing`",
  );
});
```

- [ ] **Step 3: Run** `bun test test/config.test.ts test/prepare.test.ts`. Expected: the new expectations FAIL.

- [ ] **Step 4: Implement the config.** A missing key takes the default. Names that no role has are kept in the config and simply never match.

- [ ] **Step 5: Implement the grouping in step `review`.** For each due role, work out scope, agent, brief and blockers as today. Then put a role into the worker of the first earlier role that is in the same configured group and has the same `scope`, `base`, `agent`, `model` and `effort`. Resolve skills per role and merge them afterwards, so that each skill knows its roles. Texts:
  - Context: `- **reviewerRoles:** …` replaces `reviewerRole`, also for a single role.
  - Blockers: the label is ``Prior Open Blockers for `<role>` ``.
  - Before the first role brief of a combined worker:

    > You review as several roles: `<a>`, `<b>`. Read the change once. Then go through it once per role, in this order, with only that role's brief in mind, and finish one role before you start the next. A finding belongs to the role whose brief it falls under. Return one structured reply per role, as a JSON array in the same order. A role without findings still needs its own evidence.

  - Return contract in `formatGuardrailsSection`: for a combined worker, "Return a JSON array with one structured report per role, each containing: …".
  - Skill evidence of a combined worker: "Record a skill in the reply of every role named after it."

- [ ] **Step 6: Change the prompt and the playbook.** `prompts/review-protocol.md`: "your assigned role brief" becomes "each assigned role brief", and "Structured Reply" says that a worker with several roles returns an array with one such report per role. `skills/servo-deliver/SKILL.md`: `servo dispatch record --role` takes `dispatch.role` unchanged, also when it names several roles; the report for `servo review` gets one coverage entry per role; for an incomplete role, start the same brief once more and take only that role's reply from it. Extend `test/prompts-skills.test.ts` by these statements, in the way it checks others.

- [ ] **Step 7: Run** the same tests and `bun test test/prompts-skills.test.ts test/review-github.test.ts`. Expected: PASS. `review-github.test.ts` stays unchanged, which shows that the gate does too.

- [ ] **Step 8: Prove the gate with Groundly's ten roles.** Add a test to `test/prepare.test.ts`: `preset = "full"`, `extra = ["grounding", "usability"]`, `max_parallel = 5` and the five groups of Step 9. Expect one batch of five workers. Then call `review()` with a coverage entry for nine of `batches.flat().flatMap((d) => rolesOf(d.role))` and expect `Review is missing required roles: usability.`; with all ten it is accepted. Build the PR and the report as `test/review-github.test.ts` does.

- [ ] **Step 9: Update the documents.** `docs/spec.md` §3 lists the default and §4 the rule "same group, scope, base, agent, model and effort". Its Groundly example and `examples/groundly.config.toml` get:

  ```toml
  groups = [
    ["requirements", "testing"],
    ["correctness", "reliability"],
    ["simplicity", "architecture"],
    ["security", "grounding"],
    ["usability", "performance"],
  ]
  max_parallel = 5
  ```

- [ ] **Step 10: Run** `bun run format:check && bun run lint && bun run check && bun run build` and `bun test`. Expected: all pass.

- [ ] **Step 11: Commit** as `feat: reviewers of one group share a worker`.

---

### Task 2: The audit follows combined workers

**Files:**

- Modify: `src/core/retro.ts` (`tieClaims`)
- Prompt and documents: `prompts/retro.md`, `docs/spec.md` (Layer 3 audit)
- Test: `test/prompts-skills.test.ts`, `test/retro.test.ts` (`describe("auditRetro claim matching")`)

**Interfaces:**

- Consumes: `rolesOf(role: string): string[]` from `src/core/review.ts`.
- Produces: no new names. A combined worker has one audit row, whose `role` is the joined name.

- [ ] **Step 1: Write the failing tests** with the helpers of that block. `reviewedBoth(at, a, b)` is a `review` event whose coverage has `requirements` with status `a` and `testing` with status `b`. Each `auditHistory` call takes about a second, so give both tests a timeout of `20_000`.

```ts
test("a combined worker answers for the claims of all its roles", () => {
  const audit = (a: Status, b: Status, readers: string[]) =>
    auditHistory(
      ({ run }) => [
        prepared("review", "requirements:testing", run.head),
        recorded("d-both", "review", "requirements:testing", run.head),
        reviewedBoth(run.head, a, b),
      ],
      readers,
    );
  const read = audit("applied", "applied", ["d-both"]);
  expect(read.dispatches).toHaveLength(1);
  expect(read.dispatches[0]!.skills[0]!.verdict).toBe("verified");
  expect(read.warnings).toEqual([]);
  for (const [a, b] of [
    ["applied", "not_applicable"],
    ["not_applicable", "applied"],
  ] as const) {
    expect(audit(a, b, []).dispatches[0]!.skills[0]!.verdict).toBe("unverified_claim");
  }
  expect(audit("not_applicable", "not_applicable", []).dispatches[0]!.skills[0]!.verdict).toBe(
    "not_applicable_claimed",
  );
});

test("a later single role keeps its claim apart from the combined worker's", () => {
  // combined worker at run.head, both applied; then `testing` alone at "next", not_applicable
  // expect two rows: unverified_claim for d-both, not_applicable_claimed for d-testing, no warnings
});
```

Write the second test out with the same helpers.

- [ ] **Step 2: Run** `bun test test/retro.test.ts`. Expected: the two tests FAIL.

- [ ] **Step 3: Implement in `tieClaims`.** Wherever it compares a prepared or recorded role with the roles of a claim, compare with `rolesOf` of it. A row can now get claims from several roles, so collect them per row and role, where a later report of the same role still replaces its earlier one. Merge them at the end: a skill is `applied` if one role applied it, statuses are `null` only if all are, and the first reason for an untied claim stays.

- [ ] **Step 4: Run** `bun test test/retro.test.ts`. Expected: PASS, including every older test of that block.

- [ ] **Step 5: Keep the scores per role.** Nothing refuses a score for a joined name, and it would split the statistics. `prompts/retro.md` gets: "A worker whose role is several names joined by `:` held all of these roles. Score each role on its own, and never use the joined name in `<scores.json>`." `test/prompts-skills.test.ts` checks that line.

- [ ] **Step 6: Run** the full checks of Task 1, Step 10. Expected: all pass.

- [ ] **Step 7: Commit** as `feat: the retro audit follows workers with several roles`.

---

### Task 3: One checker from the second recheck on

**Files:**

- Modify: `src/core/prepare.ts` (`planCheckedSince`, step `check-plan`)
- Documents: `docs/spec.md` (plan check), `skills/servo-deliver/SKILL.md` (`check-plan` row)
- Test: `test/prepare.test.ts`

**Interfaces:**

- Produces: `earlierPlanChecks(root: string, run: Run, dispatchHead: string): string[]` replaces `planCheckedSince`. It returns the heads in `run.rounds.plan.heads`, oldest first, that aren't `dispatchHead`, are ancestors of it, and contain the spec version `run.specBlob`. `since` is its last entry or `null`.

- [ ] **Step 1: Write the failing test.** Config: `plan_checkers = ["claude:opus", "antigravity"]`. `correct()` commits a changed draft plan.

```ts
test("from the second recheck on, only the first checker checks", () => {
  const agents = () =>
    prepare(root, { step: "check-plan" })
      .batches.flat()
      .map((d) => d.agent);
  expect(agents()).toEqual(["claude", "antigravity"]);
  round(root, "plan");
  correct();
  expect(agents()).toEqual(["claude", "antigravity"]);
  round(root, "plan");
  expect(agents()).toEqual(["claude", "antigravity"]); // the same head again
  correct();
  expect(agents()).toEqual(["claude"]);

  // a newly approved spec version starts over
  commitFile(root, "docs/specs/sample.md", `${sampleSpec()}\nOne more rule.\n`, "docs: respec");
  save(root, {
    ...load(root)!,
    specBlob: git(root, "rev-parse", "HEAD:docs/specs/sample.md").trim(),
  });
  expect(agents()).toEqual(["claude", "antigravity"]);
});
```

- [ ] **Step 2: Run** `bun test test/prepare.test.ts`. Expected: FAIL at `toEqual(["claude"])`.

- [ ] **Step 3: Implement.** With two or more earlier checks, `count` is 1.

- [ ] **Step 4: Update the documents:** in `docs/spec.md` and the playbook, two checkers for the first check and the first recheck, then the first of `plan_checkers` alone.

- [ ] **Step 5: Run** the full checks of Task 1, Step 10. Expected: all pass.

- [ ] **Step 6: Commit** as `feat: late plan rechecks use one checker`.

---

### Task 4: The coordinator on Sonnet, and the switch-over

The first step belongs to the PR. The others run after its merge, in this order, and each needs Paul's yes.

- [ ] **Step 1: Documents.** `docs/spec.md` (default routing in §1) and `README.md` (bot setup) name Sonnet as the coordinator's model, with both commands: `orca bot set --bot Servo --model sonnet`, and `--model opus` to go back. In the README, the create command of the job "Servo: next" loses its `--agent <default>`, which would override the bot's model, and the text says that the bot itself runs on `[agents].default`. Run the full checks, commit as `docs: the coordinator runs on Sonnet`, and open the PR.

- [ ] **Step 2: Update the running factory:** `git -C ~/Developer/servo pull --ff-only` after the merge. Runs in progress get combined reviewers with their next review, because the default groups are part of Servo.

- [ ] **Step 3: Groundly's config.** Open a PR in Groundly with the `groups` and `max_parallel = 5` of Task 1, Step 9. Paul merges it by hand, because `.servo/config.toml` is a protected file. It counts for runs that start after it.

- [ ] **Step 4: The model.** Run `orca bot set --bot Servo --model sonnet`. The job "Servo: next" starts the delivery chats and has an agent of its own, so also run `orca automations edit <its id> --agent bot`. From then on one `orca bot set` switches both ways. The backup job keeps its agent. After the next run that started a chat, `orca automations runs --id <its id> --json` must name a Sonnet model in `usage.model`.

- [ ] **Step 5: Remember the check.** Copy the cost scripts from the scratch folder of the chat that wrote the report to `~/.local/share/servo-token-usage/` and replace their `/tmp/tok` paths. Save a memory with the date, the numbers in §7 of the design and that folder. Each of the next five full cards needs a retrospective before its worktree is removed, because missed findings and later bugs are recorded only there. Then report the table of §7 to Paul.
