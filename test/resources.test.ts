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

import { git } from "../src/adapters/git.ts";
import type { OrcaRunner } from "../src/adapters/orca.ts";
import { repoKey } from "../src/core/approvals.ts";
import { loadBaseConfig, type ServoConfig } from "../src/core/config.ts";
import {
  acquireLease,
  acquirePorts,
  buildPortEnv,
  getActivePortBlock,
  listLeases,
  recoverStaleLeases,
  releaseLease,
  releaseOwnLease,
  resourcesDbPath,
  withReadableResourcesDb,
  type ExclusiveLease,
  type PortBlockLease,
} from "../src/core/resources.ts";

let tempRoots: string[] = [];
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function createRepo(prefix = "servo-res-"): string {
  const root = makeTempDir(prefix);
  git(root, "init", "-b", "main");
  git(root, "config", "user.name", "Test User");
  git(root, "config", "user.email", "test@example.com");
  writeFileSync(join(root, "README.md"), "# test\n", "utf8");
  git(root, "add", "README.md");
  git(root, "commit", "-m", "init");
  return realpathSync(root);
}

function createWorktree(repo: string, name: string, branchName: string): string {
  const wt = join(makeTempDir(`servo-wt-${name}-`), name);
  git(repo, "worktree", "add", "-b", branchName, wt, "main");
  return realpathSync(wt);
}

function makeConfig(
  repo: string,
  overrides?: {
    portsPerWorktree?: number;
    portRangeStart?: number;
    portRangeEnd?: number;
    allowedAppBundleIds?: string[];
  },
): ServoConfig {
  const base = loadBaseConfig(repo);
  return {
    ...base,
    verification: {
      ...base.verification,
      ...(overrides?.portsPerWorktree !== undefined
        ? { portsPerWorktree: overrides.portsPerWorktree }
        : {}),
      ...(overrides?.portRangeStart !== undefined
        ? { portRangeStart: overrides.portRangeStart }
        : {}),
      ...(overrides?.portRangeEnd !== undefined ? { portRangeEnd: overrides.portRangeEnd } : {}),
      ...(overrides?.allowedAppBundleIds !== undefined
        ? { allowedAppBundleIds: overrides.allowedAppBundleIds }
        : {}),
    },
  };
}

function fakeOrca(options: {
  ports?: number[];
  portsUnavailable?: string;
  workers?: Array<{
    dispatchId: string;
    taskId?: string;
    state: string;
    liveness?: string;
    workspace?: string;
  }>;
  workersUnavailable?: string;
}): OrcaRunner {
  return (args) => {
    if (args[0] === "ports") {
      if (options.portsUnavailable) {
        return {
          ok: false,
          stdout: "",
          stderr: options.portsUnavailable,
          error: options.portsUnavailable,
        };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: { ports: (options.ports ?? []).map((port) => ({ port })) },
        }),
        stderr: "",
      };
    }
    if (args[0] === "orchestration" && args[1] === "worker-list") {
      if (options.workersUnavailable) {
        return {
          ok: false,
          stdout: "",
          stderr: options.workersUnavailable,
          error: options.workersUnavailable,
        };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: { workers: options.workers ?? [] },
        }),
        stderr: "",
      };
    }
    return { ok: false, stdout: "", stderr: "unexpected command", error: "unexpected command" };
  };
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = join(makeTempDir("servo-state-"), "state");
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

