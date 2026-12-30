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
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import { issueCreate, tickTakesOver } from "../src/adapters/github.ts";
import { recordApproval } from "../src/core/approvals.ts";
import { load, registerPhasePlan, runCardNumber, runTakesOver, start } from "../src/core/run.ts";

interface FakeGhResponse {
  status?: number;
  stdout?: string;
  stderr?: string;
}

interface FakeGhCall {
  args: string[];
  stdin: string;
}

interface FakeGhHandle {
  calls: () => FakeGhCall[];
}

const tempRoots: string[] = [];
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

function createRepo(configToml = ""): string {
  const origin = makeTempDir("servo-issue-origin-");
  git(origin, "init", "--bare", "-b", "main");

  const root = makeTempDir("servo-issue-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  commitFile(root, "README.md", "# Demo\n", "initial commit");
  if (configToml.length > 0) {
    commitFile(root, ".servo/config.toml", configToml, "add config");
  }
  git(root, "push", "-u", "origin", "main");
  return root;
}

function installScriptedGh(
  responses: Record<string, FakeGhResponse[]>,
  fallback?: FakeGhResponse,
): FakeGhHandle {
  const binDir = makeTempDir("servo-issue-gh-");
  const statePath = join(binDir, "state.json");
  const logPath = join(binDir, "calls.jsonl");
  writeFileSync(statePath, JSON.stringify({ responses, fallback, indexes: {} }), "utf8");

  const ghPath = join(binDir, "gh");
  writeFileSync(
    ghPath,
    `#!/usr/bin/env bun
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
let stdin = "";
try {
  stdin = readFileSync(0, "utf8");
} catch {
  stdin = "";
}
appendFileSync(${JSON.stringify(logPath)}, JSON.stringify({ args, stdin }) + "\\n", "utf8");
const state = JSON.parse(readFileSync(${JSON.stringify(statePath)}, "utf8"));
const key = args.slice(0, 2).join(" ");
const queue = state.responses[key];
let chosen;
if (Array.isArray(queue) && queue.length > 0) {
  const idx = state.indexes[key] ?? 0;
  chosen = queue[Math.min(idx, queue.length - 1)];
  state.indexes[key] = idx + 1;
  writeFileSync(${JSON.stringify(statePath)}, JSON.stringify(state), "utf8");
} else {
  chosen = state.fallback ?? { status: 1, stderr: "unexpected gh call: " + args.join(" ") };
}
if (chosen.stdout) process.stdout.write(chosen.stdout);
if (chosen.stderr) process.stderr.write(chosen.stderr);
process.exit(chosen.status ?? 0);
`,
    "utf8",
  );
  chmodSync(ghPath, 0o755);
  process.env.PATH = `${binDir}:${savedPath ?? ""}`;

  return {
    calls: () => {
      if (!existsSync(logPath)) {
        return [];
      }
      return readFileSync(logPath, "utf8")
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as FakeGhCall);
    },
  };
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-issue-state-");
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("issueCreate", () => {
  test("issueCreate later creates '<slug>: later' with scrubbed checklist items and links to component sub-issue", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "issue list": [{ stdout: "[]" }],
      "issue create": [{ stdout: "https://github.com/acme/demo/issues/77\n" }],
      "repo view": [{ stdout: JSON.stringify({ owner: { login: "acme" }, name: "demo" }) }],
      "api graphql": [
        {
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: {
                  id: "I_parent_10",
                  number: 10,
                  title: "Board",
                  state: "OPEN",
                  url: "https://github.com/acme/demo/issues/10",
                },
              },
            },
          }),
        },
        {
          stdout: JSON.stringify({
            data: {
              repository: {
                issue: {
                  id: "I_child_77",
                  number: 77,
                  title: "auth-refresh: later",
                  state: "OPEN",
                  url: "https://github.com/acme/demo/issues/77",
                },
              },
            },
          }),
        },
        {
          stdout: JSON.stringify({
            data: {
              addSubIssue: {
                issue: { number: 10 },
              },
            },
          }),
        },
      ],
    });

    const result = issueCreate(root, {
      kind: "later",
      slug: "auth-refresh",
      component: 10,
      body: `Follow-up from ${root}/src/auth.ts`,
      items: [`Handle timeout in ${root}/src/client.ts`, "Add telemetry counter"],
    });

    expect(result).toEqual({
      kind: "later",
      title: "auth-refresh: later",
      label: "later",
      created: true,
      updated: false,
      duplicate: false,
      dryRun: false,
      number: 77,
      url: "https://github.com/acme/demo/issues/77",
      addedItems: ["Handle timeout in src/client.ts", "Add telemetry counter"],
      componentLinked: true,
      warnings: [],
    });

    const calls = gh.calls();
    const createCall = calls.find((call) => call.args[0] === "issue" && call.args[1] === "create");
    expect(createCall).toBeDefined();
    expect(createCall?.args).toContain("--body-file");
    expect(createCall?.args).toContain("-");
    expect(createCall?.args).toContain("auth-refresh: later");
    expect(createCall?.stdin).toContain("Follow-up from src/auth.ts");
    expect(createCall?.stdin).toContain("- [ ] Handle timeout in src/client.ts");
    expect(createCall?.stdin).toContain("- [ ] Add telemetry counter");
    expect(createCall?.stdin).not.toContain(root);

    const graphqlCalls = calls.filter(
      (call) => call.args[0] === "api" && call.args[1] === "graphql",
    );
    expect(graphqlCalls.length).toBe(3);
    expect(graphqlCalls[2]?.args.join(" ")).toContain("addSubIssue");
  });

  test("issueCreate later appends only missing checklist items to an existing open '<slug>: later' issue", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "issue list": [
        {
          stdout: JSON.stringify([
            {
              number: 55,
              title: "auth-refresh: later",
              url: "https://github.com/acme/demo/issues/55",
              body: [
                "Deferred follow-ups:",
                "- [x] First   done item",
                "- [ ] Existing pending item",
              ].join("\n"),
            },
          ]),
        },
      ],
      "issue edit": [{ stdout: "" }],
    });

    const result = issueCreate(root, {
      kind: "later",
      slug: "auth-refresh",
      items: ["first done item", "EXISTING   PENDING ITEM", "Brand new item", "brand new item"],
    });

    expect(result).toEqual({
      kind: "later",
      title: "auth-refresh: later",
      label: "later",
      created: false,
      updated: true,
      duplicate: false,
      dryRun: false,
      number: 55,
      url: "https://github.com/acme/demo/issues/55",
      addedItems: ["Brand new item"],
      warnings: [],
    });

    const calls = gh.calls();
    expect(calls.some((call) => call.args[0] === "issue" && call.args[1] === "create")).toBe(false);
    const editCall = calls.find((call) => call.args[0] === "issue" && call.args[1] === "edit");
    expect(editCall).toBeDefined();
    expect(editCall?.args).toEqual(["issue", "edit", "55", "--body-file", "-"]);
    expect(editCall?.stdin).toContain("- [x] First   done item");
    expect(editCall?.stdin).toContain("- [ ] Existing pending item");
    expect(editCall?.stdin).toContain("- [ ] Brand new item");
    expect(editCall?.stdin.match(/Brand new item/gi)?.length).toBe(1);
  });

  test("issueCreate bug and enhancement deduplicate by normalized case-insensitive title", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "issue list": [
        {
          stdout: JSON.stringify([
            {
              number: 18,
              title: "Retry   backoff overflows timeout",
              url: "https://github.com/acme/demo/issues/18",
            },
          ]),
        },
        {
          stdout: JSON.stringify([
            {
              number: 22,
              title: "Add JSON export",
              url: "https://github.com/acme/demo/issues/22",
            },
          ]),
        },
      ],
    });

    const bug = issueCreate(root, {
      kind: "bug",
      title: "retry backoff   overflows TIMEOUT",
      body: "Observed under load.",
    });
    expect(bug).toEqual({
      kind: "bug",
      title: "retry backoff   overflows TIMEOUT",
      label: "bug",
      created: false,
      updated: false,
      duplicate: true,
      dryRun: false,
      number: 18,
      url: "https://github.com/acme/demo/issues/18",
      addedItems: [],
      warnings: [],
    });

    const enhancement = issueCreate(root, {
      kind: "enhancement",
      title: "  add json   export ",
      body: "Would help scripts.",
    });
    expect(enhancement.duplicate).toBe(true);
    expect(enhancement.created).toBe(false);
    expect(enhancement.number).toBe(22);
    expect(enhancement.label).toBe("enhancement");

    expect(gh.calls().some((call) => call.args[0] === "issue" && call.args[1] === "create")).toBe(
      false,
    );
  });

  test("issueCreate fails closed before invoking gh when publicRepo scrubbing rejects a secret or non-repo path", () => {
    const root = createRepo();
    const gh = installScriptedGh({});
    const fakeToken = "ghp_" + "A1b2C3d4E5f6G7h8I9j0K1l2";

    expect(() =>
      issueCreate(root, {
        kind: "bug",
        title: "Leaked credential",
        body: `Token: ${fakeToken}`,
      }),
    ).toThrow(/GitHub token/i);

    expect(() =>
      issueCreate(root, {
        kind: "later",
        slug: "cleanup",
        items: ["Inspect /Users/alice/private/notes.md"],
      }),
    ).toThrow(/local home path/i);

    expect(gh.calls()).toEqual([]);
  });

  test("issueCreate --dry-run validates, scrubs, and previews dedup without calling gh issue create or edit", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "issue list": [
        { stdout: "[]" },
        {
          stdout: JSON.stringify([
            {
              number: 41,
              title: "preview: later",
              url: "https://github.com/acme/demo/issues/41",
              body: "- [ ] Existing item\n",
            },
          ]),
        },
      ],
    });

    const fresh = issueCreate(root, {
      kind: "bug",
      title: "Dry run bug",
      body: `Check ${root}/src/app.ts`,
      dryRun: true,
    });
    expect(fresh).toEqual({
      kind: "bug",
      title: "Dry run bug",
      label: "bug",
      created: false,
      updated: false,
      duplicate: false,
      dryRun: true,
      number: null,
      url: null,
      addedItems: [],
      warnings: [],
    });

    const appendPreview = issueCreate(root, {
      kind: "later",
      slug: "preview",
      items: ["existing item", `Fix ${root}/src/new.ts`],
      dryRun: true,
    });
    expect(appendPreview).toEqual({
      kind: "later",
      title: "preview: later",
      label: "later",
      created: false,
      updated: false,
      duplicate: false,
      dryRun: true,
      number: 41,
      url: "https://github.com/acme/demo/issues/41",
      addedItems: ["Fix src/new.ts"],
      warnings: [],
    });

    const calls = gh.calls();
    expect(
      calls.some(
        (call) =>
          call.args[0] === "issue" && (call.args[1] === "create" || call.args[1] === "edit"),
      ),
    ).toBe(false);
  });
});

