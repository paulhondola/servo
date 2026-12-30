import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import {
  addSubIssue,
  boardCheck,
  boardLinkSpec,
  boardSync,
  parseCardKey,
  parseCardNumber,
  resolveParentComponentNumber,
  resolveRepoSlug,
  sameCard,
} from "../src/adapters/board.ts";
import { git, head } from "../src/adapters/git.ts";

const tempRoots: string[] = [];
let savedPath: string | undefined;
let savedStateHome: string | undefined;
let savedFakeGhLog: string | undefined;
let savedFakeGhState: string | undefined;

interface FakeGhLogEntry {
  args: string[];
  stdin: string;
}

interface FakeIssue {
  id: string;
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  url: string;
  body: string;
  labels: string[];
  parent?: {
    id: string;
    number: number;
    title: string;
    state: "OPEN" | "CLOSED";
    body: string;
    labels: string[];
    comments?: string[];
    subIssues: { id: string; number: number; state: "OPEN" | "CLOSED" }[];
  } | null;
  comments?: string[];
  subIssues?: { id: string; number: number; state: "OPEN" | "CLOSED" }[];
  blockedBy?: { number: number; state: "OPEN" | "CLOSED"; url: string }[];
  blocking?: { id: string; number: number; state: "OPEN" | "CLOSED" }[];
}

interface FakeProjectItem {
  id: string;
  issueNumber: number;
  status: string | null;
  repoOwner?: string;
  repoName?: string;
  contentLabels?: string[];
}

interface FakeGhState {
  repoOwner?: string;
  repoName?: string;
  ownerType?: "user" | "org";
  projectId?: string;
  projectNumber?: number;
  statusFieldId?: string;
  statusFieldName?: string;
  statusOptions?: { id: string; name: string }[];
  issues?: Record<string, FakeIssue>;
  items?: FakeProjectItem[];
  graphqlError?: string;
  graphqlErrorOnMutation?: string;
  failIssueEdit?: boolean;
  pageSize?: number;
}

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

function createRepoWithOrigin(configToml?: string): { root: string; origin: string } {
  const origin = makeTempDir("servo-board-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-board-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Board Demo\n", "initial commit");
  if (configToml !== undefined) {
    commitFile(root, ".servo/config.toml", configToml, "add servo config");
  }
  git(root, "push", "-u", "origin", "main");
  return { root, origin };
}

function enabledBoardConfig(extra = ""): string {
  return [
    "[github.board]",
    "enabled = true",
    "project_number = 6",
    'owner = "octocat"',
    'owner_type = "user"',
    'component_label = "component"',
    'exclusive_labels = ["page"]',
    'status_field = "Status"',
    extra,
    "",
  ].join("\n");
}

