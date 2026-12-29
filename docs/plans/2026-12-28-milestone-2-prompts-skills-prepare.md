# `servo` Milestone 2 — Prompts, Skills Enforcement, `prepare` & Worktree-Chat Loop Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Milestone 2 of `servo`: trusted global + base-pinned `repo:<name>` skill resolution and Layer 2 evidence gates (`src/core/skills.ts`, `run.ts`, `review.ts`), deterministic dispatch planning and 4-part `--spec-file` compilation (`src/core/prepare.ts`), 15 canonical provider-neutral prompts (`prompts/`), and 4 global Orca-native skills (`skills/{servo-phase,servo-fast,servo-deliver,servo-review}`), verified by zero-network Bun tests and one live Worktree-Chat sandbox rehearsal.

**Architecture:** Extends Milestone 1's zero-dependency Bun TypeScript core with two focused modules (`src/core/skills.ts` and `src/core/prepare.ts`) and narrow, backwards-compatible integrations into `config.ts`, `plan.ts`, `run.ts`, `review.ts`, and `bin/servo.ts`. `prompts/` stays plain standalone Markdown compiled into self-contained 4-part `--spec-file` payloads under `<gitDir>/servo-delivery/specs/`; `skills/` stays thin Orca playbooks calling `orca skills get orca-cli`, `servo status`, `servo prepare`, and `orca orchestration worker-start` without hardcoding Orca CLI syntax in TypeScript.

**Tech Stack:** Bun >= 1.5 (native TypeScript, `Bun.Glob`, `Bun.TOML.parse`, `node:sqlite`, `bun test`), TypeScript (`tsc --noEmit`), Biome (`format:check`, `lint`), zero runtime dependencies, `git`, `gh`, and Orca CLI (invoked only in skills / live rehearsal).

**Spec:** [docs/specs/2026-12-28-milestone-2-design.md](../specs/2026-12-28-milestone-2-design.md) (parent: [docs/spec.md](../spec.md))

## Global Constraints

- Zero runtime npm dependencies (`dependencies` omitted in `package.json`); dev tooling only (`typescript`, `@types/bun`, `@types/node`, `@biomejs/biome`).
- Bun >= 1.5 native TypeScript with `strict: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`; every task must pass `bun run format:check && bun run lint && bun run check && bun test`.
- All automated tests run with zero network access using temp Git repos, temp `SERVO_STATE_HOME`, temp `SERVO_SKILL_ROOTS`, and fake `gh` executables on `PATH`.
- Every CLI refusal throws a single plain-English sentence on stderr with exit code `1`; success prints structured JSON to stdout.
- Zero Groundly-specific hardcoding (`GROUNDLY_HOME`, `GROUNDLY_PORT`, `pyrefly`, `ruff`, `uv lock`, `Paul`, `factory/`, `study data`, `citations`) anywhere in `src/`, `bin/`, `prompts/`, or `skills/`.
- No `src/adapters/orca.ts` (Approach A keeps Orca CLI invocation exclusively in `skills/` and future `bot/SOUL.md`).
- Zero-config repos (`skills.required = {}`) remain 100% backwards compatible with all Milestone 1 tests and flows.

## Review Focus

1. **Symlink escape or PR-branch tampering with repo skills / extra reviewer briefs:** A symlink inside a trusted skill root pointing into a PR worktree (or `/tmp`), or an undeclared PR-branch edit to `.servo/skills/<name>/SKILL.md` or `.servo/reviewers/<extra>.md`, must be refused or pinned strictly to `run.base` (`test/skills.test.ts`, `test/prepare.test.ts`).
2. **Stale cached plugin version or excluded directories in `~/.claude/plugins/cache`:** When multiple plugin versions exist (`7.0.0` and `7.0.2`) or `.trash` / `.openclaw` / `benchmarks` copies exist alongside an active plugin in `installed_plugins.json`, `skills.ts` must pick the active version deterministically and ignore excluded directories (`test/skills.test.ts`).
3. **Placeholder skill attestation or unjustified `not_applicable` on a UI diff:** `Skill-Applied: impeccable | applied | done`, `Skill-Applied: impeccable | not_applicable | skipped`, or a `"no applicable change"` review coverage entry on a UI-diff-triggered required skill must be refused with the exact missing/invalid skill name and `SKILL.md` path (`test/skills.test.ts`).
4. **Prompt-injection breakout or git-state drift in `servo prepare`:** Untrusted text in `run.notes`, open blockers, and repo briefs must be enclosed inside `<<<UNTRUSTED_DATA>>>` fences; `prepare check-plan` must allow linear commits ahead of `run.head` pre-`planBlob`, while post-`planBlob` steps refuse unaccepted commits and read-only steps refuse dirty checkouts (`test/prepare.test.ts`).
5. **Zero-config backwards compatibility under Layer 2 gates:** Repos with `skills.required = {}` must continue accepting `servo task <n>`, `servo fix`, and `servo review <report.json>` without `Skill-Applied:` trailers or `skills_applied` arrays (`test/skills.test.ts`, `test/cli-e2e.test.ts`).

---

## File Structure

