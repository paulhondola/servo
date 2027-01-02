import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { branch, git } from "../src/adapters/git.ts";
import {
  acquireClaim,
  currentClaim,
  releaseClaim,
  unguarded,
  withClaim,
} from "../src/core/claim.ts";
import { LEAN_SETTINGS_PATH, writeLeanSettings } from "../src/core/lean.ts";
import {
  archiveDirectory,
  bindWorkspacePlan,
  bindWorkspaceSpec,
  commonGitDir,
  defaultWorkspaceHome,
  ensureWorkspace,
  gitDir,
  listWorkspaces,
  parsePhaseName,
  phaseWorkspace,
  registerCurrentWorkspace,
  removeWorkspace,
  renameWorkspace,
  stateDirectory,
  workspaceRoots,
} from "../src/core/workspace.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createRepoWithOrigin(): { bare: string; main: string } {
  const bare = makeTempDir("servo-bare-");
  const main = makeTempDir("servo-main-");
  git(bare, "init", "--bare", "-b", "main");
  git(main, "init", "-b", "main");
  git(main, "config", "user.name", "Test User");
  git(main, "config", "user.email", "test@example.com");
  writeFileSync(join(main, "README.md"), "# test\n", "utf8");
  git(main, "add", "README.md");
  git(main, "commit", "-m", "init");
  git(main, "remote", "add", "origin", bare);
  git(main, "push", "-u", "origin", "main");
  git(main, "fetch", "origin", "main");
  return { bare, main };
}

function writeArchiveEntry(root: string, filename: string, payload: Record<string, unknown>): void {
  const dir = archiveDirectory(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, filename), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
}

function writeRunFile(
  root: string,
  payload: Record<string, unknown> = { status: "running" },
): void {
  const dir = stateDirectory(root);
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "run.json"), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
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