const FAKE_GH_SCRIPT = `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";

const args = process.argv.slice(2);
const stdin = await Bun.stdin.text();
const logPath = process.env.FAKE_GH_LOG;
const statePath = process.env.FAKE_GH_STATE;

if (logPath) {
  appendFileSync(logPath, JSON.stringify({ args, stdin }) + "\\n", "utf8");
}

const state = statePath ? JSON.parse(readFileSync(statePath, "utf8")) : {};
const DEFAULT_STATUS_OPTIONS = [
  { id: "opt_backlog", name: "Backlog" },
  { id: "opt_ready", name: "Ready" },
  { id: "opt_in_progress", name: "In progress" },
  { id: "opt_in_review", name: "In review" },
  { id: "opt_done", name: "Done" },
];

function saveState() {
  if (statePath) {
    writeFileSync(statePath, JSON.stringify(state, null, 2), "utf8");
  }
}

function parseGraphqlArgs(argv) {
  const vars = {};
  let query = "";
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === "-f" || token === "-F") {
      const pair = argv[++i] ?? "";
      const eq = pair.indexOf("=");
      if (eq === -1) continue;
      const key = pair.slice(0, eq);
      const rawVal = pair.slice(eq + 1);
      if (key === "query") {
        query = rawVal;
      } else if (token === "-F") {
        if (rawVal === "true") vars[key] = true;
        else if (rawVal === "false") vars[key] = false;
        else if (/^-?\\d+$/.test(rawVal)) vars[key] = Number(rawVal);
        else vars[key] = rawVal;
      } else {
        vars[key] = rawVal;
      }
    }
  }
  return { query, vars };
}

function issueToNode(issue) {
  if (!issue) return null;
  const parent = issue.parent
    ? {
        id: issue.parent.id,
        number: issue.parent.number,
        title: issue.parent.title,
        state: issue.parent.state,
        body: issue.parent.body,
        labels: { nodes: (issue.parent.labels ?? []).map((name) => ({ name })) },
        comments: { nodes: (issue.parent.comments ?? []).map((body) => ({ body })) },
        subIssues: {
          totalCount: (issue.parent.subIssues ?? []).length,
          nodes: (issue.parent.subIssues ?? []).map((s) => ({
            id: s.id,
            number: s.number,
            state: s.state,
          })),
        },
      }
    : null;
  return {
    id: issue.id,
    number: issue.number,
    title: issue.title,
    state: issue.state,
    url: issue.url,
    body: issue.body,
    labels: { nodes: (issue.labels ?? []).map((name) => ({ name })) },
    comments: { nodes: (issue.comments ?? []).map((body) => ({ body })) },
    parent,
    subIssues: {
      totalCount: (issue.subIssues ?? []).length,
      nodes: (issue.subIssues ?? []).map((s) => ({
        id: s.id,
        number: s.number,
        state: s.state,
      })),
    },
    blockedBy: {
      nodes: (issue.blockedBy ?? []).map((b) => ({
        number: b.number,
        state: b.state,
        url: b.url,
      })),
    },
    blocking: {
      nodes: (issue.blocking ?? []).map((b) => ({
        id: b.id,
        number: b.number,
        state: b.state,
      })),
    },
  };
}

if (args[0] === "repo" && args[1] === "view") {
  console.log(
    JSON.stringify({
      owner: { login: state.repoOwner ?? "octocat" },
      name: state.repoName ?? "demo",
    }),
  );
  process.exit(0);
}

if (args[0] === "issue" && args[1] === "edit") {
  if (state.failIssueEdit) {
    console.error("simulated issue edit error");
    process.exit(1);
  }
  const num = args[2];
  const issue = state.issues?.[num];
  if (!issue) {
    console.error("issue not found: " + num);
    process.exit(1);
  }
  if (args.includes("--body-file") && args.includes("-")) {
    issue.body = stdin;
  }
  saveState();
  console.log(issue.url);
  process.exit(0);
}

if (args[0] === "api" && args[1] === "graphql") {
  const { query, vars } = parseGraphqlArgs(args);

  if (state.graphqlError) {
    console.log(JSON.stringify({ errors: [{ message: state.graphqlError }] }));
    process.exit(0);
  }

  if (state.graphqlErrorOnMutation && query.includes("mutation")) {
    console.log(JSON.stringify({ errors: [{ message: state.graphqlErrorOnMutation }] }));
    process.exit(0);
  }

  if (query.includes("addProjectV2ItemById")) {
    const contentId = vars.contentId;
    const foundIssue = Object.values(state.issues ?? {}).find((i) => i.id === contentId);
    if (!foundIssue) {
      console.log(JSON.stringify({ errors: [{ message: "content not found" }] }));
      process.exit(0);
    }
    const existing = (state.items ?? []).find((it) => it.issueNumber === foundIssue.number);
    const item = existing ?? {
      id: "PVTI_" + foundIssue.number,
      issueNumber: foundIssue.number,
      status: null,
    };
    if (!existing) {
      state.items = state.items ?? [];
      state.items.push(item);
      saveState();
    }
    console.log(JSON.stringify({ data: { addProjectV2ItemById: { item: { id: item.id } } } }));
    process.exit(0);
  }

  if (query.includes("updateProjectV2ItemFieldValue")) {
    const item = (state.items ?? []).find((it) => it.id === vars.itemId);
    const opt = (state.statusOptions ?? DEFAULT_STATUS_OPTIONS).find((o) => o.id === vars.optionId);
    if (!item || !opt) {
      console.log(JSON.stringify({ errors: [{ message: "item or option not found" }] }));
      process.exit(0);
    }
    item.status = opt.name;
    saveState();
    console.log(
      JSON.stringify({
        data: { updateProjectV2ItemFieldValue: { projectV2Item: { id: item.id } } },
      }),
    );
    process.exit(0);
  }

  if (query.includes("addSubIssue")) {
    const parent = Object.values(state.issues ?? {}).find((i) => i.id === vars.parentId);
    const child = Object.values(state.issues ?? {}).find((i) => i.id === vars.childId);
    if (!parent || !child) {
      console.log(JSON.stringify({ errors: [{ message: "parent or child not found" }] }));
      process.exit(0);
    }
    parent.subIssues = parent.subIssues ?? [];
    if (!parent.subIssues.some((s) => s.number === child.number)) {
      parent.subIssues.push({ id: child.id, number: child.number, state: child.state });
    }
    saveState();
    console.log(
      JSON.stringify({
        data: { addSubIssue: { issue: { number: parent.number } } },
      }),
    );
    process.exit(0);
  }

  if (query.includes("projectV2")) {
    const ownerField = query.includes("organization(") ? "organization" : "user";
    const allItems = state.items ?? [];
    const pageSize = state.pageSize ?? 100;
    const offset = vars.cursor ? Number(vars.cursor) : 0;
    const slice = allItems.slice(offset, offset + pageSize);
    const nextOffset = offset + slice.length;
    const hasNextPage = nextOffset < allItems.length;
    const fieldName = state.statusFieldName ?? "Status";
    const project = {
      id: state.projectId ?? "PVT_6",
      fields: {
        nodes: [
          {
            id: state.statusFieldId ?? "PVTF_status",
            name: fieldName,
            options: state.statusOptions ?? DEFAULT_STATUS_OPTIONS,
          },
        ],
      },
      items: {
        pageInfo: {
          hasNextPage,
          endCursor: hasNextPage ? String(nextOffset) : null,
        },
        nodes: slice.map((it) => {
          const iss = state.issues?.[String(it.issueNumber)];
          const hasForeignRepo = it.repoOwner !== undefined || it.repoName !== undefined;
          const labels = it.contentLabels ?? iss?.labels ?? [];
          return {
            id: it.id,
            fieldValues: {
              nodes: it.status
                ? [{ name: it.status, field: { name: fieldName } }]
                : [],
            },
            content:
              iss || hasForeignRepo
                ? {
                    number: it.issueNumber,
                    state: iss?.state ?? "OPEN",
                    repository: {
                      owner: { login: it.repoOwner ?? state.repoOwner ?? "octocat" },
                      name: it.repoName ?? state.repoName ?? "demo",
                    },
                    labels: { nodes: labels.map((name) => ({ name })) },
                  }
                : null,
          };
        }),
      },
    };
    console.log(JSON.stringify({ data: { [ownerField]: { projectV2: project } } }));
    process.exit(0);
  }

  if (query.includes("issue(number:")) {
    const issue = state.issues?.[String(vars.number)] ?? null;
    console.log(JSON.stringify({ data: { repository: { issue: issueToNode(issue) } } }));
    process.exit(0);
  }

  console.error("unhandled graphql query: " + query);
  process.exit(1);
}

console.error("unhandled fake gh args: " + args.join(" "));
process.exit(1);
`;