| Path                                                                         | Responsibility                                                                                                                                                                                                 |
| ---------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/config.ts`                                                         | Enforce `.servo/skills` and `<reviewers.prompts_dir>` as mandatory `protected_rules` alongside `.servo/config.toml`                                                                                            |
| `src/core/plan.ts`                                                           | Add fence-aware `extractTaskSection(text, taskNumber)` returning Task N Markdown, backticked relative paths, and `**UI:**` / `**Surfaces:**` hints                                                             |
| `src/core/skills.ts`                                                         | Layer 1 global trusted-root & `repo:<name>` base-pinned skill resolution, `Bun.Glob` UI matching, `checkAllSkills`/`resolveSkillsForRole`, and Layer 2 trailer + coverage evidence validation                  |
| `src/core/run.ts`                                                            | Enforce Layer 2 `Skill-Applied:` commit-trailer gate in `task()` and `fix()`; add optional `skills_applied` field to `Review["coverage"][number]`                                                              |
| `src/core/review.ts`                                                         | Export `requiredRoles()`; enforce and persist Layer 2 `skills_applied` per reviewer role and scope in `review()`                                                                                               |
| `src/core/prepare.ts`                                                        | Deterministic dispatch planner (`plan`, `check-plan`, `task`, `review`, `fix-ci`, `fix-review`, `resolve`), `parseAgentSpec()`, base-pinned extra briefs, 4-part `--spec-file` envelope compiler, and M4 seams |
| `bin/servo.ts`                                                               | Wire `servo skills check\|resolve` and `servo prepare [step] [--agent <spec>]` (logging prepared skill paths and validated evidence to `<slug>.jsonl`)                                                         |
| `prompts/*.md`, `prompts/reviewers/*.md`                                     | 15 canonical provider-neutral prompts (`planner`, `plan-checker`, `implementer`, `ci-fixer`, `review-fixer`, `merge-resolver`, `review-protocol`, and 8 universal reviewers)                                   |
| `skills/servo-*/SKILL.md`                                                    | 4 global Orca-native skills (`servo-phase`, `servo-fast`, `servo-deliver`, `servo-review`) symlinked by `servo setup`                                                                                          |
| `test/skills.test.ts`, `test/prepare.test.ts`, `test/prompts-skills.test.ts` | Zero-network Bun unit & integration tests for Layers 1–2, `prepare`, prompts, and skills                                                                                                                       |
| `test/config.test.ts`, `test/plan-hooks.test.ts`, `test/cli-e2e.test.ts`     | Targeted additions for mandatory protected paths, task section extraction, and M2 CLI E2E                                                                                                                      |

---

### Task 1: Mandatory Protected Rules & Plan Task Section Extractor

**Files:**

- Modify: `src/core/config.ts`
- Modify: `src/core/plan.ts`
- Test: `test/config.test.ts`, `test/plan-hooks.test.ts`

**Interfaces:**

- Consumes: `requireCondition` from `src/adapters/git.ts`
- Produces:
  - `src/core/config.ts`:
    - `DEFAULT_CONFIG.paths.protectedRules` includes `".servo/skills"` and `".servo/reviewers"` alongside `".servo/config.toml"`.
    - `ensureMandatoryProtected(rules: readonly string[], promptsDir: string): string[]` ensures `".servo/config.toml"`, `".servo/skills"`, and normalized `promptsDir` are always present in `paths.protectedRules` (in both `applyLayer` and `loadBaseConfig`).
  - `src/core/plan.ts`:
    - `export interface PlanTaskSection { number: number; title: string; markdown: string; backtickPaths: string[]; uiHint: boolean }`
    - `export function extractTaskSection(text: string, taskNumber: number): PlanTaskSection | null`

- [ ] **Step 1: Write failing tests in `test/config.test.ts` and `test/plan-hooks.test.ts`**

In `test/config.test.ts`:

- Update the two exact-array `protectedRules` assertions (lines 86 and 316) to expect `.servo/skills` and `.servo/reviewers` in mandatory protected rules.
- Add `test("enforces .servo/skills and custom reviewers.prompts_dir as mandatory protected rules")` — writes `.servo/config.toml` with `paths.protected_rules = ["AGENTS.md"]` and `reviewers.prompts_dir = ".servo/custom-reviewers"`, asserts `cfg.paths.protectedRules` contains `".servo/config.toml"`, `".servo/skills"`, and `".servo/custom-reviewers"`.

In `test/plan-hooks.test.ts`:

- Add `test("extractTaskSection isolates Task N markdown, extracts backticked relative paths, and detects UI hints while ignoring fences")` — parses a multi-task plan containing a fenced code block with `### Task 99:` and `` `apps/fake.svelte` ``, plus Task 1 (`src/core/foo.ts`, no UI hint), Task 2 (`web/App.svelte`, `` `bun test` `` ignored as command, `uiHint: false` since detected via `backtickPaths`), and Task 3 (no `.svelte` paths, `**UI:** yes` or `**Surfaces:** browser` → `uiHint: true`); asserts `extractTaskSection(plan, 2)` returns exact section markdown, `backtickPaths: ["web/App.svelte"]`, `uiHint: false`, Task 3 returns `uiHint: true`, and Task 99 returns `null`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/config.test.ts test/plan-hooks.test.ts`
Expected: FAIL (missing `extractTaskSection` export and missing `.servo/skills` / `.servo/reviewers` in `protectedRules`)

- [ ] **Step 3: Implement mandatory protected rules in `src/core/config.ts` and `extractTaskSection` in `src/core/plan.ts`**

In `src/core/config.ts`:

- Add `".servo/skills"` and `".servo/reviewers"` to `DEFAULT_CONFIG.paths.protectedRules`.
- Update `ensureMandatoryProtected(rules: readonly string[], promptsDir: string): string[]` to normalize entries with `posix.normalize(entry.replaceAll("\\", "/")).replace(/\/+$/, "")` and append any missing entry from `[".servo/config.toml", ".servo/skills", normalizedPromptsDir]`.
- Pass the resolved `promptsDir` from `rawReviewers` / `base.reviewers.promptsDir` in `applyLayer`, and pass `branchConfig.reviewers.promptsDir` (plus `baseConfig.reviewers.promptsDir`) in `loadBaseConfig`.

In `src/core/plan.ts`:

