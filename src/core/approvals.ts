import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { parseCardKey } from "../adapters/board.ts";
import { branch, git, head, requireCondition } from "../adapters/git.ts";
import { askCode, askDigest, type OwnerAnswer } from "./ask.ts";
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

/** Everything that an approval of a component covers. */
export interface ComponentPins {
  component: number;
  specPath: string;
  specBlob: string;
  cards: { number: number; key: string }[];
  ruleFiles: string[];
}

/** An approval of a component's shared spec, valid for the cards it lists. */
export interface ComponentApproval {
  component: number;
  specBlob: string;
  autoMerge: true;
  reviewPlan: false;
  allowedRuleFiles: string[];
  source: "tty" | "phone";
  grantedAt: string;
}

export type ComponentState = "asked" | "declined" | "approved";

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

const COMPONENT_SCHEMA_SQL = `
  CREATE TABLE IF NOT EXISTS component_approvals (
    repo_root TEXT NOT NULL,
    digest TEXT NOT NULL,
    component INTEGER NOT NULL,
    spec_path TEXT NOT NULL,
    spec_blob TEXT NOT NULL,
    cards TEXT NOT NULL,
    rule_files TEXT NOT NULL,
    state TEXT NOT NULL,
    source TEXT,
    item TEXT,
    question_event TEXT,
    answer_event TEXT,
    decided_at TEXT,
    PRIMARY KEY (repo_root, digest)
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

function withWritableDb<T>(operation: (db: Database) => T): T {
  const home = stateHome();
  mkdirSync(home, { recursive: true, mode: 0o700 });
  const db = new Database(join(home, "approvals.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout = 5000; BEGIN IMMEDIATE;");
    db.exec(SCHEMA_SQL);
    db.exec(COMPONENT_SCHEMA_SQL);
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

function withReadableDb<T>(
  name: "approvals" | "component_approvals",
  operation: (db: Database) => T,
  fallback: T,
): T {
  const path = approvalsDbPath();
  if (!existsSync(path)) {
    return fallback;
  }
  const db = new Database(path, { readonly: true });
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const table = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(name);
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

/** Find the branch's own approval of the exact artifact version, or else a component's that lists `card`. */
export function findApproval(
  root: string,
  branchName: string,
  artifactPath: string,
  artifactBlob: string,
  mode: DeliveryMode,
  card?: string,
): ApprovalRecord | ComponentApproval | null {
  const validatedBranch = requireNonEmpty(branchName, "Branch name");
  const validatedArtifactPath = requireNonEmpty(artifactPath, "Artifact path");
  const validatedArtifactBlob = requireNonEmpty(artifactBlob, "Artifact blob");
  const validatedMode = validateMode(mode);
  const repoRoot = repoKey(root);

  const own = withReadableDb(
    "approvals",
    (db) => {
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
        ) as Record<string, unknown> | null;

      return row ? toApprovalRecord(row) : null;
    },
    null,
  );
  if (own || validatedMode !== "full" || card === undefined) {
    return own;
  }
  const key = parseCardKey(card);
  const number = Number(/#(\d+)\b/.exec(card)?.[1]);
  return (
    approvedComponents(root, "spec_path = ? AND spec_blob = ?", [
      validatedArtifactPath,
      validatedArtifactBlob,
    ]).find(({ cards }) => cards.some((entry) => entry.key === key && entry.number === number))
      ?.approval ?? null
  );
}

/** Find the most recently recorded approval for `(repoKey(root), branchName)`, or `null`. */
export function findLatestBranchApproval(root: string, branchName: string): ApprovalRecord | null {
  const validatedBranch = requireNonEmpty(branchName, "Branch name");
  const repoRoot = repoKey(root);

  return withReadableDb(
    "approvals",
    (db) => {
      const row = db
        .prepare(
          `SELECT ${SELECT_COLUMNS}
         FROM approvals
         WHERE repo_root = ? AND branch = ?
         ORDER BY granted_at DESC, rowid DESC
         LIMIT 1`,
        )
        .get(repoRoot, validatedBranch) as Record<string, unknown> | null;

      return row ? toApprovalRecord(row) : null;
    },
    null,
  );
}

/** Return the matching approval record or throw a plain-English refusal error. */
export function requireApproval(
  root: string,
  branchName: string,
  artifactPath: string,
  artifactBlob: string,
  mode: DeliveryMode,
  card?: string,
): ApprovalRecord | ComponentApproval {
  const record = findApproval(root, branchName, artifactPath, artifactBlob, mode, card);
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

function pinnedParts(root: string, pins: ComponentPins): unknown[] {
  return [
    "component",
    repoKey(root),
    pins.component,
    pins.specPath,
    pins.specBlob,
    pins.cards.toSorted((a, b) => a.number - b.number).map(({ number, key }) => [number, key]),
    normalizeAllowedRuleFiles(pins.ruleFiles),
  ];
}

/** Return the code of a question about `pins`. It changes with everything the approval covers. */
export function componentCode(root: string, pins: ComponentPins): string {
  return askCode(pinnedParts(root, pins));
}

function parseCards(raw: unknown): ComponentPins["cards"] {
  const parsed: unknown = JSON.parse(String(raw));
  requireCondition(
    Array.isArray(parsed) &&
      parsed.every((card) => typeof card?.number === "number" && typeof card?.key === "string"),
    "Stored component cards must be a JSON array of numbers and keys.",
  );
  return parsed;
}

/** List approved versions, newest first. */
function approvedComponents(
  root: string,
  where: "spec_path = ? AND spec_blob = ?" | "component = ? AND spec_path = ?",
  values: [string | number, string],
): { cards: ComponentPins["cards"]; approval: ComponentApproval }[] {
  const repoRoot = repoKey(root);
  return withReadableDb(
    "component_approvals",
    (db) => {
      const rows = db
        .prepare(
          `SELECT * FROM component_approvals
           WHERE repo_root = ? AND state = 'approved' AND ${where}
           ORDER BY decided_at DESC, rowid DESC`,
        )
        .all(repoRoot, ...values) as Record<string, unknown>[];
      return rows.map((row) => {
        const source = row.source;
        requireCondition(
          source === "tty" || source === "phone",
          `Stored component approval source "${String(source)}" is invalid; expected "tty" or "phone".`,
        );
        return {
          cards: parseCards(row.cards),
          approval: {
            component: Number(row.component),
            specBlob: String(row.spec_blob),
            autoMerge: true,
            reviewPlan: false,
            allowedRuleFiles: parseAllowedRuleFiles(row.rule_files),
            source,
            grantedAt: String(row.decided_at),
          },
        };
      });
    },
    [],
  );
}

/** Return what is recorded for exactly this version of the component, or `null` if it was never asked. */
export function componentState(root: string, pins: ComponentPins): ComponentState | null {
  const values = [repoKey(root), askDigest(pinnedParts(root, pins))] as const;
  return withReadableDb(
    "component_approvals",
    (db) => {
      const row = db
        .prepare("SELECT state FROM component_approvals WHERE repo_root = ? AND digest = ?")
        .get(...values) as Record<string, unknown> | null;
      const state = row?.state ?? null;
      requireCondition(
        state === null || state === "asked" || state === "declined" || state === "approved",
        `Stored component approval state "${String(state)}" is invalid.`,
      );
      return state;
    },
    null,
  );
}

/** Find the newest approved version of the component's spec, or `null`. */
export function lastComponentApproval(
  root: string,
  component: number,
  specPath: string,
): ComponentApproval | null {
  const where = "component = ? AND spec_path = ?";
  return approvedComponents(root, where, [component, specPath])[0]?.approval ?? null;
}

function writeComponent(
  root: string,
  pins: ComponentPins,
  state: ComponentState,
  source: ComponentApproval["source"] | null,
  answer: OwnerAnswer | null,
): void {
  const row = [
    repoKey(root),
    askDigest(pinnedParts(root, pins)),
    pins.component,
    pins.specPath,
    pins.specBlob,
    JSON.stringify(pins.cards.map(({ number, key }) => ({ number, key }))),
    JSON.stringify(normalizeAllowedRuleFiles(pins.ruleFiles)),
    state,
    source,
    answer?.item ?? null,
    answer?.questionEvent ?? null,
    answer?.answerEvent ?? null,
    source === null ? null : new Date().toISOString(),
  ];
  // An approval replaces any state, "Not now" only a question, and a question nothing.
  const replaces = { approved: "TRUE", declined: "state = 'asked'", asked: "FALSE" }[state];
  withWritableDb((db) => {
    db.prepare(
      `INSERT INTO component_approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(repo_root, digest) DO UPDATE SET
         state = excluded.state,
         source = excluded.source,
         item = excluded.item,
         question_event = excluded.question_event,
         answer_event = excluded.answer_event,
         decided_at = excluded.decided_at
       WHERE ${replaces}`,
    ).run(...row);
  });
}

/** Record that the owner was asked about this version. A decision that exists stays. */
export function recordComponentAsked(root: string, pins: ComponentPins): void {
  writeComponent(root, pins, "asked", null, null);
}

/** Record the owner's decision and return the state that now holds. "Not now" never removes an approval. */
export function recordComponentDecision(
  root: string,
  pins: ComponentPins,
  decision:
    | { source: "tty"; isTty?: boolean }
    | { source: "phone"; approved: boolean; answer: OwnerAnswer },
): "declined" | "approved" {
  if (decision.source === "tty") {
    requireCondition(
      decision.isTty ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
      "Interactive TTY confirmation is required to grant auto-merge.",
    );
    writeComponent(root, pins, "approved", "tty", null);
  } else {
    const state = decision.approved ? "approved" : "declined";
    writeComponent(root, pins, state, "phone", decision.answer);
  }
  return componentState(root, pins) === "approved" ? "approved" : "declined";
}