function installFakeGh(initialState: FakeGhState): {
  logPath: string;
  statePath: string;
  readLog: () => FakeGhLogEntry[];
  readState: () => FakeGhState;
} {
  const binDir = makeTempDir("servo-fake-gh-bin-");
  const ghPath = join(binDir, "gh");
  writeFileSync(ghPath, FAKE_GH_SCRIPT, "utf8");
  chmodSync(ghPath, 0o755);

  const metaDir = makeTempDir("servo-fake-gh-meta-");
  const logPath = join(metaDir, "gh.jsonl");
  const statePath = join(metaDir, "state.json");
  writeFileSync(logPath, "", "utf8");
  writeFileSync(statePath, JSON.stringify(initialState, null, 2), "utf8");

  process.env.PATH = `${binDir}:${savedPath ?? ""}`;
  process.env.FAKE_GH_LOG = logPath;
  process.env.FAKE_GH_STATE = statePath;

  return {
    logPath,
    statePath,
    readLog: () => {
      const content = readFileSync(logPath, "utf8").trim();
      if (!content) return [];
      return content.split("\n").map((line) => JSON.parse(line) as FakeGhLogEntry);
    },
    readState: () => JSON.parse(readFileSync(statePath, "utf8")) as FakeGhState,
  };
}

function makeIssue(number: number, overrides: Partial<FakeIssue> = {}): FakeIssue {
  return {
    id: `I_${number}`,
    number,
    title: `Issue ${number}`,
    state: "OPEN",
    url: `https://github.com/octocat/demo/issues/${number}`,
    body: "",
    labels: [],
    parent: null,
    comments: [],
    subIssues: [],
    blockedBy: [],
    blocking: [],
    ...overrides,
  };
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  savedFakeGhLog = process.env.FAKE_GH_LOG;
  savedFakeGhState = process.env.FAKE_GH_STATE;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-board-state-");
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedStateHome === undefined) delete process.env.SERVO_STATE_HOME;
  else process.env.SERVO_STATE_HOME = savedStateHome;
  if (savedFakeGhLog === undefined) delete process.env.FAKE_GH_LOG;
  else process.env.FAKE_GH_LOG = savedFakeGhLog;
  if (savedFakeGhState === undefined) delete process.env.FAKE_GH_STATE;
  else process.env.FAKE_GH_STATE = savedFakeGhState;

  while (tempRoots.length > 0) {
    const dir = tempRoots.pop()!;
    if (existsSync(dir)) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("card header parsers", () => {
  test("parseCardNumber accepts plain number, hash prefix, and Card header", () => {
    expect(parseCardNumber("42")).toBe(42);
    expect(parseCardNumber("#42")).toBe(42);
    expect(parseCardNumber("**Card:** my-card, #42")).toBe(42);
    expect(parseCardNumber("my-card, #7")).toBe(7);
    expect(() => parseCardNumber("0")).toThrow();
    expect(() => parseCardNumber("#-3")).toThrow();
    expect(() => parseCardNumber("no number here")).toThrow();
  });

  test("parseCardKey extracts key from Card header or returns null", () => {
    expect(parseCardKey("**Card:** auth-login, #42")).toBe("auth-login");
    expect(parseCardKey("  auth-login, #42  ")).toBe("auth-login");
    expect(parseCardKey("**Card:** #42")).toBeNull();
    expect(parseCardKey("#42")).toBeNull();
    expect(parseCardKey("42")).toBeNull();
  });

  test("a card is the same whether written plainly, as a Markdown link or by its number", () => {
    const linked = "`agent-choice`, [#115](https://github.com/octocat/demo/issues/115)";
    expect(parseCardKey(linked)).toBe("agent-choice");
    expect(sameCard(linked, "agent-choice, #115")).toBe(true);
    expect(sameCard("#115", "agent-choice, #115")).toBe(true);
    expect(sameCard("agent-choice, #115", "usage-limit, #115")).toBe(false);
    expect(sameCard("agent-choice, #115", "agent-choice, #116")).toBe(false);
    expect(sameCard("agent-choice", "usage-limit, #118")).toBe(false);
    expect(sameCard("`agent-choice`", "agent-choice, #115")).toBe(true);
    expect(sameCard("agent-choice", "#115")).toBe(false);
  });
});

describe("board disabled", () => {
  test("boardCheck, boardSync, and boardLinkSpec return { enabled: false } without invoking gh when board is disabled", () => {
    const { root } = createRepoWithOrigin();
    const fake = installFakeGh({ issues: {} });

    const checkRes = boardCheck(root, 42);
    expect(checkRes).toEqual({ enabled: false, ok: true });

    const syncRes = boardSync(root, 42, "inProgress", { unblock: true });
    expect(syncRes).toEqual({
      enabled: false,
      ok: true,
      card: 42,
      updated: [],
      unblocked: [],
      warnings: [],
    });

    const linkRes = boardLinkSpec(root, 10, "docs/specs/shared.md");
    expect(linkRes).toEqual({ enabled: false, ok: true });

    expect(resolveParentComponentNumber(root, 42)).toBeNull();
    expect(fake.readLog()).toEqual([]);
  });
});

describe("board helpers", () => {
  test("resolveRepoSlug reads owner.login and name from gh repo view", () => {
    const { root } = createRepoWithOrigin();
    installFakeGh({ repoOwner: "acme", repoName: "widget" });
    expect(resolveRepoSlug(root)).toEqual({ owner: "acme", name: "widget" });
  });

  test("resolveParentComponentNumber returns parent number only when parent carries componentLabel", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    installFakeGh({
      issues: {
        "42": makeIssue(42, {
          parent: {
            id: "I_10",
            number: 10,
            title: "Search Component",
            state: "OPEN",
            body: "",
            labels: ["Component"],
            subIssues: [{ id: "I_42", number: 42, state: "OPEN" }],
          },
        }),
        "43": makeIssue(43, {
          parent: {
            id: "I_11",
            number: 11,
            title: "Regular Epic",
            state: "OPEN",
            body: "",
            labels: ["tracking"],
            subIssues: [{ id: "I_43", number: 43, state: "OPEN" }],
          },
        }),
      },
    });
    expect(resolveParentComponentNumber(root, 42)).toBe(10);
    expect(resolveParentComponentNumber(root, 43)).toBeNull();
  });
});

