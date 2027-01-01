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
import { dirname, join, resolve } from "node:path";

import { componentScope } from "../src/adapters/board.ts";
import { git, head } from "../src/adapters/git.ts";
import type { OrcaRunner } from "../src/adapters/orca.ts";
import { componentState, findApproval } from "../src/core/approvals.ts";
import type { Ask } from "../src/core/ask.ts";
import { componentAsk, specPrAnswer, specPrAsk } from "../src/core/component.ts";
import { loadBaseConfig } from "../src/core/config.ts";
import { acquireLease, listLeases } from "../src/core/resources.ts";

const SPEC = "docs/specs/shared.md";
const PR = 31;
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

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function specText(extra = ""): string {
  const items = ["1. `card-a`: one.", "2. `card-b`: two."];
  return ["# Shared Spec", "", "## Must", "", ...items, extra, ""].join("\n");
}

function write(root: string, path: string, content: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), content);
}

function commit(root: string, message: string): string {
  git(root, "add", "-A");
  git(root, "commit", "-m", message);
  return head(root);
}

/** A component #7 whose spec is on `main`, and a pull request #31 that changes it. */
function createSpecPr(change: (root: string) => void = () => {}) {
  const origin = makeTempDir("servo-spec-pr-origin-");
  git(origin, "init", "--bare", "-b", "main");
  const clone = (): string => {
    const root = makeTempDir("servo-spec-pr-repo-");
    git(root, "init", "-b", "main");
    git(root, "config", "user.name", "Test User");
    git(root, "config", "user.email", "test@example.com");
    git(root, "remote", "add", "origin", origin);
    return root;
  };
  const root = clone();
  write(root, ".servo/config.toml", CONFIG);
  write(root, "src/code.ts", "export const code = 1;\n");
  write(root, "AGENTS.md", "# Rules\n");
  write(root, "docs/specs/other.md", "# Other\n");
  write(root, SPEC, specText());
  commit(root, "initial");
  git(root, "push", "-u", "origin", "main");

  const author = clone();
  git(author, "pull", "-q", "origin", "main");
  const bin = makeTempDir("servo-spec-pr-bin-");
  const save = (name: string, value: unknown): void =>
    writeFileSync(join(bin, name), JSON.stringify(value));
  const pr = {
    number: PR,
    url: `https://github.com/octocat/demo/pull/${PR}`,
    state: "OPEN",
    isDraft: false,
    isCrossRepository: false,
    baseRefName: "main",
    headRefOid: "",
    mergeable: "MERGEABLE",
  };
  const setPr = (patch: Partial<typeof pr>): void => save("pr.json", Object.assign(pr, patch));
  const setCi = (status: string, conclusion: string | null): void =>
    save("runs.json", [{ databaseId: 5, headSha: pr.headRefOid, status, conclusion, attempt: 1 }]);
  /** Push what the author's checkout has now as the pull request's newest commit. */
  const pushPr = (message: string): void => {
    const headRefOid = commit(author, message);
    git(author, "push", "-q", "origin", `+HEAD:refs/pull/${PR}/head`);
    setPr({ headRefOid });
    setCi("completed", "success");
  };
  const names = (labels: string[]) => ({ nodes: labels.map((name) => ({ name })) });
  const cards = ["card-a", "card-b"].map((key, i) => ({
    number: 11 + i,
    title: `${key}: Do it`,
    state: "OPEN",
    body: "",
    labels: names([]),
  }));
  save("component.json", {
    data: {
      repository: {
        issue: {
          number: 7,
          title: "Sharing",
          body: `**Spec:** ${SPEC}`,
          labels: names(["component"]),
          comments: { nodes: [] },
          subIssues: { totalCount: cards.length, nodes: cards },
        },
      },
    },
  });
  // Merging needs the commit that --match-head-commit names, as on GitHub.
  writeFileSync(
    join(bin, "gh"),
    `#!/bin/sh
cd '${root}' || exit 1
echo "$*" >> '${bin}/calls.log'
case "$1 $2" in
  "repo view") echo '{"owner":{"login":"octocat"},"name":"demo"}' ;;
  "pr view") cat '${bin}/pr.json' ;;
  "run list") cat '${bin}/runs.json' ;;
  "pr merge")
    grep -q "\\"headRefOid\\":\\"$6\\"" '${bin}/pr.json' || { echo 'head moved' >&2; exit 1; }
    [ ! -x '${bin}/before-merge' ] || '${bin}/before-merge' || exit 1
    git fetch -q origin main && tree=$(git merge-tree --write-tree origin/main "$6") || exit 1
    git push -q origin "$(git commit-tree "$tree" -p origin/main -p "$6" -m merge)":refs/heads/main || exit 1
    sed 's/"OPEN"/"MERGED"/' '${bin}/pr.json' > '${bin}/pr.tmp' && mv '${bin}/pr.tmp' '${bin}/pr.json' ;;
  *) cat '${bin}/component.json' ;;
esac
`,
  );
  chmodSync(join(bin, "gh"), 0o755);
  process.env.PATH = `${bin}:${savedPath ?? ""}`;

  write(author, SPEC, specText("The owner chose blue."));
  change(author);
  pushPr("change the spec");
  const scope = () => {
    git(root, "fetch", "-q", "origin", "main");
    return componentScope(root, 7, loadBaseConfig(root));
  };
  return {
    root,
    author,
    bin,
    scope,
    pushPr,
    setPr,
    setCi,
    pushMain: (path: string, content: string): void => {
      git(root, "pull", "-q", "origin", "main");
      write(root, path, content);
      commit(root, `change ${path}`);
      git(root, "push", "-q", "origin", "main");
    },
    merges: (): string[] =>
      readFileSync(join(bin, "calls.log"), "utf8")
        .split("\n")
        .filter((line) => line.startsWith("pr merge")),
    /** Nothing was merged, and neither version of the spec is approved. */
    expectUntouched: (): void => {
      const calls = readFileSync(join(bin, "calls.log"), "utf8");
      expect(calls).not.toContain("pr merge");
      const { specBlob } = scope();
      const merged = git(author, "rev-parse", `HEAD:${SPEC}`).trim();
      for (const blob of [specBlob, merged]) {
        expect(findApproval(root, "x", SPEC, blob, "full", "card-a, #11")).toBeNull();
      }
    },
  };
}

