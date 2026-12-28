import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

import { requireCondition } from "../adapters/git.ts";

export interface SetupResult {
  shimPath: string;
  bunPath: string;
  linkedSkills: string[];
  tools: {
    bun: string;
    git: string;
    gh: string;
    orca: string | null;
  };
}

function escapeShellDoubleQuoted(value: string): string {
  return value.replace(/(["\\$`])/g, "\\$1");
}

function probeVersion(command: string, required: boolean): string | null {
  try {
    const out = execFileSync(command, ["--version"], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 15_000,
    });
    const firstLine = out.split(/\r?\n/, 1)[0]?.trim() ?? "";
    if (firstLine.length > 0) {
      return firstLine;
    }
    if (required) {
      throw new Error(`Required tool "${command}" returned an empty version string.`);
    }
    return null;
  } catch (error) {
    if (!required) {
      return null;
    }
    const detail =
      error instanceof Error ? error.message.replace(/\s+/g, " ").trim() : String(error);
    throw new Error(`Required tool "${command}" is unavailable: ${detail}.`);
  }
}

function linkSkillDirectories(repoRoot: string, skillDirs: readonly string[]): string[] {
  const sourceSkillsDir = join(repoRoot, "skills");
  if (!existsSync(sourceSkillsDir)) {
    return [];
  }

  const skillEntries = readdirSync(sourceSkillsDir, { withFileTypes: true })
    .filter(
      (entry) => entry.isDirectory() && existsSync(join(sourceSkillsDir, entry.name, "SKILL.md")),
    )
    .map((entry) => entry.name)
    .sort();

  if (skillEntries.length === 0) {
    return [];
  }

  for (const targetDir of skillDirs) {
    const resolvedTargetDir = resolve(targetDir);
    mkdirSync(resolvedTargetDir, { recursive: true });
    for (const skillName of skillEntries) {
      const sourcePath = join(sourceSkillsDir, skillName);
      const linkPath = join(resolvedTargetDir, skillName);
      let existingStat: ReturnType<typeof lstatSync> | null = null;
      try {
        existingStat = lstatSync(linkPath);
      } catch {
        existingStat = null;
      }
      if (existingStat !== null) {
        requireCondition(
          existingStat.isSymbolicLink(),
          `Cannot symlink skill "${skillName}" because "${linkPath}" already exists and is not a symlink.`,
        );
        unlinkSync(linkPath);
      }
      symlinkSync(sourcePath, linkPath);
    }
  }

  return skillEntries;
}

/** Install a Bun-pinned POSIX shim for `servo`, symlink repo skills, and report required tool versions. */
export function runSetup(options: {
  repoRoot: string;
  binDir?: string;
  skillDirs?: readonly string[];
}): SetupResult {
  const repoRoot = resolve(options.repoRoot);
  const entrypoint = join(repoRoot, "bin", "servo.ts");
  requireCondition(
    existsSync(entrypoint),
    `Servo CLI entrypoint was not found at "${entrypoint}".`,
  );

  const bunPath = process.execPath;
  const binDir = resolve(options.binDir ?? join(homedir(), ".local", "bin"));
  const skillDirs = options.skillDirs ?? [
    join(homedir(), ".agents", "skills"),
    join(homedir(), ".claude", "skills"),
  ];

  const bunVersion = process.versions.bun ?? probeVersion(bunPath, true)!;
  const gitVersion = probeVersion("git", true)!;
  const ghVersion = probeVersion("gh", true)!;
  const orcaVersion = probeVersion("orca", false);

  mkdirSync(binDir, { recursive: true });
  const shimPath = join(binDir, "servo");
  const shimContent = `#!/bin/sh\nexec "${escapeShellDoubleQuoted(bunPath)}" "${escapeShellDoubleQuoted(entrypoint)}" "$@"\n`;
  const tempPath = `${shimPath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tempPath, shimContent, "utf8");
  chmodSync(tempPath, 0o755);
  renameSync(tempPath, shimPath);

  const linkedSkills = linkSkillDirectories(repoRoot, skillDirs);

  return {
    shimPath,
    bunPath,
    linkedSkills,
    tools: {
      bun: bunVersion,
      git: gitVersion,
      gh: ghVersion,
      orca: orcaVersion,
    },
  };
}