describe("tickTakesOver", () => {
  test("tickTakesOver flips matching unchecked lines across '#N: item' and full URL formats, preserves other checkboxes, and warns non-blockingly on misses or gh errors", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "repo view": [{ stdout: JSON.stringify({ owner: { login: "acme" }, name: "demo" }) }],
      "issue view": [
        {
          stdout: JSON.stringify({
            number: 12,
            state: "OPEN",
            url: "https://github.com/acme/demo/issues/12",
            body: [
              "- [ ] Handle retries gracefully",
              "- [ ] Leave unrelated box untouched",
              "- [x] Already ticked box",
            ].join("\n"),
          }),
        },
        {
          stdout: JSON.stringify({
            number: 34,
            state: "OPEN",
            url: "https://github.com/acme/demo/issues/34",
            body: "- [ ] Add pagination cursor\n- [ ] Keep export format\n",
          }),
        },
        {
          status: 1,
          stderr: "HTTP 500: Internal Server Error",
        },
      ],
      "issue edit": [{ stdout: "" }, { stdout: "" }],
    });

    const result = tickTakesOver(root, [
      "#12: handle retries",
      "https://github.com/acme/demo/issues/34: pagination cursor",
      "#12: missing item text",
      "#99: fails with gh error",
      "#45",
    ]);

    expect(result.updated).toEqual([
      {
        number: 12,
        url: "https://github.com/acme/demo/issues/12",
        ticked: ["handle retries"],
      },
      {
        number: 34,
        url: "https://github.com/acme/demo/issues/34",
        ticked: ["pagination cursor"],
      },
    ]);
    expect(result.warnings.length).toBe(3);
    expect(result.warnings.some((w) => w.includes("missing item text"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("99"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("#45"))).toBe(true);

    const editCalls = gh
      .calls()
      .filter((call) => call.args[0] === "issue" && call.args[1] === "edit");
    expect(editCalls.length).toBe(2);
    expect(editCalls[0]?.stdin).toContain("- [x] Handle retries gracefully");
    expect(editCalls[0]?.stdin).toContain("- [ ] Leave unrelated box untouched");
    expect(editCalls[0]?.stdin).toContain("- [x] Already ticked box");
    expect(editCalls[1]?.stdin).toContain("- [x] Add pagination cursor");
    expect(editCalls[1]?.stdin).toContain("- [ ] Keep export format");
  });

  test("tickTakesOver matches same-repo URLs case-insensitively and skips cross-repo URLs with warning and zero issue calls", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "repo view": [{ stdout: JSON.stringify({ owner: { login: "acme" }, name: "demo" }) }],
      "issue view": [
        {
          stdout: JSON.stringify({
            number: 34,
            state: "OPEN",
            url: "https://github.com/acme/demo/issues/34",
            body: "- [ ] Add pagination cursor\n",
          }),
        },
      ],
      "issue edit": [{ stdout: "" }],
    });

    const result = tickTakesOver(root, [
      "https://github.com/Acme/Demo/issues/34: pagination cursor",
      "https://github.com/other-org/other-repo/issues/88: foreign item",
    ]);

    expect(result.updated).toEqual([
      {
        number: 34,
        url: "https://github.com/acme/demo/issues/34",
        ticked: ["pagination cursor"],
      },
    ]);
    expect(result.warnings).toHaveLength(1);
    expect(result.warnings[0]).toContain("other-org/other-repo#88");

    const issueCalls = gh.calls().filter((call) => call.args[0] === "issue");
    expect(issueCalls.some((call) => call.args.includes("88"))).toBe(false);
    expect(issueCalls.filter((call) => call.args[1] === "view")).toHaveLength(1);
    expect(issueCalls.filter((call) => call.args[1] === "edit")).toHaveLength(1);
  });

  test("tickTakesOver skips URL entries when repo slug lookup fails while still ticking '#N:' entries", () => {
    const root = createRepo();
    const gh = installScriptedGh({
      "repo view": [{ status: 1, stderr: "gh auth error" }],
      "issue view": [
        {
          stdout: JSON.stringify({
            number: 12,
            state: "OPEN",
            url: "https://github.com/acme/demo/issues/12",
            body: "- [ ] Fix retry bug\n",
          }),
        },
      ],
      "issue edit": [{ stdout: "" }],
    });

    const result = tickTakesOver(root, [
      "#12: Fix retry bug",
      "https://github.com/acme/demo/issues/34: unverified url item",
    ]);

    expect(result.updated).toEqual([
      {
        number: 12,
        url: "https://github.com/acme/demo/issues/12",
        ticked: ["Fix retry bug"],
      },
    ]);
    expect(result.warnings.some((w) => w.includes("repository slug"))).toBe(true);
    expect(result.warnings.some((w) => w.includes("acme/demo#34"))).toBe(true);
    const issueCalls = gh.calls().filter((call) => call.args[0] === "issue");
    expect(issueCalls.some((call) => call.args.includes("34"))).toBe(false);
  });
});

