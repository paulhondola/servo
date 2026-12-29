import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { ready } from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { CORE_REVIEWERS } from "../src/core/config.ts";
import { land } from "../src/core/land.ts";
import { bindItem, load, save, status, type Review, type Run } from "../src/core/run.ts";
import { runSetup } from "../src/core/setup.ts";

interface FakePrState {
  number: number;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  isCrossRepository: boolean;
  baseRefName: string;
  headRefOid: string;
  mergeable: string;
}

interface FakeIssueState {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
  body: string;
  labels: string[];
  blockedBy?: { number: number; state: "OPEN" | "CLOSED"; url: string }[];
  blocking?: { id: string; number: number; state: "OPEN" | "CLOSED" }[];
}

interface FakeProjectItemState {
  id: string;
  issueNumber: number;
  status: string | null;
  repoOwner?: string;
  repoName?: string;
  contentLabels?: string[];
}

interface FakeGhState {
  pr: FakePrState | null;
  repoOwner?: string;
  repoName?: string;
  projectId?: string;
  projectNumber?: number;
  statusFieldId?: string;
  statusFieldName?: string;
  statusOptions?: { id: string; name: string }[];
  issues?: Record<string, FakeIssueState>;
  items?: FakeProjectItemState[];
  graphqlError?: string;
  failIssueEdit?: boolean;
}

interface FakeGhLogEntry {
  args: string[];
  stdin: string;
}

let tempRoots: string[] = [];
let savedPath: string | undefined;
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeRel(root: string, relPath: string, content: string): void {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
}

function commitFile(root: string, relPath: string, content: string, message: string): string {
  writeRel(root, relPath, content);
  git(root, "add", relPath);
  git(root, "commit", "-m", message);
  return head(root);
}

