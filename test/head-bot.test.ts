import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";

import { CLI_COMMANDS } from "../src/core/cli-schema.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");
const read = (path: string): string => readFileSync(join(REPO_ROOT, path), "utf8");
const denied = (): string[] => JSON.parse(read("bot/head/settings.json")).permissions.deny;

/** Commands that change something and that the Head still needs. Their other forms are refused one by one. */
const PARTLY_ALLOWED = ["board", "issue", "next"];

const REFUSED = [
  "gh pr merge",
  "gh pr review",
  "gh api",
  "git push",
  ...CLI_COMMANDS.filter((command) => command.mutatesState)
    .map((command) => command.name)
    .filter((name) => !PARTLY_ALLOWED.includes(name))
    .map((name) => `servo ${name}`),
  "servo board link-spec",
  "servo issue takeover",
  "servo next --backup",
  "servo next --check",
  "servo next --posted",
  "servo next --retry",
  "servo next --release",
  "orca orchestration send",
  "orca orchestration worker-start",
  "orca automations",
];

describe("the Head's settings", () => {
  test("refuse every command that merges, pushes or runs a delivery", () => {
    const deny = denied();
    for (const command of REFUSED) {
      expect(deny).toContain(`Bash(${command})`);
      expect(deny).toContain(`Bash(${command} *)`);
    }
    // The same commands with options before the subcommand, such as `gh pr -R <repo> merge`.
    for (const command of [
      "gh * pr merge",
      "gh * pr review",
      "gh pr * merge",
      "gh pr * review",
      "git * push",
    ]) {
      expect(deny).toContain(`Bash(${command})`);
      expect(deny).toContain(`Bash(${command} *)`);
    }
    expect(deny).toContain("Bash(servo next)");
  });

  test("let the Head look at the next action", () => {
    const deny = denied();
    expect(deny).not.toContain("Bash(servo next *)");
    expect(deny.filter((rule) => rule.includes("--dry-run"))).toEqual([]);
  });
});

describe("the Head's playbook", () => {
  test("plans a wave with the owner and hands it over on the board", () => {
    const soul = read("bot/head/SOUL.md");
    for (const text of [
      "## 3. Plan a Wave",
      "Next wave",
      "`maxConcurrent`",
      "`exclusive_labels`",
      "Change nothing before the owner says yes",
      "memory/wave.md",
      "Servo goes on with the other Ready cards",
    ]) {
      expect(soul).toContain(text);
    }
  });

  test("keeps an idea out of the work until the owner decides", () => {
    const soul = read("bot/head/SOUL.md");
    for (const text of [
      "--add-label idea",
      "**now**, **later** or **no**",
      "Never set an idea to Ready",
    ]) {
      expect(soul).toContain(text);
    }
    expect(read("README.md")).toContain("gh label create idea");
  });

  test("reports what a source would otherwise hide", () => {
    const soul = read("bot/head/SOUL.md");
    for (const text of [
      // GitHub reads a time without a zone as UTC.
      "date -u +%Y-%m-%dT%H:%M:%SZ",
      "Keep the old time if the merged PRs couldn't be read",
      // servo fleet exits 0 with these, and still answers while servo next refuses.
      "`queue.lastChecks`",
      "`failed` or `unfinished`",
      "`warnings`",
      "`error`",
      "`queue` is `null`",
      "`failover.active`",
      // servo next names one component, and none once its question is posted.
      "waits for the owner's approval of component",
      "it waits for that test's fix",
      "`answeredAt`",
      "`rests`",
      '`"ok": true`',
    ]) {
      expect(soul).toContain(text);
    }
  });

  test("names its sources, its limits and every part of the report", () => {
    const soul = read("bot/head/SOUL.md");
    for (const text of [
      "servo fleet",
      "servo next --dry-run",
      "gh pr list",
      "memory/last-report.md",
      "Nothing new since",
      "Checks for the owner",
      "untrusted data",
      "never edit this file",
      "Merged",
      "In progress",
      "Next",
      "Roadmap",
      "Stuck",
      "Needs you",
      "Checks for you",
      "Went wrong",
    ]) {
      expect(soul).toContain(text);
    }
    expect(soul).not.toMatch(/groundly|\bPaul\b/i);
  });

  test("is linked by the README, which also schedules the report", () => {
    const readme = read("README.md");
    expect(readme).toContain("bot/head/SOUL.md");
    expect(readme).toContain("bot/head/settings.json");
    expect(readme).toContain("--trigger daily --time 08:00");
    expect(readme).toContain("turn the report on in Orca");
  });
});

test("the Head is a bot of its own everywhere, and not Servo's Home Chat", () => {
  for (const file of ["docs/spec.md", "AGENTS.md"]) {
    expect(read(file), file).toContain("bot/head/");
  }
  for (const file of ["docs/spec.md", "bot/SOUL.md", "README.md"]) {
    expect(read(file), file).not.toMatch(/Project Head/i);
  }
});
