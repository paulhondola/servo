import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

import { componentScope } from "../src/adapters/board.ts";
import { git, head } from "../src/adapters/git.ts";
import type { OrcaRunner } from "../src/adapters/orca.ts";
import { componentState, findApproval } from "../src/core/approvals.ts";
import type { Ask } from "../src/core/ask.ts";
import { componentAnswer, componentAsk, componentConfirm } from "../src/core/component.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import { load, start } from "../src/core/run.ts";
import { registerCurrentWorkspace } from "../src/core/workspace.ts";

const SPEC = "docs/specs/shared.md";
const BIN = resolve(import.meta.dir, "../bin/servo.ts");
const CONFIG = [
  "[github.board]",
  "enabled = true",
  "project_number = 6",
  'owner = "octocat"',
  'component_label = "component"',
  "",
].join("\n");

let tempRoots: string[] = [];
let savedPath: string | undefined;
let savedStateHome: string | undefined;

interface Issue {
  number: number;
  title: string;
  state: "OPEN" | "CLOSED";
  body: string;
  labels: string[];
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function specText(ruleFiles = "none", extra = ""): string {
  return [
    "# Shared Spec",
    "",
    `**Rule files changed:** ${ruleFiles}`,
    "",
    "## Must",
    "",
    "1. `card-a`: one.",
    "2. `card-b`: two.",
    "3. `card-c`: three.",
    extra,
    "",
  ].join("\n");
}

function issue(number: number, title: string, change: Partial<Issue> = {}): Issue {
  return { number, title, state: "OPEN", body: "", labels: [], ...change };
}

/** The shape of a real component: a finished card, open ones, and follow-up issues. */
const ISSUES = [
  issue(11, "card-a: Do one", { state: "CLOSED" }),
  issue(12, "card-b: Do two", { labels: ["page"] }),
  issue(13, "card-c: Do three"),
  issue(14, "Later: what is left", { labels: ["later"] }),
  issue(15, "card-a: later", { labels: ["later"] }),
];

/** A repository with a component #7, and a `gh` that answers from what `publish` last wrote. */
function createComponent(spec = specText()): {
  root: string;
  bin: string;
  publish: (issues: Issue[], change?: { labels?: string[]; totalCount?: number }) => void;
  pushSpec: (content: string) => void;
} {
  const origin = makeTempDir("servo-component-origin-");
  git(origin, "init", "--bare", "-b", "main");
  const root = makeTempDir("servo-component-repo-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  git(root, "remote", "add", "origin", origin);
  const write = (path: string, content: string): void => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
    git(root, "add", path);
  };
  const pushSpec = (content: string): void => {
    write(SPEC, content);
    git(root, "commit", "-m", "spec");
    git(root, "push", "-u", "origin", "main");
  };
  write(".servo/config.toml", CONFIG);
  pushSpec(spec);

  const bin = makeTempDir("servo-component-bin-");
  const payload = join(bin, "component.json");
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh\nif [ "$1" = repo ]; then echo '{"owner":{"login":"octocat"},"name":"demo"}'; else cat '${payload}'; fi\n`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  const names = (labels: string[]) => ({ nodes: labels.map((name) => ({ name })) });
  const publish: ReturnType<typeof createComponent>["publish"] = (issues, change = {}) => {
    const parent = {
      number: 7,
      title: "Backup and\nsharing",
      body: `**Spec:** ${SPEC}`,
      labels: names(change.labels ?? ["component"]),
      comments: { nodes: [] },
      subIssues: {
        totalCount: change.totalCount ?? issues.length,
        nodes: issues.map((entry) => ({ ...entry, labels: names(entry.labels) })),
      },
    };
    writeFileSync(payload, JSON.stringify({ data: { repository: { issue: parent } } }));
  };
  publish(ISSUES);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;
  return { root, bin, publish, pushSpec };
}

function itemJson(ask: Ask, text: string): string {
  const events = [
    {
      id: "e1",
      actor: { kind: "bot" },
      data: { text: "…", ask: { questions: [{ prompt: ask.question, options: ask.options }] } },
    },
    { id: "e2", actor: { kind: "owner" }, data: { text, answers: "e1" } },
  ];
  return JSON.stringify({ ok: true, result: { events } });
}

function answers(ask: Ask, text = "Approve"): { runner: OrcaRunner } {
  return { runner: () => ({ ok: true, stdout: itemJson(ask, text), stderr: "" }) };
}

const scopeOf = (root: string) => componentScope(root, 7, loadBaseConfig(root));

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-component-state-");
});

afterEach(() => {
  process.env.PATH = savedPath;
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("componentScope", () => {
  test("a component's cards are the ones its spec names, without follow-up issues", () => {
    const { root } = createComponent(specText("`AGENTS.md`"));
    expect(scopeOf(root)).toEqual({
      component: 7,
      title: "Backup and sharing",
      specPath: SPEC,
      specBlob: git(root, "rev-parse", `HEAD:${SPEC}`).trim(),
      specUrl: `https://github.com/octocat/demo/blob/${head(root)}/${SPEC}`,
      cards: [
        { number: 11, key: "card-a", done: true },
        { number: 12, key: "card-b", done: false },
        { number: 13, key: "card-c", done: false },
      ],
      ruleFiles: ["AGENTS.md"],
    });
  });

  test("each unusable component is refused with its cause", () => {
    const { root, publish, pushSpec } = createComponent();
    publish(ISSUES, { labels: [] });
    expect(() => scopeOf(root)).toThrow(/#7 doesn't have the label "component"/);
    publish(ISSUES, { totalCount: 101 });
    expect(() => scopeOf(root)).toThrow(/more sub-issues than Servo can read/);
    publish([...ISSUES, issue(16, "card-b: again")]);
    expect(() => scopeOf(root)).toThrow(/#12 and #16 both have the card key "card-b"/);
    publish(ISSUES.map((entry) => ({ ...entry, state: "CLOSED" as const })));
    expect(() => scopeOf(root)).toThrow(/no open card/);
    publish(ISSUES);
    pushSpec("# Shared Spec\n\n## Must\n\n1. One thing.\n");
    expect(() => scopeOf(root)).toThrow(/approve its branch instead/);
    const config = loadBaseConfig(root);
    const board = { ...config.github.board, enabled: false };
    const disabled = { ...config, github: { ...config.github, board } };
    expect(() => componentScope(root, 7, disabled)).toThrow(/github\.board/);
  });
});

