import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git, head } from "../src/adapters/git.ts";
import {
  componentCode,
  componentState,
  findApproval,
  findLatestBranchApproval,
  lastComponentApproval,
  recordApproval,
  recordComponentAsked,
  recordComponentDecision,
  repoKey,
  requireApproval,
  revokeApproval,
  type ComponentPins,
} from "../src/core/approvals.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createRepo(): string {
  const root = makeTempDir("servo-approvals-");
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(join(root, "README.md"), "# test\n", "utf8");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "init");
  return root;
}

function commitFile(root: string, relPath: string, content: string, message: string): string {
  const fullPath = join(root, relPath);
  mkdirSync(dirname(fullPath), { recursive: true });
  writeFileSync(fullPath, content, "utf8");
  git(root, "add", relPath);
  git(root, "commit", "-m", message);
  return git(root, "rev-parse", `HEAD:${relPath}`).trim();
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-state-");
});

afterEach(() => {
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

describe("approvals ledger", () => {
  test("recordApproval stores full-mode specBlob with allowedRuleFiles and reviewPlan in $SERVO_STATE_HOME/approvals.sqlite", () => {
    const freshStateHome = join(makeTempDir("servo-state-parent-"), "nested-state");
    process.env.SERVO_STATE_HOME = freshStateHome;

    const root = createRepo();
    git(root, "checkout", "-b", "feat/auth");
    const specBlob = commitFile(root, "docs/specs/auth.md", "# Auth Spec v1\n", "add auth spec");
    const planBlob = commitFile(
      root,
      "docs/plans/auth-fast.md",
      "# Fast Plan v1\n",
      "add fast plan",
    );
    const commitSha = head(root);

    const fullRecord = recordApproval({
      root,
      artifactPath: "docs/specs/auth.md",
      mode: "full",
      autoMerge: true,
      reviewPlan: true,
      allowedRuleFiles: ["CLAUDE.md", "AGENTS.md", "CLAUDE.md"],
      source: "tty",
      isTty: true,
    });

    const dbPath = join(freshStateHome, "approvals.sqlite");
    expect(existsSync(dbPath)).toBe(true);
    expect(statSync(freshStateHome).mode & 0o777).toBe(0o700);

    expect(fullRecord).toMatchObject({
      repoRoot: repoKey(root),
      branch: "feat/auth",
      artifactPath: "docs/specs/auth.md",
      artifactBlob: specBlob,
      mode: "full",
      headSha: commitSha,
      autoMerge: true,
      reviewPlan: true,
      allowedRuleFiles: ["AGENTS.md", "CLAUDE.md"],
      source: "tty",
    });

    const fastRecord = recordApproval({
      root,
      artifactPath: "docs/plans/auth-fast.md",
      mode: "fast",
      autoMerge: false,
      source: "chat",
      isTty: false,
    });

    expect(fastRecord).toMatchObject({
      repoRoot: repoKey(root),
      branch: "feat/auth",
      artifactPath: "docs/plans/auth-fast.md",
      artifactBlob: planBlob,
      mode: "fast",
      headSha: commitSha,
      autoMerge: false,
      reviewPlan: false,
      allowedRuleFiles: [],
      source: "chat",
    });

    expect(findApproval(root, "feat/auth", "docs/specs/auth.md", specBlob, "full")).toEqual(
      fullRecord,
    );
    expect(findApproval(root, "feat/auth", "docs/specs/auth.md", specBlob, "fast")).toBeNull();
    expect(findApproval(root, "feat/auth", "docs/plans/auth-fast.md", planBlob, "fast")).toEqual(
      fastRecord,
    );
    expect(requireApproval(root, "feat/auth", "docs/specs/auth.md", specBlob, "full")).toEqual(
      fullRecord,
    );
    expect(requireApproval(root, "feat/auth", "docs/plans/auth-fast.md", planBlob, "fast")).toEqual(
      fastRecord,
    );
    expect(findLatestBranchApproval(root, "feat/auth")).toEqual(fastRecord);
  });

  test("refuses autoMerge: true on non-TTY stdin or chat source", () => {
    const root = createRepo();
    git(root, "checkout", "-b", "feat/automerge");
    const specBlob = commitFile(root, "docs/specs/automerge.md", "# Spec\n", "add spec");

    expect(() =>
      recordApproval({
        root,
        artifactPath: "docs/specs/automerge.md",
        mode: "full",
        autoMerge: true,
        source: "tty",
        isTty: false,
      }),
    ).toThrow(/TTY/i);

    expect(() =>
      recordApproval({
        root,
        artifactPath: "docs/specs/automerge.md",
        mode: "full",
        autoMerge: true,
        source: "chat",
        isTty: true,
      }),
    ).toThrow(/chat/i);

    expect(
      findApproval(root, "feat/automerge", "docs/specs/automerge.md", specBlob, "full"),
    ).toBeNull();

    const chatRecord = recordApproval({
      root,
      artifactPath: "docs/specs/automerge.md",
      mode: "full",
      autoMerge: false,
      source: "chat",
      isTty: false,
    });
    expect(chatRecord.autoMerge).toBe(false);
    expect(chatRecord.source).toBe("chat");
  });

  test("rejects stale approval when specBlob or planBlob changes after green flag", () => {
    const root = createRepo();
    git(root, "checkout", "-b", "feat/stale");
    const specV1 = commitFile(root, "docs/specs/spec.md", "# Spec v1\n", "add spec v1");
    const planV1 = commitFile(root, "docs/plans/plan.md", "# Plan v1\n", "add plan v1");

    recordApproval({
      root,
      artifactPath: "docs/specs/spec.md",
      mode: "full",
      autoMerge: false,
      source: "chat",
    });
    recordApproval({
      root,
      artifactPath: "docs/plans/plan.md",
      mode: "fast",
      autoMerge: false,
      source: "chat",
    });

    // Uncommitted working tree edit does not change committed HEAD blob.
    writeFileSync(join(root, "docs/specs/spec.md"), "# Spec uncommitted\n", "utf8");
    const recordedUncommitted = recordApproval({
      root,
      artifactPath: "docs/specs/spec.md",
      mode: "full",
      autoMerge: false,
      source: "chat",
    });
    expect(recordedUncommitted.artifactBlob).toBe(specV1);

    const specV2 = commitFile(root, "docs/specs/spec.md", "# Spec v2\n", "update spec v2");
    const planV2 = commitFile(root, "docs/plans/plan.md", "# Plan v2\n", "update plan v2");

    expect(specV2).not.toBe(specV1);
    expect(planV2).not.toBe(planV1);
    expect(findApproval(root, "feat/stale", "docs/specs/spec.md", specV2, "full")).toBeNull();
    expect(() => requireApproval(root, "feat/stale", "docs/specs/spec.md", specV2, "full")).toThrow(
      /No green-flag approval/,
    );
    expect(findApproval(root, "feat/stale", "docs/plans/plan.md", planV2, "fast")).toBeNull();
    expect(() => requireApproval(root, "feat/stale", "docs/plans/plan.md", planV2, "fast")).toThrow(
      /No green-flag approval/,
    );
  });

  test("rejects race if HEAD or branch moved before recording approval", () => {
    const root = createRepo();
    git(root, "checkout", "-b", "feat/race");
    const specV1 = commitFile(root, "docs/specs/race.md", "# Race v1\n", "add race v1");
    const headV1 = head(root);
    const specV2 = commitFile(root, "docs/specs/race.md", "# Race v2\n", "update race v2");

    expect(() =>
      recordApproval({
        root,
        artifactPath: "docs/specs/race.md",
        mode: "full",
        autoMerge: false,
        source: "chat",
        expectedBlob: specV1,
      }),
    ).toThrow(/changed while waiting for approval/i);

    expect(() =>
      recordApproval({
        root,
        artifactPath: "docs/specs/race.md",
        mode: "full",
        autoMerge: false,
        source: "chat",
        expectedHead: headV1,
      }),
    ).toThrow(/changed while waiting for approval/i);

    expect(() =>
      recordApproval({
        root,
        artifactPath: "docs/specs/race.md",
        mode: "full",
        autoMerge: false,
        source: "chat",
        expectedBranch: "feat/other",
      }),
    ).toThrow(/changed while waiting for approval/i);

    expect(findApproval(root, "feat/race", "docs/specs/race.md", specV2, "full")).toBeNull();
  });

  test("shares repoKey across linked worktrees and supports revokeApproval and detached HEAD refusal", () => {
    const root = createRepo();
    const wtRoot = join(makeTempDir("servo-wt-"), "linked");
    git(root, "worktree", "add", "-b", "feat/linked", wtRoot, "main");
    const specBlob = commitFile(wtRoot, "docs/specs/linked.md", "# Linked\n", "add linked spec");

    expect(repoKey(wtRoot)).toBe(repoKey(root));
    expect(repoKey(root)).toBe(realpathSync(join(root, ".git")));

    const record = recordApproval({
      root: wtRoot,
      artifactPath: "docs/specs/linked.md",
      mode: "full",
      autoMerge: false,
      source: "chat",
    });

    expect(findApproval(root, "feat/linked", "docs/specs/linked.md", specBlob, "full")).toEqual(
      record,
    );
    expect(findLatestBranchApproval(root, "feat/linked")).toEqual(record);

    revokeApproval(root, "feat/linked", "docs/specs/linked.md");
    expect(
      findApproval(wtRoot, "feat/linked", "docs/specs/linked.md", specBlob, "full"),
    ).toBeNull();
    expect(findLatestBranchApproval(wtRoot, "feat/linked")).toBeNull();

    // Detached HEAD is refused.
    git(wtRoot, "checkout", "--detach", "HEAD");
    expect(() =>
      recordApproval({
        root: wtRoot,
        artifactPath: "docs/specs/linked.md",
        mode: "full",
        autoMerge: false,
        source: "chat",
      }),
    ).toThrow(/detached/i);
  });
});

describe("component approvals", () => {
  const SPEC = "docs/specs/shared.md";
  const PINS: ComponentPins = {
    component: 7,
    specPath: SPEC,
    specBlob: "b".repeat(40),
    cards: [
      { number: 11, key: "card-a" },
      { number: 12, key: "card-b" },
    ],
    ruleFiles: ["AGENTS.md"],
  };
  const answer = { label: "Approve", item: "3", questionEvent: "e35", answerEvent: "e39" };
  const byPhone = (approved: boolean) => ({ source: "phone" as const, approved, answer });
  const find = (root: string, card?: string) =>
    findApproval(root, "feat/a", SPEC, PINS.specBlob, "full", card);

  test("a component approval covers its listed cards and nothing else", () => {
    const root = createRepo();
    expect(recordComponentDecision(root, PINS, byPhone(true))).toBe("approved");

    expect(find(root, "card-a, #11")).toMatchObject({
      component: 7,
      autoMerge: true,
      reviewPlan: false,
      allowedRuleFiles: ["AGENTS.md"],
      source: "phone",
    });
    for (const card of ["card-c, #13", "card-a, #12", "card-a", "#11", undefined]) {
      expect(find(root, card), String(card)).toBeNull();
    }
    const card = "card-a, #11";
    expect(findApproval(root, "feat/a", SPEC, "c".repeat(40), "full", card)).toBeNull();
    expect(findApproval(root, "feat/a", "docs/x.md", PINS.specBlob, "full", card)).toBeNull();
    expect(findApproval(root, "feat/a", SPEC, PINS.specBlob, "fast", card)).toBeNull();
    expect(findApproval(createRepo(), "feat/a", SPEC, PINS.specBlob, "full", card)).toBeNull();
  });

  test("a version that was only asked or declined approves nothing", () => {
    const root = createRepo();
    recordComponentAsked(root, PINS);
    expect(componentState(root, PINS)).toBe("asked");
    expect(find(root, "card-a, #11")).toBeNull();
    expect(recordComponentDecision(root, PINS, byPhone(false))).toBe("declined");
    expect(componentState(root, PINS)).toBe("declined");
    expect(find(root, "card-a, #11")).toBeNull();
    expect(lastComponentApproval(root, 7, SPEC)).toBeNull();
  });

  test("Not now never removes an approval, and an approval replaces Not now", () => {
    const root = createRepo();
    recordComponentDecision(root, PINS, byPhone(false));
    expect(recordComponentDecision(root, PINS, { source: "tty", isTty: true })).toBe("approved");
    expect(recordComponentDecision(root, PINS, byPhone(false))).toBe("approved");
    expect(find(root, "card-a, #11")?.source).toBe("tty");
  });

  test("asking again leaves a declined or an approved version as it is", () => {
    const root = createRepo();
    for (const approved of [false, true]) {
      const state = recordComponentDecision(root, PINS, byPhone(approved));
      recordComponentAsked(root, PINS);
      expect(componentState(root, PINS)).toBe(state);
    }
  });

  test("the branch's own approval comes first", () => {
    const root = createRepo();
    git(root, "checkout", "-b", "feat/a");
    const specBlob = commitFile(root, SPEC, "# Shared\n", "add spec");
    const chat = { root, artifactPath: SPEC, mode: "full", autoMerge: false } as const;
    recordApproval({ ...chat, source: "chat" });
    recordComponentDecision(root, { ...PINS, specBlob }, byPhone(true));
    const found = findApproval(root, "feat/a", SPEC, specBlob, "full", "card-a, #11");
    expect(found?.autoMerge).toBe(false);
  });

  test("a terminal approval of a component needs a terminal", () => {
    const root = createRepo();
    expect(() => recordComponentDecision(root, PINS, { source: "tty", isTty: false })).toThrow(
      /Interactive TTY confirmation is required/,
    );
    expect(componentState(root, PINS)).toBeNull();
  });

  test("a ledger from before component approvals still works", () => {
    const root = createRepo();
    const db = new Database(join(process.env.SERVO_STATE_HOME!, "approvals.sqlite"));
    db.exec(`CREATE TABLE approvals (
      repo_root TEXT NOT NULL, branch TEXT NOT NULL, artifact_path TEXT NOT NULL,
      artifact_blob TEXT NOT NULL, mode TEXT NOT NULL CHECK (mode IN ('full', 'fast')),
      head_sha TEXT NOT NULL, auto_merge INTEGER NOT NULL, review_plan INTEGER NOT NULL,
      allowed_rule_files TEXT NOT NULL,
      source TEXT NOT NULL CHECK (source IN ('tty', 'chat')), granted_at TEXT NOT NULL,
      PRIMARY KEY (repo_root, branch, artifact_path, artifact_blob, mode))`);
    db.prepare("INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      ...[repoKey(root), "feat/old", SPEC, PINS.specBlob, "full", "head", 1, 0, "[]", "tty", "t"],
    );
    db.close();

    const old = () => findApproval(root, "feat/old", SPEC, PINS.specBlob, "full", "card-a, #11");
    expect(old()?.source).toBe("tty");
    expect(find(root, "card-a, #11")).toBeNull();
    expect(componentState(root, PINS)).toBeNull();
    recordComponentDecision(root, PINS, byPhone(true));
    expect(find(root, "card-a, #11")?.source).toBe("phone");
    expect(old()?.source).toBe("tty");
  });

  test("a ledger that holds only component approvals is read", () => {
    const root = createRepo();
    recordComponentDecision(root, PINS, byPhone(true));
    const db = new Database(join(process.env.SERVO_STATE_HOME!, "approvals.sqlite"));
    // A row is stored under the whole hash, because two versions can share the short code.
    expect(db.prepare("SELECT length(digest) AS n FROM component_approvals").get()).toEqual({
      n: 64,
    });
    db.exec("DROP TABLE approvals");
    db.close();
    expect(find(root, "card-a, #11")?.autoMerge).toBe(true);
  });

  test("the code changes with each pinned value and not with the order of the cards", () => {
    const root = createRepo();
    const code = componentCode(root, PINS);
    expect(componentCode(root, { ...PINS, cards: PINS.cards.toReversed() })).toBe(code);
    const others: Partial<ComponentPins>[] = [
      { component: 8 },
      { specPath: "docs/specs/other.md" },
      { specBlob: "c".repeat(40) },
      { cards: [...PINS.cards, { number: 13, key: "card-c" }] },
      { cards: [PINS.cards[0]!, { number: 12, key: "card-x" }] },
      { ruleFiles: [] },
    ];
    const codes = others.map((change) => componentCode(root, { ...PINS, ...change }));
    expect(new Set([code, ...codes, componentCode(createRepo(), PINS)]).size).toBe(8);
  });
});
