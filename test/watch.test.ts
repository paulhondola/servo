import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  addWatch,
  bumpWatch,
  listWatch,
  readWatchEntries,
  removeWatch,
  watchFilePath,
} from "../src/core/watch.ts";

const tempRoots: string[] = [];
let savedStateHome: string | undefined;

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function writeRawWatch(lines: string[]): string {
  const lessonsDir = join(process.env.SERVO_STATE_HOME!, "lessons");
  mkdirSync(lessonsDir, { recursive: true, mode: 0o700 });
  const filePath = join(lessonsDir, "watch.jsonl");
  writeFileSync(filePath, lines.join("\n") + "\n", "utf8");
  return filePath;
}

beforeEach(() => {
  savedStateHome = process.env.SERVO_STATE_HOME;
  process.env.SERVO_STATE_HOME = makeTempDir("servo-watch-state-");
});

afterEach(() => {
  if (savedStateHome === undefined) {
    delete process.env.SERVO_STATE_HOME;
  } else {
    process.env.SERVO_STATE_HOME = savedStateHome;
  }
  while (tempRoots.length > 0) {
    rmSync(tempRoots.pop()!, { recursive: true, force: true });
  }
});

describe("global watch ledger", () => {
  test("listWatch and readWatchEntries on absent SERVO_STATE_HOME return empty without creating files or dirs", () => {
    const absentHome = join(makeTempDir("servo-watch-parent-"), "does-not-exist");
    process.env.SERVO_STATE_HOME = absentHome;

    expect(watchFilePath()).toBe(join(absentHome, "lessons", "watch.jsonl"));
    expect(listWatch()).toEqual({ entries: [], warnings: [] });
    expect(readWatchEntries({ repo: "servo", areas: ["retro"], readyOnly: true })).toEqual({
      entries: [],
      warnings: [],
    });
    expect(existsSync(absentHome)).toBe(false);
    expect(existsSync(join(absentHome, "lessons"))).toBe(false);
    expect(existsSync(join(absentHome, "lessons", "watch.jsonl"))).toBe(false);
  });

  test("addWatch creates lessons/ (0o700) and watch.jsonl (0o600) with deterministic w-<8hex> id", () => {
    const now = new Date("2026-12-30T10:00:00.000Z");
    const result = addWatch("Check ignored files before rm", {
      repo: "servo",
      area: "retro",
      now,
    });

    expect(result.created).toBe(true);
    expect(result.graduationEligible).toBe(false);
    expect(result.entry.id).toMatch(/^w-[0-9a-f]{8}$/);
    expect(result.entry).toEqual({
      id: result.entry.id,
      lesson: "Check ignored files before rm",
      repo: "servo",
      area: "retro",
      count: 1,
      addedAt: "2026-12-30T10:00:00.000Z",
    });

    const lessonsDir = join(process.env.SERVO_STATE_HOME!, "lessons");
    const filePath = watchFilePath();
    expect(statSync(lessonsDir).mode & 0o777).toBe(0o700);
    expect(statSync(filePath).mode & 0o777).toBe(0o600);

    // Deterministic ID across fresh state homes
    const otherHome = makeTempDir("servo-watch-other-");
    process.env.SERVO_STATE_HOME = otherHome;
    const second = addWatch("Check ignored files before rm", {
      repo: "servo",
      area: "retro",
      now,
    });
    expect(second.entry.id).toBe(result.entry.id);
  });

  test("addWatch deduplicates whitespace-equivalent (lesson, repo, area) by incrementing count and setting updatedAt", () => {
    const t1 = new Date("2026-12-30T10:00:00.000Z");
    const t2 = new Date("2026-12-30T11:30:00.000Z");

    const first = addWatch("Check ignored files before rm", {
      repo: "servo",
      area: "retro",
      now: t1,
    });
    const second = addWatch("  Check   ignored\tfiles\nbefore rm  ", {
      repo: " servo ",
      area: " retro ",
      now: t2,
    });

    expect(second.created).toBe(false);
    expect(second.graduationEligible).toBe(true);
    expect(second.entry).toEqual({
      id: first.entry.id,
      lesson: "Check ignored files before rm",
      repo: "servo",
      area: "retro",
      count: 2,
      addedAt: t1.toISOString(),
      updatedAt: t2.toISOString(),
    });
    expect(listWatch().entries).toHaveLength(1);
  });

  test("bumpWatch increments count, flips graduationEligible at >= 2, and refuses unknown id", () => {
    const t1 = new Date("2026-12-30T10:00:00.000Z");
    const t2 = new Date("2026-12-30T12:00:00.000Z");
    const created = addWatch("Guard symlinks with lstatSync", { repo: "servo", now: t1 });
    expect(created.graduationEligible).toBe(false);

    const bumped = bumpWatch(created.entry.id, { by: 1, now: t2 });
    expect(bumped.graduationEligible).toBe(true);
    expect(bumped.entry.count).toBe(2);
    expect(bumped.entry.addedAt).toBe(t1.toISOString());
    expect(bumped.entry.updatedAt).toBe(t2.toISOString());

    const bumpedMore = bumpWatch(created.entry.id, { by: 3, now: t2 });
    expect(bumpedMore.entry.count).toBe(5);
    expect(bumpedMore.graduationEligible).toBe(true);

    expect(() => bumpWatch("w-deadbeef")).toThrow(/not found/i);
    expect(() => bumpWatch(created.entry.id, { by: 0 })).toThrow(/positive integer/i);
    expect(() => bumpWatch(created.entry.id, { by: 1.5 })).toThrow(/positive integer/i);
  });

  test("listWatch filters by repo (including global entries), area/lesson token, and readyOnly", () => {
    addWatch("Global ready lesson", { area: "security", count: 2 });
    addWatch("Global singleton lesson", { area: "retro", count: 1 });
    addWatch("Servo ready retro lesson", { repo: "servo", area: "retro", count: 3 });
    addWatch("Servo ready via lesson token mentioning RETRO", { repo: "servo", count: 2 });
    addWatch("Other repo ready lesson", { repo: "other", area: "retro", count: 4 });

    const servoReady = listWatch({ repo: "servo", readyOnly: true });
    expect(servoReady.entries.map((e) => e.lesson)).toEqual([
      "Global ready lesson",
      "Servo ready retro lesson",
      "Servo ready via lesson token mentioning RETRO",
    ]);

    const retroOnly = listWatch({ area: "RETRO" });
    expect(retroOnly.entries.map((e) => e.lesson)).toEqual([
      "Global singleton lesson",
      "Servo ready retro lesson",
      "Servo ready via lesson token mentioning RETRO",
      "Other repo ready lesson",
    ]);

    const servoRetroReady = listWatch({ repo: "servo", area: "retro", readyOnly: true });
    expect(servoRetroReady.entries.map((e) => e.lesson)).toEqual([
      "Servo ready retro lesson",
      "Servo ready via lesson token mentioning RETRO",
    ]);
  });

  test("removeWatch atomically removes an entry and refuses unknown ids", () => {
    const a = addWatch("First lesson", { repo: "servo" }).entry;
    const b = addWatch("Second lesson", { repo: "servo" }).entry;

    const removed = removeWatch(a.id);
    expect(removed.removed).toEqual(a);
    expect(listWatch().entries).toEqual([b]);

    expect(() => removeWatch(a.id)).toThrow(/not found/i);
    expect(() => removeWatch("w-00000000")).toThrow(/not found/i);

    const filePath = watchFilePath();
    expect(statSync(filePath).mode & 0o777).toBe(0o600);
    expect(readFileSync(filePath, "utf8").trim().split("\n")).toHaveLength(1);
  });

  test("reads legacy JSONL lines without id or count and warns on malformed lines without crashing", () => {
    writeRawWatch([
      JSON.stringify({ lesson: "Legacy lesson", repo: "servo" }),
      "",
      "{not json",
      JSON.stringify(["not", "an", "object"]),
      JSON.stringify({ repo: "servo", area: "missing-lesson" }),
    ]);

    const first = readWatchEntries();
    const second = readWatchEntries();
    expect(first).toEqual(second);
    expect(first.entries).toHaveLength(1);
    expect(first.entries[0]?.id).toMatch(/^w-[0-9a-f]{8}$/);
    expect(first.entries[0]?.lesson).toBe("Legacy lesson");
    expect(first.entries[0]?.repo).toBe("servo");
    expect(first.entries[0]?.count).toBe(1);
    expect(first.entries[0]?.addedAt).toBe("");
    expect(first.warnings).toHaveLength(3);
    for (const warning of first.warnings) {
      expect(warning).toContain("watch.jsonl");
    }

    // Mutating a file with malformed lines must fail closed instead of dropping data
    expect(() => addWatch("Should not erase malformed lines")).toThrow(/malformed|invalid/i);
  });

  test("deduplicates addWatch against a legacy JSONL entry without id or count", () => {
    writeRawWatch([JSON.stringify({ lesson: "Legacy lesson", repo: "servo" })]);

    const legacy = listWatch().entries[0]!;
    const updated = addWatch("  Legacy   lesson ", {
      repo: "servo",
      now: new Date("2026-12-30T15:00:00.000Z"),
    });

    expect(updated.created).toBe(false);
    expect(updated.graduationEligible).toBe(true);
    expect(updated.entry.id).toBe(legacy.id);
    expect(updated.entry.count).toBe(2);
    expect(updated.entry.updatedAt).toBe("2026-12-30T15:00:00.000Z");
  });

  test("validates addWatch inputs", () => {
    expect(() => addWatch("   ")).toThrow(/non-empty/i);
    expect(() => addWatch("Valid", { count: 0 })).toThrow(/positive integer/i);
    expect(() => addWatch("Valid", { count: -2 })).toThrow(/positive integer/i);
    expect(() => addWatch("Valid", { count: 1.25 })).toThrow(/positive integer/i);
  });

  test("refuses symlinked lessons/ and watch.jsonl on write and skips with warning on read", () => {
    const outside = makeTempDir("servo-watch-outside-");
    const secretFile = join(outside, "watch.jsonl");
    writeFileSync(secretFile, JSON.stringify({ lesson: "LEAKED" }) + "\n", "utf8");

    // Case 1: symlinked watch.jsonl
    const lessonsDir = join(process.env.SERVO_STATE_HOME!, "lessons");
    mkdirSync(lessonsDir, { recursive: true, mode: 0o700 });
    symlinkSync(secretFile, join(lessonsDir, "watch.jsonl"));

    const fileRead = readWatchEntries();
    expect(fileRead.entries).toEqual([]);
    expect(fileRead.warnings.some((w) => w.includes("watch.jsonl") && /symlink/i.test(w))).toBe(
      true,
    );
    expect(() => addWatch("blocked")).toThrow(/symlink/i);
    expect(() => bumpWatch("w-12345678")).toThrow(/symlink/i);
    expect(() => removeWatch("w-12345678")).toThrow(/symlink/i);

    // Case 2: symlinked lessons/ directory
    rmSync(lessonsDir, { recursive: true, force: true });
    symlinkSync(outside, lessonsDir);

    const dirRead = readWatchEntries();
    expect(dirRead.entries).toEqual([]);
    expect(dirRead.warnings.some((w) => w.includes("lessons") && /symlink/i.test(w))).toBe(true);
    expect(() => addWatch("blocked")).toThrow(/symlink/i);
    expect(() => bumpWatch("w-12345678")).toThrow(/symlink/i);
    expect(() => removeWatch("w-12345678")).toThrow(/symlink/i);
  });

  test("bumpWatch and removeWatch refuse missing id without creating lessons/ on absent SERVO_STATE_HOME", () => {
    const absentHome = join(makeTempDir("servo-watch-absent-"), "state-home");
    process.env.SERVO_STATE_HOME = absentHome;

    expect(() => bumpWatch("w-missing")).toThrow(/not found/i);
    expect(() => removeWatch("w-missing")).toThrow(/not found/i);
    expect(existsSync(absentHome)).toBe(false);
    expect(existsSync(join(absentHome, "lessons"))).toBe(false);
  });
});