describe("workspace lifecycle and registration", () => {
  test("registerCurrentWorkspace refuses a card that would add lines to a brief", () => {
    const { main } = createRepoWithOrigin();
    const wsRoot = join(makeTempDir("servo-orca-"), "card-a");
    git(main, "worktree", "add", "-b", "feat/card-a", wsRoot, "main");
    expect(() =>
      registerCurrentWorkspace(wsRoot, { card: "card-a, #11\n- **spec:** other" }),
    ).toThrow(/single line/);
    expect(phaseWorkspace(wsRoot)).toBeNull();
  });

  test("registerCurrentWorkspace adopts an externally created Orca worktree on <kind>/<slug> and stores mode, spec, and card atomically in servo-delivery/phase.json", () => {
    const { main } = createRepoWithOrigin();
    const wsRoot = join(makeTempDir("servo-orca-"), "orca-ws");
    git(main, "worktree", "add", "-b", "feat/orca-ws", wsRoot, "main");
    const resolvedWs = realpathSync(wsRoot);

    const registered = registerCurrentWorkspace(wsRoot, {
      mode: "full",
      spec: "docs/specs/orca-ws.md",
      card: "orca-ws",
    });

    expect(registered.phase).toBe("orca-ws");
    expect(registered.branch).toBe("feat/orca-ws");
    expect(registered.root).toBe(resolvedWs);
    expect(registered.gitDir).toBe(gitDir(resolvedWs));
    expect(registered.mode).toBe("full");
    expect(registered.spec).toBe("docs/specs/orca-ws.md");
    expect(registered.card).toBe("orca-ws");
    expect(Number.isNaN(Date.parse(registered.createdAt))).toBe(false);
    expect(branch(wsRoot)).toBe("feat/orca-ws");
    expect(stateDirectory(wsRoot)).toBe(join(gitDir(wsRoot), "servo-delivery"));
    expect(archiveDirectory(main)).toBe(join(commonGitDir(main), "servo-delivery", "archive"));

    const raw = JSON.parse(
      readFileSync(join(stateDirectory(wsRoot), "phase.json"), "utf8"),
    ) as Record<string, unknown>;
    expect(raw.phase).toBe("orca-ws");
    expect(raw.branch).toBe("feat/orca-ws");
    expect(raw.mode).toBe("full");
    expect(raw.spec).toBe("docs/specs/orca-ws.md");
    expect(raw.card).toBe("orca-ws");
    expect(typeof raw.createdAt).toBe("string");

    const loaded = phaseWorkspace(wsRoot);
    expect(loaded).toEqual(registered);

    const listed = listWorkspaces(main);
    expect(listed).toEqual([registered]);
    expect(workspaceRoots(main).map((p) => realpathSync(p))).toContain(resolvedWs);

    // Re-registering preserves createdAt and allows updating optional fields cleanly.
    const updated = registerCurrentWorkspace(wsRoot, { mode: "fast" });
    expect(updated.createdAt).toBe(registered.createdAt);
    expect(updated.mode).toBe("fast");
    expect(updated.spec).toBe("docs/specs/orca-ws.md");
    expect(updated.card).toBe("orca-ws");

    // Once run.json exists, re-registering with the same mode succeeds, switching mode is refused.
    writeRunFile(wsRoot);
    expect(registerCurrentWorkspace(wsRoot, { mode: "fast" }).mode).toBe("fast");
    expect(() => registerCurrentWorkspace(wsRoot, { mode: "full" })).toThrow(
      /already started in "fast" mode and cannot switch to "full"/i,
    );

    // Refuses registering the main repository checkout.
    const mainFeatureBranch = main;
    git(mainFeatureBranch, "checkout", "-b", "feat/main-checkout");
    expect(() => registerCurrentWorkspace(mainFeatureBranch)).toThrow(/linked worktree/i);
    git(mainFeatureBranch, "checkout", "main");

    // Refuses target mismatch.
    expect(() => registerCurrentWorkspace(wsRoot, { target: "feat/other-ws" })).toThrow(
      /does not match/i,
    );

    // Refuses invalid branch kind on an external worktree.
    const badWs = join(makeTempDir("servo-bad-"), "bad-ws");
    git(main, "worktree", "add", "-b", "unknown/bad-ws", badWs, "main");
    expect(() => registerCurrentWorkspace(badWs)).toThrow(/Unknown branch kind/i);
  });

  test("ensureWorkspace creates a worktree from origin/<defaultBranch>, reopens idempotently, and refuses invalid kinds/slugs or archived phases", () => {
    const { main } = createRepoWithOrigin();
    const customHome = makeTempDir("servo-home-");

    expect(defaultWorkspaceHome(main)).toContain(join("worktrees"));
    expect(parsePhaseName("feat/my-phase", ["feat", "fix"])).toEqual({
      phase: "my-phase",
      name: "feat/my-phase",
    });
    expect(parsePhaseName("my-phase", ["feat", "fix"])).toEqual({
      phase: "my-phase",
    });

    const created = ensureWorkspace(main, "feat/my-phase", customHome, "fast");
    expect(created.phase).toBe("my-phase");
    expect(created.branch).toBe("feat/my-phase");
    expect(created.mode).toBe("fast");
    expect(existsSync(created.root)).toBe(true);
    expect(phaseWorkspace(created.root)).toEqual(created);

    // Binding spec and plan preserves all existing fields.
    const withSpec = bindWorkspaceSpec(created.root, "docs/specs/my-phase.md");
    expect(withSpec.spec).toBe("docs/specs/my-phase.md");
    expect(withSpec.mode).toBe("fast");
    expect(withSpec.createdAt).toBe(created.createdAt);

    const withPlan = bindWorkspacePlan(created.root, "docs/plans/my-phase.md");
    expect(withPlan.spec).toBe("docs/specs/my-phase.md");
    expect(withPlan.plan).toBe("docs/plans/my-phase.md");
    expect(withPlan.mode).toBe("fast");

    // Reopening idempotently by bare phase name returns the same workspace with bound metadata.
    const reopened = ensureWorkspace(main, "my-phase", customHome);
    expect(reopened).toEqual(withPlan);

    // Invalid kind and invalid slugs are refused.
    expect(() => ensureWorkspace(main, "bogus/bad-kind", customHome)).toThrow(
      /Unknown branch kind/i,
    );
    expect(() => ensureWorkspace(main, "feat/Bad_Slug", customHome)).toThrow(/Invalid phase name/i);
    expect(() => ensureWorkspace(main, "feat/no--double", customHome)).toThrow(
      /Invalid phase name/i,
    );

    // Omitting branch kind for a brand-new phase is refused.
    expect(() => ensureWorkspace(main, "brand-new", customHome)).toThrow(/does not exist/i);

    // Archived phase cannot be opened or created.
    writeArchiveEntry(main, "shipped.json", {
      phase: "shipped-phase",
      run: { branch: "feat/shipped-phase" },
      pr: { url: "https://example.test/pr/1" },
    });
    expect(() => ensureWorkspace(main, "feat/shipped-phase", customHome)).toThrow(/archived/i);
    expect(() => ensureWorkspace(main, "feat/shipped-phase", customHome)).toThrow(
      /https:\/\/example\.test\/pr\/1/,
    );
  });

  test("renameWorkspace updates phase identity before run.json exists and refuses once a delivery has started", () => {
    const { main } = createRepoWithOrigin();
    const customHome = makeTempDir("servo-home-");

    const ws = ensureWorkspace(main, "feat/initial-name", customHome, "full");
    bindWorkspaceSpec(ws.root, "docs/specs/initial.md");

    const renamed = renameWorkspace(ws.root, "renamed-phase");
    expect(renamed.phase).toBe("renamed-phase");
    expect(renamed.branch).toBe("feat/initial-name");
    expect(renamed.spec).toBe("docs/specs/initial.md");
    expect(renamed.createdAt).toBe(ws.createdAt);
    expect(phaseWorkspace(ws.root)?.phase).toBe("renamed-phase");

    // Idempotent rename to the same phase name succeeds.
    expect(renameWorkspace(ws.root, "renamed-phase")).toEqual(renamed);

    // Cannot rename once run.json exists.
    writeRunFile(ws.root);
    expect(() => renameWorkspace(ws.root, "after-run")).toThrow(/delivery run has started/i);
  });

  test("removeWorkspace refuses dirty checkouts or live unarchived runs and succeeds on a clean archived or planning-only worktree", () => {
    const { main } = createRepoWithOrigin();
    const customHome = makeTempDir("servo-home-");

    // 1. Planning-only clean worktree refuses removal from a subdirectory inside itself, then removes cleanly from main.
    const planning = ensureWorkspace(main, "feat/planning-only", customHome);
    const planningSubdir = join(planning.root, "nested", "dir");
    mkdirSync(planningSubdir, { recursive: true });
    writeFileSync(join(planningSubdir, "note.txt"), "ok\n", "utf8");
    git(planning.root, "add", "nested/dir/note.txt");
    git(planning.root, "commit", "-m", "add nested dir");
    expect(existsSync(planning.root)).toBe(true);
    expect(() => removeWorkspace(planningSubdir, "planning-only")).toThrow(/outside the worktree/i);
    expect(existsSync(planning.root)).toBe(true);
    removeWorkspace(main, "planning-only");
    expect(existsSync(planning.root)).toBe(false);
    expect(listWorkspaces(main).some((item) => item.phase === "planning-only")).toBe(false);

    // 2. Dirty worktree is refused.
    const dirty = ensureWorkspace(main, "feat/dirty-ws", customHome);
    writeFileSync(join(dirty.root, "scratch.txt"), "uncommitted\n", "utf8");
    expect(() => removeWorkspace(main, "dirty-ws")).toThrow(/uncommitted changes/i);
    expect(existsSync(dirty.root)).toBe(true);

    // 3. Worktree with an active writer claim is refused.
    const claimed = ensureWorkspace(main, "feat/claimed-ws", customHome);
    const claim = acquireClaim(claimed.root, "phase", "session-a");
    expect(() => removeWorkspace(main, "claimed-ws")).toThrow(/active writer claim/i);
    releaseClaim(claimed.root, claim.token);

    // 4. Clean worktree with an unarchived run.json is refused.
    const liveRun = ensureWorkspace(main, "feat/live-run", customHome);
    writeRunFile(liveRun.root);
    expect(() => removeWorkspace(main, "live-run")).toThrow(/unarchived/i);
    expect(existsSync(liveRun.root)).toBe(true);

    // 5. Once archived, the clean worktree with run.json can be removed.
    writeArchiveEntry(main, "live-run.json", {
      phase: "live-run",
      run: { branch: "feat/live-run" },
    });
    removeWorkspace(main, "live-run");
    expect(existsSync(liveRun.root)).toBe(false);
  });
});