function installFakeGh(state: FakeGhState): {
  fakeBin: string;
  writeState: (next: FakeGhState) => void;
  readLog: () => FakeGhLogEntry[];
} {
  const fakeBin = makeTempDir("servo-m3-gh-");
  const statePath = join(fakeBin, "gh-state.json");
  const logPath = join(fakeBin, "gh-log.jsonl");
  writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  writeFileSync(logPath, "", "utf8");

  const script = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const stdin = args.includes("--body-file") && args[args.indexOf("--body-file") + 1] === "-"
  ? readFileSync(0, "utf8")
  : "";
const statePath = ${JSON.stringify(statePath)};
const logPath = ${JSON.stringify(logPath)};
appendFileSync(logPath, JSON.stringify({ args, stdin }) + "\\n");

const state = JSON.parse(readFileSync(statePath, "utf8"));
const owner = state.repoOwner ?? "paulhondola";
const name = state.repoName ?? "demo";

function saveState() {
  writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
}

if (args[0] === "--version") {
  process.stdout.write("gh version 2.99.0 (fake)\\n");
  process.exit(0);
}

if (args[0] === "repo" && args[1] === "view") {
  process.stdout.write(JSON.stringify({ owner: { login: owner }, name }) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "list") {
  process.stdout.write(JSON.stringify(state.pr ? [state.pr] : []) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "view") {
  if (!state.pr) {
    process.stderr.write("no pull request found\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify(state.pr) + "\\n");
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "ready") {
  if (state.pr) {
    state.pr.isDraft = false;
    saveState();
  }
  process.exit(0);
}

if (args[0] === "pr" && args[1] === "merge") {
  if (state.pr) {
    state.pr.state = "MERGED";
    saveState();
  }
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "view") {
  const num = args[2];
  const issue = state.issues?.[num];
  if (!issue) {
    process.stderr.write("issue not found\\n");
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({
    number: issue.number,
    state: issue.state,
    body: issue.body,
    url: issue.url,
  }) + "\\n");
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "edit") {
  if (state.failIssueEdit) {
    process.stderr.write("simulated issue edit error\\n");
    process.exit(1);
  }
  const num = args[2];
  const issue = state.issues?.[num];
  if (!issue) {
    process.stderr.write("issue not found\\n");
    process.exit(1);
  }
  issue.body = stdin;
  saveState();
  process.exit(0);
}

if (args[0] === "api" && args[1] === "graphql") {
  if (state.graphqlError) {
    process.stdout.write(JSON.stringify({ errors: [{ message: state.graphqlError }] }) + "\\n");
    process.exit(0);
  }

  let query = "";
  const vars = {};
  for (let i = 2; i < args.length; i += 1) {
    if (args[i] === "-f" && args[i + 1]) {
      const idx = args[i + 1].indexOf("=");
      const key = args[i + 1].slice(0, idx);
      const val = args[i + 1].slice(idx + 1);
      if (key === "query") query = val;
      else vars[key] = val;
      i += 1;
    } else if (args[i] === "-F" && args[i + 1]) {
      const idx = args[i + 1].indexOf("=");
      const key = args[i + 1].slice(0, idx);
      const val = args[i + 1].slice(idx + 1);
      if (/^\\d+$/.test(val)) vars[key] = Number(val);
      else if (val === "true") vars[key] = true;
      else if (val === "false") vars[key] = false;
      else vars[key] = val;
      i += 1;
    }
  }

  if (query.includes("projectV2(")) {
    const fieldOptions = state.statusOptions ?? [
      { id: "opt-backlog", name: "Backlog" },
      { id: "opt-ready", name: "Ready" },
      { id: "opt-in-progress", name: "In progress" },
      { id: "opt-in-review", name: "In review" },
      { id: "opt-done", name: "Done" },
    ];
    const items = (state.items ?? []).map((item) => ({
      id: item.id,
      fieldValues: {
        nodes: item.status
          ? [{ name: item.status, field: { name: state.statusFieldName ?? "Status" } }]
          : [],
      },
      content: {
        number: item.issueNumber,
        state: state.issues?.[String(item.issueNumber)]?.state ?? "OPEN",
        repository: { owner: { login: item.repoOwner ?? owner }, name: item.repoName ?? name },
        labels: { nodes: (item.contentLabels ?? []).map((l) => ({ name: l })) },
      },
    }));
    const project = {
      id: state.projectId ?? "PVT_1",
      fields: {
        nodes: [
          {
            id: state.statusFieldId ?? "FIELD_STATUS",
            name: state.statusFieldName ?? "Status",
            options: fieldOptions,
          },
        ],
      },
      items: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: items },
    };
    process.stdout.write(JSON.stringify({ data: { user: { projectV2: project } } }) + "\\n");
    process.exit(0);
  }

  if (query.includes("updateProjectV2ItemFieldValue")) {
    const item = (state.items ?? []).find((entry) => entry.id === vars.itemId);
    const opt = (state.statusOptions ?? []).find((entry) => entry.id === vars.optionId);
    if (item && opt) {
      item.status = opt.name;
      saveState();
    }
    process.stdout.write(JSON.stringify({
      data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: vars.itemId } } },
    }) + "\\n");
    process.exit(0);
  }

  if (query.includes("addProjectV2ItemById")) {
    const issueEntry = Object.values(state.issues ?? {}).find((i) => i.id === vars.contentId);
    const newId = "PVTI_NEW_" + (issueEntry?.number ?? "X");
    state.items = state.items ?? [];
    state.items.push({
      id: newId,
      issueNumber: issueEntry?.number ?? 0,
      status: null,
      contentLabels: issueEntry?.labels ?? [],
    });
    saveState();
    process.stdout.write(JSON.stringify({
      data: { addProjectV2ItemById: { item: { id: newId } } },
    }) + "\\n");
    process.exit(0);
  }

  if (query.includes("issue(number:")) {
    const num = String(vars.number);
    const issue = state.issues?.[num];
    if (!issue) {
      process.stdout.write(JSON.stringify({ data: { repository: { issue: null } } }) + "\\n");
      process.exit(0);
    }
    process.stdout.write(JSON.stringify({
      data: {
        repository: {
          issue: {
            id: issue.id,
            number: issue.number,
            title: issue.title,
            state: issue.state,
            url: issue.url,
            body: issue.body,
            labels: { nodes: (issue.labels ?? []).map((l) => ({ name: l })) },
            comments: { nodes: [] },
            parent: null,
            subIssues: { totalCount: 0, nodes: [] },
            blockedBy: { nodes: issue.blockedBy ?? [] },
            blocking: { nodes: issue.blocking ?? [] },
          },
        },
      },
    }) + "\\n");
    process.exit(0);
  }

  process.stdout.write(JSON.stringify({ errors: [{ message: "unhandled graphql query" }] }) + "\\n");
  process.exit(0);
}

process.stderr.write("unexpected fake gh args: " + args.join(" ") + "\\n");
process.exit(1);
`;

  writeFileSync(join(fakeBin, "gh"), script, "utf8");
  chmodSync(join(fakeBin, "gh"), 0o755);
  process.env.PATH = `${fakeBin}${delimiter}${savedPath ?? ""}`;

  return {
    fakeBin,
    writeState: (next) => writeFileSync(statePath, JSON.stringify(next, null, 2), "utf8"),
    readLog: () => {
      const content = readFileSync(logPath, "utf8").trim();
      if (!content) return [];
      return content.split("\n").map((line) => JSON.parse(line) as FakeGhLogEntry);
    },
  };
}

function makeBoardConfig(): string {
  return [
    'name = "demo"',
    'default_branch = "main"',
    "",
    "[github.board]",
    "enabled = true",
    "project_number = 6",
    'owner = "paulhondola"',
    'owner_type = "user"',
    'status_field = "Status"',
    "",
  ].join("\n");
}

function makeSpec(options?: { card?: string; takesOver?: string[] }): string {
  const lines = ["# Demo Spec", ""];
  if (options?.card) {
    lines.push(`**Card:** ${options.card}`);
  }
  if (options?.takesOver && options.takesOver.length > 0) {
    lines.push(`**Takes over:** ${options.takesOver.join("; ")}`);
  }
  lines.push("", "## Must", "", "- Ship M3 integration.", "");
  return lines.join("\n");
}

function makePlan(done = false): string {
  const mark = done ? "x" : " ";
  return ["# Demo Plan", "", "### Task 1: Wire integration", "", `- [${mark}] Done`, ""].join("\n");
}

function makeReview(revision: string, mergeBase: string): Review {
  return {
    head: revision,
    mergeBase,
    coverage: CORE_REVIEWERS.map((role) => ({
      role,
      head: revision,
      status: "pass",
      evidence: `Reviewed ${role} at ${revision}`,
    })),
    findings: [],
  };
}

function setupActiveRun(options?: {
  card?: string;
  takesOver?: string[];
  landing?: Run["landing"];
  autoMerge?: boolean;
}): { root: string; origin: string; revision: string; base: string } {
  const origin = makeTempDir("servo-m3-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-m3-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);

  commitFile(root, ".servo/config.toml", makeBoardConfig(), "add board config");
  git(root, "push", "-u", "origin", "main");
  const base = head(root);

  git(root, "checkout", "-b", "feat/m3-card");
  const specPath = "docs/specs/m3-card.md";
  const planPath = "docs/plans/m3-card.md";
  writeRel(root, specPath, makeSpec({ card: options?.card, takesOver: options?.takesOver }));
  writeRel(root, planPath, makePlan(true));
  git(root, "add", specPath, planPath);
  git(root, "commit", "-m", "add spec and plan");
  const revision = head(root);
  git(root, "push", "-u", "origin", "feat/m3-card");

  const specBlob = git(root, "rev-parse", `HEAD:${specPath}`).trim();
  const planBlob = git(root, "rev-parse", `HEAD:${planPath}`).trim();
  const autoMerge = options?.autoMerge ?? true;

  if (autoMerge) {
    recordApproval({
      root,
      artifactPath: specPath,
      mode: "full",
      autoMerge: true,
      source: "tty",
      isTty: true,
      expectedBlob: specBlob,
      expectedBranch: "feat/m3-card",
      expectedHead: revision,
    });
  }

  save(root, {
    mode: "full",
    spec: specPath,
    specBlob,
    plan: planPath,
    planBlob,
    allowedRuleFiles: [],
    reviewPlan: false,
    planReviewed: true,
    autoMerge,
    branch: "feat/m3-card",
    base,
    start: revision,
    head: revision,
    rounds: {
      plan: { heads: [], limit: 3 },
      ci: { heads: [], limit: 3 },
      review: { heads: [], limit: 2 },
    },
    notes: [],
    ci: { head: revision, result: "passed", runId: 100, attempt: 1 },
    review: makeReview(revision, base),
    done: false,
    pr: { url: "https://github.com/paulhondola/demo/pull/55", number: 55 },
    ...(options?.landing ? { landing: options.landing } : {}),
  });

  return { root, origin, revision, base };
}

function makeBoardState(pr: FakePrState, overrides?: Partial<FakeGhState>): FakeGhState {
  return {
    pr,
    repoOwner: "paulhondola",
    repoName: "demo",
    projectId: "PVT_1",
    projectNumber: 6,
    statusFieldId: "FIELD_STATUS",
    statusFieldName: "Status",
    statusOptions: [
      { id: "opt-backlog", name: "Backlog" },
      { id: "opt-ready", name: "Ready" },
      { id: "opt-in-progress", name: "In progress" },
      { id: "opt-in-review", name: "In review" },
      { id: "opt-done", name: "Done" },
    ],
    issues: {
      "42": {
        id: "ISSUE_42",
        number: 42,
        title: "Card 42",
        state: "OPEN",
        url: "https://github.com/paulhondola/demo/issues/42",
        body: "Card body",
        labels: [],
        blocking: [{ id: "ISSUE_43", number: 43, state: "OPEN" }],
      },
      "43": {
        id: "ISSUE_43",
        number: 43,
        title: "Downstream 43",
        state: "OPEN",
        url: "https://github.com/paulhondola/demo/issues/43",
        body: "Downstream",
        labels: [],
        blockedBy: [],
      },
      "90": {
        id: "ISSUE_90",
        number: 90,
        title: "later items",
        state: "OPEN",
        url: "https://github.com/paulhondola/demo/issues/90",
        body: "- [ ] Add retry indicator\n- [ ] Keep unrelated item\n",
        labels: ["later"],
      },
    },
    items: [
      { id: "PVTI_42", issueNumber: 42, status: "In progress", contentLabels: [] },
      { id: "PVTI_43", issueNumber: 43, status: "Backlog", contentLabels: [] },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-m3-state-");
});

afterEach(() => {
  if (savedPath === undefined) delete process.env.PATH;
  else process.env.PATH = savedPath;
  if (savedStateHome === undefined) delete process.env.SERVO_STATE_HOME;
  else process.env.SERVO_STATE_HOME = savedStateHome;
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("M3 run/ready/land/setup integrations", () => {
  test("bindItem validates itemId, persists it in run.json, and surfaces it in status", () => {
    const { root } = setupActiveRun();

    expect(() => bindItem(root, "")).toThrow(/item/i);
    expect(() => bindItem(root, "   ")).toThrow(/item/i);
    expect(() => bindItem(root, "bad id")).toThrow(/whitespace|item/i);

    const updated = bindItem(root, "  42  ");
    expect(updated.itemId).toBe("42");
    expect(load(root)?.itemId).toBe("42");

    const current = status(root);
    expect(current?.itemId).toBe("42");
  });

  test("ready() automatically calls non-blocking boardSync(in_review) when board enabled and Card header present, succeeding with warning if GraphQL fails", async () => {
    const { root, revision } = setupActiveRun({ card: "m3-card, #42" });
    const fakeGh = installFakeGh(
      makeBoardState({
        number: 55,
        url: "https://github.com/paulhondola/demo/pull/55",
        state: "OPEN",
        isDraft: true,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: revision,
        mergeable: "MERGEABLE",
      }),
    );

    const okResult = await ready(root);
    expect(okResult.pr.isDraft).toBe(false);
    expect(okResult.warnings).toEqual([]);
    const mutations = fakeGh
      .readLog()
      .filter((entry) => entry.args.some((arg) => arg.includes("updateProjectV2ItemFieldValue")));
    expect(mutations.length).toBe(1);
    expect(mutations[0]?.args.join(" ")).toContain("opt-in-review");

    // Reset landing and simulate GraphQL error: ready() must still succeed with a warning.
    const current = load(root)!;
    save(root, { ...current, landing: undefined });
    fakeGh.writeState(
      makeBoardState(
        {
          number: 55,
          url: "https://github.com/paulhondola/demo/pull/55",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          baseRefName: "main",
          headRefOid: revision,
          mergeable: "MERGEABLE",
        },
        { graphqlError: "GitHub GraphQL 502 Bad Gateway" },
      ),
    );

    const warnResult = await ready(root);
    expect(warnResult.landing.reviewed).toBe(revision);
    expect(warnResult.warnings.some((w) => w.includes("502 Bad Gateway"))).toBe(true);
  });

  test("land() on auto-merge AND on observed human merge invokes non-blocking boardSync(done, unblock: true) and tickTakesOver(), succeeding even when GitHub API errors occur", () => {
    // 1. Auto-merge happy path: boardSync(done, unblock) + tickTakesOver.
    const auto = setupActiveRun({
      card: "m3-card, #42",
      takesOver: ["#90: Add retry indicator"],
      autoMerge: true,
    });
    save(auto.root, {
      ...load(auto.root)!,
      landing: { reviewed: auto.revision, laps: 0, fixed: [] },
    });
    const autoGh = installFakeGh(
      makeBoardState({
        number: 55,
        url: "https://github.com/paulhondola/demo/pull/55",
        state: "OPEN",
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: auto.revision,
        mergeable: "MERGEABLE",
      }),
    );

    const autoLand = land(auto.root);
    expect(autoLand.next.step).toBe("done");
    expect(autoLand.board?.ok).toBe(true);
    expect(autoLand.board?.targetStatus).toBe("Done");
    expect(autoLand.board?.updated).toEqual([{ number: 42, status: "Done" }]);
    expect(autoLand.board?.unblocked).toEqual([{ number: 43, status: "Ready" }]);
    expect(autoLand.takeover?.updated).toEqual([
      {
        number: 90,
        url: "https://github.com/paulhondola/demo/issues/90",
        ticked: ["Add retry indicator"],
      },
    ]);
    const editLog = autoGh.readLog().find((e) => e.args[0] === "issue" && e.args[1] === "edit");
    expect(editLog?.stdin).toContain("- [x] Add retry indicator");
    expect(editLog?.stdin).toContain("- [ ] Keep unrelated item");

    // 2. Auto-merge with GraphQL and issue edit failures: merge still completes cleanly.
    const autoFail = setupActiveRun({
      card: "m3-card, #42",
      takesOver: ["#90: Add retry indicator"],
      autoMerge: true,
    });
    save(autoFail.root, {
      ...load(autoFail.root)!,
      landing: { reviewed: autoFail.revision, laps: 0, fixed: [] },
    });
    installFakeGh(
      makeBoardState(
        {
          number: 55,
          url: "https://github.com/paulhondola/demo/pull/55",
          state: "OPEN",
          isDraft: false,
          isCrossRepository: false,
          baseRefName: "main",
          headRefOid: autoFail.revision,
          mergeable: "MERGEABLE",
        },
        { graphqlError: "rate limited", failIssueEdit: true },
      ),
    );

    const autoFailLand = land(autoFail.root);
    expect(autoFailLand.next.step).toBe("done");
    expect(load(autoFail.root)?.done).toBe(true);
    expect(autoFailLand.board?.ok).toBe(false);
    expect(autoFailLand.board?.warnings.some((w) => w.includes("rate limited"))).toBe(true);
    expect(autoFailLand.takeover?.warnings.length).toBeGreaterThan(0);

    // 3. Observed human merge (pr.state === "MERGED"): also runs boardSync + tickTakesOver fail-soft.
    const human = setupActiveRun({
      card: "m3-card, #42",
      takesOver: ["#90: Add retry indicator"],
      autoMerge: false,
    });
    save(human.root, {
      ...load(human.root)!,
      landing: {
        reviewed: human.revision,
        laps: 0,
        fixed: [],
        hold: "approval did not grant auto-merge",
      },
    });
    installFakeGh(
      makeBoardState({
        number: 55,
        url: "https://github.com/paulhondola/demo/pull/55",
        state: "MERGED",
        isDraft: false,
        isCrossRepository: false,
        baseRefName: "main",
        headRefOid: human.revision,
        mergeable: "UNKNOWN",
      }),
    );

    const humanLand = land(human.root);
    expect(humanLand.next.step).toBe("done");
    expect(load(human.root)?.done).toBe(true);
    expect(humanLand.board?.ok).toBe(true);
    expect(humanLand.board?.updated).toEqual([{ number: 42, status: "Done" }]);
    expect(humanLand.board?.unblocked).toEqual([{ number: 43, status: "Ready" }]);
    expect(humanLand.takeover?.updated[0]?.ticked).toEqual(["Add retry indicator"]);
  });

  test("runSetup reports botSoulPath pointing to bot/SOUL.md when present and null when absent", () => {
    installFakeGh({ pr: null });
    const repoWithSoul = makeTempDir("servo-m3-setup-soul-");
    writeRel(repoWithSoul, "bin/servo.ts", "#!/usr/bin/env bun\n");
    writeRel(repoWithSoul, "bot/SOUL.md", "# Servo Bot\n");
    const withSoul = runSetup({
      repoRoot: repoWithSoul,
      binDir: makeTempDir("servo-m3-bin-1-"),
      skillDirs: [makeTempDir("servo-m3-skills-1-")],
    });
    expect(withSoul.botSoulPath).toBe(join(repoWithSoul, "bot", "SOUL.md"));
    expect(existsSync(withSoul.botSoulPath!)).toBe(true);
    expect(withSoul.tools.gh).toBe("gh version 2.99.0 (fake)");

    const repoWithoutSoul = makeTempDir("servo-m3-setup-nosoul-");
    writeRel(repoWithoutSoul, "bin/servo.ts", "#!/usr/bin/env bun\n");
    const withoutSoul = runSetup({
      repoRoot: repoWithoutSoul,
      binDir: makeTempDir("servo-m3-bin-2-"),
      skillDirs: [makeTempDir("servo-m3-skills-2-")],
    });
    expect(withoutSoul.botSoulPath).toBeNull();
    expect(withoutSoul.tools.gh).toBe("gh version 2.99.0 (fake)");
  });
});