describe("resources.sqlite port blocks", () => {
  test("initializes all 3 tables in a 0700 state dir and allocates disjoint port blocks", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const orcaRunner = fakeOrca({ ports: [] });
    const now = new Date("2026-12-30T10:00:00.000Z");

    const leaseA = acquirePorts(wtA, { probe: false, now, orcaRunner });
    const leaseB = acquirePorts(wtB, { probe: false, now, orcaRunner });

    const dbPath = resourcesDbPath();
    expect(existsSync(dbPath)).toBe(true);
    expect(statSync(process.env.SERVO_STATE_HOME!).mode & 0o777).toBe(0o700);

    const tables = withReadableResourcesDb((db) => {
      const rows = db
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
        .all() as Array<{ name: string }>;
      return rows.map((r) => r.name);
    }, []);
    expect(tables).toContain("port_blocks");
    expect(tables).toContain("resource_leases");
    expect(tables).toContain("provider_cooldowns");

    expect(leaseA.resource).toBe("ports");
    expect(leaseA.acquired).toBe(true);
    expect(leaseA.reused).toBe(false);
    expect(leaseA.basePort).toBe(18000);
    expect(leaseA.portCount).toBe(10);
    expect(leaseA.ports).toEqual([
      18000, 18001, 18002, 18003, 18004, 18005, 18006, 18007, 18008, 18009,
    ]);
    expect(leaseA.env).toEqual(buildPortEnv(18000, 10));
    expect(leaseA.env.SERVO_PORT_BASE).toBe("18000");
    expect(leaseA.env.SERVO_PORT_COUNT).toBe("10");
    expect(leaseA.env.SERVO_PORTS).toBe(
      "18000,18001,18002,18003,18004,18005,18006,18007,18008,18009",
    );
    expect(leaseA.env.SERVO_PORT_0).toBe("18000");
    expect(leaseA.env.SERVO_PORT_9).toBe("18009");

    expect(leaseB.reused).toBe(false);
    expect(leaseB.basePort).toBe(18010);
    expect(leaseB.ports).toEqual([
      18010, 18011, 18012, 18013, 18014, 18015, 18016, 18017, 18018, 18019,
    ]);
    expect(leaseB.env.SERVO_PORT_BASE).toBe("18010");
    expect(leaseB.env.SERVO_PORT_9).toBe("18019");
  });

  test("idempotent re-entry returns reused: true with same basePort and refreshed expiresAt", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const orcaRunner = fakeOrca({ ports: [] });
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const t1 = new Date("2026-12-30T11:00:00.000Z");

    const first = acquirePorts(wtA, { probe: false, now: t0, orcaRunner });
    const second = acquirePorts(wtA, { probe: false, now: t1, orcaRunner, ttlSeconds: 3600 });

    expect(first.reused).toBe(false);
    expect(second.reused).toBe(true);
    expect(second.basePort).toBe(first.basePort);
    expect(second.acquiredAt).toBe(first.acquiredAt);
    expect(second.expiresAt).toBe("2026-12-30T12:00:00.000Z");
    expect(getActivePortBlock(wtA, { now: t1 })?.basePort).toBe(first.basePort);
    expect(getActivePortBlock(wtA, { now: new Date("2026-12-30T12:00:00.000Z") })).toBeNull();
  });

  test("skips blocks overlapping Orca live ports", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const orcaRunner = fakeOrca({ ports: [18005] });

    const lease = acquirePorts(wtA, { probe: false, orcaRunner });
    expect(lease.basePort).toBe(18010);
    expect(lease.ports[0]).toBe(18010);
    expect(lease.ports[9]).toBe(18019);
  });

  test("real TCP probe skips a block containing an actually bound 127.0.0.1 socket when Orca is unavailable", () => {
    const repo = createRepo();
    const wt = createWorktree(repo, "probe", "feat/probe");
    const listener = Bun.listen({
      hostname: "127.0.0.1",
      port: 0,
      socket: {
        data() {},
      },
    });
    try {
      const boundPort = listener.port;
      const config = makeConfig(repo, {
        portRangeStart: boundPort,
        portRangeEnd: boundPort + 29,
        portsPerWorktree: 5,
      });
      const orcaRunner = fakeOrca({ portsUnavailable: "Orca daemon offline" });

      const lease = acquirePorts(wt, { probe: true, config, orcaRunner });
      expect(lease.basePort).toBeGreaterThanOrEqual(boundPort + 5);
      expect(lease.basePort).toBeLessThanOrEqual(boundPort + 25);
      expect(lease.ports.includes(boundPort)).toBe(false);
      expect(lease.warnings.some((w) => w.includes("Orca ports unavailable"))).toBe(true);
    } finally {
      listener.stop(true);
    }
  });

  test("refuses fail-closed when port range is exhausted", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const config = makeConfig(repo, {
      portRangeStart: 19000,
      portRangeEnd: 19009,
      portsPerWorktree: 10,
    });
    const orcaRunner = fakeOrca({ ports: [] });

    acquirePorts(wtA, { probe: false, config, orcaRunner });
    expect(() => acquirePorts(wtB, { probe: false, config, orcaRunner })).toThrow(
      /19000.*19009|no free contiguous block/i,
    );
  });

  test("acquireLease('ports') delegates to acquirePorts", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const lease = acquireLease(wtA, "ports", {
      probe: false,
      orcaRunner: fakeOrca({ ports: [] }),
    }) as PortBlockLease;
    expect(lease.resource).toBe("ports");
    expect(lease.basePort).toBe(18000);
  });
});