describe("runCardNumber & runTakesOver", () => {
  test("extracts card number and deduplicated takes-over entries from committed spec and plan", () => {
    const root = createRepo();
    git(root, "checkout", "-b", "feat/meta");
    const specPath = "docs/specs/meta.md";
    const planPath = "docs/plans/meta.md";

    commitFile(
      root,
      specPath,
      [
        "# Meta Spec",
        "",
        "**Card:** board-sync, #42",
        "**Takes over:** #12: handle retries",
        "",
        "## Must",
        "",
        "- Ship it.",
        "",
        "## Later",
        "",
        "- Nothing.",
        "",
      ].join("\n"),
      "add spec",
    );
    const specBlob = git(root, "rev-parse", `HEAD:${specPath}`).trim();
    recordApproval({
      root,
      artifactPath: specPath,
      mode: "full",
      autoMerge: true,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "tty",
      isTty: true,
      expectedBlob: specBlob,
    });
    start(root, specPath);

    const planCommit = commitFile(
      root,
      planPath,
      [
        "# Meta Plan",
        "",
        "**Takes over:**",
        "- #12: handle retries",
        "- https://github.com/acme/demo/issues/34: pagination cursor",
        "",
        "### Task 1: Do work",
        "",
        "- [ ] Work",
        "",
      ].join("\n"),
      "add plan",
    );
    registerPhasePlan(root, planPath, planCommit);

    const run = load(root)!;
    expect(runCardNumber(root, run)).toBe(42);
    expect(runTakesOver(root, run)).toEqual([
      "#12: handle retries",
      "https://github.com/acme/demo/issues/34: pagination cursor",
    ]);
  });

  test("runCardNumber returns null when card header is absent", () => {
    const root = createRepo();
    git(root, "checkout", "-b", "feat/no-card");
    const planPath = "docs/plans/no-card.md";
    commitFile(
      root,
      planPath,
      ["# No Card", "", "### Task 1: Work", "", "- [ ] Item", ""].join("\n"),
      "add plan",
    );
    const planBlob = git(root, "rev-parse", `HEAD:${planPath}`).trim();
    recordApproval({
      root,
      artifactPath: planPath,
      mode: "fast",
      autoMerge: true,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "tty",
      isTty: true,
      expectedBlob: planBlob,
    });
    const run = start(root, planPath);
    expect(runCardNumber(root, run)).toBeNull();
    expect(runCardNumber(root, { ...run, card: "board-sync, #42" })).toBe(42);
    expect(runTakesOver(root, run)).toEqual([]);
  });
});