function itemJson(ask: Ask, text: string, actor = "owner"): string {
  const questions = [{ prompt: ask.question, options: ask.options }];
  const events = [
    { id: "e1", actor: { kind: "bot" }, data: { text: "…", ask: { questions } } },
    { id: "e2", actor: { kind: actor }, data: { text, answers: "e1" } },
  ];
  return JSON.stringify({ ok: true, result: { events } });
}

function answers(ask: Ask, text = "Approve", actor = "owner"): { runner: OrcaRunner } {
  return { runner: () => ({ ok: true, stdout: itemJson(ask, text, actor), stderr: "" }) };
}

beforeEach(() => {
  savedPath = process.env.PATH;
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-spec-pr-state-");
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

describe("a spec pull request that one answer merges and approves", () => {
  test("the question shows the change, and Approve merges that commit and approves its version", () => {
    const { root, author, scope, merges } = createSpecPr((dir) =>
      write(dir, "docs/specs/other.md", "# Other\n\nAlso blue.\n"),
    );
    const ask = specPrAsk(root, 7, PR);
    expect(ask.question).toBe(`Merge PR #31 and approve component #7, version ${ask.code}?`);
    expect(ask.options.map(({ label }) => label)).toEqual(["Approve", "Not now"]);
    for (const text of [
      "https://github.com/octocat/demo/pull/31",
      head(author).slice(0, 8),
      "`docs/specs/other.md`",
      "`card-b`, #12",
    ]) {
      expect(ask.comment).toContain(text);
    }
    expect(merges()).toEqual([]);

    expect(specPrAnswer(root, 7, PR, "3", answers(ask))).toEqual({
      component: 7,
      code: ask.code,
      decision: "approved",
    });
    expect(merges()).toEqual([`pr merge 31 --merge --match-head-commit ${head(author)}`]);
    const { specBlob } = scope();
    expect(specBlob).toBe(git(author, "rev-parse", `HEAD:${SPEC}`).trim());
    expect(findApproval(root, "x", SPEC, specBlob, "full", "card-a, #11")).toMatchObject({
      autoMerge: true,
      source: "phone",
    });
    expect(listLeases(root, { all: true }).exclusive).toEqual([]);
  });

  test("Not now merges nothing, and this version isn't asked about again", () => {
    const { root, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    expect(specPrAnswer(root, 7, PR, "3", answers(ask, "Not now")).decision).toBe("declined");
    expectUntouched();
    expect(() => specPrAsk(root, 7, PR)).toThrow(/answered "Not now"/);
  });

  const wrongAnswers: [string, (ask: Ask) => { runner: OrcaRunner }, RegExp][] = [
    ["a bot's answer", (ask) => answers(ask, "Approve", "bot"), /no answer from the owner/],
    ["free text", (ask) => answers(ask, "Approve it"), /isn't one of the offered answers/],
    [
      "an answer to another question",
      (ask) => answers({ ...ask, question: "Approve component #7, version 00000000?" }),
      /no question with code/,
    ],
    [
      "an Orca that can't be read",
      () => ({ runner: () => ({ ok: false, stdout: "", stderr: "off" }) }),
      /Orca can't be read/,
    ],
  ];
  test.each(wrongAnswers)("%s merges and approves nothing", (_, runner, refusal) => {
    const { root, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    expect(() => specPrAnswer(root, 7, PR, "3", runner(ask))).toThrow(refusal);
    expectUntouched();
  });

  test("the answer covers only the commit it was asked about, even with the same spec", () => {
    const { root, author, pushPr, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    write(author, "docs/specs/other.md", "# Other\n\nLater.\n");
    pushPr("one more commit");
    expect(() => specPrAnswer(root, 7, PR, "3", answers(ask))).toThrow(/no question with code/);
    expectUntouched();
  });

  test("the answer doesn't cover a spec that the default branch changed meanwhile", () => {
    const { root, pushMain, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    pushMain(SPEC, specText().replace("# Shared Spec", "# Shared Spec, newer"));
    expect(() => specPrAnswer(root, 7, PR, "3", answers(ask))).toThrow(/no question with code/);
    expectUntouched();
  });

  test("other changes of the default branch don't need a new answer", () => {
    const { root, pushMain } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    pushMain("src/code.ts", "export const code = 2;\n");
    expect(specPrAnswer(root, 7, PR, "3", answers(ask)).decision).toBe("approved");
  });

  test("a spec that changes between the check and the merge isn't approved, then or later", () => {
    const { root, author, bin, scope, merges } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    const other = makeTempDir("servo-spec-pr-other-");
    git(other, "clone", "-q", git(root, "remote", "get-url", "origin").trim(), ".");
    git(other, "config", "user.name", "Other User");
    git(other, "config", "user.email", "other@example.com");
    write(other, SPEC, specText().replace("# Shared Spec", "# Shared Spec, newer"));
    commit(other, "change the spec too");
    writeFileSync(
      join(bin, "before-merge"),
      `#!/bin/sh\ncd '${other}' && git push -q origin main\n`,
    );
    chmodSync(join(bin, "before-merge"), 0o755);

    const answer = () => specPrAnswer(root, 7, PR, "3", answers(ask));
    expect(answer).toThrow(/is merged, but component #7 changed meanwhile/);
    expect(merges()).toHaveLength(1);
    const merged = scope();
    expect(merged.specBlob).not.toBe(git(author, "rev-parse", `HEAD:${SPEC}`).trim());
    expect(answer).toThrow(/no question with code/);
    expect(componentState(root, merged)).toBeNull();
    expect(findApproval(root, "x", SPEC, merged.specBlob, "full", "card-a, #11")).toBeNull();
  });

  const refusedFiles: [string, (root: string) => void, RegExp][] = [
    ["code", (dir) => write(dir, "src/code.ts", "export {};\n"), /src\/code\.ts/],
    ["a rule file", (dir) => write(dir, "AGENTS.md", "# No rules\n"), /AGENTS\.md/],
    [
      "code that moves into the specs folder",
      (dir) => git(dir, "mv", "src/code.ts", "docs/specs/code.ts"),
      /src\/code\.ts/,
    ],
    ["a folder with a similar name", (dir) => write(dir, "docs/specs2/a.md", "a\n"), /specs2/],
    ["a symlink", (dir) => symlinkSync("../../AGENTS.md", join(dir, "docs/specs/l.md")), /l\.md/],
  ];
  test.each(refusedFiles)("a PR that also changes %s isn't asked about", (_, change, file) => {
    const { root, expectUntouched } = createSpecPr(change);
    expect(() => specPrAsk(root, 7, PR)).toThrow(file);
    expectUntouched();
  });

  test("a file that comes after the question is refused, whatever the answer says", () => {
    const { root, author, pushPr, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    write(author, "src/code.ts", "export {};\n");
    pushPr("sneak in code");
    expect(() => specPrAnswer(root, 7, PR, "3", answers(ask))).toThrow(/src\/code\.ts/);
    expectUntouched();
  });

  test("CI must be green for the question and again for the merge", () => {
    const { root, setCi, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    for (const [state, conclusion] of [
      ["completed", "failure"],
      ["in_progress", null],
    ] as const) {
      setCi(state, conclusion);
      expect(() => specPrAsk(root, 7, PR)).toThrow(/CI/);
      expect(() => specPrAnswer(root, 7, PR, "3", answers(ask))).toThrow(/CI/);
    }
    expectUntouched();
  });

  test("a PR that Servo may not merge is refused with its cause", () => {
    const { root, author, setPr, pushPr, expectUntouched } = createSpecPr();
    for (const [patch, cause] of [
      [{ isCrossRepository: true }, /fork/],
      [{ isCrossRepository: false, baseRefName: "next" }, /doesn't target main/],
      [{ baseRefName: "main", isDraft: true }, /draft/],
      [{ isDraft: false, state: "CLOSED" }, /closed/],
    ] as const) {
      setPr(patch);
      expect(() => specPrAsk(root, 7, PR)).toThrow(cause);
    }
    setPr({ state: "OPEN" });
    write(author, SPEC, specText());
    write(author, "docs/specs/other.md", "# Other\n\nOnly this.\n");
    pushPr("leave the component's spec alone");
    expect(() => specPrAsk(root, 7, PR)).toThrow(/doesn't change docs\/specs\/shared\.md/);
    expectUntouched();
  });

  test("it waits while another worktree is landing, and the answer still counts later", () => {
    const { root, expectUntouched } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    const other = join(makeTempDir("servo-spec-pr-wt-"), "other");
    git(root, "worktree", "add", "-q", "-b", "feat/other", other, "origin/main");
    acquireLease(other, "land");
    expect(() => specPrAnswer(root, 7, PR, "3", answers(ask))).toThrow(/land/);
    expectUntouched();
  });

  test("a card that is landing keeps its own lease", () => {
    const { root } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    acquireLease(root, "land");
    specPrAnswer(root, 7, PR, "3", answers(ask));
    expect(listLeases(root, { all: true }).exclusive).toHaveLength(1);
  });

  test("a stop between the merge and the approval is made up for by the same answer", () => {
    const { root, scope, merges } = createSpecPr();
    const ask = specPrAsk(root, 7, PR);
    git(root, "fetch", "-q", "origin", `refs/pull/${PR}/head`);
    const oid = git(root, "rev-parse", "FETCH_HEAD").trim();
    Bun.spawnSync(["gh", "pr", "merge", "31", "--merge", "--match-head-commit", oid], {
      env: process.env,
    });
    expect(componentState(root, scope())).toBeNull();
    expect(specPrAnswer(root, 7, PR, "3", answers(ask)).decision).toBe("approved");
    expect(merges()).toHaveLength(1);
    expect(componentState(root, scope())).toBe("approved");
  });

  test("when the owner merges by hand without an answer, the version is asked about as usual", () => {
    const { root, scope, setPr, pushMain } = createSpecPr();
    specPrAsk(root, 7, PR);
    pushMain(SPEC, specText("The owner chose blue."));
    setPr({ state: "MERGED" });
    expect(componentState(root, scope())).toBeNull();
    expect(() => specPrAsk(root, 7, PR)).toThrow(/merged/);
    expect(componentAsk(root, 7).question).toContain("Approve component #7");
  });
});

describe("servo greenflag --component <n> --pr <pr>", () => {
  function servo(root: string, args: string[], env: Record<string, string> = {}) {
    const result = Bun.spawnSync([process.execPath, BIN, "greenflag", ...args], {
      cwd: root,
      stdin: "ignore",
      env: { ...process.env, ...env },
    });
    return { out: result.stdout.toString(), err: result.stderr.toString() };
  }

  test("asks, and reads the answer through Orca", () => {
    const { root, bin, merges } = createSpecPr();
    const flags = ["--component", "7", "--pr", "31"];
    const ask = JSON.parse(servo(root, [...flags, "--ask"]).out) as Ask;
    writeFileSync(join(bin, "item.json"), itemJson(ask, "Approve"));
    writeFileSync(join(bin, "orca"), `#!/bin/sh\ncat '${bin}/item.json'\n`);
    chmodSync(join(bin, "orca"), 0o755);
    const env = { ORCA_CLI_COMMAND: join(bin, "orca") };
    const { out } = servo(root, [...flags, "--item", "3"], env);
    expect(JSON.parse(out).decision).toBe("approved");
    expect(merges()).toHaveLength(1);

    for (const args of [flags, [...flags, "--item"], ["--component", "7", "--pr", "x", "--ask"]]) {
      expect(servo(root, args).err).toContain("Usage: servo greenflag");
    }
    expect(existsSync(join(root, ".servo/run.json"))).toBe(false);
  });
});
