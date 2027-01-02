import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
  type Stats,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

import { git } from "../adapters/git.ts";

/** Claude Code reads this file on top of the user's and the repo's settings. */
export const LEAN_SETTINGS_PATH = ".claude/settings.local.json";

/** Tools that no worker needs. Their descriptions alone cost about 15k tokens at every start. */
const UNUSED_TOOLS = [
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
];

function safeLstat(path: string): Stats | null {
  return lstatSync(path, { throwIfNoEntry: false }) ?? null;
}

function isIgnored(root: string, path: string): boolean {
  try {
    git(root, "check-ignore", "-q", "--", path);
    return true;
  } catch {
    return false;
  }
}

/** The names of the user's plugins. Briefs give required skills by path, so they work without them. */
function userPlugins(settingsPath: string): string[] {
  if (safeLstat(settingsPath) === null) {
    return [];
  }
  const settings: unknown = JSON.parse(readFileSync(settingsPath, "utf8"));
  const plugins = isObject(settings) ? (settings.enabledPlugins ?? {}) : null;
  if (!isObject(plugins)) {
    throw new Error("enabledPlugins is not an object");
  }
  return Object.keys(plugins);
}

/** The plugins that Claude Code syncs from the user's claude.ai account. No settings file lists them. */
function syncedPlugins(claudeDir: string): string[] {
  const cwd = join(claudeDir, "plugins/synced");
  if (!existsSync(cwd)) {
    return [];
  }
  const manifests = new Bun.Glob("*/*/.claude-plugin/plugin.json").scanSync({ cwd, dot: true });
  return [...manifests].flatMap((path) => {
    try {
      const manifest: unknown = JSON.parse(readFileSync(join(cwd, path), "utf8"));
      return isObject(manifest) && typeof manifest.name === "string"
        ? [`${manifest.name}@synced`]
        : [];
    } catch {
      // It stays on, which costs tokens and nothing else.
      return [];
    }
  });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");
const hashPath = (stateDir: string): string => join(stateDir, "lean-settings.sha256");

/** Whether the file in this worktree is byte for byte the one Servo wrote last. */
export function isLeanSettings(root: string, stateDir: string): boolean {
  const file = join(root, LEAN_SETTINGS_PATH);
  if (!safeLstat(dirname(file))?.isDirectory() || !safeLstat(file)?.isFile()) {
    return false;
  }
  const hash = hashPath(stateDir);
  return (
    safeLstat(hash) !== null && readFileSync(hash, "utf8") === sha256(readFileSync(file, "utf8"))
  );
}

/**
 * Write the settings with which a worker starts small. Returns why they weren't written, or `null`.
 * They only save tokens, so a file that Servo may not replace never stops the work.
 */
export function writeLeanSettings(root: string, stateDir: string): string | null {
  const skipped = (why: string): string => `Workers start without lean settings: ${why}.`;
  const file = join(root, LEAN_SETTINGS_PATH);
  const parent = safeLstat(dirname(file));
  const current = safeLstat(file);
  if (parent?.isSymbolicLink() || current?.isSymbolicLink()) {
    return skipped(`${LEAN_SETTINGS_PATH} leads through a symlink`);
  }
  if (!isIgnored(root, LEAN_SETTINGS_PATH)) {
    return skipped(`git doesn't ignore ${LEAN_SETTINGS_PATH}`);
  }
  if (current !== null && !isLeanSettings(root, stateDir)) {
    return skipped(`${LEAN_SETTINGS_PATH} isn't Servo's`);
  }

  const claudeDir = process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude");
  const userSettings = join(claudeDir, "settings.json");
  let plugins: string[];
  try {
    plugins = [...userPlugins(userSettings), ...syncedPlugins(claudeDir)];
  } catch (error) {
    return skipped(`${userSettings} can't be read (${(error as Error).message})`);
  }

  const text = `${JSON.stringify(
    {
      enabledPlugins: Object.fromEntries(plugins.map((name) => [name, false])),
      disableClaudeAiConnectors: true,
      disableBundledSkills: true,
      skillListingBudgetFraction: 0.0001,
      autoMemoryEnabled: false,
      env: { CLAUDE_CODE_DISABLE_ADVISOR_TOOL: "1" },
      permissions: { deny: UNUSED_TOOLS },
    },
    null,
    2,
  )}\n`;
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(dirname(file), { recursive: true });
    // The hash goes first: after an interrupted write the file counts as foreign, not as Servo's.
    writeFileSync(hashPath(stateDir), sha256(text), { mode: 0o600 });
    writeFileSync(file, text);
  } catch (error) {
    return skipped((error as Error).message);
  }
  return null;
}

/** Take back the file that Servo wrote, and no other. Returns why that failed, or `null`. */
export function removeLeanSettings(root: string, stateDir: string): string | null {
  if (!isLeanSettings(root, stateDir)) {
    return null;
  }
  try {
    rmSync(join(root, LEAN_SETTINGS_PATH));
  } catch (error) {
    return `Workers still start with lean settings: ${(error as Error).message}.`;
  }
  return null;
}