describe("boardCheck", () => {
  test("passes for open, unblocked, non-conflicting single-card issue and for multi-card component issue with valid shared spec on origin/main", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    commitFile(
      root,
      "docs/specs/search-component.md",
      [
        "# Search Component",
        "",
        "## Acceptance",
        "",
        "1. `search-box`: Renders search input and submits query.",
        "2. `search-results`: Displays ranked results.",
        "",
      ].join("\n"),
      "add shared spec",
    );
    git(root, "push", "origin", "main");

    const fake = installFakeGh({
      issues: {
        "41": makeIssue(41, {
          title: "Standalone card",
          labels: ["page"],
          parent: {
            id: "I_9",
            number: 9,
            title: "Single Card Component",
            state: "OPEN",
            body: "",
            labels: ["component"],
            subIssues: [{ id: "I_41", number: 41, state: "OPEN" }],
          },
        }),
        "42": makeIssue(42, {
          title: "Search box",
          labels: ["page"],
          body: "**Card:** search-box, #42\n",
          parent: {
            id: "I_10",
            number: 10,
            title: "Search Component",
            state: "OPEN",
            body: "<!-- servo-spec: docs/specs/search-component.md -->\n**Shared spec:** `docs/specs/search-component.md`",
            labels: ["component"],
            subIssues: [
              { id: "I_42", number: 42, state: "OPEN" },
              { id: "I_43", number: 43, state: "OPEN" },
            ],
          },
          blockedBy: [
            { number: 5, state: "CLOSED", url: "https://github.com/octocat/demo/issues/5" },
          ],
        }),
      },
      items: [
        { id: "PVTI_41", issueNumber: 41, status: "Ready" },
        { id: "PVTI_42", issueNumber: 42, status: "Ready" },
      ],
    });

    const single = boardCheck(root, 41);
    expect(single.enabled).toBe(true);
    expect(single.ok).toBe(true);
    expect(single.card?.number).toBe(41);
    expect(single.card?.status).toBe("Ready");
    expect(single.component).toEqual({
      number: 9,
      title: "Single Card Component",
      cardCount: 1,
    });
    expect(single.exclusiveOk).toBe(true);

    const multi = boardCheck(root, "**Card:** search-box, #42");
    expect(multi.enabled).toBe(true);
    expect(multi.ok).toBe(true);
    expect(multi.component).toEqual({
      number: 10,
      title: "Search Component",
      cardCount: 2,
      specPath: "docs/specs/search-component.md",
    });

    const graphqlCalls = fake
      .readLog()
      .filter((entry) => entry.args[0] === "api" && entry.args[1] === "graphql");
    expect(graphqlCalls.length).toBeGreaterThan(0);
    for (const call of graphqlCalls) {
      const headerIdx = call.args.indexOf("-H");
      expect(headerIdx).toBeGreaterThan(-1);
      expect(call.args[headerIdx + 1]).toBe("GraphQL-Features: sub_issues,issue_dependencies");
      expect(call.args.includes("-F") || call.args.includes("-f")).toBe(true);
    }
  });

  test("refuses closed card, in_review/done status, open blockedBy dependency, and exclusive_labels conflict", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    installFakeGh({
      issues: {
        "50": makeIssue(50, { state: "CLOSED" }),
        "51": makeIssue(51, { title: "Already reviewing" }),
        "52": makeIssue(52, { title: "Already done" }),
        "53": makeIssue(53, {
          title: "Blocked card",
          blockedBy: [
            { number: 12, state: "OPEN", url: "https://github.com/octocat/demo/issues/12" },
            { number: 15, state: "OPEN", url: "https://github.com/octocat/demo/issues/15" },
            { number: 16, state: "CLOSED", url: "https://github.com/octocat/demo/issues/16" },
          ],
        }),
        "54": makeIssue(54, { title: "Page card A", labels: ["page"] }),
        "55": makeIssue(55, { title: "Page card B", labels: ["Page"] }),
      },
      items: [
        { id: "PVTI_51", issueNumber: 51, status: "In review" },
        { id: "PVTI_52", issueNumber: 52, status: "Done" },
        { id: "PVTI_55", issueNumber: 55, status: "In progress" },
      ],
    });

    expect(() => boardCheck(root, 50)).toThrow(/#50.*closed/i);
    expect(() => boardCheck(root, 51)).toThrow(/In review/i);
    expect(() => boardCheck(root, 52)).toThrow(/Done/i);
    expect(() => boardCheck(root, 53)).toThrow(/#12.*#15|#15.*#12/);
    expect(() => boardCheck(root, 54)).toThrow(/#55.*page.*In progress/i);
  });

  test("refuses multi-card component when shared spec is missing, outside specsDir, symlinked (120000), or lacks a numbered card-key line", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    commitFile(root, "outside.md", "1. `card-a`: outside\n", "add outside file");
    commitFile(
      root,
      "docs/specs/valid-no-key.md",
      "# Shared\n\n1. `other-card`: does something.\n",
      "add spec without key",
    );
    writeRel(root, "docs/specs/real.md", "# Real\n\n1. `card-a`: ok\n");
    git(root, "add", "docs/specs/real.md");
    symlinkSync("real.md", join(root, "docs/specs/link.md"));
    git(root, "add", "docs/specs/link.md");
    git(root, "commit", "-m", "add symlinked spec");
    git(root, "push", "origin", "main");

    const makeMultiChild = (num: number, parentBody: string, key = "card-a"): FakeIssue =>
      makeIssue(num, {
        body: `**Card:** ${key}, #${num}`,
        parent: {
          id: `I_${num + 100}`,
          number: num + 100,
          title: "Multi Component",
          state: "OPEN",
          body: parentBody,
          labels: ["component"],
          subIssues: [
            { id: `I_${num}`, number: num, state: "OPEN" },
            { id: `I_${num + 50}`, number: num + 50, state: "OPEN" },
          ],
        },
      });

    installFakeGh({
      issues: {
        "60": makeMultiChild(60, "No spec link here."),
        "61": makeMultiChild(61, "<!-- servo-spec: docs/specs/missing.md -->"),
        "62": makeMultiChild(62, "<!-- servo-spec: outside.md -->"),
        "63": makeMultiChild(63, "<!-- servo-spec: docs/specs/link.md -->"),
        "64": makeMultiChild(64, "<!-- servo-spec: docs/specs/valid-no-key.md -->"),
        "65": makeMultiChild(65, "<!-- servo-spec: ../outside.md -->"),
      },
      items: [],
    });

    expect(() => boardCheck(root, 60)).toThrow(/shared spec/i);
    expect(() => boardCheck(root, 61)).toThrow(/missing/i);
    expect(() => boardCheck(root, 62)).toThrow(/docs\/specs/i);
    expect(() => boardCheck(root, 63)).toThrow(/symlink|120000/i);
    expect(() => boardCheck(root, 64)).toThrow(/card-a/);
    expect(() => boardCheck(root, 65)).toThrow(/traversal|\.\.|relative/i);
  });

  test("ignores project items from other repositories with the same issue number or exclusive label", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    const fake = installFakeGh({
      repoOwner: "octocat",
      repoName: "demo",
      issues: {
        "42": makeIssue(42, { title: "Local card", labels: ["page"] }),
      },
      items: [
        // Foreign repo item with same number and Done status must not shadow local #42.
        {
          id: "PVTI_FOREIGN_42",
          issueNumber: 42,
          status: "Done",
          repoOwner: "other-org",
          repoName: "other-repo",
          contentLabels: ["page"],
        },
        // Foreign repo item with same exclusive label in In progress must not conflict.
        {
          id: "PVTI_FOREIGN_99",
          issueNumber: 99,
          status: "In progress",
          repoOwner: "octocat",
          repoName: "other-repo",
          contentLabels: ["page"],
        },
        // Case-insensitive match on current repo still applies.
        {
          id: "PVTI_LOCAL_42",
          issueNumber: 42,
          status: "Ready",
          repoOwner: "OctoCat",
          repoName: "Demo",
          contentLabels: ["page"],
        },
      ],
    });

    const checkRes = boardCheck(root, 42);
    expect(checkRes.ok).toBe(true);
    expect(checkRes.card?.status).toBe("Ready");

    const syncRes = boardSync(root, 42, "inProgress");
    expect(syncRes.ok).toBe(true);
    const finalState = fake.readState();
    expect(finalState.items?.find((i) => i.id === "PVTI_FOREIGN_42")?.status).toBe("Done");
    expect(finalState.items?.find((i) => i.id === "PVTI_LOCAL_42")?.status).toBe("In progress");
  });

  test("prefers plain-text spec path in Component body over servo-spec marker in comments", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    commitFile(
      root,
      "docs/specs/real.md",
      "# Real Spec\n\n1. `card-a`: implemented here.\n",
      "add real shared spec",
    );
    commitFile(
      root,
      "docs/specs/other.md",
      "# Other Spec\n\n1. `different-card`: unrelated.\n",
      "add other spec",
    );
    git(root, "push", "origin", "main");

    installFakeGh({
      issues: {
        "70": makeIssue(70, {
          body: "**Card:** card-a, #70",
          parent: {
            id: "I_170",
            number: 170,
            title: "Component",
            state: "OPEN",
            body: "Shared spec lives at `docs/specs/real.md`.",
            labels: ["component"],
            comments: ["<!-- servo-spec: docs/specs/other.md -->"],
            subIssues: [
              { id: "I_70", number: 70, state: "OPEN" },
              { id: "I_71", number: 71, state: "OPEN" },
            ],
          },
        }),
      },
      items: [],
    });

    const res = boardCheck(root, 70);
    expect(res.ok).toBe(true);
    expect(res.component?.specPath).toBe("docs/specs/real.md");
  });

  /** Check card #72 of a two-card Component whose body is `body`; `docs/specs/real.md` is on `origin/main`. */
  function checkCardOfComponent(body: string) {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    commitFile(
      root,
      "docs/specs/real.md",
      "# Real Spec\n\n1. `card-a`: implemented here.\n",
      "add real shared spec",
    );
    git(root, "push", "origin", "main");

    installFakeGh({
      issues: {
        "72": makeIssue(72, {
          body: "**Card:** card-a, #72",
          parent: {
            id: "I_172",
            number: 172,
            title: "Component",
            state: "OPEN",
            body,
            labels: ["component"],
            comments: [],
            subIssues: [
              { id: "I_72", number: 72, state: "OPEN" },
              { id: "I_73", number: 73, state: "OPEN" },
            ],
          },
        }),
      },
      items: [],
    });

    return boardCheck(root, 72);
  }

  test("strips trailing sentence punctuation from fallback prose spec paths in Component text", () => {
    const res = checkCardOfComponent("See docs/specs/real.md.");
    expect(res.ok).toBe(true);
    expect(res.component?.specPath).toBe("docs/specs/real.md");
  });

  test("accepts a link to this repository's default branch as the Component's shared spec", () => {
    const url = "https://github.com/octocat/demo/blob/main/docs/specs/real.md";
    for (const body of [
      `Spec: [Real](${url})`,
      `Spec: ${url}.`,
      `<${url}>`,
      `[Must](${url}#must)`,
    ]) {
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
});

describe("boardSync", () => {
  test("updates status column (adding missing project item first) and with unblock promotes only Backlog downstream issues with zero open blockedBy to Ready", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    const fake = installFakeGh({
      issues: {
        "10": makeIssue(10, {
          title: "Finished card",
          blocking: [
            { id: "I_20", number: 20, state: "OPEN" },
            { id: "I_21", number: 21, state: "OPEN" },
            { id: "I_22", number: 22, state: "OPEN" },
          ],
        }),
        "20": makeIssue(20, {
          title: "Now unblocked",
          blockedBy: [
            { number: 10, state: "CLOSED", url: "https://github.com/octocat/demo/issues/10" },
          ],
        }),
        "21": makeIssue(21, {
          title: "Still blocked by 99",
          blockedBy: [
            { number: 99, state: "OPEN", url: "https://github.com/octocat/demo/issues/99" },
          ],
        }),
        "22": makeIssue(22, {
          title: "Already In progress",
          blockedBy: [],
        }),
      },
      items: [
        { id: "PVTI_20", issueNumber: 20, status: "Backlog" },
        { id: "PVTI_21", issueNumber: 21, status: "Backlog" },
        { id: "PVTI_22", issueNumber: 22, status: "In progress" },
      ],
    });

    const result = boardSync(root, 10, "done", { unblock: true });
    expect(result.enabled).toBe(true);
    expect(result.ok).toBe(true);
    expect(result.card).toBe(10);
    expect(result.targetStatus).toBe("Done");
    expect(result.updated).toEqual([{ number: 10, status: "Done" }]);
    expect(result.unblocked).toEqual([{ number: 20, status: "Ready" }]);
    expect(result.warnings).toEqual([]);

    const finalState = fake.readState();
    expect(finalState.items?.find((i) => i.issueNumber === 10)?.status).toBe("Done");
    expect(finalState.items?.find((i) => i.issueNumber === 20)?.status).toBe("Ready");
    expect(finalState.items?.find((i) => i.issueNumber === 21)?.status).toBe("Backlog");
    expect(finalState.items?.find((i) => i.issueNumber === 22)?.status).toBe("In progress");
  });

  test("supports org owner_type and paginated project items", () => {
    const { root } = createRepoWithOrigin(
      [
        "[github.board]",
        "enabled = true",
        "project_number = 9",
        'owner = "my-org"',
        'owner_type = "org"',
        "",
      ].join("\n"),
    );
    const fake = installFakeGh({
      ownerType: "org",
      pageSize: 1,
      issues: {
        "1": makeIssue(1),
        "2": makeIssue(2),
      },
      items: [
        { id: "PVTI_1", issueNumber: 1, status: "Backlog" },
        { id: "PVTI_2", issueNumber: 2, status: "Backlog" },
      ],
    });

    const res = boardSync(root, 2, "inProgress");
    expect(res.ok).toBe(true);
    expect(res.updated).toEqual([{ number: 2, status: "In progress" }]);

    const log = fake.readLog();
    expect(log.some((entry) => entry.args.some((a) => a.includes("organization(")))).toBe(true);
  });

  test("fails soft on GraphQL/network errors, returning { enabled: true, ok: false, warnings } without throwing", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    installFakeGh({
      issues: { "10": makeIssue(10) },
      items: [],
      graphqlError: "API rate limit exceeded",
    });

    const res = boardSync(root, 10, "inReview", { unblock: true });
    expect(res.enabled).toBe(true);
    expect(res.ok).toBe(false);
    expect(res.card).toBe(10);
    expect(res.targetStatus).toBe("In review");
    expect(res.updated).toEqual([]);
    expect(res.unblocked).toEqual([]);
    expect(res.warnings.length).toBeGreaterThan(0);
    expect(res.warnings[0]).toMatch(/API rate limit exceeded/i);
  });

  test("lazily resolves Ready option when unblock finds no eligible Backlog downstream candidates", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    installFakeGh({
      statusOptions: [
        { id: "opt_backlog", name: "Backlog" },
        { id: "opt_in_progress", name: "In progress" },
        { id: "opt_done", name: "Done" },
      ],
      issues: {
        "10": makeIssue(10, {
          title: "Card with no eligible downstream",
          blocking: [{ id: "I_21", number: 21, state: "OPEN" }],
        }),
        "21": makeIssue(21, {
          title: "Still blocked",
          blockedBy: [
            { number: 99, state: "OPEN", url: "https://github.com/octocat/demo/issues/99" },
          ],
        }),
      },
      items: [
        { id: "PVTI_10", issueNumber: 10, status: "In progress" },
        { id: "PVTI_21", issueNumber: 21, status: "Backlog" },
      ],
    });

    const res = boardSync(root, 10, "done", { unblock: true });
    expect(res.enabled).toBe(true);
    expect(res.ok).toBe(true);
    expect(res.updated).toEqual([{ number: 10, status: "Done" }]);
    expect(res.unblocked).toEqual([]);
    expect(res.warnings).toEqual([]);
  });
});