describe("what Servo put into a worktree itself", () => {
  test("the index doesn't block the removal of a worktree, other ignored files do", () => {
    const { main } = createRepoWithOrigin();
    mkdirSync(join(main, ".codegraph"));
    writeFileSync(join(main, ".codegraph", ".gitignore"), "*\n!.gitignore\n");
    writeFileSync(join(main, ".gitignore"), "*.log\n");
    git(main, "add", ".");
    git(main, "commit", "-m", "opt in");
    git(main, "push");

    const ws = ensureWorkspace(main, "feat/indexed", makeTempDir("servo-home-"));
    writeFileSync(join(ws.root, ".codegraph", "codegraph.db"), "x");
    writeFileSync(join(ws.root, "run.log"), "x");
    expect(() => removeWorkspace(main, "indexed")).toThrow(/ignored untracked files \(run\.log\)/);
    rmSync(join(ws.root, "run.log"));
    removeWorkspace(main, "indexed");
    expect(existsSync(ws.root)).toBe(false);
  });

  test("Servo's own settings file doesn't block a removal, a changed one does", () => {
    const { main } = createRepoWithOrigin();
    writeFileSync(join(main, ".gitignore"), `${LEAN_SETTINGS_PATH}\n`);
    git(main, "add", ".");
    git(main, "commit", "-m", "ignore it");
    git(main, "push");
    const ws = ensureWorkspace(main, "feat/lean", makeTempDir("servo-home-"));
    expect(writeLeanSettings(ws.root, stateDirectory(ws.root))).toBeNull();
    appendFileSync(join(ws.root, LEAN_SETTINGS_PATH), "\n");
    expect(() => removeWorkspace(main, "lean")).toThrow(/settings\.local\.json/);
    rmSync(join(ws.root, LEAN_SETTINGS_PATH));
    expect(writeLeanSettings(ws.root, stateDirectory(ws.root))).toBeNull();
    removeWorkspace(main, "lean");
    expect(existsSync(ws.root)).toBe(false);
  });

  test("a .codegraph folder that the repo doesn't track is nobody's index", () => {
    const { main } = createRepoWithOrigin();
    writeFileSync(join(main, ".gitignore"), ".codegraph/\n");
    git(main, "add", ".");
    git(main, "commit", "-m", "ignore it");
    git(main, "push");
    const ws = ensureWorkspace(main, "feat/foreign", makeTempDir("servo-home-"));
    mkdirSync(join(ws.root, ".codegraph"));
    writeFileSync(join(ws.root, ".codegraph", "notes.txt"), "x");
    expect(() => removeWorkspace(main, "foreign")).toThrow(/\.codegraph\/notes\.txt/);
  });
});

