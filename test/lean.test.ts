import { afterEach, beforeEach, expect, test } from "bun:test";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { git } from "../src/adapters/git.ts";
import { isLeanSettings, LEAN_SETTINGS_PATH, writeLeanSettings } from "../src/core/lean.ts";

let tempRoots: string[] = [];
let root: string;
let stateDir: string;
const savedConfigDir = process.env.CLAUDE_CONFIG_DIR;

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "servo-lean-"));
  tempRoots.push(dir);
  return dir;
}

function repo(gitignore: string): string {
  const dir = tempDir();
  git(dir, "init", "-b", "main");
  // The developer's own ignore file must not decide what a test sees.
  git(dir, "config", "core.excludesFile", "/dev/null");
  writeFileSync(join(dir, ".gitignore"), gitignore);
  return dir;
}

const writeUserSettings = (text: string): void =>
  writeFileSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"), text);

const settingsIn = (dir: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(dir, LEAN_SETTINGS_PATH), "utf8")) as Record<string, unknown>;

beforeEach(() => {
  process.env.CLAUDE_CONFIG_DIR = tempDir();
  writeUserSettings('{"enabledPlugins":{"a@x":true,"b@y":false}}');
  root = repo(`${LEAN_SETTINGS_PATH}\n`);
  stateDir = tempDir();
});

afterEach(() => {
  process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

test("writes the measured settings and turns off every plugin of the user", () => {
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  expect(settingsIn(root)).toEqual({
    enabledPlugins: { "a@x": false, "b@y": false },
    disableClaudeAiConnectors: true,
    disableBundledSkills: true,
    skillListingBudgetFraction: 0.0001,
    autoMemoryEnabled: false,
    env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" },
    permissions: {
      deny: [
        "Workflow",
        "Agent",
        "AskUserQuestion",
        "ScheduleWakeup",
        "ReportFindings",
        "ListAgents",
        "Artifact",
        "NotebookEdit",
        "EnterPlanMode",
        "ExitPlanMode",
        "EnterWorktree",
        "ExitWorktree",
        "CronCreate",
        "CronDelete",
        "CronList",
        "RemoteTrigger",
        "SavePlugin",
        "SendToProject",
        "SendToProjectContext",
        "PushNotification",
        "WebSearch",
      ],
    },
  });
  expect(isLeanSettings(root, stateDir)).toBe(true);
});

test("follows a changed plugin list, because the file is still Servo's", () => {
  writeLeanSettings(root, stateDir);
  writeUserSettings('{"enabledPlugins":{"c@z":true}}');
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  expect(settingsIn(root).enabledPlugins).toEqual({ "c@z": false });
  expect(isLeanSettings(root, stateDir)).toBe(true);
});

test("never touches a file that it didn't write, or that was changed since", () => {
  const path = join(root, LEAN_SETTINGS_PATH);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, "{}");
  expect(writeLeanSettings(root, stateDir)).toContain("isn't Servo's");
  expect(readFileSync(path, "utf8")).toBe("{}");
  expect(isLeanSettings(root, stateDir)).toBe(false);

  rmSync(path);
  writeLeanSettings(root, stateDir);
  appendFileSync(path, "\n");
  const changed = readFileSync(path, "utf8");
  expect(writeLeanSettings(root, stateDir)).toContain("isn't Servo's");
  expect(readFileSync(path, "utf8")).toBe(changed);
  expect(isLeanSettings(root, stateDir)).toBe(false);
});

test("leaves a path alone that git doesn't ignore", () => {
  const open = repo("");
  expect(writeLeanSettings(open, stateDir)).toContain("git doesn't ignore");
  expect(existsSync(join(open, ".claude"))).toBe(false);
});

test("writes nothing through a symlink", () => {
  const outside = tempDir();
  symlinkSync(outside, join(root, ".claude"));
  expect(writeLeanSettings(root, stateDir)).toContain("symlink");
  expect(readdirSync(outside)).toEqual([]);

  const other = repo(`${LEAN_SETTINGS_PATH}\n`);
  mkdirSync(join(other, ".claude"));
  symlinkSync(join(outside, "target.json"), join(other, LEAN_SETTINGS_PATH));
  expect(writeLeanSettings(other, stateDir)).toContain("symlink");
  expect(readdirSync(outside)).toEqual([]);
});

test("user settings that can't be read are named, and nothing is written", () => {
  for (const text of ["{", "[]", '{"enabledPlugins":["a@x"]}']) {
    writeUserSettings(text);
    expect(writeLeanSettings(root, stateDir)).toContain("settings.json");
    expect(existsSync(join(root, LEAN_SETTINGS_PATH))).toBe(false);
  }
});

test("without user settings there are no plugins to turn off", () => {
  rmSync(join(process.env.CLAUDE_CONFIG_DIR!, "settings.json"));
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  expect(settingsIn(root).enabledPlugins).toEqual({});
});

test("turns off the plugins synced from the user's account, also next to one that can't be read", () => {
  const synced = join(process.env.CLAUDE_CONFIG_DIR!, "plugins/synced/account");
  const plugin = (folder: string, manifest: string): void => {
    mkdirSync(join(synced, folder, ".claude-plugin"), { recursive: true });
    writeFileSync(join(synced, folder, ".claude-plugin/plugin.json"), manifest);
  };
  plugin("0a1b-uuid~g3", '{"name":"desktop"}');
  plugin("viewer", '{"name":"viewer"}');
  plugin("viewer~g2", '{"name":"viewer"}');
  plugin("broken", "{");
  plugin("nameless", "{}");
  expect(writeLeanSettings(root, stateDir)).toBeNull();
  expect(settingsIn(root).enabledPlugins).toEqual({
    "a@x": false,
    "b@y": false,
    "desktop@synced": false,
    "viewer@synced": false,
  });
});
