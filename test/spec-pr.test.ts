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
import { mergeAnswer, mergeAsk } from "../src/core/merge.ts";
import { acquireLease, listLeases, releaseLease } from "../src/core/resources.ts";
import { save, type Run } from "../src/core/run.ts";
import { registerCurrentWorkspace, stateDirectory } from "../src/core/workspace.ts";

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
  "pr list") [ -f '${bin}/delivered' ] && echo "[$(cat '${bin}/pr.json')]" || echo '[]' ;;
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

/** A delivery of this repository in a worktree of its own. */
function createDelivery(root: string, change: Partial<Run>): string {
  const worktree = join(makeTempDir("servo-spec-pr-wt-"), "other");
  git(root, "worktree", "add", "-q", "-b", "feat/other", worktree, "origin/main");
  registerCurrentWorkspace(worktree, { mode: "full", card: "other, #12" });
  save(worktree, {
    mode: "full",
    allowedRuleFiles: [],
    reviewPlan: false,
    planReviewed: false,
    autoMerge: true,
    branch: "feat/other",
    base: head(worktree),
    start: head(worktree),
    head: head(worktree),
    rounds: {
      plan: { heads: [], limit: 3 },
      ci: { heads: [], limit: 3 },
      review: { heads: [], limit: 2 },
    },
    notes: [],
    ci: null,
    review: null,
    done: false,
    ...change,
  });
  return worktree;
}

