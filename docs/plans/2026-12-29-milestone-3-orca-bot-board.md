# `servo` Milestone 3 — `servo` Orca Bot, `watch-pr` & GitHub Board Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Deliver Milestone 3 of `servo`: opt-in GitHub Projects v2 board automation (`src/adapters/board.ts`), fail-closed public-repo scrubbing (`src/core/scrub.ts`), scrubbed `servo issue create` + `**Takes over:**` ticking + single-shot `servo ci --once` (`src/adapters/github.ts`), planning context hydration (`src/core/context.ts`), `run.itemId` + fail-soft board/takeover landing integration, two Layer 4 deterministic skill hooks (`examples/`), and the thin `servo` Orca Bot playbook (`bot/SOUL.md`) + updated global skills.

**Architecture:** Extends Milestone 1–2's zero-dependency Bun TypeScript core with cleanly separated modules (`src/core/scrub.ts`, `src/adapters/board.ts`, `src/core/context.ts`) and narrow, backwards-compatible additions to `config.ts`, `git.ts`, `github.ts`, `run.ts`, `land.ts`, `setup.ts`, and `bin/servo.ts`. All GitHub Projects v2 reads/writes run through parameterized `gh api graphql` calls (never string-interpolating untrusted input) with fail-soft sync semantics; `bot/SOUL.md` stays a thin Orca Bot overlay (Items, `Needs you`, `watch-pr`, `github.workflow_finished`) delegating the core delivery state-machine loop to `skills/servo-deliver/SKILL.md` without wrapping `orca` CLI commands in TypeScript.

**Tech Stack:** Bun >= 1.5 (native TypeScript, `Bun.TOML.parse`, `Bun.spawnSync`, `bun test`), TypeScript (`tsc --noEmit`), Biome (`format:check`, `lint`), zero runtime dependencies, `git`, `gh`, and Orca CLI (invoked exclusively in `bot/SOUL.md` and `skills/`).

**Spec:** [docs/specs/2026-12-29-milestone-3-design.md](../specs/2026-12-29-milestone-3-design.md) (parent: [docs/spec.md](../spec.md))

## Global Constraints

- Zero runtime npm dependencies (`dependencies` omitted in `package.json`); use Bun and `node:*` built-ins only.
- Bun >= 1.5 native TypeScript with `strict: true`, `verbatimModuleSyntax: true`, `allowImportingTsExtensions: true`, `noUncheckedIndexedAccess: true`, `printWidth = 100`. Every task must pass `bun run format:check && bun run lint && bun run check && bun run build && bun test`.
- Never hardcode or wrap `orca` CLI commands in `src/` or `bin/` — Orca CLI invocations belong exclusively in `bot/SOUL.md` and `skills/`.
- Structured JSON on stdout; single-line plain-English refusal on stderr with exit code `1`. Never mix prose into stdout JSON.
- Safe paths & symlink defense: refuse config, spec, plan, or skill paths containing `..`, leading `/`, or symlinked components; verify base-pinned git reads with `git ls-tree` (`040000`/`100644`/`100755`, never `120000`).
- Fail-closed repo hooks and fail-closed public-repo secret scrubbing (never print raw secret values in stderr refusal messages).
- Non-blocking board sync and `**Takes over:**` ticking: transient GitHub API errors emit structured warnings and never block `servo ready` or `servo land`.
- Zero-network, hermetic `bun test`: never touch `~/.local/state/servo` or live remotes; use real temp git repos, isolated `SERVO_STATE_HOME`, and fake `gh` shims on `PATH`.
- Zero target-repo hardcoding (`GROUNDLY_HOME`, `GROUNDLY_PORT`, `pyrefly`, `ruff`, `uv lock`, `Paul`, `factory/`) in `src/`, `bin/`, `bot/`, or `skills/`.

## Review Focus

1. **Secret leak in error message during public-repo scrubbing:** When `scrubPublicText` refuses a token or private key, the thrown error must name the matched rule category without echoing the full secret value back to stderr (`test/scrub.test.ts`).
2. **Symlinked Component shared spec or symlinked context files:** A symlinked spec (`120000` in `git ls-tree`) referenced by a Component issue in `board check` / `board link-spec`, or a symlinked file in `protectedRules`, `retrosDir`, or `SERVO_STATE_HOME/lessons/watch.jsonl` in `servo context`, must be refused/skipped without escaping repo or state boundaries (`test/board.test.ts`, `test/context.test.ts`).
3. **GraphQL/API failure during `ready` or `land`:** Transient `gh` failures in `boardSync` or `tickTakesOver` must never fail or roll back a completed `servo ready` or merged `servo land` — they must succeed and surface structured warnings (`test/board.test.ts`, `test/run-m3.test.ts`).
4. **Polling regression or exit-code mismatch in `servo ci --once`:** `servo ci --once` must execute zero sleeps, return exit code `0` on `pending` (with `prRef`, `runUrl`, and optional `fastRunUrl`), return exit code `1` on `failed`/`failing`/`conflicted`/`missing`, reject `--once --wait`, and leave default `servo ci` / `servo ci --wait` polling unchanged (`test/ci-once.test.ts`).
5. **False positives or diff-hunk line drift in Layer 4 hooks:** `examples/ponytail-debt.hook.ts` and `examples/ui-anti-slop.hook.ts` must inspect only newly added (`+`) lines from `mergeBase..head` (never failing on unchanged context lines or deleted lines), ignore Markdown/test files, and support `servo-ui-ok: <reason>` downgrade to warning (`test/hooks-layer4.test.ts`).

---

## File Structure

