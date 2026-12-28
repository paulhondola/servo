import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { branch, git, head, requireCondition } from "../adapters/git.ts";
import { stateHome } from "./config.ts";
import { commonGitDir, type DeliveryMode } from "./workspace.ts";

export interface ApprovalRecord {
  repoRoot: string;
  branch: string;
  artifactPath: string;
  artifactBlob: string;
  mode: DeliveryMode;
  headSha: string;
  autoMerge: boolean;
  reviewPlan: boolean;
  allowedRuleFiles: string[];
  source: "tty" | "chat";
  grantedAt: string;
}

const SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS approvals (
    repo_root TEXT NOT NULL,
    branch TEXT NOT NULL,
    artifact_path TEXT NOT NULL,
    artifact_blob TEXT NOT NULL,
    mode TEXT NOT NULL CHECK (mode IN ('full', 'fast')),
    head_sha TEXT NOT NULL,
    auto_merge INTEGER NOT NULL CHECK (auto_merge IN (0, 1)),
    review_plan INTEGER NOT NULL CHECK (review_plan IN (0, 1)),
    allowed_rule_files TEXT NOT NULL,
    source TEXT NOT NULL CHECK (source IN ('tty', 'chat')),
    granted_at TEXT NOT NULL,
    PRIMARY KEY (repo_root, branch, artifact_path, artifact_blob, mode)
  )
`;

const SELECT_COLUMNS = `
  repo_root, branch, artifact_path, artifact_blob, mode, head_sha,
  auto_merge, review_plan, allowed_rule_files, source, granted_at
`;

function approvalsDbPath(): string {
  return join(stateHome(), "approvals.sqlite");
}

function requireNonEmpty(value: string, label: string): string {
  requireCondition(
    typeof value === "string" && value.trim().length > 0,
    `${label} must be a non-empty string.`,
  );
  return value.trim();
}

function validateMode(mode: DeliveryMode): DeliveryMode {
  requireCondition(
    mode === "full" || mode === "fast",
    `Invalid delivery mode "${String(mode)}"; expected "full" or "fast".`,
  );
  return mode;
}

function normalizeAllowedRuleFiles(files: readonly string[] | undefined): string[] {
  if (files === undefined) {
    return [];
  }
  requireCondition(Array.isArray(files), "Allowed rule files must be an array of strings.");
  const normalized = files.map((entry, idx) =>
    requireNonEmpty(entry, `Allowed rule file [${idx}]`),
  );
  return Array.from(new Set(normalized)).sort();
}

function parseAllowedRuleFiles(raw: unknown): string[] {
  const parsed: unknown = JSON.parse(String(raw));
  requireCondition(
    Array.isArray(parsed) && parsed.every((item) => typeof item === "string"),
    "Stored allowed_rule_files must be a JSON array of strings.",
  );
  return parsed;
}

function toApprovalRecord(row: Record<string, unknown>): ApprovalRecord {
  const mode = row.mode;
  requireCondition(
    mode === "full" || mode === "fast",
    `Stored approval mode "${String(mode)}" is invalid; expected "full" or "fast".`,
  );
  const source = row.source;
  requireCondition(
    source === "tty" || source === "chat",
    `Stored approval source "${String(source)}" is invalid; expected "tty" or "chat".`,
  );
  return {
    repoRoot: String(row.repo_root),
    branch: String(row.branch),
    artifactPath: String(row.artifact_path),
    artifactBlob: String(row.artifact_blob),
    mode,
    headSha: String(row.head_sha),
    autoMerge: Boolean(row.auto_merge),
    reviewPlan: Boolean(row.review_plan),
    allowedRuleFiles: parseAllowedRuleFiles(row.allowed_rule_files),
    source,
    grantedAt: String(row.granted_at),
  };
}

function withWritableDb<T>(operation: (db: DatabaseSync) => T): T {
  const home = stateHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(join(home, "approvals.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
    db.exec(SCHEMA_SQL);
    const result = operation(db);
    db.exec("COMMIT");
    return result;
  } catch (error) {
    try {
      db.exec("ROLLBACK");
    } catch {
      // Ignore rollback errors when no transaction is active.
    }
    throw error;
  } finally {
    db.close();
  }
}

function withReadableDb<T>(operation: (db: DatabaseSync) => T, fallback: T): T {
  const path = approvalsDbPath();
  if (!existsSync(path)) {
    return fallback;
  }
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'approvals'")
      .get();
    if (!table) {
      return fallback;
    }
    return operation(db);
  } finally {
    db.close();
  }
}

/** Return the canonical repository key shared across all worktrees of `root`. */
export function repoKey(root: string): string {
  return realpathSync(commonGitDir(root));
}

/** Record a human green-flag approval bound to the committed `HEAD:<artifactPath>` blob. */
export function recordApproval(input: {
  root: string;
  artifactPath: string;
  mode: DeliveryMode;
  autoMerge: boolean;
  reviewPlan?: boolean;
  allowedRuleFiles?: readonly string[];
  source: "tty" | "chat";
  isTty?: boolean;
  expectedBlob?: string;
  expectedBranch?: string;
  expectedHead?: string;
}): ApprovalRecord {
  requireCondition(
    input.source === "tty" || input.source === "chat",
    'Approval source must be "tty" or "chat".',
  );
  const mode = validateMode(input.mode);
  const artifactPath = requireNonEmpty(input.artifactPath, "Artifact path");
  const allowedRuleFiles = normalizeAllowedRuleFiles(input.allowedRuleFiles);
  const isTty = input.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY);

  if (input.autoMerge) {
    requireCondition(input.source !== "chat", "Chat approvals cannot grant auto-merge.");
    requireCondition(isTty, "Interactive TTY confirmation is required to grant auto-merge.");
  }

  const repoRoot = repoKey(input.root);
  const currentBranch = branch(input.root);
  requireCondition(
    currentBranch.length > 0 && currentBranch !== "HEAD",
    "Cannot record approval while HEAD is detached.",
  );

  const headSha = head(input.root);
  requireCondition(headSha.length > 0, "Cannot determine current HEAD commit.");

  const artifactBlob = git(input.root, "rev-parse", `HEAD:${artifactPath}`).trim();
  requireCondition(
    artifactBlob.length > 0,
    `Could not resolve committed blob for artifact "${artifactPath}".`,
  );
  const objectType = git(input.root, "cat-file", "-t", `HEAD:${artifactPath}`).trim();
  requireCondition(
    objectType === "blob",
    `Artifact path "${artifactPath}" in HEAD must refer to a file blob.`,
  );

  requireCondition(
    (input.expectedBranch === undefined || currentBranch === input.expectedBranch) &&
      (input.expectedHead === undefined || headSha === input.expectedHead) &&
      (input.expectedBlob === undefined || artifactBlob === input.expectedBlob),
    "The artifact, branch, or commit changed while waiting for approval.",
  );

  const record: ApprovalRecord = {
    repoRoot,
    branch: currentBranch,
    artifactPath,
    artifactBlob,
    mode,
    headSha,
    autoMerge: Boolean(input.autoMerge),
    reviewPlan: Boolean(input.reviewPlan),
    allowedRuleFiles,
    source: input.source,
    grantedAt: new Date().toISOString(),
  };

  return withWritableDb((db) => {
    db.prepare(
      `INSERT INTO approvals (
         repo_root, branch, artifact_path, artifact_blob, mode, head_sha,
         auto_merge, review_plan, allowed_rule_files, source, granted_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_root, branch, artifact_path, artifact_blob, mode) DO UPDATE SET
         head_sha = excluded.head_sha,
         auto_merge = excluded.auto_merge,
         review_plan = excluded.review_plan,
         allowed_rule_files = excluded.allowed_rule_files,
         source = excluded.source,
         granted_at = excluded.granted_at`,
    ).run(
      record.repoRoot,
      record.branch,
      record.artifactPath,
      record.artifactBlob,
      record.mode,
      record.headSha,
      record.autoMerge ? 1 : 0,
      record.reviewPlan ? 1 : 0,
      JSON.stringify(record.allowedRuleFiles),
      record.source,
      record.grantedAt,
    );
    return record;
  });
}

/** Find a stored approval matching `(repoKey(root), branchName, artifactPath, artifactBlob, mode)`, or `null`. */
export function findApproval(
  root: string,
  branchName: string,
  artifactPath: string,
  artifactBlob: string,
  mode: DeliveryMode,
): ApprovalRecord | null {
  const validatedBranch = requireNonEmpty(branchName, "Branch name");
  const validatedArtifactPath = requireNonEmpty(artifactPath, "Artifact path");
  const validatedArtifactBlob = requireNonEmpty(artifactBlob, "Artifact blob");
  const validatedMode = validateMode(mode);
  const repoRoot = repoKey(root);

  return withReadableDb((db) => {
    const row = db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM approvals
         WHERE repo_root = ? AND branch = ? AND artifact_path = ? AND artifact_blob = ? AND mode = ?`,
      )
      .get(
        repoRoot,
        validatedBranch,
        validatedArtifactPath,
        validatedArtifactBlob,
        validatedMode,
      ) as Record<string, unknown> | undefined;

    return row ? toApprovalRecord(row) : null;
  }, null);
}