- Implement `extractTaskSection(text: string, taskNumber: number): PlanTaskSection | null` using the existing `updateFenceState`, `TASK_HEADING_PATTERN`, and `SECTION_HEADING_PATTERN`.
- Collect lines from `### Task <taskNumber>:` up to (excluding) the next `### Task` or `##`/`#` heading outside fences.
- Extract `backtickPaths` from non-fenced lines: keep tokens that look like repo-relative paths (no whitespace, no `://`, not starting with `-` or `/`, not containing `..`, containing either `/` or a file extension `\.[a-zA-Z0-9]+$`), deduplicated in order.
- Set `uiHint = true` if any non-fenced line matches `/^\*\*UI(?::\*\*|\*\*:)\s*(?:yes|true)\b/i` or `/^\*\*Surfaces(?::\*\*|\*\*:).*\b(?:ui|browser|web|frontend)\b/i`.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/config.test.ts test/plan-hooks.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/config.ts src/core/plan.ts test/config.test.ts test/plan-hooks.test.ts
git commit -m "feat: protect repo skill/reviewer paths and add plan task section extractor"
```

---

### Task 2: Trusted Global & Repo-Scoped Skill Resolver (`src/core/skills.ts` — Layer 1)

**Files:**

- Create: `src/core/skills.ts`
- Test: `test/skills.test.ts`

**Interfaces:**

- Consumes: `git`, `requireCondition` from `src/adapters/git.ts`; `type ServoConfig` from `src/core/config.ts`; `stateDirectory` from `src/core/workspace.ts`
- Produces:
  - `src/core/skills.ts`:
    - `export type SkillSource = "global" | "repo"`
    - `export interface ResolvedSkill { name: string; path: string; source: SkillSource; repoPath?: string; uiTriggered: boolean }`
    - `export interface MissingSkill { name: string; source: SkillSource; reason: string }`
    - `export interface RoleSkillsResolution { role: string; isUi: boolean; required: ResolvedSkill[]; recommended: ResolvedSkill[]; missingRequired: MissingSkill[]; missingRecommended: MissingSkill[] }`
    - `export interface SkillsCheckReport { ok: boolean; required: ResolvedSkill[]; recommended: ResolvedSkill[]; missingRequired: MissingSkill[]; missingRecommended: MissingSkill[] }`
    - `export interface RepoSkillReadOptions { baseRev?: string; allowedRuleFiles?: readonly string[]; materializeDir?: string; useCheckoutFallback?: boolean }`
    - `export function trustedSkillRoots(): string[]`
    - `export function matchesUiGlobs(paths: readonly string[], uiGlobs: readonly string[]): boolean`
    - `export function readTrustedRepoFile(root: string, repoPath: string, options: { baseRev?: string; allowedRuleFiles?: readonly string[]; defaultBranch: string; allowCheckoutFallback?: boolean }): { content: string; revision: string | "checkout" } | null`
    - `export function resolveSkillsForRole(root: string, config: ServoConfig, role: string, options?: { isUi?: boolean; strictRequired?: boolean; repo?: RepoSkillReadOptions }): RoleSkillsResolution`
    - `export function checkAllSkills(root: string, config: ServoConfig, options?: { role?: string; isUi?: boolean; repo?: RepoSkillReadOptions }): SkillsCheckReport`

- [ ] **Step 1: Write failing Layer 1 tests in `test/skills.test.ts`**

Using isolated temp directories, `SERVO_SKILL_ROOTS`, and real temp Git repos:

1. `resolves bare and namespaced global skills including nested plugin categories and ignores excluded directories` — builds temp roots with `<r1>/impeccable/SKILL.md`, `<r2>/claude-plugins-official/mattpocock-skills/1.3.1/skills/productivity/grilling/SKILL.md`, `<r2>/claude-plugins-official/superpowers/7.0.0/skills/test-driven-development/SKILL.md`, `<r2>/claude-plugins-official/superpowers/7.0.2/skills/test-driven-development/SKILL.md`, plus decoy copies under `.trash/`, `.openclaw/`, and `benchmarks/`; asserts `mattpocock:grilling` resolves nested `grilling/SKILL.md`, `superpowers:test-driven-development` picks `7.0.2` (highest semver), and excluded dirs are never chosen (**Review Focus #2**).
2. `honors installed_plugins.json active version over higher stale cache versions when using default roots` — unit-tests the internal plugin-registry helper with a temp `installed_plugins.json` pointing to `7.0.0` while `7.0.2` also exists in cache; asserts `7.0.0` wins (**Review Focus #2**).
3. `allows trusted-to-trusted symlinks and refuses symlink escapes outside trusted roots` — symlinks `<r2>/impeccable` → `<r1>/impeccable` (passes) and `<r1>/evil-skill` → `<tempWorktree>/evil-skill` (throws security error) (**Review Focus #1**).
4. `resolves repo:<name> skills from run.base even when mutated on feature branch, reads HEAD only when declared in allowedRuleFiles, and refuses symlinked repo skills` — commits `.servo/skills/custom-audit/SKILL.md` on `main`, modifies it on a feature branch without declaration, asserts `resolveSkillsForRole(..., { repo: { baseRev, materializeDir } })` materializes the `main` content (not branch edits); then passes `allowedRuleFiles: [".servo/skills/custom-audit/SKILL.md"]` and asserts it reads the committed `HEAD` content; then tests a symlinked `.servo/skills/link-skill/SKILL.md` (`git` mode `120000`) and asserts refusal (**Review Focus #1**).
5. `matches ui_globs with Bun.Glob, promotes required over recommended without duplicates, and fails fast on missing required skills` — tests `matchesUiGlobs(["src/App.svelte"], ["**/*.svelte"]) === true`, `matchesUiGlobs(["src/core/run.ts"], ["**/*.svelte"]) === false`, `implementer` + `isUi: true` includes `implementer_ui` marked `uiTriggered: true`, `reviewer:usability` + `isUi: true` includes `reviewer_usability_ui` + `reviewer_ui`, `required` overrides `recommended`, and `strictRequired: true` throws naming the missing skill and searched roots.
6. `checkAllSkills reports ok:true when all required skills resolve and ok:false with missingRequired details when one is absent`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/skills.test.ts`
Expected: FAIL (`Cannot find module '../src/core/skills.ts'`)

- [ ] **Step 3: Implement Layer 1 in `src/core/skills.ts`**

Implement:

- `trustedSkillRoots()`: parses `SERVO_SKILL_ROOTS` (split `:`, trim non-empty, require absolute) when set; otherwise `[join(homedir(), ".agents", "skills"), join(homedir(), ".claude", "skills"), join(homedir(), ".claude", "plugins", "cache"), join(homedir(), ".gemini", "config", "plugins")]`.
- `EXCLUDED_DIR_NAMES = new Set([".trash", ".openclaw", "benchmarks", ".git", "node_modules"])`.
- Realpath containment check: `isInsideAnyRoot(realPath, resolvedTrustedRoots)` ensures resolved path equals or starts with `${root}${sep}`. Reject symlinks whose `realpath` leaves trusted roots.
- Semver comparator for cache version folders (`7.0.2` > `7.0.0` > non-semver fallback lexicographical).
- Optional `readInstalledPluginPaths()` reading `~/.claude/plugins/installed_plugins.json` (only when `SERVO_SKILL_ROOTS` is unset, or via explicit test parameter `installedPluginsPath` for unit testing).
- `readTrustedRepoFile()`: validates safe relative path (no `..`, no leading `/`, no `\0`); selects revision (`HEAD` if `allowedRuleFiles` contains exact normalized `repoPath`, else `baseRev` if provided, else `origin/<defaultBranch>` if ref exists, else checkout fallback when allowed); for git revisions checks every path prefix with `git ls-tree <rev> -- <prefix>` rejecting mode `120000` (symlink) and verifying `040000` dirs / `100644|100755` leaf before `git show <rev>:<repoPath>`; for checkout fallback walks segments with `lstatSync` rejecting symlinks.
- `resolveRepoSkill()`: validates `repo:<slug>` against `/^[a-z0-9]+(?:-[a-z0-9]+)*$/`, tries `.servo/skills/<slug>/SKILL.md`, `.claude/skills/<slug>/SKILL.md`, `.agents/skills/<slug>/SKILL.md` in order; only creates `materializeDir` lazily when writing an immutable snapshot (when `materializeDir` is set and either reading during an active run or the git-revision blob differs from the local checkout file), writing atomically (`<dir>/<slug>.md.<pid>.tmp` → rename inside `0o700` dir) and returning that path.
- Role key mapping matching Spec §2.3 (`phase`, `planner`, `implementer`, `fixer`, `reviewer:<role>`, `plan-checker`, `merge-resolver`), tracking `uiTriggered: boolean` per resolved skill.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/skills.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/skills.ts test/skills.test.ts
git commit -m "feat: add trusted global and base-pinned repo skill resolver"
```

---

### Task 3: Layer 2 Structured Skill Evidence Gates (`skills.ts`, `run.ts`, `review.ts`)

**Files:**

- Modify: `src/core/skills.ts`
- Modify: `src/core/run.ts`
- Modify: `src/core/review.ts`
- Test: `test/skills.test.ts`

**Interfaces:**

- Consumes: `resolveSkillsForRole`, `matchesUiGlobs`, `type ResolvedSkill` from `src/core/skills.ts`
- Produces:
  - `src/core/skills.ts`:
    - `export interface SkillEvidenceEntry { name: string; status: "applied" | "not_applicable"; evidence: string }`
    - `export function parseSkillTrailers(commitMessages: string): SkillEvidenceEntry[]`
    - `export function validateSkillEvidence(required: readonly ResolvedSkill[], entries: readonly SkillEvidenceEntry[], contextLabel: string): SkillEvidenceEntry[]`
  - `src/core/run.ts`:
    - `Review["coverage"][number]` gains optional `skills_applied?: SkillEvidenceEntry[]`
    - `task(root, number)` and `fix(root)` enforce Layer 2 `Skill-Applied:` commit trailers from `git log --format=%B -z run.head..HEAD` when active `required` skills apply (returning `Run` unchanged in shape; optional `lastSkillEvidence` or returning validated evidence helper so `bin/servo.ts` can log it to `<slug>.jsonl`).
  - `src/core/review.ts`:
    - `export function requiredRoles(run: Run, config: ServoConfig, openBlockerRoles: Set<string>): string[]`
    - `export function reviewScopeBase(root: string, run: Run, config: ServoConfig, role: string): { scope: "full" | "since" | "hold-delta"; base: string; since: string | null }`
    - `review(root, report, pr?)` validates and persists `skills_applied` on each `coverage` entry.

- [ ] **Step 1: Write failing Layer 2 tests in `test/skills.test.ts`**

Add tests covering:

1. `parseSkillTrailers extracts case-insensitive Skill-Applied lines and keeps latest entry per skill across commits`.
2. `validateSkillEvidence accepts concrete applied evidence and refuses missing skills, placeholder text, and unjustified not_applicable on UI diffs` — asserts refusal on `"done"`, `"n/a"`, `"applied"`, `"ok"`, short `< 12` char evidence, and `not_applicable` with `< 20` non-whitespace chars when `uiTriggered: true`; asserts refusal message includes the skill name and resolved `SKILL.md` path (**Review Focus #3**).
3. `servo task enforces required implementer and conditional implementer_ui commit trailers while allowing zero-config repos with no trailers` — runs real git commits in a temp repo:
   - With `skills.required = {}` (zero-config): `task(root, 1)` succeeds with plain commit message (**Review Focus #5**).
   - With `skills.required.implementer = ["superpowers:test-driven-development"]` and `skills.required.implementer_ui = ["impeccable"]`:
     - Backend-only task commit with only TDD trailer succeeds (no `impeccable` required).
     - UI task commit touching `web/Button.svelte` missing `impeccable` trailer fails naming `impeccable` and its `SKILL.md` path.
     - UI task commit with `Skill-Applied: impeccable | applied | done` fails as placeholder (**Review Focus #3**).
     - UI task commit with concrete TDD + `impeccable` trailers succeeds.
4. `servo fix enforces required fixer and conditional implementer_ui commit trailers on fix commits` — verifies `fix(root)` fails without `fixer` trailer and succeeds once valid `Skill-Applied:` trailers are in the fix commit.
5. `servo review enforces and persists skills_applied per reviewer role and diff scope` — tests:
   - Zero-config repo (`skills.required = {}`): `review()` succeeds without `skills_applied` (**Review Focus #5**).
   - Configured `reviewer_testing` + `reviewer_usability_ui` (with `extra = ["usability"]`):
     - Missing `skills_applied` fails naming missing role/skill.
     - `"no applicable change"` on `usability` when the diff touches `web/Button.svelte` fails (cannot skip UI-diff-triggered required skill) (**Review Focus #3**).
     - `"no applicable change"` on `testing` for a docs-only diff with no open blocker succeeds.
     - Valid `skills_applied` succeeds and is persisted on `load(root)!.review!.coverage`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/skills.test.ts`
Expected: FAIL (`parseSkillTrailers` / `validateSkillEvidence` not exported)

- [ ] **Step 3: Implement Layer 2 validation in `src/core/skills.ts` and integrate into `src/core/run.ts` and `src/core/review.ts`**

In `src/core/skills.ts`:

- `PLACEHOLDER_EVIDENCE = /^(?:done|ok|okay|yes|y|applied|checked|n\/a|na|none|not applicable|followed|passed|verified|complete|completed)\.?$/i`.
- `parseSkillTrailers(commitMessages)`: scans lines matching `/^\s*skill-applied:\s*([^|]+?)\s*\|\s*([^|]+?)\s*\|\s*(.+?)\s*$/i`; validates status is `"applied"` or `"not_applicable"` (invalid status on a required skill fails cleanly during validation); since `git log` outputs newest-first, preserve the newest commit's entry per skill name (or process oldest-to-newest with `--reverse` so later commits overwrite earlier ones deterministically).
- `validateSkillEvidence(required, entries, contextLabel)`:
  - Builds map by skill name.
  - For each skill in `required`: requires matching entry; validates `status === "applied" || status === "not_applicable"`; strips whitespace to count non-whitespace chars (`>= 12` always, `>= 20` when `skill.uiTriggered && entry.status === "not_applicable"`); rejects `PLACEHOLDER_EVIDENCE`.
  - Refusal messages include `${contextLabel}`, missing/invalid skill name, and `(${skill.path})`.