describe("resources.sqlite exclusive surface and land mutexes", () => {
  test("static surface mutexes enforce global mutual exclusion and idempotent re-entry", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const now = new Date("2026-12-30T10:00:00.000Z");

    for (const surface of ["benchmark", "ios-simulator", "android-emulator", "heavy-test"]) {
      const first = acquireLease(wtA, surface, { now }) as ExclusiveLease;
      expect(first.resource).toBe(surface);
      expect(first.kind).toBe("surface");
      expect(first.reused).toBe(false);

      const reenter = acquireLease(wtA, surface, {
        now: new Date("2026-12-30T10:30:00.000Z"),
      }) as ExclusiveLease;
      expect(reenter.reused).toBe(true);
      expect(reenter.expiresAt).toBe("2026-12-30T12:30:00.000Z");

      expect(() => acquireLease(wtB, surface, { now })).toThrow(
        new RegExp(
          `feat/a.*${wtA.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}.*2026-12-30T12:30:00\\.000Z`,
        ),
      );

      expect(releaseLease(wtA, surface)).toEqual({
        released: true,
        count: 1,
        target: surface,
      });

      const acquiredByB = acquireLease(wtB, surface, { now }) as ExclusiveLease;
      expect(acquiredByB.reused).toBe(false);
      expect(acquiredByB.worktreePath).toBe(wtB);
      releaseLease(wtB, surface);
    }
  });

  test("gui:<bundleId> blocks unlisted/personal apps and invalid bundle IDs", () => {
    const repo = createRepo();
    const wt = createWorktree(repo, "gui", "feat/gui");

    const emptyAllowlistConfig = makeConfig(repo, { allowedAppBundleIds: [] });
    expect(() => acquireLease(wt, "gui:com.apple.mail", { config: emptyAllowlistConfig })).toThrow(
      /allowed_app_bundle_ids/i,
    );

    const allowlistConfig = makeConfig(repo, { allowedAppBundleIds: ["com.example.App"] });
    const ok = acquireLease(wt, "gui:com.example.App", {
      config: allowlistConfig,
    }) as ExclusiveLease;
    expect(ok.resource).toBe("gui:com.example.App");
    expect(ok.kind).toBe("surface");

    expect(() => acquireLease(wt, "gui:com.apple.mail", { config: allowlistConfig })).toThrow(
      /com\.apple\.mail.*allowed_app_bundle_ids/i,
    );
    expect(() => acquireLease(wt, "gui:../bad", { config: allowlistConfig })).toThrow(
      /invalid.*bundle/i,
    );
    expect(() => acquireLease(wt, "gui:", { config: allowlistConfig })).toThrow(/invalid.*bundle/i);
  });

  test("land mutex serializes within the same repo and runs concurrently across different repos", () => {
    const repo1 = createRepo("servo-r1-");
    const wt1A = createWorktree(repo1, "r1a", "feat/r1a");
    const wt1B = createWorktree(repo1, "r1b", "feat/r1b");
    const repo2 = createRepo("servo-r2-");
    const wt2A = createWorktree(repo2, "r2a", "feat/r2a");

    const land1A = acquireLease(wt1A, "land") as ExclusiveLease;
    expect(land1A.resource).toBe(`land:${repoKey(repo1)}`);
    expect(land1A.kind).toBe("land");

    expect(() => acquireLease(wt1B, "land")).toThrow(/feat\/r1a/);

    const land2A = acquireLease(wt2A, "land") as ExclusiveLease;
    expect(land2A.resource).toBe(`land:${repoKey(repo2)}`);
    expect(land2A.resource).not.toBe(land1A.resource);

    const scoped = listLeases(wt1A, { all: false });
    expect(scoped.exclusive.map((e) => e.resourceKey)).toEqual([`land:${repoKey(repo1)}`]);

    const all = listLeases(wt1A, { all: true });
    expect(all.exclusive.map((e) => e.resourceKey).sort()).toEqual(
      [`land:${repoKey(repo1)}`, `land:${repoKey(repo2)}`].sort(),
    );
    expect(all.exclusive.find((e) => e.resourceKey === land1A.resource)?.sameRepo).toBe(true);
    expect(all.exclusive.find((e) => e.resourceKey === land2A.resource)?.sameRepo).toBe(false);
  });

  test("releaseLease enforces ownership and 'all' frees only the caller's leases", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const orcaRunner = fakeOrca({ ports: [] });

    acquirePorts(wtA, { probe: false, orcaRunner });
    acquireLease(wtA, "benchmark");
    acquireLease(wtA, "land");
    acquirePorts(wtB, { probe: false, orcaRunner });
    acquireLease(wtB, "heavy-test");

    expect(releaseLease(wtB, "ios-simulator")).toEqual({
      released: false,
      count: 0,
      target: "ios-simulator",
    });

    expect(() => releaseLease(wtB, "benchmark")).toThrow(/feat\/a/);

    expect(releaseLease(wtA, "all")).toEqual({
      released: true,
      count: 3,
      target: "all",
    });

    const remaining = listLeases(wtB, { all: true });
    expect(remaining.portBlocks.map((p) => p.worktreePath)).toEqual([wtB]);
    expect(remaining.exclusive.map((e) => e.resourceKey)).toEqual(["heavy-test"]);
  });

  test("releaseOwnLease is a silent no-op when DB is absent or held elsewhere and atomically releases when owned", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");

    // No resources.sqlite yet -> silent no-op.
    expect(releaseOwnLease(wtA, "land")).toEqual({
      released: false,
      count: 0,
      target: "land",
    });

    acquireLease(wtA, "land");

    // Held by wtA -> wtB gets silent no-op without throwing and wtA keeps the lease.
    expect(releaseOwnLease(wtB, "land")).toEqual({
      released: false,
      count: 0,
      target: "land",
    });
    expect(listLeases(wtA).exclusive).toHaveLength(1);
    expect(listLeases(wtA).exclusive[0]?.worktreePath).toBe(wtA);

    // Held by wtA -> wtA atomically releases it.
    expect(releaseOwnLease(wtA, "land")).toEqual({
      released: true,
      count: 1,
      target: "land",
    });
    expect(listLeases(wtA).exclusive).toHaveLength(0);

    // Already released -> silent no-op.
    expect(releaseOwnLease(wtA, "land")).toEqual({
      released: false,
      count: 0,
      target: "land",
    });
  });

  test("rejects overflowing ttlSeconds cleanly instead of throwing RangeError", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const orcaRunner = fakeOrca({ ports: [] });

    expect(() => acquirePorts(wtA, { probe: false, ttlSeconds: 1e15, orcaRunner })).toThrow(
      /TTL must be a positive integer up to 31536000 seconds/i,
    );
    expect(() => acquireLease(wtA, "benchmark", { ttlSeconds: 365 * 24 * 3600 + 1 })).toThrow(
      /TTL must be a positive integer up to 31536000 seconds/i,
    );
  });

  test("unknown resource name fails closed", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    expect(() => acquireLease(wtA, "unknown-thing")).toThrow(/unknown resource/i);
  });
});