describe("approving a component", () => {
  test("the question names the component and the version, and the comment what is covered", () => {
    const { root } = createComponent(specText("`AGENTS.md`"));
    const ask = componentAsk(root, 7);
    expect(ask.question).toBe(`Approve component #7, version ${ask.code}?`);
    expect(ask.question.length).toBeLessThan(140);
    expect(ask.options.map((option) => option.label)).toEqual(["Approve", "Not now"]);
    for (const text of [
      "Backup and sharing",
      "`card-a`, #11 (done)",
      "`card-b`, #12",
      "`card-c`, #13",
      `https://github.com/octocat/demo/blob/${head(root)}/${SPEC}`,
      "AGENTS.md",
    ]) {
      expect(ask.comment).toContain(text);
    }
    expect(ask.comment).not.toContain("#15");
    expect(componentState(root, scopeOf(root))).toBe("asked");
  });

  test("a tap approves, and Not now is recorded and isn't asked again", () => {
    const { root } = createComponent();
    const ask = componentAsk(root, 7);
    expect(componentAnswer(root, 7, "3", answers(ask))).toEqual({
      component: 7,
      code: ask.code,
      decision: "approved",
    });
    expect(() => componentAsk(root, 7)).toThrow(/already approved/);

    const other = createComponent().root;
    const second = componentAsk(other, 7);
    expect(componentAnswer(other, 7, "3", answers(second, "Not now")).decision).toBe("declined");
    expect(() => componentAsk(other, 7)).toThrow(/servo greenflag --component 7/);
  });

  test("after a new version, the comment shows what changed", () => {
    const { root, pushSpec } = createComponent();
    componentAnswer(root, 7, "3", answers(componentAsk(root, 7)));
    pushSpec(specText("none", "4. `card-c`: four."));
    expect(componentAsk(root, 7).comment).toContain("+4. `card-c`: four.");

    pushSpec(specText("none", Array.from({ length: 90 }, (_, i) => `Line ${i}.`).join("\n")));
    const { comment } = componentAsk(root, 7);
    expect(comment.split("\n").length).toBeLessThan(90);
    expect(comment).toMatch(/\d+ more lines/);
  });

  const changes: Record<string, (fixture: ReturnType<typeof createComponent>) => void> = {
    "a card is added": ({ publish, pushSpec }) => {
      pushSpec(specText("none", "4. `card-d`: four."));
      publish([...ISSUES, issue(16, "card-d: Do four")]);
    },
    "an issue takes over a card": ({ publish }) => {
      publish([...ISSUES.filter(({ number }) => number !== 13), issue(16, "card-c: Do three")]);
    },
    "the spec changes": ({ pushSpec }) => pushSpec(specText("none", "Changed.")),
    "a rule file changes": ({ pushSpec }) => pushSpec(specText("`AGENTS.md`")),
  };
  for (const [name, change] of Object.entries(changes)) {
    test(`an answer to an older version doesn't count: ${name}`, () => {
      const fixture = createComponent();
      const { root } = fixture;
      const old = componentAsk(root, 7);
      change(fixture);
      expect(() => componentAnswer(root, 7, "3", answers(old))).toThrow(/no question with/);
      expect(componentState(root, scopeOf(root))).toBeNull();

      const wt = join(makeTempDir("servo-component-wt-"), "card-b");
      git(root, "worktree", "add", "--no-track", "-b", "feat/card-b", wt, "origin/main");
      registerCurrentWorkspace(wt, { mode: "full", spec: SPEC, card: "card-b, #12" });
      expect(() => start(wt, SPEC)).toThrow(/No green-flag approval covers/);
      expect(load(wt)).toBeNull();
    });
  }

  test("a card that merges after the question doesn't change the code", () => {
    const { root, publish } = createComponent();
    const ask = componentAsk(root, 7);
    publish(ISSUES.map((entry) => (entry.number === 12 ? { ...entry, state: "CLOSED" } : entry)));
    expect(componentAnswer(root, 7, "3", answers(ask)).decision).toBe("approved");
  });

  test("the terminal approves what it showed, or nothing", async () => {
    const { root, pushSpec } = createComponent();
    const terminal = { isTty: true };
    const no = componentConfirm(root, 7, async () => false, terminal);
    await expect(no).rejects.toThrow(/cancelled/);

    const changed = componentConfirm(
      root,
      7,
      async () => {
        pushSpec(specText("none", "Changed."));
        return true;
      },
      terminal,
    );
    await expect(changed).rejects.toThrow(/changed while waiting/);
    expect(componentState(root, scopeOf(root))).toBeNull();

    let summary = "";
    const result = await componentConfirm(
      root,
      7,
      async (text) => {
        summary = text;
        return true;
      },
      terminal,
    );
    expect(result.decision).toBe("approved");
    expect(summary).toContain("`card-b`, #12");
    const { specBlob } = scopeOf(root);
    expect(findApproval(root, "x", SPEC, specBlob, "full", "card-b, #12")?.source).toBe("tty");
  });
});