In `src/core/run.ts`:

- Add `skills_applied?: SkillEvidenceEntry[]` to `Review["coverage"][number]`.
- In `acceptCommits(root, run, number)`: after verifying clean tree, linear commits, immutable spec/plan, checkboxes, and `checkFiles()`:
  - Compute changed files `git(root, "diff", "--name-only", "--no-renames", "-z", run.head, "HEAD").split("\0").filter(Boolean)`.
  - Determine `role = number !== null ? "implementer" : "fixer"` and `isUi = matchesUiGlobs(changed, config.skills.uiGlobs)`.
  - Call `resolveSkillsForRole(root, config, role, { isUi, strictRequired: true, repo: { baseRev: run.base, allowedRuleFiles: run.allowedRuleFiles } })`.
  - If `resolved.required.length > 0`, read `git(root, "log", "--reverse", "--format=%B", `${run.head}..HEAD`)`, parse trailers, and call `validateSkillEvidence(resolved.required, trailers, role === "implementer" ? `Task ${number}` : "Fix")`.

In `src/core/review.ts`:

- Export `requiredRoles()` and `reviewScopeBase()` (`hold-delta` → `run.landing.reviewed`, initial or `followUpWholePr` → `expectedBase` (`mergeBase`), follow-up other → `previous.head`).
- Validate `entry.skills_applied` when present (each item object with non-empty `name`, `"applied" | "not_applicable"`, non-empty `evidence`) and enforce `validateSkillEvidence` against active `required` skills for `reviewer:<entry.role>` on `scopeBase..run.head` (exempting only `status.toLowerCase() === "no applicable change"` when `!openBlockerRoles.has(entry.role)` and no required skill has `uiTriggered: true`).
- Persist normalized `skills_applied` on `normalizedCoverage` when provided.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test`
Expected: PASS (all M1 tests + all `test/skills.test.ts` green)

- [ ] **Step 5: Commit**

```bash
git add src/core/skills.ts src/core/run.ts src/core/review.ts test/skills.test.ts
git commit -m "feat: enforce Layer 2 skill evidence gates in task, fix, and review"
```

---

### Task 4: Canonical Provider-Neutral `prompts/` Library (15 Files)

**Files:**

- Create: `prompts/planner.md`, `prompts/plan-checker.md`, `prompts/implementer.md`, `prompts/ci-fixer.md`, `prompts/review-fixer.md`, `prompts/merge-resolver.md`
- Create: `prompts/review-protocol.md`
- Create: `prompts/reviewers/correctness.md`, `prompts/reviewers/architecture.md`, `prompts/reviewers/security.md`, `prompts/reviewers/simplicity.md`, `prompts/reviewers/testing.md`, `prompts/reviewers/reliability.md`, `prompts/reviewers/performance.md`, `prompts/reviewers/requirements.md`
- Test: `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: Spec §4.1 conventions (`Skill-Applied:`, `skills_applied`, `Differs from the spec: ... Breaks: ...`, `<<<UNTRUSTED_DATA>>>` fencing, repo-configured `invariants` and `protected_rules`).
- Produces: 15 canonical standalone Markdown files loaded verbatim by `src/core/prepare.ts` (Task 5).

- [ ] **Step 1: Write failing prompt inventory & hygiene tests in `test/prompts-skills.test.ts`**

Assert:

1. All 15 expected `prompts/*.md` and `prompts/reviewers/*.md` files exist and are non-empty (> 200 chars each).
2. Zero Groundly-specific strings (`/GROUNDLY_HOME|GROUNDLY_PORT|pyrefly|\bruff\b|uv lock|\bPaul\b|factory\/|study data|citations/i`) appear in any file under `prompts/`.
3. Required protocol contracts are present:
   - `prompts/implementer.md` documents `Skill-Applied:`, `Differs from the spec:`, `Breaks:`, isolated local live checks (`orca browser` / `orca computer` / `orca emulator`), and hard blocks on personal apps/Keychain/paid APIs.
   - `prompts/ci-fixer.md` and `prompts/review-fixer.md` document the two-stage cause-first workflow and `Skill-Applied:` trailers.
   - `prompts/review-protocol.md` documents `skills_applied`, `invariants` / `Breaks:`, `Must`/`Later`/`Human-Only`, multi-card `**Card:**`, read-only isolation, and untrusted-data handling.
   - `prompts/plan-checker.md` documents `contradicted`, `missing`, `conflict`, `spec gap`, Human-Only (Judgment/Access/Consequences), and `**Shared code:**`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/prompts-skills.test.ts`
Expected: FAIL (`prompts/` files do not exist yet)

- [ ] **Step 3: Author all 15 canonical provider-neutral prompt files under `prompts/`**

Generalize cleanly from Groundly's agents & review protocol while keeping every prompt concise, sharp, and 100% provider- and repo-neutral:

- `prompts/planner.md` — reads pinned `spec.md`, checks open worktrees/PRs for `**Shared code:**` and `**Lands after:**`, respects `**Rule files changed:**` subset discipline, writes numbered `### Task N: Title` checkboxes with targeted per-task tests (never full suite per task), explicit file paths / `**UI:** yes` hints on UI tasks, and a `"Check it for real"` verification task before review.
- `prompts/plan-checker.md` — exhaustive read-only spec vs. plan audit (every spec statement/table/state, mental test execution, security receiving-effect checks, Human-Only strictly Judgment/Access/Consequences, `**Approved runs:**` limits, open-branch `**Shared code:**`), returning structured defect rows (`contradicted`, `missing`, `conflict`, `spec gap`).
- `prompts/implementer.md` — single-task implementer: TDD failing-test-first, compare task vs. spec (`Differs from the spec: ... Breaks: ...`), isolated local verification (`orca browser`, background `orca computer`, `orca emulator`, temp data dirs; never touch personal apps, Keychain, paid APIs, `main`/force-push), exact Task N boxes ticked in final commit, `Skill-Applied: <name> | <applied|not_applicable> | <evidence>` trailers and verification evidence in commit messages.
- `prompts/ci-fixer.md` — two-stage cause-first CI handler (Stage 1: read `gh run view --log-failed` or job logs API without editing, classify change-caused vs. flake; Stage 2: reproduce locally, fix root cause without skipping/loosening tests, add `Skill-Applied:` trailers, never touch plan boxes).
- `prompts/review-fixer.md` — two-stage blocker handler (Stage 1: verify each blocker confirmed vs. disputed without editing; Stage 2: failing test first, fix confirmed blockers, check symmetric cases without widening lock/admission boundaries across I/O, add `Skill-Applied:` trailers, leave disputed/advice/plan boxes untouched).
- `prompts/merge-resolver.md` — resolves Git and `pre_land` hook conflicts (e.g., schema versions) by reading both sides' specs/plans, regenerating generated files, running targeted tests, and committing one merge commit explaining each settlement.
- `prompts/review-protocol.md` — universal read-only review protocol parameterized by Pinned Dispatch Context (`invariants`, `protected_rules`, `**Card:**`, `Must`/`Later`/`Human-Only`, untrusted data fences, mandatory `skills_applied` JSON/structured reply).
- `prompts/reviewers/{correctness,architecture,security,simplicity,testing,reliability,performance,requirements}.md` — focused, crisp universal checklists for all 8 roles.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/prompts-skills.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add prompts test/prompts-skills.test.ts
git commit -m "feat: add 15 canonical provider-neutral workflow and reviewer prompts"
```

---

### Task 5: Deterministic Dispatch Planner & Spec-File Compiler (`src/core/prepare.ts`)

**Files:**

- Create: `src/core/prepare.ts`
- Test: `test/prepare.test.ts`

**Interfaces:**

- Consumes: `git`, `head`, `isAncestor`, `isClean`, `requireCondition` from `src/adapters/git.ts`; `loadBaseConfig`, `FULL_REVIEWERS`, `type ServoConfig` from `src/core/config.ts`; `extractTaskSection`, `parsePlan`, `parseSpec` from `src/core/plan.ts`; `loadActive`, `openBlockers`, `openDifferences`, `pendingTask`, `status`, `type PullRequestLike`, `type Run` from `src/core/run.ts`; `requiredRoles`, `reviewScopeBase` from `src/core/review.ts`; `matchesUiGlobs`, `readTrustedRepoFile`, `resolveSkillsForRole`, `type MissingSkill`, `type ResolvedSkill` from `src/core/skills.ts`; `stateDirectory` from `src/core/workspace.ts`
- Produces:
  - `src/core/prepare.ts`:
    - `export type DispatchStep = "plan" | "check-plan" | "task" | "review" | "fix-ci" | "fix-review" | "resolve"`
    - `export interface AgentSpec { agent: string; model: string | null; effort: string | null }`
    - `export interface PreparedDispatch { id: string; role: string; readOnly: boolean; agent: string; model: string | null; effort: string | null; scope: "full" | "since" | "hold-delta" | "task" | "plan" | "fix" | "resolve"; since: string | null; specFile: string; skills: { required: ResolvedSkill[]; recommended: ResolvedSkill[]; missingRecommended: MissingSkill[] }; env: Record<string, string> }`
    - `export interface PrepareManifest { step: DispatchStep; head: string; base: string; mergeBase: string; maxParallel: number; batches: PreparedDispatch[][] }`
    - `export interface PrepareOptions { step?: string; agent?: string; findPr?: (root: string, run: Run) => PullRequestLike | null; promptsRoot?: string; overrides?: { resolveAgent?: (role: string, fallback: AgentSpec) => AgentSpec; env?: (role: string) => Record<string, string> } }`
    - `export function parseAgentSpec(raw: string): AgentSpec`
    - `export function prepare(root: string, options?: PrepareOptions): PrepareManifest`
    - `export function summarizePrepareOutcome(manifest: PrepareManifest): Record<string, unknown>` (compact summary with `step`, `head`, and per-dispatch `role`, `agent`, `model`, `specFile`, `requiredSkills`, `recommendedSkills` for `<slug>.jsonl`)

- [ ] **Step 1: Write failing tests in `test/prepare.test.ts`**

Using temp Git repos, temp `SERVO_STATE_HOME`, and temp `SERVO_SKILL_ROOTS`:

1. `parseAgentSpec parses agent, agent:model, and agent:model:effort and rejects invalid specs` — asserts `"antigravity"` → `{ agent: "antigravity", model: null, effort: null }`, `"claude:opus"` → `{ agent: "claude", model: "opus", effort: null }`, `"claude:opus:high"` → `{ agent: "claude", model: "opus", effort: "high" }`, and throws on `""`, `"claude::high"`, `"a:b:c:d"`.
2. `prepare plan and prepare check-plan compile 4-part spec-files and allow linear HEAD ahead of run.head before planBlob is bound` — starts full-mode run, runs `prepare(root, { step: "plan" })` (asserts 1 `planner` dispatch, Mandatory Step 1 skills, pinned `specBlob`, `prompts/planner.md` inlined); commits a draft plan advancing `HEAD` past `run.head`, runs `prepare(root, { step: "check-plan" })` (asserts 2 `plan-checker` dispatches matching `agents.plan_checkers` or 2× planner default, clean-tree check enforced, refuses if dirty) (**Review Focus #4**).
3. `prepare task detects UI tasks via backticked paths and UI hints, injects implementer_ui + materialized repo:* skills, and fences run.notes` — tests non-UI Task 1 (no `implementer_ui`), UI Task 2 with `` `web/Card.svelte` `` (injects `impeccable` + materialized `repo:local-check` snapshot path outside checkout), UI Task 3 with `**UI:** yes` hint (injects `impeccable`), and verifies `run.notes` is enclosed in `<<<UNTRUSTED_DATA>>>` fences (**Review Focus #4**).
4. `prepare review batches by maxParallel, computes full/since/hold-delta/early-overlap scopes, and loads extra reviewer briefs from run.base only` — tests:
   - Initial review (`preset: "full"`, `extra: ["custom"]`, `max_parallel: 4`): 9 reviewers batched `[4, 4, 1]`, all `scope: "full"`, custom brief loaded from `run.base` even if edited on feature branch (**Review Focus #1**).
   - Follow-up review: `follow_up_whole_pr` roles (`requirements`, `security`) have `scope: "full"`, open-blocker role has `scope: "since"` with `since: previousHead`.
   - Early-overlap review while `next.step === "ci"` (`earlyReviewOnShortJobs: true`, PR head matches `run.head`): `prepare(root, { step: "review", findPr })` succeeds; refuses when checkout is dirty or `HEAD !== run.head` (**Review Focus #4**).
   - Held landing review: dispatches `hold_roles` with `scope: "hold-delta"`.
5. `prepare fix-ci (with coexisting review blockers), prepare fix-review, and prepare resolve compile complete spec-files and honor --agent and M4 override seams` — verifies coexisting CI + review blockers appear together in `fix-ci`'s fenced context, `--agent antigravity` overrides all dispatches, and `overrides.resolveAgent` / `overrides.env` populate manifest `agent`/`env`.
6. `prepare refuses step mismatches, missing required skills, missing extra reviewer briefs, and unaccepted commits post-planBlob`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/prepare.test.ts`
Expected: FAIL (`Cannot find module '../src/core/prepare.ts'`)