describe("expired auto-prune and safe stale-lease recovery", () => {
  test("auto-reclaims expired lease and port block when Orca worker exited", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const tExpired = new Date("2026-12-30T15:00:00.000Z");
    const exitedOrca = fakeOrca({
      ports: [],
      workers: [
        {
          dispatchId: "disp-old",
          state: "succeeded",
          liveness: "exited",
          workspace: `repo::${wtA}`,
        },
      ],
    });

    const portsA = acquirePorts(wtA, {
      probe: false,
      now: t0,
      ttlSeconds: 60,
      orcaRunner: exitedOrca,
    });
    acquireLease(wtA, "benchmark", { now: t0, ttlSeconds: 60, orcaRunner: exitedOrca });

    const portsB = acquirePorts(wtB, { probe: false, now: tExpired, orcaRunner: exitedOrca });
    expect(portsB.basePort).toBe(portsA.basePort);

    const benchB = acquireLease(wtB, "benchmark", {
      now: tExpired,
      orcaRunner: exitedOrca,
    }) as ExclusiveLease;
    expect(benchB.worktreePath).toBe(wtB);
  });

  test("auto-reclaims expired lease when holder worktree directory was deleted", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const tExpired = new Date("2026-12-30T15:00:00.000Z");
    const offlineOrca = fakeOrca({
      ports: [],
      workersUnavailable: "offline",
    });

    const portsA = acquirePorts(wtA, {
      probe: false,
      now: t0,
      ttlSeconds: 60,
      orcaRunner: offlineOrca,
    });
    acquireLease(wtA, "benchmark", { now: t0, ttlSeconds: 60, orcaRunner: offlineOrca });
    rmSync(wtA, { recursive: true, force: true });

    const portsB = acquirePorts(wtB, { probe: false, now: tExpired, orcaRunner: offlineOrca });
    expect(portsB.basePort).toBe(portsA.basePort);

    const benchB = acquireLease(wtB, "benchmark", {
      now: tExpired,
      orcaRunner: offlineOrca,
    }) as ExclusiveLease;
    expect(benchB.worktreePath).toBe(wtB);
  });

  test("refuses auto-reclaim and recoverStaleLeases when an active Orca worker holds the worktree", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const wtB = createWorktree(repo, "b", "feat/b");
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const tExpired = new Date("2026-12-30T15:00:00.000Z");
    const activeOrca = fakeOrca({
      ports: [],
      workers: [
        {
          dispatchId: "disp-live-42",
          state: "running",
          liveness: "running",
          workspace: `servo::${wtA}`,
        },
      ],
    });

    const portsA = acquirePorts(wtA, {
      probe: false,
      now: t0,
      ttlSeconds: 60,
      orcaRunner: activeOrca,
    });
    acquireLease(wtA, "benchmark", { now: t0, ttlSeconds: 60, orcaRunner: activeOrca });

    const portsB = acquirePorts(wtB, { probe: false, now: tExpired, orcaRunner: activeOrca });
    expect(portsB.basePort).toBe(portsA.basePort + 10);

    expect(() => acquireLease(wtB, "benchmark", { now: tExpired, orcaRunner: activeOrca })).toThrow(
      /feat\/a/,
    );

    expect(() =>
      recoverStaleLeases(repo, "benchmark", { now: tExpired, orcaRunner: activeOrca }),
    ).toThrow(/disp-live-42/);

    expect(() =>
      recoverStaleLeases(repo, "all", { now: tExpired, orcaRunner: activeOrca }),
    ).toThrow(/disp-live-42/);
  });

  test("recoverStaleLeases refuses when Orca is unreachable unless force: true", () => {
    const repo = createRepo();
    const wtA = createWorktree(repo, "a", "feat/a");
    const offlineOrca = fakeOrca({ workersUnavailable: "daemon not running" });

    acquirePorts(wtA, { probe: false, orcaRunner: offlineOrca });
    acquireLease(wtA, "benchmark", { orcaRunner: offlineOrca });

    expect(() => recoverStaleLeases(repo, "all", { orcaRunner: offlineOrca })).toThrow(
      /--force|force/i,
    );

    const recovered = recoverStaleLeases(repo, "all", { force: true, orcaRunner: offlineOrca });
    expect(recovered.recovered).toHaveLength(2);
    expect(recovered.recovered.map((r) => r.type).sort()).toEqual(["ports", "surface"]);
    expect(recovered.warnings.some((w) => w.includes("Orca workers unavailable"))).toBe(true);

    const remaining = listLeases(repo, { all: true });
    expect(remaining.portBlocks).toHaveLength(0);
    expect(remaining.exclusive).toHaveLength(0);
  });

  test("recoverStaleLeases short-circuits before querying Orca when resources.sqlite does not exist", () => {
    let orcaCalled = false;
    const spyOrca: OrcaRunner = () => {
      orcaCalled = true;
      return { ok: false, stdout: "", stderr: "should not be called", error: "unexpected" };
    };

    expect(recoverStaleLeases(null, "all", { orcaRunner: spyOrca })).toEqual({
      recovered: [],
      warnings: [],
    });
    expect(orcaCalled).toBe(false);
  });

  test("recoverStaleLeases with expiredOnly: true preserves live leases with 0 workers while reclaiming expired and missing-worktree ones", () => {
    const repo = createRepo();
    const wtLive = createWorktree(repo, "live", "feat/live");
    const wtExpired = createWorktree(repo, "expired", "feat/expired");
    const wtDeleted = createWorktree(repo, "deleted", "feat/deleted");
    const t0 = new Date("2026-12-30T10:00:00.000Z");
    const tCheck = new Date("2026-12-30T12:00:00.000Z");
    const idleOrca = fakeOrca({ ports: [], workers: [] });

    acquirePorts(wtLive, { probe: false, now: t0, ttlSeconds: 14_400, orcaRunner: idleOrca });
    acquireLease(wtLive, "ios-simulator", {
      now: t0,
      ttlSeconds: 14_400,
      orcaRunner: idleOrca,
    });
    acquirePorts(wtExpired, { probe: false, now: t0, ttlSeconds: 60, orcaRunner: idleOrca });
    acquireLease(wtExpired, "benchmark", { now: t0, ttlSeconds: 60, orcaRunner: idleOrca });
    acquireLease(wtDeleted, "heavy-test", {
      now: t0,
      ttlSeconds: 14_400,
      orcaRunner: idleOrca,
    });
    rmSync(wtDeleted, { recursive: true, force: true });

    const recovered = recoverStaleLeases(repo, "all", {
      expiredOnly: true,
      now: tCheck,
      orcaRunner: idleOrca,
    });
    expect(recovered.recovered.map((r) => `${r.type}:${r.worktreePath}`).sort()).toEqual(
      [`ports:${wtExpired}`, `surface:${wtDeleted}`, `surface:${wtExpired}`].sort(),
    );

    const remaining = listLeases(repo, { all: true, now: tCheck });
    expect(remaining.portBlocks.map((p) => p.worktreePath)).toEqual([wtLive]);
    expect(remaining.exclusive.map((e) => e.resourceKey)).toEqual(["ios-simulator"]);
    expect(remaining.exclusive[0]?.worktreePath).toBe(wtLive);
  });

  test("leases and cooldowns of a database without the newer tables stay visible", () => {
    mkdirSync(dirname(resourcesDbPath()), { recursive: true });
    const db = new Database(resourcesDbPath());
    db.exec(`
      CREATE TABLE port_blocks (worktree_path TEXT PRIMARY KEY, repo_root TEXT NOT NULL, branch TEXT NOT NULL, base_port INTEGER NOT NULL, port_count INTEGER NOT NULL, owner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE resource_leases (resource_key TEXT PRIMARY KEY, kind TEXT NOT NULL, worktree_path TEXT NOT NULL, repo_root TEXT NOT NULL, branch TEXT NOT NULL, owner TEXT NOT NULL, acquired_at TEXT NOT NULL, expires_at TEXT NOT NULL);
      CREATE TABLE provider_cooldowns (provider TEXT PRIMARY KEY, until TEXT NOT NULL, reason TEXT NOT NULL, set_at TEXT NOT NULL, set_by TEXT NOT NULL);
      INSERT INTO resource_leases VALUES ('benchmark', 'surface', '/wt', '/repo', 'feat/a', 'o', '2026-12-31T10:00:00Z', '2099-01-01T00:00:00Z');
    `);
    db.close();
    expect(listLeases(null).exclusive.map((lease) => lease.resourceKey)).toEqual(["benchmark"]);
  });
});