describe("single-writer claims", () => {
  test("acquireClaim, recover, release, and withClaim enforce single-writer writer.sqlite exclusivity", () => {
    const { main } = createRepoWithOrigin();
    const customHome = makeTempDir("servo-home-");
    const ws = ensureWorkspace(main, "feat/claim-test", customHome);

    expect(unguarded(() => 42)).toBe(42);
    expect(currentClaim(ws.root)).toBeUndefined();
    expect(existsSync(join(stateDirectory(ws.root), "writer.sqlite"))).toBe(false);

    // Unauthenticated mutation in a phase workspace is blocked.
    expect(() => withClaim(ws.root, "", () => "nope")).toThrow(/Acquire a writing claim/i);

    // Outside a phase workspace, unauthenticated mutation is allowed when unclaimed.
    expect(withClaim(main, "", () => "ok-main")).toBe("ok-main");

    // Acquire claim.
    const first = acquireClaim(ws.root, "deliver", "session-1");
    expect(existsSync(join(stateDirectory(ws.root), "writer.sqlite"))).toBe(true);
    expect(currentClaim(ws.root)).toEqual(first);

    // Competing caller sees active owner and session.
    expect(() => acquireClaim(ws.root, "phase", "session-2")).toThrow(
      new RegExp(`${first.owner}.*session-1`),
    );

    // Token re-entry succeeds for same activity and refuses different activity.
    expect(acquireClaim(ws.root, "deliver", "session-1", undefined, first.token)).toEqual(first);
    expect(() => acquireClaim(ws.root, "retro", "session-1", undefined, first.token)).toThrow(
      /not "retro"/i,
    );

    // withClaim allows matching token and blocks wrong/empty token.
    expect(withClaim(ws.root, first.token, () => "allowed")).toBe("allowed");
    expect(() => withClaim(ws.root, "wrong-token", () => "denied")).toThrow(
      new RegExp(`${first.owner}.*session-1`),
    );

    // Conditional recovery fails on owner mismatch and succeeds on exact match.
    expect(() => acquireClaim(ws.root, "cleanup", "session-2", "stale-owner")).toThrow(
      /writer changed/i,
    );
    const recovered = acquireClaim(ws.root, "cleanup", "session-2", first.owner);
    expect(recovered.owner).not.toBe(first.owner);
    expect(recovered.token).not.toBe(first.token);
    expect(recovered.activity).toBe("cleanup");
    expect(recovered.session).toBe("session-2");
    expect(currentClaim(ws.root)).toEqual(recovered);

    // Release refuses stale token and succeeds with current token.
    expect(() => releaseClaim(ws.root, first.token)).toThrow(/no longer owns/i);
    releaseClaim(ws.root, recovered.token);
    expect(currentClaim(ws.root)).toBeUndefined();
  });
});