- [ ] **Step 3: Implement `src/core/prepare.ts`**

Implement:

- `parseAgentSpec(raw)` + role agent resolver (`--agent` → `planCheckers[i]` → `agents.roles[role]` → group fallback `reviewer`/`fixer` → `agents.default`, passed through `overrides?.resolveAgent`).
- Precondition checks matching Spec §3.1:
  - Pre-`planBlob` (`plan`, `check-plan`): `isAncestor(root, run.head, "HEAD")`, no merges in `run.head..HEAD`, and for `check-plan`: `isClean(root)` and committed drafted plan.
  - Post-`planBlob` (`task`, `review`, `fix-ci`, `fix-review`, `resolve`): `head(root) === run.head`; `review` requires `isClean(root)`.
  - Early-overlap `review`: allowed when `requestedStep === "review"`, `currentStatus.next.step === "ci"`, `config.ci.earlyReviewOnShortJobs`, `pendingTask(root, run) === null`, `openDifferences(run).length === 0`, `pr?.headRefOid === run.head`.
- Base-pinned extra reviewer briefs via `readTrustedRepoFile(root, `${config.reviewers.promptsDir}/${role}.md`, { baseRev: run.base, allowedRuleFiles: run.allowedRuleFiles, defaultBranch: config.defaultBranch, allowCheckoutFallback: false })`.
- 4-part `--spec-file` Markdown renderer:
  1. `## 1. Mandatory Step 1 — External & Repo Skills` (explicit absolute `SKILL.md` paths + exact `Skill-Applied:` or `skills_applied` evidence contract)
  2. `## 2. Pinned Dispatch Context` (SHAs, paths, invariants, protected/forbidden paths, task excerpt or scope, fenced `<<<UNTRUSTED_DATA>>>` blocks for `run.notes`, blockers, PR text)
  3. `## 3. Canonical Role Brief` (inlined verbatim from `<promptsRoot>/...`, plus `<promptsRoot>/review-protocol.md` for reviewers; repo extra briefs wrapped with non-override reminder)
  4. `## 4. Return Contract & Hard Guardrails`
- Atomic write (`<specFile>.<pid>.<uuid>.tmp` → `renameSync`) inside `0o700` `<gitDir>/servo-delivery/specs/`.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/prepare.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/prepare.ts test/prepare.test.ts
git commit -m "feat: add deterministic dispatch planner and --spec-file compiler"
```

---

### Task 6: CLI Integration (`servo skills`, `servo prepare`) & Global Orca Skills (`skills/`)

**Files:**

- Modify: `bin/servo.ts`
- Create: `skills/servo-phase/SKILL.md`, `skills/servo-fast/SKILL.md`, `skills/servo-deliver/SKILL.md`, `skills/servo-review/SKILL.md`
- Modify: `test/prompts-skills.test.ts`, `test/cli-e2e.test.ts`

**Interfaces:**

- Consumes: `checkAllSkills`, `resolveSkillsForRole`, `parseSkillTrailers` from `src/core/skills.ts`; `prepare`, `summarizePrepareOutcome` from `src/core/prepare.ts`; `runSetup` from `src/core/setup.ts`
- Produces:
  - CLI commands in `bin/servo.ts`:
    - `servo skills check [--role <role>] [--ui]`
    - `servo skills resolve --role <role> [--ui]`
    - `servo prepare [step] [--agent <spec>]` (guarded by `SERVO_CLAIM`, logs `summarizePrepareOutcome` into `<slug>.jsonl`)
  - 4 global skills in `skills/servo-{phase,fast,deliver,review}/SKILL.md` automatically discovered and symlinked by `servo setup`.

- [ ] **Step 1: Write failing tests in `test/prompts-skills.test.ts` and `test/cli-e2e.test.ts`**

In `test/prompts-skills.test.ts`:

- Add `test("all 4 global Orca skills exist with valid YAML frontmatter, load orca-cli guide, contain zero Groundly hardcoding, and are symlinked by servo setup")` — checks frontmatter `name` & `description`, verifies `orca skills get orca-cli` reference, checks zero Groundly hardcoding, runs `runSetup({ repoRoot, binDir: tmpBin, skillDirs: [tmpAgents, tmpClaude] })`, asserts `linkedSkills` equals `["servo-deliver", "servo-fast", "servo-phase", "servo-review"]` and symlinks resolve cleanly.

In `test/cli-e2e.test.ts`:

- Add `test("servo skills check/resolve and servo prepare work end-to-end and audit prepared skill paths in <slug>.jsonl")` — invokes `bin/servo.ts` via `Bun.spawnSync` against a fixture repo with `.servo/config.toml` configuring `implementer_ui = ["impeccable"]` and a `repo:fixture-check` skill:
  - `servo skills check` exits `0` with `ok: true`, and exits `1` when a required skill is missing.
  - `servo skills resolve --role phase --ui` prints resolved skill paths.
  - Full-mode flow: `greenflag` → `start` → `prepare plan` → draft plan → `prepare check-plan` → `plan bind` → `prepare task` (UI task) → verifies `--spec-file` exists with resolved `impeccable` + materialized `repo:fixture-check` paths → commits without trailers (`servo task 1` exits `1`) → amends/adds commit with valid `Skill-Applied:` trailers (`servo task 1` exits `0`) → verifies `<slug>.jsonl` contains `prepare` outcome with resolved skill paths.
  - Zero-config E2E flow continues passing with no `Skill-Applied:` trailers or `skills_applied` (**Review Focus #5**).

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/prompts-skills.test.ts test/cli-e2e.test.ts`
Expected: FAIL (`skills/` missing and `Unknown command "skills"` / `"prepare"`)