/** Find the most recently recorded approval for `(repoKey(root), branchName)`, or `null`. */
export function findLatestBranchApproval(root: string, branchName: string): ApprovalRecord | null {
  const validatedBranch = requireNonEmpty(branchName, "Branch name");
  const repoRoot = repoKey(root);

  return withReadableDb((db) => {
    const row = db
      .prepare(
        `SELECT ${SELECT_COLUMNS}
         FROM approvals
         WHERE repo_root = ? AND branch = ?
         ORDER BY granted_at DESC, rowid DESC
         LIMIT 1`,
      )
      .get(repoRoot, validatedBranch) as Record<string, unknown> | undefined;

    return row ? toApprovalRecord(row) : null;
  }, null);
}

/** Return the matching approval record or throw a plain-English refusal error. */
export function requireApproval(
  root: string,
  branchName: string,
  artifactPath: string,
  artifactBlob: string,
  mode: DeliveryMode,
): ApprovalRecord {
  const record = findApproval(root, branchName, artifactPath, artifactBlob, mode);
  requireCondition(
    record !== null,
    `No green-flag approval covers "${artifactPath}" (${mode}) at blob ${artifactBlob} on branch "${branchName}".`,
  );
  return record;
}

/** Delete all approval rows matching `(repoKey(root), branchName, artifactPath)`. */
export function revokeApproval(root: string, branchName: string, artifactPath: string): void {
  const validatedBranch = requireNonEmpty(branchName, "Branch name");
  const validatedArtifactPath = requireNonEmpty(artifactPath, "Artifact path");
  const repoRoot = repoKey(root);

  if (!existsSync(approvalsDbPath())) {
    return;
  }

  withWritableDb((db) => {
    db.prepare(
      "DELETE FROM approvals WHERE repo_root = ? AND branch = ? AND artifact_path = ?",
    ).run(repoRoot, validatedBranch, validatedArtifactPath);
  });
}