| Path                                                                                                                                                                                                                                               | Responsibility                                                                                                                                                |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `src/core/config.ts`                                                                                                                                                                                                                               | Extend `ServoGithubBoardConfig` with `ownerType`, `statusField`, and `statuses` (`backlog`, `ready`, `inProgress`, `inReview`, `done`)                        |
| `src/adapters/git.ts`                                                                                                                                                                                                                              | Add `ghWithInput(root, input, ...args)` for stdin-piped `gh` invocations (`--body-file -`)                                                                    |
| `src/core/scrub.ts`                                                                                                                                                                                                                                | Pure public-repo path relativizer + fail-closed secret/private-path/private-host detector                                                                     |
| `src/adapters/board.ts`                                                                                                                                                                                                                            | Opt-in GitHub Projects v2 GraphQL adapter (`boardCheck`, `boardSync`, `boardLinkSpec`, `addSubIssue`, `parseCardNumber`)                                      |
| `src/adapters/github.ts`                                                                                                                                                                                                                           | Add `issueCreate`, `tickTakesOver`, `ci({ once })` with `fastWorkflow` + `runUrl`/`fastRunUrl`/`prRef`, and non-blocking `boardSync` in `ready()`             |
| `src/core/context.ts`                                                                                                                                                                                                                              | `gatherContext()` hydrating repo rules, open `later`/`bug` issues (`untrusted: true`), global `watch.jsonl`, and repo retro `Watch`/`Check next time` bullets |
| `src/core/run.ts`                                                                                                                                                                                                                                  | Add optional `itemId` to `Run`/`Status`, `bindItem()`, `runCardNumber()`, `runTakesOver()`                                                                    |
| `src/core/land.ts`                                                                                                                                                                                                                                 | Invoke non-blocking `boardSync(..., "done", { unblock: true })` and `tickTakesOver()` on merge completion                                                     |
| `src/core/setup.ts`                                                                                                                                                                                                                                | Report `botSoulPath` (`bot/SOUL.md` if present, else `null`) in `SetupResult`                                                                                 |
| `bin/servo.ts`                                                                                                                                                                                                                                     | Wire `board check\|sync\|link-spec`, `issue create\|takeover`, `context`, `item bind`, and `ci --once`                                                        |
| `examples/ponytail-debt.hook.ts`, `examples/ui-anti-slop.hook.ts`, `examples/groundly.config.toml`                                                                                                                                                 | Layer 4 deterministic `pre_ready` skill hooks + commented Groundly config examples                                                                            |
| `bot/SOUL.md`, `skills/servo-{phase,fast,deliver}/SKILL.md`, `README.md`                                                                                                                                                                           | Thin `servo` Orca Bot playbook, updated global skills, and Bot setup documentation                                                                            |
| `test/scrub.test.ts`, `test/board.test.ts`, `test/issue.test.ts`, `test/ci-once.test.ts`, `test/context.test.ts`, `test/run-m3.test.ts`, `test/hooks-layer4.test.ts`, `test/config.test.ts`, `test/prompts-skills.test.ts`, `test/cli-e2e.test.ts` | Zero-network Bun unit, integration, and CLI E2E test suites                                                                                                   |

---

### Task 1: Board Config Extensions, `ghWithInput` & Public-Repo Scrubber (`src/core/scrub.ts`)

**Files:**

- Modify: `src/core/config.ts`
- Modify: `src/adapters/git.ts`
- Create: `src/core/scrub.ts`
- Test: `test/config.test.ts`, `test/scrub.test.ts`

**Interfaces:**

- Consumes: `requireCondition`, `runSubprocess` internals in `src/adapters/git.ts`; config helpers in `src/core/config.ts`
- Produces:
  - `src/core/config.ts`:
    - `export type BoardOwnerType = "user" | "org";`
    - `export type BoardStatusKey = "backlog" | "ready" | "inProgress" | "inReview" | "done";`
    - `export interface ServoGithubBoardStatuses { backlog: string; ready: string; inProgress: string; inReview: string; done: string }`
    - `ServoGithubBoardConfig` extended with `ownerType: BoardOwnerType`, `statusField: string`, `statuses: ServoGithubBoardStatuses` (defaults: `"user"`, `"Status"`, `{ backlog: "Backlog", ready: "Ready", inProgress: "In progress", inReview: "In review", done: "Done" }`).
  - `src/adapters/git.ts`:
    - `export function ghWithInput(root: string, input: string, ...args: string[]): string`
  - `src/core/scrub.ts`:
    - `export interface ScrubOptions { root: string; publicRepo: boolean; extraRoots?: readonly string[] }`
    - `export interface ScrubResult { text: string; relativized: number }`
    - `export function scrubPublicText(text: string, options: ScrubOptions): ScrubResult`

- [ ] **Step 1: Write failing tests in `test/config.test.ts` and `test/scrub.test.ts`**

In `test/config.test.ts`:

- Add test `"parses optional github.board owner_type, status_field, and statuses with Groundly defaults"`:
  - Verifies zero-config default has `ownerType: "user"`, `statusField: "Status"`, `statuses: { backlog: "Backlog", ready: "Ready", inProgress: "In progress", inReview: "In review", done: "Done" }`.
  - Verifies custom `.servo/config.toml` with `owner_type = "org"`, `status_field = "Stage"`, `[github.board.statuses]` overriding `in_progress = "Doing"` and `done = "Shipped"` parses cleanly while keeping unset defaults.
  - Verifies invalid `owner_type = "team"` or empty `status_field = ""` throws a clear refusal error.

In `test/scrub.test.ts`:

- Test `"returns text unchanged when publicRepo is false"` — includes `/Users/alice/secret` and `ghp_123456789012345678901234567890123456`; asserts returned `{ text, relativized: 0 }` matches input verbatim.
- Test `"relativizes logical root, realpath root, extraRoots, and file:// repo paths"` — creates a real temp dir plus a symlink pointing to it, passes text containing `<symlinkRoot>/src/a.ts`, `<realRoot>/docs/spec.md`, `file://<realRoot>/bin/servo.ts`, and bare `<realRoot>`; asserts `relativized === 4` and text contains `src/a.ts`, `docs/spec.md`, `bin/servo.ts`, and `<repo-root>`.
- Test `"fails closed on secrets without leaking raw secret value in error message"` — tests each category: `ghp_...`, `github_pat_...`, `AKIA...` (16 chars), `sk-ant-...`, `AIza...` (35 chars), `xoxb-...`, `-----BEGIN RSA PRIVATE KEY-----`, `Bearer <24 chars>`, `https://user:supersecretpass@example.com`, `API_KEY=supersecretvalue123`. Asserts every one throws an Error naming the category AND asserting `!error.message.includes(rawSecret)` (Review Focus #1).
- Test `"fails closed on non-repo local paths and private network endpoints"` — tests `/Users/bob/notes.txt`, `/home/bob/.env`, `/private/var/folders/xx`, `C:\Users\bob\doc.txt`, `file:///etc/passwd`, `~/.ssh/id_ed25519`, `~/.local/state/servo/approvals.sqlite`, `https://my-mac.tail123.ts.net/api`, `http://mybox.local:8080`, `http://192.168.1.25:3000`, `http://10.0.0.5/admin`, `http://172.16.4.2/db`. Asserts each throws.
- Test `"allows clean public markdown with relative paths and public URLs"` — tests `src/core/run.ts`, `https://github.com/owner/repo/issues/42`, `localhost` mention without credentials/RFC1918 IP, and code blocks; asserts `{ text, relativized: 0 }`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/config.test.ts test/scrub.test.ts`
Expected: FAIL (missing new config fields and missing `src/core/scrub.ts`)

- [ ] **Step 3: Implement config extensions, `ghWithInput`, and `src/core/scrub.ts`**

In `src/core/config.ts`:

- Add `BoardOwnerType`, `BoardStatusKey`, and `ServoGithubBoardStatuses` types and extend `ServoGithubBoardConfig` + `DEFAULT_CONFIG.github.board`.
- In `applyLayer`, parse `owner_type` (validating `"user" | "org"`), `status_field` (non-empty string), and optional `[github.board.statuses]` table (`backlog`, `ready`, `in_progress`, `in_review`, `done`).

In `src/adapters/git.ts`:

- Update `runSubprocess` to accept optional `input?: string` (`stdin: input !== undefined ? Buffer.from(input, "utf8") : "ignore"`).
- Export `ghWithInput(root: string, input: string, ...args: string[]): string` using `runSubprocess("gh", root, args, input)`.

In `src/core/scrub.ts`:

- Implement `scrubPublicText(text: string, options: ScrubOptions): ScrubResult`:
  - If `!options.publicRepo`, return `{ text, relativized: 0 }`.
  - Build deduplicated candidate prefixes from `resolve(options.root)`, `realpathSync(options.root)` (in try/catch if path does not exist), and `options.extraRoots`, sorted longest-first. Strip trailing `/` from each prefix.
  - Replace `file://<prefix>/`, `file://<prefix>`, `<prefix>/`, `<prefix>` (handling Windows backslash variants if present) with `""` or `<repo-root>`, incrementing `relativized`.
  - Run ordered secret, non-repo local path, and private-host regex rules from Spec §3.1. On match, throw a plain-English refusal naming only the category and line number (e.g., `Refused to publish sensitive data (GitHub token) on line 3.`) — never interpolating the matched secret string into the Error message.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/config.test.ts test/scrub.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/config.ts src/adapters/git.ts src/core/scrub.ts test/config.test.ts test/scrub.test.ts
git commit -m "feat: add board status config, ghWithInput, and public-repo scrubber"
```

---

### Task 2: Opt-in GitHub Projects v2 Board Adapter (`src/adapters/board.ts`)

**Files:**

- Create: `src/adapters/board.ts`
- Test: `test/board.test.ts`

**Interfaces:**

- Consumes: `gh`, `git`, `requireCondition` from `src/adapters/git.ts`; `loadConfig`, `type BoardStatusKey`, `type ServoConfig` from `src/core/config.ts`
- Produces (`src/adapters/board.ts`):
  - `export function parseCardNumber(input: string): number`
  - `export function parseCardKey(input: string): string | null`
  - `export function resolveRepoSlug(root: string): { owner: string; name: string }`
  - `export function addSubIssue(root: string, parentNumber: number, childNumber: number): { ok: boolean; warning?: string }`
  - `export function resolveParentComponentNumber(root: string, cardNumber: number, config?: ServoConfig): number | null`
  - `export interface BoardCheckResult { enabled: boolean; ok: true; card?: { number: number; title: string; url: string; status: string | null; labels: string[] }; component?: { number: number; title: string; cardCount: number; specPath?: string }; exclusiveOk?: true }`
  - `export function boardCheck(root: string, cardInput: string | number, options?: { key?: string; config?: ServoConfig }): BoardCheckResult`
  - `export interface BoardSyncResult { enabled: boolean; ok: boolean; card: number; targetStatus?: string; updated: { number: number; status: string }[]; unblocked: { number: number; status: string }[]; warnings: string[] }`
  - `export function boardSync(root: string, cardInput: string | number, statusKey?: BoardStatusKey | null, options?: { unblock?: boolean; config?: ServoConfig }): BoardSyncResult`
  - `export interface BoardLinkSpecResult { enabled: boolean; ok: true; component?: number; specPath?: string; updatedIssue?: boolean; unblock?: BoardSyncResult }`
  - `export function boardLinkSpec(root: string, componentInput: string | number, specPath: string, options?: { config?: ServoConfig }): BoardLinkSpecResult`

- [ ] **Step 1: Write failing tests in `test/board.test.ts`**

Build a fake `gh` executable on `PATH` (recording every argv to a JSONL log file and serving scripted responses by command/query match) and real temp git repos with `origin/main`. Write tests covering:

1. `"boardCheck, boardSync, and boardLinkSpec return { enabled: false } without invoking gh when board is disabled"`.
2. `"boardCheck passes for an open, unblocked, non-conflicting single-card issue and for a multi-card component issue with valid shared spec on origin/main"` — verifies GraphQL calls include `-H GraphQL-Features: sub_issues,issue_dependencies` and parameterized `-F`/`-f` args.
3. `"boardCheck refuses closed card, in_review/done status, open blockedBy dependency, and exclusive_labels conflict"` — verifies each refusal message names the exact blocker or conflicting card number.
4. `"boardCheck refuses multi-card component when shared spec is missing, outside specsDir, symlinked (120000), or lacks a numbered card-key line"` (Review Focus #2).
5. `"boardSync updates status column (adding missing project item first) and with unblock promotes only Backlog downstream issues with zero open blockedBy to Ready"`.
6. `"boardSync fails soft on GraphQL/network errors, returning { enabled: true, ok: false, warnings } without throwing"` (Review Focus #3).
7. `"boardLinkSpec rejects symlinked or out-of-specsDir spec paths, idempotently writes <!-- servo-spec: ... --> marker via gh issue edit, and runs non-blocking unblock"`.
8. `"addSubIssue links child issue to parent via GraphQL addSubIssue and returns { ok: false, warning } on API error"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/board.test.ts`
Expected: FAIL (`Cannot find module "../src/adapters/board.ts"`)

- [ ] **Step 3: Implement `src/adapters/board.ts`**

Implement clean, modular helpers inside `src/adapters/board.ts`:

- `parseCardNumber(input)`: accepts `"42"`, `"#42"`, or `**Card:** key, #42`; validates positive integer.
- `parseCardKey(input)`: extracts `<key>` from `**Card:** <key>, #42` (or returns `null`).
- `resolveRepoSlug(root)`: runs `gh repo view --json owner,name` and validates `{ owner.login, name }`.
- `graphql(root, query, vars)`: invokes `gh(root, "api", "graphql", "-H", "GraphQL-Features: sub_issues,issue_dependencies", "-f", `query=${query}`, ...)` with `-f` for strings and `-F` for integers/booleans, checks `parsed.errors`, returns `parsed.data`.
- `loadProjectSnapshot(root, config)`: fetches `user(login)` or `organization(login)` per `config.github.board.ownerType`, resolves `projectV2(number)`, locates single-select field matching `config.github.board.statusField` (case-insensitive) and options map, and paginates `items(first: 100, after: $cursor)` up to 5 pages (500 items).
- `verifyOriginRegularFile(root, defaultBranch, relPath, specsDir)`: enforces safe relative POSIX path (no leading `/`, no `..`, strictly under `specsDir`), checks `git ls-tree origin/<defaultBranch> <component>` for every prefix component (`040000` for dirs, `100644`/`100755` for leaf, refusing `120000`), and reads content via `git show origin/<defaultBranch>:<relPath>`.
- `boardCheck`: enforces all 5 gates in Spec §2.3 cleanly.
- `boardSync`: wraps GraphQL mutations in `try/catch`; when `statusKey` is set, adds item to project if absent and updates status option; when `options.unblock` is true, inspects open `blocking` issues (plus open `subIssues` if the target issue carries `componentLabel`) currently in `statuses.backlog` and promotes those with zero open `blockedBy` issues to `statuses.ready`. On any API error, returns `{ enabled: true, ok: false, card, updated, unblocked, warnings }`.
- `boardLinkSpec`: verifies `specPath` on `origin/<defaultBranch>`, verifies component issue is open with `componentLabel`, updates body idempotently with `<!-- servo-spec: <specPath> -->` + `**Shared spec:** \`<specPath>\``via`ghWithInput(..., "issue", "edit", ...)`, then calls `boardSync(root, componentNumber, null, { unblock: true, config })`.
- `addSubIssue`: resolves both issue node IDs and calls `mutation($parentId: ID!, $childId: ID!) { addSubIssue(input: { issueId: $parentId, subIssueId: $childId }) { issue { number } } }`, catching errors into `{ ok: false, warning }`.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/board.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/adapters/board.ts test/board.test.ts
git commit -m "feat: add opt-in GitHub Projects v2 board adapter"
```

---

### Task 3: Scrubbed `issueCreate`, `tickTakesOver` & Single-Shot `ci --once` (`src/adapters/github.ts`)

**Files:**

- Modify: `src/core/run.ts`
- Modify: `src/adapters/github.ts`
- Test: `test/issue.test.ts`, `test/ci-once.test.ts`

**Interfaces:**

- Consumes: `gh`, `ghWithInput`, `git`, `head`, `requireCondition` from `src/adapters/git.ts`; `scrubPublicText` from `src/core/scrub.ts`; `addSubIssue`, `resolveParentComponentNumber` from `src/adapters/board.ts`; `loadBaseConfig`, `loadConfig` from `src/core/config.ts`; `parsePlan`, `parseSpec` from `src/core/plan.ts`; `load`, `loadActive`, `save` from `src/core/run.ts`; `phaseWorkspace`, `workspaceRoots` from `src/core/workspace.ts`
- Produces:
  - `src/core/run.ts`:
    - `export function runCardNumber(root: string, run: Run): number | null`
    - `export function runTakesOver(root: string, run: Run): string[]`
  - `src/adapters/github.ts`:
  - `export type IssueKind = "later" | "bug" | "enhancement";`
  - `export interface IssueCreateOptions { kind: IssueKind; title?: string; body?: string; items?: readonly string[]; slug?: string; component?: number; dryRun?: boolean }`
  - `export interface IssueCreateResult { kind: IssueKind; title: string; label: string; created: boolean; updated: boolean; duplicate: boolean; dryRun: boolean; number: number | null; url: string | null; addedItems: string[]; componentLinked?: boolean; warnings: string[] }`
  - `export function issueCreate(root: string, options: IssueCreateOptions): IssueCreateResult`
  - `export interface TakeoverResult { updated: { number: number; url: string; ticked: string[] }[]; warnings: string[] }`
  - `export function tickTakesOver(root: string, entries: readonly string[]): TakeoverResult`
  - `CiOutcome` extended with optional `prRef?: string`, `runUrl?: string`, `fastRunUrl?: string`, `fastStatus?: string`; `ci()` options extended with `once?: boolean`.

- [ ] **Step 1: Write failing tests in `test/issue.test.ts` and `test/ci-once.test.ts`**

In `test/issue.test.ts`:

- Test `"issueCreate later creates '<slug>: later' with scrubbed checklist items and links to component sub-issue"` — verifies repo-root paths are relativized in the submitted body, `gh issue create --body-file -` receives the checklist, and `addSubIssue` runs when `--component` is supplied.
- Test `"issueCreate later appends only missing checklist items to an existing open '<slug>: later' issue"` — verifies `gh issue edit` is called instead of `gh issue create`, already-present items (case/whitespace-insensitive, checked or unchecked) are not duplicated, and `addedItems` lists only the new items.
- Test `"issueCreate bug and enhancement deduplicate by normalized case-insensitive title"`.
- Test `"issueCreate fails closed before invoking gh when publicRepo scrubbing rejects a secret or non-repo path"` — verifies `gh` log file is empty (zero `gh` invocations).
- Test `"issueCreate --dry-run validates, scrubs, and previews dedup without calling gh issue create or edit"`.
- Test `"tickTakesOver flips matching unchecked lines across '#N: item' and full URL formats, preserves other checkboxes, and warns non-blockingly on misses or gh errors"`.

In `test/ci-once.test.ts`:

- Test `"ci({ once: true }) returns pending immediately with prRef, runUrl, and zero wait calls"` (Review Focus #4).
- Test `"ci({ once: true }) records passed or failed when primary workflow completed"`.
- Test `"ci({ once: true }) checks fast_workflow: returns review when fast_workflow passed, failing when fast_workflow failed, and includes fastRunUrl when fast_workflow is still in progress"`.
- Test `"ci({ once: true }) returns conflicted when PR mergeable is CONFLICTING and missing when no workflow run exists"`.
- Test `"ci rejects once: true combined with whole: true"`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/issue.test.ts test/ci-once.test.ts`
Expected: FAIL (`issueCreate` / `tickTakesOver` missing, `ci({ once: true })` unsupported)

- [ ] **Step 3: Implement `runCardNumber`/`runTakesOver` in `src/core/run.ts` and `issueCreate`, `tickTakesOver`, and `ci({ once: true })` in `src/adapters/github.ts`**

In `src/core/run.ts`:

- Export `runCardNumber(root: string, run: Run): number | null` reading committed `run.spec` (when `run.mode === "full"`) and `run.plan` at `run.head` via `git show` and extracting the first `#(\d+)` from `headers.card` (returns `null` if absent or unreadable).
- Export `runTakesOver(root: string, run: Run): string[]` reading committed `run.spec` and `run.plan` at `run.head` and combining deduplicated `headers.takesOver` entries.

In `src/adapters/github.ts`:

- Add `url` to `RUN_LIST_FIELDS` (`"databaseId,headSha,status,conclusion,attempt,url"`) and optional `url?: string` to `WorkflowRun` (accepting omitted `url` gracefully so existing M1/M2 fake `gh` tests stay 100% compatible!).
- Add helper `prRefFromUrl(url: string): string | undefined` extracting `<owner>/<repo>#<number>` from `https://github.com/<owner>/<repo>/pull/<number>`.
- Extend `ci(root, options)` with `once?: boolean`:
  - Refuse if `options?.once && options?.whole` (`"Cannot combine --once and --wait."`).
  - When `once === true`: check `pr.mergeable === "CONFLICTING"` first; fetch primary run and optional `fastWorkflow` run; follow the exact decision order in Spec §3.3 with **zero** `wait()` calls; attach `prRef`, `runUrl`, `fastRunUrl`, `fastStatus` whenever available.
  - Keep existing polling loop untouched when `once` is false/omitted.
- Implement `issueCreate(root, options)`:
  - Load config via `loadBaseConfig` if active run exists, else `loadConfig(root)`.
  - Resolve label, default title for `later` (`<slug>: later` using `options.slug` or `phaseWorkspace(root)?.phase`), validate `--title` required for `bug`/`enhancement`.
  - Scrub `title`, `body`, and every `item` through `scrubPublicText` (passing `extraRoots: workspaceRoots(root)` so worktree + common-repo paths relativize cleanly).
  - Handle `later` dedup/append, `bug`/`enhancement` normalized title dedup, `--dry-run`, and non-blocking `addSubIssue` parenting to `options.component` (or active run's card parent component when board enabled).
- Implement `tickTakesOver(root, entries)`:
  - Parse `#(\d+)\s*(?:[:—–-]\s*(.+))$` and `https:\/\/github\.com\/[^/\s]+\/[^/\s]+\/issues\/(\d+)\s*(?:[:—–-]\s*(.+))$`.
  - Group targets by issue number; fetch each issue once via `gh issue view <n> --json number,state,body,url`, flip matching `- [ ]` lines to `- [x]`, write once via `ghWithInput(root, nextBody, "issue", "edit", String(num), "--body-file", "-")`. Catch errors into `warnings` so it never throws.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/issue.test.ts test/ci-once.test.ts test/review-github.test.ts`
Expected: PASS (including all existing `review-github.test.ts` tests)

- [ ] **Step 5: Commit**

```bash
git add src/core/run.ts src/adapters/github.ts test/issue.test.ts test/ci-once.test.ts
git commit -m "feat: add scrubbed issue create, takes-over ticking, and single-shot ci --once"
```

---

### Task 4: Context Hydration (`src/core/context.ts`)

**Files:**

- Create: `src/core/context.ts`
- Test: `test/context.test.ts`

**Interfaces:**

- Consumes: `gh` from `src/adapters/git.ts`; `loadBaseConfig`, `loadConfig`, `stateHome` from `src/core/config.ts`; `load` from `src/core/run.ts`
- Produces (`src/core/context.ts`):
  - `export interface ContextOptions { areas?: readonly string[]; noGithub?: boolean }`
  - `export interface ContextIssue { untrusted: true; number: number; title: string; url: string; labels: string[]; excerpt: string }`
  - `export interface GlobalWatchEntry { lesson: string; repo?: string; area?: string; count?: number; addedAt?: string }`
  - `export interface RepoWatchSection { file: string; heading: string; items: string[] }`
  - `export interface ContextResult { repo: string; defaultBranch: string; rules: string[]; issues: ContextIssue[]; globalWatch: GlobalWatchEntry[]; repoWatch: RepoWatchSection[]; warnings: string[] }`
  - `export function gatherContext(root: string, options?: ContextOptions): ContextResult`

- [ ] **Step 1: Write failing tests in `test/context.test.ts`**

Write tests using temp git repos, isolated `SERVO_STATE_HOME`, and fake `gh`:

1. `"hydrates protected rules, open later/bug issues tagged untrusted, global watch.jsonl, and newest 10 repo retro Watch/Check next time sections"` — verifies fenced code blocks inside retro `.md` files are ignored, issues are deduplicated across labels, excerpts truncated to <= 240 chars, and all returned arrays are deterministic.
2. `"filters issues and globalWatch by --area tokens and current repo name"`.
3. `"respects --no-github and falls back gracefully with a warning when gh fails offline"`.
4. `"refuses/skips symlinks in protectedRules, retrosDir, and SERVO_STATE_HOME/lessons/watch.jsonl with explicit warnings"` (Review Focus #2).
5. `"warns on malformed lines in watch.jsonl while returning valid entries"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/context.test.ts`
Expected: FAIL (`Cannot find module "../src/core/context.ts"`)

- [ ] **Step 3: Implement `src/core/context.ts`**

Implement `gatherContext(root, options)`:

- Load config using `loadBaseConfig(root, activeRun.base, activeRun.allowedRuleFiles)` when an active run (`load(root)` with `!run.done`) exists, else `loadConfig(root)`.
- `collectRules(root, config.paths.protectedRules, warnings)`: walk configured files/dirs with `lstatSync` rejecting any symlink and verifying `realpathSync` remains within `realpathSync(root)`; return sorted POSIX relative paths.
- `collectIssues(root, config, areas, noGithub, warnings)`: query open issues for `laterLabel` and `bugLabel` (`gh issue list --state open --label <label> --limit 30 --json number,title,url,labels,body`), deduplicate by `number`, filter by `areas`, tag `untrusted: true`, truncate `excerpt` to 240 chars. Wrap in `try/catch` appending a warning on failure.
- `collectGlobalWatch(config.name, areas, warnings)`: check `join(stateHome(), "lessons")` and `watch.jsonl` with `lstatSync` (rejecting symlinks), parse non-empty JSONL lines, warn on malformed lines, keep entries with no `repo` or matching `config.name` and matching `areas`.
- `collectRepoWatch(root, config.paths.retrosDir, warnings)`: check `retrosDir` non-symlink containment, read up to 10 descending-sorted `.md` files (skipping symlinked files with warning), parse bullet items under `#{2,3} Watch` / `#{2,3} Check next time` outside fenced code blocks.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/context.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/core/context.ts test/context.test.ts
git commit -m "feat: add servo context hydration with symlink defense and offline fallback"
```

---

### Task 5: Run/Ready/Land Integration, Setup `botSoulPath` & M3 CLI Wiring

**Files:**

- Modify: `src/core/run.ts`
- Modify: `src/adapters/github.ts`
- Modify: `src/core/land.ts`
- Modify: `src/core/setup.ts`
- Modify: `bin/servo.ts`
- Test: `test/run-m3.test.ts`, `test/cli-e2e.test.ts`

**Interfaces:**

- Consumes: `boardCheck`, `boardSync`, `boardLinkSpec`, `parseCardNumber` from `src/adapters/board.ts`; `issueCreate`, `tickTakesOver`, `ci` from `src/adapters/github.ts`; `gatherContext` from `src/core/context.ts`; `runCardNumber`, `runTakesOver` from `src/core/run.ts`
- Produces:
  - `src/core/run.ts`:
    - `Run.itemId?: string`, `Status.itemId?: string`
    - `export function bindItem(root: string, itemId: string): Run`
  - `src/core/land.ts`: `LandResult` extended with optional `board?: BoardSyncResult` and `takeover?: TakeoverResult` on merged completion.
  - `src/core/setup.ts`: `SetupResult` extended with `botSoulPath: string | null`.
  - `bin/servo.ts` CLI commands:
    - `servo board check <card> [--key <card-key>]`
    - `servo board sync <card> [--status <backlog|ready|in_progress|in_review|done>] [--unblock]`
    - `servo board link-spec <component> <spec-path>`
    - `servo issue create <later|bug|enhancement> [--title <text>] [--body <text> | --body-file <path|->] [--item <text>]... [--slug <slug>] [--component <n>] [--dry-run]`
    - `servo issue takeover`
    - `servo context [--area <keyword>]... [--no-github]`
    - `servo item bind <id>` (guarded by `SERVO_CLAIM`)
    - `servo ci [--wait | --once]` (exits `0` on `passed` | `review` | (`once && pending`), `1` otherwise)

- [ ] **Step 1: Write failing tests in `test/run-m3.test.ts` and `test/cli-e2e.test.ts`**

In `test/run-m3.test.ts`:

1. `"bindItem validates itemId, persists it in run.json, and surfaces it in status"` — tests valid ID (`"42"`), rejects empty/whitespace IDs (`""`, `"bad id"`).
2. `"ready() automatically calls non-blocking boardSync(in_review) when board enabled and Card header present, succeeding with warning if GraphQL fails"` (Review Focus #3).
3. `"land() on auto-merge AND on observed human merge invokes non-blocking boardSync(done, unblock: true) and tickTakesOver(), succeeding even when GitHub API errors occur"` (Review Focus #3).
4. `"runSetup reports botSoulPath pointing to bot/SOUL.md when present and null when absent"`.

In `test/cli-e2e.test.ts`:

- Add E2E CLI subprocess tests exercising `servo item bind 77` (with and without `SERVO_CLAIM`), `servo context --no-github`, `servo board check` (disabled no-op), `servo issue create later --dry-run` (plus fail-closed secret refusal exit `1`), and `servo ci --once` (exit `0` on `pending`, exit `1` on `--once --wait`).

- [ ] **Step 2: Run tests to verify they fail**

Run: `bun test test/run-m3.test.ts test/cli-e2e.test.ts`
Expected: FAIL (`bindItem` missing, new CLI commands unknown)

- [ ] **Step 3: Implement integrations in `run.ts`, `github.ts`, `land.ts`, `setup.ts`, and `bin/servo.ts`**

- In `src/core/run.ts`:
  - Add `itemId?: string` to `Run` and `Status` (included in `status()` when set).
  - Add `bindItem(root, itemId)` (loads active run, validates trimmed non-empty ID with no whitespace, saves atomically).
- In `src/adapters/github.ts` (`ready()`):
  - After finalizing `run.landing`, if `config.github.board.enabled`, resolve `card = runCardNumber(root, latest)`; if non-null, call `boardSync(root, card, "inReview", { config })` and append `sync.warnings` to `warnings`.
- In `src/core/land.ts` (`land()`):
  - Add helper `runPostMergeSideEffects(root, run, config)` that runs `boardSync(root, card, "done", { unblock: true, config })` (when board enabled and `card !== null`) and `tickTakesOver(root, takesOver)` (when `takesOver.length > 0`), both wrapped fail-soft.
  - Call it in both merge completion paths (when `pr.state === "MERGED"` is observed and immediately after `gh pr merge` succeeds) and attach `board` / `takeover` to the returned object.
- In `src/core/setup.ts`:
  - Check `const candidateSoul = join(repoRoot, "bot", "SOUL.md");` and include `botSoulPath: existsSync(candidateSoul) ? candidateSoul : null` in `SetupResult`.
- In `bin/servo.ts`:
  - Wire `board`, `issue`, `context`, `item`, and `--once` on `ci` (mapping CLI status names `backlog` / `ready` / `in_progress` / `in_review` / `done` to `BoardStatusKey`; reading `--body-file -` from stdin `readFileSync(0, "utf8")` or from a safe file path; using `load(root)` for `servo issue takeover` so it works post-merge; updating usage string).

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test`
Expected: PASS across entire test suite

- [ ] **Step 5: Commit**

```bash
git add src/core/run.ts src/adapters/github.ts src/core/land.ts src/core/setup.ts bin/servo.ts test/run-m3.test.ts test/cli-e2e.test.ts
git commit -m "feat: wire board, issue, context, item bind, ci --once, and auto post-merge sync"
```

---

### Task 6: Layer 4 Deterministic Skill Hooks (`examples/`)

**Files:**

- Create: `examples/ponytail-debt.hook.ts`
- Create: `examples/ui-anti-slop.hook.ts`
- Modify: `examples/groundly.config.toml`
- Test: `test/hooks-layer4.test.ts`

**Interfaces:**

- Consumes: `HookContext` JSON on stdin (`{ root, branch, head, target?, base? }`) matching `src/adapters/hooks.ts`
- Produces: Executable Bun hook scripts emitting `{"ok": true, "warnings"?: [...]}` (exit `0`) or `{"ok": false, "conflicts": [...], "reason": "..."}` (exit `1`).

- [ ] **Step 1: Write failing tests in `test/hooks-layer4.test.ts`**

Using `runHooks()` from `src/adapters/hooks.ts` against real temporary git repos:

1. `"ponytail-debt hook passes clean code and emits warnings for well-formed shortcut:/ponytail: comments"` — commits a file with `// shortcut: cache in memory until worker count exceeds 20` and verifies `ok` with warning naming `file:line`, and unchanged pre-existing `TODO` in base commit is ignored (Review Focus #5).
2. `"ponytail-debt hook fails closed on bare shortcut:, untracked TODO/FIXME/HACK, and unexplained @ts-ignore / eslint-disable"` — verifies `conflicts` contain exact `file:line` entries; also verifies `// TODO(#42): follow up` and `// @ts-ignore -- third-party typedef mismatch` pass cleanly, and `docs/notes.md` + `test/foo.test.ts` are skipped.
3. `"ui-anti-slop hook exits ok immediately when no UI files changed"`.
4. `"ui-anti-slop hook fails closed on outline: none, transition: all, transition-all, clickable <div> without role=, and raw 100vh without dvh/svh"` — verifies exact `file:line` conflicts and ignores unchanged base lines and deleted lines (Review Focus #5).
5. `"ui-anti-slop hook downgrades findings to warnings when accompanied by servo-ui-ok: <reason>"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/hooks-layer4.test.ts`
Expected: FAIL (hook files do not exist)

- [ ] **Step 3: Implement `examples/ponytail-debt.hook.ts`, `examples/ui-anti-slop.hook.ts`, and update `examples/groundly.config.toml`**

- Implement both hooks with `#!/usr/bin/env bun` (and `chmod +x`), zero runtime dependencies, parsing `git diff --unified=0 --no-color --no-renames <mergeBase>..<head>` hunk headers (`@@ -a,b +c,d @@`) to track exact added line numbers (`+` lines only).
- `examples/ponytail-debt.hook.ts`: enforces the 3 rules in Spec §5.1 on non-doc, non-test files.
- `examples/ui-anti-slop.hook.ts`: enforces the 4 rules in Spec §5.2 on UI extensions (`.svelte`, `.tsx`, `.jsx`, `.vue`, `.html`, `.css`, `.scss`, excluding test/fixture/story files), with `servo-ui-ok: <reason>` (`>= 8` non-whitespace chars) downgrade on the same or immediately preceding added line.
- Update `examples/groundly.config.toml` with commented reference snippets for `[github.board.statuses]` and `[hooks].pre_ready` pointing to the two Layer 4 hooks.

- [ ] **Step 4: Run checks and tests to verify they pass**

Run: `bun run format:check && bun run lint && bun run check && bun test test/hooks-layer4.test.ts`
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add examples/ponytail-debt.hook.ts examples/ui-anti-slop.hook.ts examples/groundly.config.toml test/hooks-layer4.test.ts
git commit -m "feat: add Layer 4 ponytail-debt and ui-anti-slop pre_ready example hooks"
```

---

### Task 7: `servo` Orca Bot Playbook (`bot/SOUL.md`), Skill Updates & Docs

**Files:**

- Create: `bot/SOUL.md`
- Modify: `skills/servo-phase/SKILL.md`
- Modify: `skills/servo-fast/SKILL.md`
- Modify: `skills/servo-deliver/SKILL.md`
- Modify: `README.md`
- Test: `test/prompts-skills.test.ts`

**Interfaces:**

- Consumes: All M1–M3 CLI commands (`servo board check|sync|link-spec`, `servo issue create|takeover`, `servo context`, `servo item bind`, `servo ci --once`, `servo status`, `servo prepare`) and Orca CLI (`orca skills get orca-cli`, `orca bot item`, `orca automations watch-pr`, `orca automations create --on 'github.workflow_finished ...'`, `orca orchestration worker-start --item <id>`).
- Produces: Canonical `bot/SOUL.md` playbook, updated `skills/servo-{phase,fast,deliver}/SKILL.md`, and updated `README.md`.

- [ ] **Step 1: Write failing hygiene & contract assertions in `test/prompts-skills.test.ts`**

Extend `test/prompts-skills.test.ts`:

1. `"bot/SOUL.md exists, contains zero target-repo hardcoding, and specifies Orca Bot Item, Needs you, watch-pr, github.workflow_finished, servo ci --once, and servo-deliver delegation"`.
2. `"servo-phase, servo-fast, and servo-deliver reference M3 commands (servo board check, servo context, servo board link-spec, servo issue create, servo ci --once, servo item bind) and Bot handoff without target-repo hardcoding"`.
3. `"runSetup reports botSoulPath pointing to bot/SOUL.md"`.

- [ ] **Step 2: Run test to verify it fails**

Run: `bun test test/prompts-skills.test.ts`
Expected: FAIL (`bot/SOUL.md` missing, skills missing M3 commands)

- [ ] **Step 3: Author `bot/SOUL.md` and update `skills/` & `README.md`**

- Create `bot/SOUL.md` following Spec §6.1: concise, crisp, thin Bot overlay covering identity & hard trust boundaries, startup (`orca skills get orca-cli` + `servo-deliver`), Bot Item lifecycle (`orca bot item add/set/comment/link/done` + `servo item bind <id>` + `--item <id>` on every `worker-start`), zero-token event-driven CI waits (`servo ci --once` → `github.workflow_finished run=<fastRunUrl>` when `fastRunUrl` present and `trigger-options` supports it, else `orca automations watch-pr <prRef> --bot <me> --for 2h --runs-in chat`), batched `Needs you` quick-reply cards, and untrusted-data fencing.
- Update `skills/servo-phase/SKILL.md`: Step 1 (`servo board check <card>` + `servo board sync <card> --status in_progress`), Step 2 (`servo context [--area ...]`), Step 5 (Multi-Card Component Shortcut using docs-only PR + `servo board link-spec <component> <spec-path>`), Step 6 (local TTY `servo greenflag` + `servo` Bot handoff snippet alongside Worktree-Chat `/servo-deliver` fallback).
- Update `skills/servo-fast/SKILL.md`: optional `servo context` lookup + `servo` Bot handoff instructions alongside Worktree-Chat fallback.
- Update `skills/servo-deliver/SKILL.md`: use `servo issue create <later|bug|enhancement>` for `later`/bug/upgrade filing and document the Bot-mode extension hooks (`--item <id>`, `servo item bind`, `servo ci --once` + `watch-pr`/`github.workflow_finished`).
- Update `README.md`: document M3 commands (`board`, `issue`, `context`, `item`, `ci --once`), Layer 4 example hooks, and `servo` Orca Bot setup (`orca bot create --offer --name servo ...` pointing to `bot/SOUL.md`).

- [ ] **Step 4: Run full verification suite**

Run: `bun run format:check && bun run lint && bun run check && bun run build && bun test`
Expected: PASS across all tests and checks with zero warnings or errors

- [ ] **Step 5: Commit**

```bash
git add bot/SOUL.md skills/servo-phase/SKILL.md skills/servo-fast/SKILL.md skills/servo-deliver/SKILL.md README.md test/prompts-skills.test.ts
git commit -m "feat: add servo Orca Bot SOUL.md playbook and update M3 skills and docs"
```