- [ ] **Step 3: Wire `skills` and `prepare` into `bin/servo.ts` and author the 4 `skills/servo-*/SKILL.md` playbooks**

In `bin/servo.ts`:

- Update top-level usage string to include `skills` and `prepare`.
- Add `case "skills"`:
  - `check [--role <role>] [--ui]`: runs `checkAllSkills(root, config, { role, isUi })`; prints JSON; if `!report.ok`, writes single-line stderr refusal listing missing required skills and sets `process.exitCode = 1`.
  - `resolve --role <role> [--ui]`: requires `--role`; runs `resolveSkillsForRole(root, config, role, { isUi, strictRequired: true, repo: { materializeDir: join(stateDirectory(root), "specs", "skills"), useCheckoutFallback: true } })`; prints JSON.
- Add `case "prepare"`:
  - Parses optional positional `[step]` and `--agent <spec>`.
  - Runs under `withClaim` (`SERVO_CLAIM`): calls `prepare(root, { step, agent, findPr })`, calls `remember(root, argv, { outcome: summarizePrepareOutcome(manifest) })`, prints manifest JSON; records refusal on error.
- Update `task` and `fix` CLI handlers to capture `prevHead = load(root)?.head` _before_ `task()` / `fix()` advances `run.head`, parse any `Skill-Applied:` trailers from `git log --reverse --format=%B ${prevHead}..HEAD`, and pass `{ outcome: { skillsApplied } }` to `remember(root, argv, ...)` when non-empty.

Author the 4 global skills under `skills/`:

- `skills/servo-phase/SKILL.md`: loads `orca skills get orca-cli`, creates isolated worktree + `servo workspace register` + `phase` claim, runs `servo skills resolve --role phase [--ui]` and reads resolved `SKILL.md`s, runs Explore → Grill → Test Doubts (disposable `new-child` worktrees) → `spec.md` (`Must`/`Later`/`Human-Only` + headers) → commit → release claim → local TTY `servo greenflag <spec> [--review-plan]`.
- `skills/servo-fast/SKILL.md`: isolated worktree + `--fast` registration + `phase` claim → 1–3 task mini-plan + `servo plan check` → commit → release claim → local TTY `servo greenflag <plan> --fast`.
- `skills/servo-deliver/SKILL.md`: Worktree-Chat autonomous delivery loop strictly following `servo status` + `servo prepare`, dispatching workers via `orca orchestration worker-start --environment local --worktree <selector> --spec-file <specFile> --agent <agent> [--model <model>] [--effort <effort>]`, dual `plan-checker` loop, `servo task <n>`, `gh pr create --draft`, `servo ci` (including early-overlap review), parallel reviewer batches + deduplication + `requirements` tie-break + `Breaks: none` auto-deferral + `servo review`, two-stage fixers + `servo fix`, and `servo ready` → `servo update`/`merge-resolver` → `servo land`.
- `skills/servo-review/SKILL.md`: standalone on-demand read-only parallel review panel on any branch/PR outside a delivery run.

- [ ] **Step 4: Run full validation suite**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test`
Expected: PASS (0 errors, 0 warnings, all tests green)

- [ ] **Step 5: Commit**

```bash
git add bin/servo.ts skills test/prompts-skills.test.ts test/cli-e2e.test.ts
git commit -m "feat: wire servo skills/prepare CLI commands and add global Orca skills"
```

---

### Task 7: Live End-to-End Sandbox Rehearsal (M2 Exit Proof)

**Files:**

- None committed to `servo` (rehearsal runs in a disposable temporary sandbox repo outside `~/Developer/servo`)

**Interfaces:**

- Consumes: installed `~/.local/bin/servo` shim + symlinked `~/.agents/skills/servo-*` & `~/.claude/skills/servo-*` from `servo setup`, Orca CLI (`orca worktree`, `orca orchestration`, `orca browser`), and `gh` CLI.
- Produces: verified end-to-end delivery evidence confirming every M2 Must criterion holds on real tooling.

- [ ] **Step 1: Run `servo setup` and verify installed shim + skills**

Run: `bun bin/servo.ts setup && which servo && servo skills check`
Expected: `setup` JSON reports `linkedSkills: ["servo-deliver", "servo-fast", "servo-phase", "servo-review"]`, `which servo` resolves `~/.local/bin/servo`, and `servo skills check` exits `0`.

- [ ] **Step 2: Create a disposable sandbox repository with a minimal backend + UI fixture**

Create a temporary repo (outside `~/Developer/servo`, e.g., `/tmp/servo-m2-sandbox` with a disposable bare origin or private GitHub sandbox repo) containing:

- A minimal Bun/HTML+CSS page (`web/index.html`, `web/styles.css`) + a tiny module & `bun test` suite.
- `.servo/skills/sandbox-ui-check/SKILL.md` (a `repo:sandbox-ui-check` skill).
- `.servo/config.toml` enabling `skills.required.implementer_ui = ["impeccable", "repo:sandbox-ui-check"]`, `skills.ui_globs = ["web/**"]`, `reviewers.preset = "core"`.

- [ ] **Step 3: Execute one real feature end-to-end from Orca Worktree Chat**

Drive the full M2 loop on the sandbox repo:

1. `/servo-phase` creates an Orca worktree, registers it, resolves phase skills, and commits `docs/specs/<slug>.md` with a UI feature criterion.
2. Human runs interactive local TTY `servo greenflag docs/specs/<slug>.md` (Human-Only gate).
3. `/servo-deliver` runs `servo start` → `servo prepare plan` → `planner` → `servo prepare check-plan` → dual `plan-checker` → `servo plan bind` → `servo prepare task` (verifying `impeccable` + materialized `repo:sandbox-ui-check` injected into `--spec-file`) → `implementer` (verifying `Skill-Applied:` trailer gate rejects missing evidence and accepts concrete evidence + live `orca browser` check) → parallel `review` (verifying `skills_applied` gate) → `servo ready` → `servo land`.

- [ ] **Step 4: Verify audit trail, clean up disposable sandbox, and re-verify `servo` repo**

Confirm `<slug>.jsonl` recorded the `prepare` skill paths and `task`/`review` evidence, clean up the disposable sandbox worktree/repo, and run:
`bun run format:check && bun run lint && bun run check && bun run build && bun test`
Expected: PASS (clean `servo` repo, zero leftover temp artifacts)