describe("servo greenflag --component", () => {
  function servo(root: string, args: string[], env: Record<string, string> = {}) {
    const result = Bun.spawnSync([process.execPath, BIN, ...args], {
      cwd: root,
      stdin: "ignore",
      env: { ...process.env, ...env },
    });
    return {
      status: result.exitCode,
      out: result.stdout.toString(),
      err: result.stderr.toString(),
    };
  }

  test("asks, verifies the answer through Orca and needs a terminal otherwise", () => {
    const { root, bin } = createComponent();
    const noTerminal = servo(root, ["greenflag", "--component", "7"]);
    expect(noTerminal.status).toBe(1);
    expect(noTerminal.err).toContain("Interactive TTY confirmation is required");

    const ask = JSON.parse(servo(root, ["greenflag", "--component", "7", "--ask"]).out) as Ask;
    const orca = join(bin, "orca");
    const answer = ["greenflag", "--component", "7", "--item", "3"];
    writeFileSync(orca, "#!/bin/sh\necho 'not running' >&2\nexit 1\n");
    chmodSync(orca, 0o755);
    const offline = servo(root, answer, { ORCA_CLI_COMMAND: orca });
    expect(offline.status).toBe(1);
    expect(offline.err).toContain("Orca can't be read");
    expect(componentState(root, scopeOf(root))).toBe("asked");

    writeFileSync(join(bin, "item.json"), itemJson(ask, "Approve"));
    writeFileSync(orca, `#!/bin/sh\ncat '${join(bin, "item.json")}'\n`);
    const approved = servo(root, answer, { ORCA_CLI_COMMAND: orca });
    expect(JSON.parse(approved.out)).toEqual({
      component: 7,
      code: ask.code,
      decision: "approved",
    });
  });

  test("other combinations print the usage", () => {
    const { root } = createComponent();
    for (const args of [
      ["--component", "7", "--ask", "--item", "3"],
      ["--component", "7", SPEC],
      ["--component", "0"],
      ["--component"],
      ["--component", "7", "--item"],
      ["--component", "7", "--chat"],
    ]) {
      const result = servo(root, ["greenflag", ...args]);
      expect(result.status, args.join(" ")).toBe(1);
      expect(result.err, args.join(" ")).toContain("Usage: servo greenflag");
    }
  });
});