describe("servo merge, for a pull request that no delivery owns", () => {
  const withCode = (dir: string): void => write(dir, "src/code.ts", "export const code = 2;\n");
  const PR_44 = { number: 44, url: "https://github.com/octocat/demo/pull/44" };

  test("merges the commit in the question after the owner's answer, and frees the lock", () => {
    const { root, author, merges } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    expect(ask.question).toBe(`Merge PR #31, version ${ask.code}?`);
    for (const text of ["/pull/31", head(author).slice(0, 8), "`src/code.ts`"]) {
      expect(ask.comment).toContain(text);
    }
    expect(merges()).toEqual([]);
    const result = { pr: PR, commit: head(author), merged: true };
    expect(mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toMatchObject(result);
    expect(merges()).toEqual([`pr merge 31 --merge --match-head-commit ${head(author)}`]);
    expect(listLeases(root, { all: true }).exclusive).toEqual([]);
    expect(mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toMatchObject(result);
    expect(merges()).toHaveLength(1);
  });

  test("merges nothing without the owner's own answer to this commit", () => {
    const { root, author, pushPr, expectUntouched } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    expect(mergeAnswer(root, PR, "3", answers(ask, "Not now")).merged).toBe(false);
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "Merge", "bot"))).toThrow(/no answer/);
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "ok"))).toThrow(/offered answers/);
    write(author, "src/code.ts", "export const code = 3;\n");
    pushPr("one more commit");
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toThrow(/no question with/);
    expectUntouched();
  });

  test("waits while another PR is landing and names it, and the answer still counts later", () => {
    const { root, merges } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    const other = createDelivery(root, { pr: PR_44 });
    acquireLease(other, "land");
    const refusal = /PR #44 \(feat\/other\) is landing.*another CI run/;
    expect(() => mergeAsk(root, PR)).toThrow(refusal);
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toThrow(refusal);
    expect(merges()).toEqual([]);
    releaseLease(other, "land");
    expect(mergeAnswer(root, PR, "3", answers(ask, "Merge")).merged).toBe(true);
  });

  test("a card that is landing doesn't merge another PR past itself", () => {
    const { root, merges } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    const landing = { reviewed: "", laps: 0, fixed: [] };
    const own = createDelivery(root, { pr: PR_44, landing });
    acquireLease(own, "land");
    expect(() => mergeAnswer(own, PR, "3", answers(ask, "Merge"))).toThrow(/PR #44/);
    expect(merges()).toEqual([]);
  });

  test("leaves a delivery's own PR to servo land, also before the run knows its PR", () => {
    const { root, bin, expectUntouched } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    const other = createDelivery(root, {});
    writeFileSync(join(bin, "delivered"), "");
    expect(() => mergeAsk(root, PR)).toThrow(/delivery of feat\/other, so only servo land/);
    expect(() => mergeAnswer(other, PR, "3", answers(ask, "Merge"))).toThrow(/only servo land/);
    expectUntouched();
  });

  test("knows a delivery's PR also if its worktree isn't registered", () => {
    const { root, expectUntouched } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    const pr = { number: PR, url: `https://github.com/octocat/demo/pull/${PR}` };
    rmSync(join(stateDirectory(createDelivery(root, { pr })), "phase.json"));
    expect(() => mergeAsk(root, PR)).toThrow(/delivery of feat\/other, so only servo land/);
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toThrow(/only servo land/);
    expectUntouched();
  });

  test("names every rule file as one, and merges them only after the answer to that commit", () => {
    const skills = Array.from({ length: 40 }, (_, i) => `.servo/skills/s${i}/SKILL.md`);
    const { root, author, merges, pushPr, expectUntouched } = createSpecPr((dir) => {
      withCode(dir);
      for (const path of ["AGENTS.md", ...skills]) {
        write(dir, path, "# New rules\n");
      }
      for (let i = 0; i < 40; i += 1) {
        write(dir, `src/more-${i}.ts`, "export {};\n");
      }
    });
    const ask = mergeAsk(root, PR);
    const [rules = "", others = ""] = ask.comment.split("Its other files:");
    expect(rules).toContain("It changes 41 rule files");
    for (const path of ["AGENTS.md", ...skills]) {
      expect(rules).toContain(`- \`${path}\``);
      expect(others).not.toContain(path);
    }
    expect(others).toContain("- and 12 more");

    write(author, "AGENTS.md", "# Other rules\n");
    pushPr("one more commit");
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toThrow(/no question with/);
    expectUntouched();
    const again = mergeAsk(root, PR);
    expect(mergeAnswer(root, PR, "3", answers(again, "Merge")).merged).toBe(true);
    expect(merges()).toHaveLength(1);
  });

  test("an answer doesn't count for a file that became a rule file after the question", () => {
    const { root, pushMain, expectUntouched } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    pushMain(".servo/config.toml", `${CONFIG}\n[paths]\nprotected_rules = ["src/code.ts"]\n`);
    expect(() => mergeAnswer(root, PR, "3", answers(ask, "Merge"))).toThrow(/no question with/);
    expectUntouched();
  });

  test.each(["a`b.md", "a\n\nIt changes nothing else.md", "a\u202eb.md"])(
    "refuses a file whose name could change the text of the question: %j",
    (name) => {
      const { root, expectUntouched } = createSpecPr((dir) => write(dir, name, "x\n"));
      expect(() => mergeAsk(root, PR)).toThrow(/name.*by hand/);
      expectUntouched();
    },
  );

  test("leaves forbidden paths to the owner, also if they are rule files too", () => {
    const { root, pushMain, expectUntouched } = createSpecPr((dir) => {
      write(dir, "AGENTS.md", "# No rules\n");
      write(dir, ".mcp.json", "{}\n");
    });
    const ask = /by hand: \.mcp\.json\.$/;
    expect(() => mergeAsk(root, PR)).toThrow(ask);
    pushMain(".servo/config.toml", `${CONFIG}\n[paths]\nprotected_rules = [".mcp.json"]\n`);
    expect(() => mergeAsk(root, PR)).toThrow(ask);
    expectUntouched();
  });

  test("matches protected_rules as a delivery does, with git's patterns", () => {
    const { root, pushMain } = createSpecPr(withCode);
    const paths = 'protected_rules = ["*/code.ts"]\nforbidden_delivery = []';
    pushMain(".servo/config.toml", `${CONFIG}\n[paths]\n${paths}\n`);
    expect(mergeAsk(root, PR).comment).toMatch(/1 rule file[^]*- `src\/code\.ts`[^]*other files/);
  });

  test("needs green CI and no conflict, for the question and again for the merge", () => {
    const { root, setCi, pushMain, expectUntouched } = createSpecPr(withCode);
    const ask = mergeAsk(root, PR);
    const answer = () => mergeAnswer(root, PR, "3", answers(ask, "Merge"));
    setCi("completed", "failure");
    expect(() => mergeAsk(root, PR)).toThrow(/CI hasn't passed/);
    expect(answer).toThrow(/CI hasn't passed/);
    setCi("completed", "success");
    pushMain("src/code.ts", "export const code = 9;\n");
    expect(() => mergeAsk(root, PR)).toThrow(/conflict with main/);
    expect(answer).toThrow(/conflict with main/);
    expectUntouched();
  });

  test("the command never merges without a question and its item", () => {
    const { root } = createSpecPr(withCode);
    const run = (...args: string[]): string =>
      Bun.spawnSync([process.execPath, BIN, "merge", ...args], {
        cwd: root,
        env: process.env,
      }).stderr.toString();
    for (const args of [[], ["31"], ["31", "--item"], ["x", "--ask"], ["31", "--ask", "3"]]) {
      expect(run(...args)).toContain("Usage: servo merge");
    }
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