describe("boardLinkSpec", () => {
  test("rejects symlinked or out-of-specsDir spec paths, idempotently writes marker via gh issue edit, and runs non-blocking unblock", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    commitFile(root, "docs/specs/shared.md", "# Shared Spec\n\n1. `a`: first\n", "add shared spec");
    commitFile(root, "other/spec.md", "# Other\n", "add outside spec");
    symlinkSync("shared.md", join(root, "docs/specs/shared-link.md"));
    git(root, "add", "docs/specs/shared-link.md");
    git(root, "commit", "-m", "add symlink");
    git(root, "push", "origin", "main");

    const fake = installFakeGh({
      issues: {
        "10": makeIssue(10, {
          title: "Component",
          body: "Overview paragraph.",
          labels: ["component"],
          subIssues: [
            { id: "I_20", number: 20, state: "OPEN" },
            { id: "I_21", number: 21, state: "OPEN" },
          ],
        }),
        "20": makeIssue(20, { blockedBy: [] }),
        "21": makeIssue(21, {
          blockedBy: [
            { number: 99, state: "OPEN", url: "https://github.com/octocat/demo/issues/99" },
          ],
        }),
      },
      items: [
        { id: "PVTI_20", issueNumber: 20, status: "Backlog" },
        { id: "PVTI_21", issueNumber: 21, status: "Backlog" },
      ],
    });

    expect(() => boardLinkSpec(root, 10, "docs/specs/shared-link.md")).toThrow(/symlink|120000/i);
    expect(() => boardLinkSpec(root, 10, "other/spec.md")).toThrow(/docs\/specs/i);

    const first = boardLinkSpec(root, 10, "docs/specs/shared.md");
    expect(first.enabled).toBe(true);
    expect(first.ok).toBe(true);
    expect(first.component).toBe(10);
    expect(first.specPath).toBe("docs/specs/shared.md");
    expect(first.updatedIssue).toBe(true);
    expect(first.unblock?.unblocked).toEqual([{ number: 20, status: "Ready" }]);

    const updatedBody = fake.readState().issues?.["10"]?.body ?? "";
    expect(updatedBody).toContain("<!-- servo-spec: docs/specs/shared.md -->");
    expect(updatedBody).toContain("**Shared spec:** `docs/specs/shared.md`");

    const second = boardLinkSpec(root, 10, "docs/specs/shared.md");
    expect(second.updatedIssue).toBe(false);

    const editCalls = fake
      .readLog()
      .filter((entry) => entry.args[0] === "issue" && entry.args[1] === "edit");
    expect(editCalls).toHaveLength(1);
  });
});

describe("addSubIssue", () => {
  test("links child issue to parent via GraphQL addSubIssue and returns { ok: false, warning } on API error", () => {
    const { root } = createRepoWithOrigin(enabledBoardConfig());
    const fake = installFakeGh({
      issues: {
        "10": makeIssue(10, { labels: ["component"] }),
        "77": makeIssue(77, { title: "demo: later" }),
      },
    });

    const okRes = addSubIssue(root, 10, 77);
    expect(okRes).toEqual({ ok: true });
    expect(fake.readState().issues?.["10"]?.subIssues).toEqual([
      { id: "I_77", number: 77, state: "OPEN" },
    ]);

    const state = fake.readState();
    state.graphqlErrorOnMutation = "forbidden";
    writeFileSync(fake.statePath, JSON.stringify(state, null, 2), "utf8");

    const errRes = addSubIssue(root, 10, 77);
    expect(errRes.ok).toBe(false);
    expect(errRes.warning).toMatch(/forbidden/i);
  });
});
