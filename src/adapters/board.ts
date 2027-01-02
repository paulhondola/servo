import { isAbsolute, posix } from "node:path";

import { gh, ghWithInput, git, requireCondition } from "./git.ts";
import type { ComponentPins } from "../core/approvals.ts";
import { loadConfig, type BoardStatusKey, type ServoConfig } from "../core/config.ts";
import { cardKeys, parseSpec } from "../core/plan.ts";

const GRAPHQL_FEATURES_HEADER = "GraphQL-Features: sub_issues,issue_dependencies";
const MAX_PROJECT_ITEM_PAGES = 5;
const VALID_STATUS_KEYS: readonly BoardStatusKey[] = [
  "backlog",
  "ready",
  "inProgress",
  "inReview",
  "done",
];

type GraphQlVarValue = string | number | boolean;

/** Something new that nobody has decided on. */
const IDEA_LABEL = "idea";
/** A bug that turned out not to be small, or that leaves a decision open. */
const NEEDS_PLANNING_LABEL = "needs-planning";
/** The label of a test that fails by chance. It costs every card time, so its fix comes first. */
const FLAKY_LABEL = "flaky";

interface GraphQlErrorEntry {
  message?: unknown;
}

interface GraphQlResponse<T> {
  data?: T;
  errors?: GraphQlErrorEntry[];
}

interface IssueLabelConnection {
  nodes?: { name?: string | null }[] | null;
}

interface IssueCommentConnection {
  nodes?: { body?: string | null }[] | null;
}

interface IssueRefNode {
  id?: string | null;
  number: number;
  state: string;
  url?: string | null;
}

interface ParentIssueNode {
  id: string;
  number: number;
  title: string;
  state: string;
  body?: string | null;
  labels?: IssueLabelConnection | null;
  comments?: IssueCommentConnection | null;
  subIssues?: {
    totalCount: number;
    nodes?: IssueRefNode[] | null;
  } | null;
}

interface IssueNode {
  id: string;
  number: number;
  title: string;
  state: string;
  url: string;
  body?: string | null;
  labels?: IssueLabelConnection | null;
  comments?: IssueCommentConnection | null;
  parent?: ParentIssueNode | null;
  subIssues?: {
    totalCount: number;
    nodes?: IssueRefNode[] | null;
  } | null;
  blockedBy?: {
    nodes?: IssueRefNode[] | null;
  } | null;
  blocking?: {
    nodes?: IssueRefNode[] | null;
  } | null;
}

interface ProjectFieldOption {
  id: string;
  name: string;
}

interface ProjectFieldNode {
  id?: string;
  name?: string;
  options?: ProjectFieldOption[];
}

interface ProjectItemFieldValueNode {
  name?: string;
  field?: { name?: string } | null;
}

interface ProjectItemNode {
  id: string;
  fieldValues?: { nodes?: (ProjectItemFieldValueNode | null)[] | null } | null;
  content?: {
    number?: number;
    state?: string;
    repository?: { owner?: { login?: string | null } | null; name?: string | null } | null;
    labels?: IssueLabelConnection | null;
  } | null;
}

interface ProjectV2Node {
  id: string;
  fields?: { nodes?: (ProjectFieldNode | null)[] | null } | null;
  items?: {
    pageInfo?: { hasNextPage?: boolean; endCursor?: string | null } | null;
    nodes?: (ProjectItemNode | null)[] | null;
  } | null;
}

interface SnapshotItem {
  itemId: string;
  issueNumber: number;
  statusName: string | null;
  labels: string[];
  priority?: string | null;
  state?: string;
}

interface ProjectSnapshot {
  projectId: string;
  statusFieldId: string;
  statusFieldName: string;
  optionsByLowerName: Map<string, ProjectFieldOption>;
  itemsByNumber: Map<number, SnapshotItem>;
}

export interface BoardCheckResult {
  enabled: boolean;
  ok: true;
  card?: {
    number: number;
    title: string;
    url: string;
    status: string | null;
    labels: string[];
  };
  component?: {
    number: number;
    title: string;
    cardCount: number;
    specPath?: string;
  };
  exclusiveOk?: true;
}

/** A card that may start, with what stands in its way. */
export interface ReadyCard {
  number: number;
  key: string | null;
  title: string;
  priority: string | null;
  labels: string[];
  open: boolean;
  component: number | null;
  /** What an approval of the component covers now, or `null` if it can't be approved. */
  scope: ComponentScope | null;
  /** Why the card can't start, or `null`. */
  skip: string | null;
}

/** What an approval of a component covers, as GitHub and the default branch have it now. */
export interface ComponentScope extends ComponentPins {
  title: string;
  specUrl: string;
  cards: { number: number; key: string; done: boolean }[];
}

export interface BoardSyncResult {
  enabled: boolean;
  ok: boolean;
  card: number;
  targetStatus?: string;
  updated: { number: number; status: string }[];
  unblocked: { number: number; status: string }[];
  warnings: string[];
}

export interface BoardLinkSpecResult {
  enabled: boolean;
  ok: true;
  component?: number;
  specPath?: string;
  updatedIssue?: boolean;
  unblock?: BoardSyncResult;
}

const ISSUE_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      id
      number
      title
      state
      url
      body
      labels(first: 50) { nodes { name } }
      comments(first: 50) { nodes { body } }
      parent {
        id
        number
        title
        state
        body
        labels(first: 50) { nodes { name } }
        comments(first: 50) { nodes { body } }
        subIssues(first: 100) { totalCount nodes { id number state } }
      }
      subIssues(first: 100) { totalCount nodes { id number state } }
      blockedBy(first: 50) { nodes { number state url } }
      blocking(first: 50) { nodes { id number state } }
    }
  }
}`;

const COMPONENT_QUERY = `
query($owner: String!, $name: String!, $number: Int!) {
  repository(owner: $owner, name: $name) {
    issue(number: $number) {
      number
      title
      body
      labels(first: 50) { nodes { name } }
      comments(first: 50) { nodes { body } }
      subIssues(first: 100) {
        totalCount
        nodes { number title state body labels(first: 50) { nodes { name } } }
      }
    }
  }
}`;

function buildProjectQuery(ownerType: "user" | "org"): string {
  const rootField = ownerType === "org" ? "organization" : "user";
  return `
query($owner: String!, $projectNumber: Int!, $cursor: String) {
  ${rootField}(login: $owner) {
    projectV2(number: $projectNumber) {
      id
      fields(first: 50) {
        nodes {
          ... on ProjectV2SingleSelectField {
            id
            name
            options { id name }
          }
        }
      }
      items(first: 100, after: $cursor) {
        pageInfo { hasNextPage endCursor }
        nodes {
          id
          fieldValues(first: 20) {
            nodes {
              ... on ProjectV2ItemFieldSingleSelectValue {
                name
                field { ... on ProjectV2FieldCommon { name } }
              }
            }
          }
          content {
            ... on Issue {
              number
              state
              repository { owner { login } name }
              labels(first: 50) { nodes { name } }
            }
          }
        }
      }
    }
  }
}`;
}

const ADD_PROJECT_ITEM_MUTATION = `
mutation($projectId: ID!, $contentId: ID!) {
  addProjectV2ItemById(input: { projectId: $projectId, contentId: $contentId }) {
    item { id }
  }
}`;

const UPDATE_PROJECT_ITEM_STATUS_MUTATION = `
mutation($projectId: ID!, $itemId: ID!, $fieldId: ID!, $optionId: String!) {
  updateProjectV2ItemFieldValue(
    input: {
      projectId: $projectId
      itemId: $itemId
      fieldId: $fieldId
      value: { singleSelectOptionId: $optionId }
    }
  ) {
    projectV2Item { id }
  }
}`;

const ADD_SUB_ISSUE_MUTATION = `
mutation($parentId: ID!, $childId: ID!) {
  addSubIssue(input: { issueId: $parentId, subIssueId: $childId }) {
    issue { number }
  }
}`;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeCardKey(raw: string): string | null {
  const normalized = raw.trim().toLowerCase().replace(/\s+/g, "-");
  return normalized.length > 0 ? normalized : null;
}

/** Parse a positive GitHub issue number from `"42"`, `"#42"`, or `"**Card:** key, #42"`. */
export function parseCardNumber(input: string): number {
  const trimmed = input.trim();
  const direct = /^#?(\d+)$/.exec(trimmed);
  const embedded = direct ? null : /#(\d+)\b/.exec(trimmed);
  const rawDigits = direct?.[1] ?? embedded?.[1];
  requireCondition(rawDigits !== undefined, `Could not parse a card issue number from "${input}".`);
  const parsed = Number.parseInt(rawDigits, 10);
  requireCondition(
    Number.isInteger(parsed) && parsed >= 1,
    `Card issue number must be a positive integer, got "${input}".`,
  );
  return parsed;
}

/** Extract a normalized lowercase kebab-case card key from `"**Card:** <key>, #42"`, or `null`. */
export function parseCardKey(input: string): string | null {
  const stripped = input.trim().replace(/^\*\*Card:\*\*\s*/i, "");
  const match = /^`?([A-Za-z0-9][A-Za-z0-9 _.-]*?)`?\s*,\s*\[?#\d+\b/.exec(stripped);
  if (!match?.[1]) {
    return null;
  }
  return normalizeCardKey(match[1]);
}

/** Whether two card texts name the same card, however each is written. A missing number is no difference. */
export function sameCard(a: string, b: string): boolean {
  const parse = (text: string) => {
    const number = /#(\d+)\b/.exec(text)?.[1];
    const key = parseCardKey(text) ?? (number ? null : normalizeCardKey(text.replaceAll("`", "")));
    return { number, key };
  };
  const cardA = parse(a);
  const cardB = parse(b);
  if (cardA.number && cardB.number && cardA.number !== cardB.number) {
    return false;
  }
  return cardA.key !== null && cardB.key !== null
    ? cardA.key === cardB.key
    : cardA.number === cardB.number;
}

function resolveCardNumber(cardInput: string | number): number {
  if (typeof cardInput === "number") {
    requireCondition(
      Number.isInteger(cardInput) && cardInput >= 1,
      `Card issue number must be a positive integer, got ${cardInput}.`,
    );
    return cardInput;
  }
  return parseCardNumber(cardInput);
}

/** Resolve `{ owner, name }` via `gh repo view --json owner,name`. */
export function resolveRepoSlug(root: string): { owner: string; name: string } {
  const raw = gh(root, "repo", "view", "--json", "owner,name");
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error("Could not parse `gh repo view --json owner,name` output as JSON.");
  }
  requireCondition(
    typeof parsed === "object" && parsed !== null,
    "Invalid repository metadata returned by `gh repo view`.",
  );
  const record = parsed as { owner?: { login?: unknown }; name?: unknown };
  const owner = typeof record.owner?.login === "string" ? record.owner.login.trim() : "";
  const name = typeof record.name === "string" ? record.name.trim() : "";
  requireCondition(
    owner.length > 0 && name.length > 0,
    "Repository metadata from `gh repo view` is missing owner.login or name.",
  );
  return { owner, name };
}

function graphql<T>(
  root: string,
  query: string,
  vars: Record<string, GraphQlVarValue | null | undefined>,
): T {
  const args = ["api", "graphql", "-H", GRAPHQL_FEATURES_HEADER, "-f", `query=${query}`];
  for (const [key, value] of Object.entries(vars)) {
    if (value === undefined || value === null) {
      continue;
    }
    if (typeof value === "number" || typeof value === "boolean") {
      args.push("-F", `${key}=${String(value)}`);
    } else {
      args.push("-f", `${key}=${value}`);
    }
  }
  const raw = gh(root, ...args);
  let parsed: GraphQlResponse<T>;
  try {
    parsed = JSON.parse(raw) as GraphQlResponse<T>;
  } catch {
    throw new Error("GitHub GraphQL returned invalid JSON.");
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const messages = parsed.errors
      .map((entry) => (typeof entry.message === "string" ? entry.message.trim() : "unknown error"))
      .filter((msg) => msg.length > 0);
    throw new Error(`GitHub GraphQL error: ${messages.join("; ") || "unknown error"}`);
  }
  requireCondition(
    parsed.data !== undefined && parsed.data !== null,
    "GitHub GraphQL response omitted data.",
  );
  return parsed.data;
}

function requireBoardConfig(config: ServoConfig): { projectNumber: number; owner: string } {
  const { projectNumber, owner } = config.github.board;
  requireCondition(
    typeof projectNumber === "number" && Number.isInteger(projectNumber) && projectNumber >= 1,
    'Config field "github.board.project_number" must be a positive integer when board is enabled.',
  );
  requireCondition(
    owner.trim().length > 0,
    'Config field "github.board.owner" must be a non-empty string when board is enabled.',
  );
  return { projectNumber, owner: owner.trim() };
}

function extractLabelNames(connection?: IssueLabelConnection | null): string[] {
  const nodes = connection?.nodes ?? [];
  const names: string[] = [];
  for (const node of nodes) {
    if (typeof node?.name === "string" && node.name.trim().length > 0) {
      names.push(node.name.trim());
    }
  }
  return names;
}

function hasLabel(labels: readonly string[], target: string): boolean {
  const lower = target.trim().toLowerCase();
  return labels.some((label) => label.toLowerCase() === lower);
}

function fetchIssue(
  root: string,
  slug: { owner: string; name: string },
  issueNumber: number,
): IssueNode {
  const data = graphql<{ repository?: { issue?: IssueNode | null } | null }>(root, ISSUE_QUERY, {
    owner: slug.owner,
    name: slug.name,
    number: issueNumber,
  });
  const issue = data.repository?.issue ?? null;
  requireCondition(issue !== null, `GitHub issue #${issueNumber} was not found.`);
  return issue;
}

function loadProjectSnapshot(
  root: string,
  config: ServoConfig,
  slug: { owner: string; name: string },
  options?: { requireAll?: boolean },
): ProjectSnapshot {
  const { projectNumber, owner } = requireBoardConfig(config);
  const { ownerType, statusField } = config.github.board;
  const query = buildProjectQuery(ownerType);
  const rootKey = ownerType === "org" ? "organization" : "user";
  const wantedFieldLower = statusField.trim().toLowerCase();
  const slugOwnerLower = slug.owner.trim().toLowerCase();
  const slugNameLower = slug.name.trim().toLowerCase();

  let projectId: string | null = null;
  let statusFieldId: string | null = null;
  let statusFieldName: string | null = null;
  const optionsByLowerName = new Map<string, ProjectFieldOption>();
  const itemsByNumber = new Map<number, SnapshotItem>();

  let cursor: string | null = null;
  for (let page = 0; page < MAX_PROJECT_ITEM_PAGES; page += 1) {
    const data: Record<string, { projectV2?: ProjectV2Node | null } | null> = graphql(root, query, {
      owner,
      projectNumber,
      cursor,
    });
    const project: ProjectV2Node | null = data[rootKey]?.projectV2 ?? null;
    requireCondition(
      project !== null,
      `GitHub project #${projectNumber} was not found for ${ownerType} "${owner}".`,
    );

    if (projectId === null) {
      projectId = project.id;
      const fields = project.fields?.nodes ?? [];
      for (const field of fields) {
        if (
          field &&
          typeof field.id === "string" &&
          typeof field.name === "string" &&
          field.name.trim().toLowerCase() === wantedFieldLower &&
          Array.isArray(field.options)
        ) {
          statusFieldId = field.id;
          statusFieldName = field.name;
          for (const option of field.options) {
            optionsByLowerName.set(option.name.trim().toLowerCase(), option);
          }
          break;
        }
      }
      requireCondition(
        statusFieldId !== null && statusFieldName !== null,
        `GitHub project #${projectNumber} has no single-select field named "${statusField}".`,
      );
    }

    const itemNodes = project.items?.nodes ?? [];
    for (const item of itemNodes) {
      if (!item || typeof item.content?.number !== "number") {
        continue;
      }
      const itemRepo = item.content.repository;
      if (itemRepo) {
        const itemOwner = itemRepo.owner?.login?.trim().toLowerCase() ?? "";
        const itemName = itemRepo.name?.trim().toLowerCase() ?? "";
        if (itemOwner !== slugOwnerLower || itemName !== slugNameLower) {
          continue;
        }
      }
      const valueOf = (field: string): string | null =>
        item.fieldValues?.nodes?.find((fv) => fv?.field?.name?.trim().toLowerCase() === field)
          ?.name ?? null;
      itemsByNumber.set(item.content.number, {
        itemId: item.id,
        issueNumber: item.content.number,
        statusName: valueOf(wantedFieldLower),
        labels: extractLabelNames(item.content.labels),
        priority: valueOf("priority"),
        state: item.content.state,
      });
    }

    const pageInfo = project.items?.pageInfo;
    if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
      break;
    }
    cursor = pageInfo.endCursor;
    requireCondition(
      !options?.requireAll || page + 1 < MAX_PROJECT_ITEM_PAGES,
      `GitHub project #${projectNumber} has more items than Servo reads (${MAX_PROJECT_ITEM_PAGES} pages).`,
    );
  }

  return {
    projectId: projectId!,
    statusFieldId: statusFieldId!,
    statusFieldName: statusFieldName!,
    optionsByLowerName,
    itemsByNumber,
  };
}

function normalizeSafeSpecPath(specPath: string, specsDir: string): string {
  const trimmed = specPath.trim();
  requireCondition(trimmed.length > 0, "Shared spec path must not be empty.");
  requireCondition(
    !trimmed.startsWith("/") && !trimmed.startsWith("\\") && !isAbsolute(trimmed),
    `Refusing shared spec path "${specPath}": path must be relative to the repository root.`,
  );
  requireCondition(
    !trimmed.includes("\\"),
    `Refusing shared spec path "${specPath}": backslashes are not allowed.`,
  );
  const segments = trimmed.split("/");
  requireCondition(
    !segments.includes("..") && !segments.includes(".") && !segments.includes(""),
    `Refusing shared spec path "${specPath}": path traversal or empty segments are not allowed.`,
  );
  const normalized = posix.normalize(trimmed);
  const normalizedSpecsDir = posix.normalize(specsDir.replaceAll("\\", "/")).replace(/\/+$/, "");
  requireCondition(
    normalized.startsWith(`${normalizedSpecsDir}/`),
    `Refusing shared spec path "${specPath}": path must live inside "${normalizedSpecsDir}/".`,
  );
  return normalized;
}

function verifyOriginRegularFile(
  root: string,
  defaultBranch: string,
  specPath: string,
  specsDir: string,
  ref = `origin/${defaultBranch}`,
): { specPath: string; content: string } {
  const normalized = normalizeSafeSpecPath(specPath, specsDir);
  const parts = normalized.split("/");
  for (let i = 0; i < parts.length; i += 1) {
    const prefix = parts.slice(0, i + 1).join("/");
    const isLeaf = i === parts.length - 1;
    const entry = git(root, "ls-tree", ref, "--", prefix).trim();
    requireCondition(
      entry.length > 0,
      `Shared spec path "${normalized}" is missing "${prefix}" on ${ref} (run "git fetch origin ${defaultBranch}" first if the PR just merged).`,
    );
    const firstLine = entry.split(/\r?\n/, 1)[0] ?? "";
    const mode = firstLine.split(/\s+/, 1)[0] ?? "";
    requireCondition(
      mode !== "120000",
      `Refusing shared spec path "${normalized}": "${prefix}" is a symlink (mode 120000) on ${ref}.`,
    );
    if (isLeaf) {
      requireCondition(
        mode === "100644" || mode === "100755",
        `Refusing shared spec path "${normalized}": "${prefix}" has mode "${mode}", expected regular file on ${ref}.`,
      );
    } else {
      requireCondition(
        mode === "040000",
        `Refusing shared spec path "${normalized}": "${prefix}" has mode "${mode}", expected directory (040000) on ${ref}.`,
      );
    }
  }
  const content = git(root, "show", `${ref}:${normalized}`);
  return { specPath: normalized, content };
}

function findSpecPathInTexts(
  texts: readonly string[],
  specsDir: string,
  blobPrefix: string,
): string | null {
  for (const text of texts) {
    const marker = /<!--\s*servo-spec:\s*([^\r\n>]+?)\s*-->/i.exec(text);
    if (marker?.[1]) {
      return marker[1].trim();
    }
  }
  const normalizedSpecsDir = posix.normalize(specsDir.replaceAll("\\", "/")).replace(/\/+$/, "");
  const fallbackPattern = new RegExp(
    `(?:^|[\\s\`'"(<])(?:${escapeRegex(blobPrefix)})?(${escapeRegex(normalizedSpecsDir)}/[^\\s\`'")>#?]+)`,
    "i",
  );
  for (const text of texts) {
    const match = fallbackPattern.exec(text);
    if (match?.[1]) {
      const cleaned = match[1].trim().replace(/[.,;:!?]+$/, "");
      if (cleaned.length > 0) {
        return cleaned;
      }
    }
  }
  return null;
}

function extractSharedSpecPath(
  bodyTexts: readonly string[],
  commentTexts: readonly string[],
  specsDir: string,
  blobPrefix: string,
): string | null {
  return (
    findSpecPathInTexts(bodyTexts, specsDir, blobPrefix) ??
    findSpecPathInTexts(commentTexts, specsDir, blobPrefix)
  );
}

/** Read a component's linked shared spec from the default branch, or from `ref`. */
function readSharedSpec(
  root: string,
  cfg: ServoConfig,
  slug: { owner: string; name: string },
  parent: Pick<ParentIssueNode, "number" | "body" | "comments">,
  ref?: string,
): { specPath: string; content: string } {
  const bodyTexts: string[] = [];
  if (typeof parent.body === "string" && parent.body.length > 0) {
    bodyTexts.push(parent.body);
  }
  const commentTexts: string[] = [];
  for (const comment of parent.comments?.nodes ?? []) {
    if (typeof comment?.body === "string" && comment.body.length > 0) {
      commentTexts.push(comment.body);
    }
  }
  const rawSpecPath = extractSharedSpecPath(
    bodyTexts,
    commentTexts,
    cfg.paths.specsDir,
    `https://github.com/${slug.owner}/${slug.name}/blob/${cfg.defaultBranch}/`,
  );
  requireCondition(
    rawSpecPath !== null,
    `Multi-card component #${parent.number} has no linked shared spec in its body or comments.`,
  );
  return verifyOriginRegularFile(root, cfg.defaultBranch, rawSpecPath, cfg.paths.specsDir, ref);
}

function deriveCardKey(
  cardInput: string | number,
  issue: Pick<IssueNode, "title" | "body">,
  overrideKey?: string,
): string | null {
  if (overrideKey !== undefined && overrideKey.trim().length > 0) {
    return normalizeCardKey(overrideKey);
  }
  if (typeof cardInput === "string") {
    const fromArg = parseCardKey(cardInput);
    if (fromArg) {
      return fromArg;
    }
  }
  const body = issue.body ?? "";
  const keyField = /\*\*Key:\*\*\s*`?([A-Za-z0-9][A-Za-z0-9 _-]*?)`?(?:\s|$|,)/im.exec(body);
  if (keyField?.[1]) {
    return normalizeCardKey(keyField[1]);
  }
  const cardField = /\*\*Card:\*\*\s*([^\r\n]+)/i.exec(body);
  if (cardField?.[1]) {
    const fromBodyCard = parseCardKey(cardField[1]);
    if (fromBodyCard) {
      return fromBodyCard;
    }
  }
  const titlePrefix = /^([A-Za-z0-9][A-Za-z0-9-]*)\s*:/.exec(issue.title.trim());
  if (titlePrefix?.[1]) {
    return normalizeCardKey(titlePrefix[1]);
  }
  return null;
}

function findStatusOption(snapshot: ProjectSnapshot, statusName: string): ProjectFieldOption {
  const option = snapshot.optionsByLowerName.get(statusName.trim().toLowerCase());
  requireCondition(
    option !== undefined,
    `GitHub project status field "${snapshot.statusFieldName}" has no option named "${statusName}".`,
  );
  return option;
}

function ensureProjectItem(
  root: string,
  snapshot: ProjectSnapshot,
  issueNumber: number,
  contentId: string,
  labels: string[],
): SnapshotItem {
  const existing = snapshot.itemsByNumber.get(issueNumber);
  if (existing) {
    return existing;
  }
  const data = graphql<{ addProjectV2ItemById?: { item?: { id?: string } | null } | null }>(
    root,
    ADD_PROJECT_ITEM_MUTATION,
    { projectId: snapshot.projectId, contentId },
  );
  const itemId = data.addProjectV2ItemById?.item?.id;
  requireCondition(
    typeof itemId === "string" && itemId.length > 0,
    `Failed to add issue #${issueNumber} to GitHub project.`,
  );
  const created: SnapshotItem = { itemId, issueNumber, statusName: null, labels };
  snapshot.itemsByNumber.set(issueNumber, created);
  return created;
}

function setProjectItemStatus(
  root: string,
  snapshot: ProjectSnapshot,
  item: SnapshotItem,
  option: ProjectFieldOption,
): void {
  graphql<unknown>(root, UPDATE_PROJECT_ITEM_STATUS_MUTATION, {
    projectId: snapshot.projectId,
    itemId: item.itemId,
    fieldId: snapshot.statusFieldId,
    optionId: option.id,
  });
  item.statusName = option.name;
}

function buildLinkedSpecBody(
  currentBody: string,
  specPath: string,
): { body: string; changed: boolean } {
  const marker = `<!-- servo-spec: ${specPath} -->`;
  const readable = `**Shared spec:** \`${specPath}\``;
  const block = `${marker}\n${readable}`;
  const existingMarkerPattern =
    /<!--\s*servo-spec:\s*[^\r\n>]*?\s*-->(?:\r?\n\*\*Shared spec:\*\*\s*`[^`\r\n]*`)?/i;

  if (existingMarkerPattern.test(currentBody)) {
    if (currentBody.includes(marker) && currentBody.includes(readable)) {
      return { body: currentBody, changed: false };
    }
    const nextBody = currentBody.replace(existingMarkerPattern, block);
    return { body: nextBody, changed: nextBody !== currentBody };
  }

  const trimmedEnd = currentBody.trimEnd();
  const nextBody = trimmedEnd.length === 0 ? block : `${trimmedEnd}\n\n${block}`;
  return { body: nextBody, changed: true };
}

/** Return the parent Component issue number when `cardNumber` belongs to a component issue, else `null`. */
export function resolveParentComponentNumber(
  root: string,
  cardNumber: number,
  config?: ServoConfig,
): number | null {
  const cfg = config ?? loadConfig(root);
  if (!cfg.github.board.enabled) {
    return null;
  }
  try {
    const slug = resolveRepoSlug(root);
    const issue = fetchIssue(root, slug, cardNumber);
    const parent = issue.parent;
    if (!parent) {
      return null;
    }
    const parentLabels = extractLabelNames(parent.labels);
    return hasLabel(parentLabels, cfg.github.board.componentLabel) ? parent.number : null;
  } catch {
    return null;
  }
}

/** Link `childNumber` as a native GitHub sub-issue of `parentNumber`, failing soft on API errors. */
export function addSubIssue(
  root: string,
  parentNumber: number,
  childNumber: number,
): { ok: boolean; warning?: string } {
  requireCondition(
    Number.isInteger(parentNumber) && parentNumber >= 1,
    `Parent issue number must be a positive integer, got ${parentNumber}.`,
  );
  requireCondition(
    Number.isInteger(childNumber) && childNumber >= 1,
    `Child issue number must be a positive integer, got ${childNumber}.`,
  );
  try {
    const slug = resolveRepoSlug(root);
    const parent = fetchIssue(root, slug, parentNumber);
    const child = fetchIssue(root, slug, childNumber);
    graphql<unknown>(root, ADD_SUB_ISSUE_MUTATION, { parentId: parent.id, childId: child.id });
    return { ok: true };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, warning: `Sub-issue link warning: ${message}` };
  }
}

type ComponentNode = Omit<ParentIssueNode, "subIssues"> & {
  subIssues: { totalCount: number; nodes: IssueNode[] };
};

function fetchComponent(
  root: string,
  slug: { owner: string; name: string },
  component: number,
): ComponentNode {
  const data = graphql<{ repository?: { issue?: ComponentNode | null } | null }>(
    root,
    COMPONENT_QUERY,
    { owner: slug.owner, name: slug.name, number: component },
  );
  const parent = data.repository?.issue;
  requireCondition(parent, `GitHub issue #${component} was not found.`);
  return parent;
}

/**
 * Read which cards, spec version and rule files an approval of `component` covers. Finished cards
 * stay listed, so a merge doesn't change the version. Follow-up issues have the key of the card they
 * came from and are never cards. With `merge`, the spec is read from the tree that merging its commit
 * will give the default branch.
 */
export function componentScope(
  root: string,
  component: number,
  config: ServoConfig,
  merge?: { tree: string; commit: string },
): ComponentScope {
  requireCondition(
    config.github.board.enabled,
    "Approving a component needs [github.board] to be enabled.",
  );
  const slug = resolveRepoSlug(root);
  return judgeComponent(root, config, slug, fetchComponent(root, slug, component), merge);
}

function judgeComponent(
  root: string,
  config: ServoConfig,
  slug: { owner: string; name: string },
  parent: ComponentNode,
  merge?: { tree: string; commit: string },
): ComponentScope {
  const component = parent.number;
  const { componentLabel } = config.github.board;
  requireCondition(
    hasLabel(extractLabelNames(parent.labels), componentLabel),
    `Issue #${component} doesn't have the label "${componentLabel}".`,
  );
  const issues = parent.subIssues.nodes;
  requireCondition(
    issues.length === parent.subIssues.totalCount,
    `Component #${component} has more sub-issues than Servo can read.`,
  );

  const ref = `origin/${config.defaultBranch}`;
  const { specPath, content } = readSharedSpec(root, config, slug, parent, merge?.tree);
  const keys = new Set(cardKeys(content));
  requireCondition(
    keys.size > 0,
    `The spec ${specPath} names no cards, so approve its branch instead: servo greenflag <spec>.`,
  );
  const cards: ComponentScope["cards"] = [];
  for (const issue of issues) {
    const key = deriveCardKey(issue.number, issue);
    if (
      key === null ||
      !keys.has(key) ||
      hasLabel(extractLabelNames(issue.labels), config.github.laterLabel)
    ) {
      continue;
    }
    const twin = cards.find((card) => card.key === key);
    requireCondition(
      !twin,
      `#${twin?.number} and #${issue.number} both have the card key "${key}".`,
    );
    cards.push({ number: issue.number, key, done: issue.state.toUpperCase() !== "OPEN" });
  }
  requireCondition(
    cards.some((card) => !card.done),
    `Component #${component} has no open card that ${specPath} names.`,
  );

  return {
    component,
    title: parent.title.replace(/\s+/g, " ").trim(),
    specPath,
    specBlob: git(root, "rev-parse", `${merge?.tree ?? ref}:${specPath}`).trim(),
    specUrl: `https://github.com/${slug.owner}/${slug.name}/blob/${git(root, "rev-parse", merge?.commit ?? ref).trim()}/${specPath}`,
    cards,
    ruleFiles: parseSpec(content).headers.ruleFiles,
  };
}

/** Refuse a card that is closed, already in review, blocked, or in conflict with an active card. */
function judgeCard(config: ServoConfig, issue: IssueNode, snapshot: ProjectSnapshot): void {
  const cardNumber = issue.number;
  const { statuses, exclusiveLabels } = config.github.board;
  const labels = extractLabelNames(issue.labels);
  const boardStatus = snapshot.itemsByNumber.get(cardNumber)?.statusName ?? null;

  // 1. Issue must be open.
  requireCondition(
    issue.state.toUpperCase() === "OPEN",
    `Card #${cardNumber} is not open (state: ${issue.state}).`,
  );

  // 2. Board status must not already be inReview or done.
  if (boardStatus !== null) {
    const lowerStatus = boardStatus.toLowerCase();
    requireCondition(
      lowerStatus !== statuses.inReview.toLowerCase() &&
        lowerStatus !== statuses.done.toLowerCase(),
      `Card #${cardNumber} is already in status "${boardStatus}" and cannot be started.`,
    );
  }

  // 3. Zero open blockedBy dependencies.
  const openBlockers = (issue.blockedBy?.nodes ?? []).filter(
    (node) => node.state.toUpperCase() === "OPEN",
  );
  if (openBlockers.length > 0) {
    const blockerList = openBlockers.map((b) => `#${b.number}`).join(", ");
    throw new Error(`Card #${cardNumber} is blocked by open issue(s): ${blockerList}.`);
  }

  // 4. Exclusive labels must not conflict with another active card in inProgress or inReview.
  const activeStatuses = new Set([
    statuses.inProgress.toLowerCase(),
    statuses.inReview.toLowerCase(),
  ]);
  for (const exclusiveLabel of exclusiveLabels) {
    if (!hasLabel(labels, exclusiveLabel)) {
      continue;
    }
    for (const other of snapshot.itemsByNumber.values()) {
      if (other.issueNumber === cardNumber || !other.statusName) {
        continue;
      }
      if (!activeStatuses.has(other.statusName.toLowerCase())) {
        continue;
      }
      if (hasLabel(other.labels, exclusiveLabel)) {
        throw new Error(
          `Card #${cardNumber} conflicts with #${other.issueNumber} on exclusive label "${exclusiveLabel}" (currently "${other.statusName}").`,
        );
      }
    }
  }
}

/**
 * Every card in Ready, and those in `also`, by priority and number. Only a refusal becomes a `skip`:
 * a failure to read GitHub is thrown, so a caller never takes it for "nothing to do". One of `fixes`
 * that no longer exists is left out, because its run alone is affected.
 */
export function readyCards(
  root: string,
  config: ServoConfig,
  also: readonly number[] = [],
  fixes: readonly number[] = [],
): ReadyCard[] {
  requireCondition(
    config.github.board.enabled,
    "Choosing the next card needs [github.board] to be enabled.",
  );
  const slug = resolveRepoSlug(root);
  const snapshot = loadProjectSnapshot(root, config, slug, { requireAll: true });
  const { statuses, componentLabel } = config.github.board;
  const numbers = new Set(also);
  for (const item of snapshot.itemsByNumber.values()) {
    if (
      item.statusName?.toLowerCase() === statuses.ready.toLowerCase() &&
      item.state?.toUpperCase() === "OPEN"
    ) {
      numbers.add(item.issueNumber);
    }
  }

  const refusal = (err: unknown): string => (err instanceof Error ? err.message : String(err));
  const components = new Map<number, { scope: ComponentScope | null; why: string }>();
  const readComponent = (number: number) => {
    let entry = components.get(number);
    if (!entry) {
      const node = fetchComponent(root, slug, number);
      try {
        entry = { scope: judgeComponent(root, config, slug, node), why: "" };
      } catch (err: unknown) {
        entry = { scope: null, why: refusal(err) };
      }
      components.set(number, entry);
    }
    return entry;
  };

  const cards: ReadyCard[] = [];
  for (const number of numbers) {
    let issue: IssueNode;
    try {
      issue = fetchIssue(root, slug, number);
    } catch (err: unknown) {
      if (fixes.includes(number) && isGone(err)) {
        continue;
      }
      throw err;
    }
    const labels = extractLabelNames(issue.labels);
    if (hasLabel(labels, componentLabel)) {
      continue;
    }
    const parent = issue.parent;
    const component =
      parent && hasLabel(extractLabelNames(parent.labels), componentLabel) ? parent.number : null;
    const { scope, why } =
      component === null
        ? { scope: null, why: `Card #${number} belongs to no component.` }
        : readComponent(component);
    let skip: string | null = null;
    try {
      judgeCard(config, issue, snapshot);
      if (!scope) {
        skip = `needs planning: ${why}`;
      } else if (!scope.cards.some((card) => card.number === number)) {
        skip = `needs planning: ${scope.specPath} doesn't name card #${number}.`;
      }
    } catch (err: unknown) {
      skip = refusal(err);
    }
    cards.push({
      number,
      key: deriveCardKey(number, issue),
      title: issue.title,
      priority: snapshot.itemsByNumber.get(number)?.priority ?? null,
      labels,
      open: issue.state.toUpperCase() === "OPEN",
      component,
      scope,
      skip,
    });
  }
  return cards.sort(byPriority);
}

/** Priority options sort by name, so "P0" comes before "P1" and a card without one comes last. */
function byPriority(
  a: Pick<ReadyCard, "number" | "priority">,
  b: Pick<ReadyCard, "number" | "priority">,
): number {
  return (
    Number(a.priority === null) - Number(b.priority === null) ||
    (a.priority ?? "").localeCompare(b.priority ?? "") ||
    a.number - b.number
  );
}

/** An issue that Servo may fix without a plan of the owner's. */
export interface Bug {
  number: number;
  title: string;
}

interface ListedBug extends Bug {
  body: string;
  labels: { name: string }[];
  author: { login: string };
  parent?: { number: number } | null;
  blockedBy?: { nodes?: { state: string }[] | null } | null;
}

/**
 * Whether GitHub answered that the issue doesn't exist. A repository that can't be resolved, or a host,
 * is a failure to read and says nothing about the issue.
 */
function isGone(err: unknown): boolean {
  return err instanceof Error && /could not resolve to an issue\b/i.test(err.message);
}

/** When an issue was closed, `null` while it is open, or `undefined` if it no longer exists. */
export function closedAt(root: string, number: number): string | null | undefined {
  let raw: string;
  try {
    raw = gh(root, "issue", "view", String(number), "--json", "state,closedAt");
  } catch (err: unknown) {
    if (isGone(err)) {
      return undefined;
    }
    throw err;
  }
  const issue = JSON.parse(raw) as { state: string; closedAt: string | null };
  requireCondition(
    issue.state === "OPEN" || (issue.state === "CLOSED" && issue.closedAt),
    `GitHub returned no valid state for issue #${number}.`,
  );
  return issue.state === "OPEN" ? null : issue.closedAt;
}

/**
 * Up to `[fixes].max_issues` open bugs of the board's owner, by priority and number, without those in
 * `busy`. Anyone can open an issue in a public repository, so nobody else's counts. If one of them is a
 * flaky test, only flaky tests are returned. With `only`, no other issue counts.
 */
export function fixableBugs(
  root: string,
  config: ServoConfig,
  busy: ReadonlySet<number>,
  only?: number,
): { bugs: Bug[]; flaky: boolean } {
  const { bugLabel, laterLabel, board } = config.github;
  const { owner } = requireBoardConfig(config);
  const issues = JSON.parse(
    gh(
      root,
      "issue",
      "list",
      "--state",
      "open",
      "--label",
      bugLabel,
      "--author",
      owner,
      "--limit",
      "100",
      "--json",
      "number,title,body,labels,author,parent,blockedBy",
    ),
  ) as ListedBug[];
  const excluded = [laterLabel, IDEA_LABEL, NEEDS_PLANNING_LABEL, ...board.exclusiveLabels];
  const candidates = issues.filter(({ number, labels, author, blockedBy }) => {
    const names = labels.map(({ name }) => name);
    return (
      author.login.toLowerCase() === owner.toLowerCase() &&
      !busy.has(number) &&
      (only === undefined || number === only) &&
      !blockedBy?.nodes?.some((node) => node.state.toUpperCase() === "OPEN") &&
      !excluded.some((label) => hasLabel(names, label))
    );
  });
  if (candidates.length === 0) {
    return { bugs: [], flaky: false };
  }
  const slug = resolveRepoSlug(root);
  const snapshot = loadProjectSnapshot(root, config, slug, { requireAll: true });
  const { inProgress, inReview, done } = board.statuses;
  const taken = [inProgress, inReview, done].map((status) => status.toLowerCase());
  const itemOf = ({ number }: Bug) => snapshot.itemsByNumber.get(number);
  const cardKeysOf = new Map<number, string[]>();
  /** A card that its component's spec names waits for the approval of that component. */
  const isPlanned = (bug: ListedBug): boolean => {
    if (!bug.parent) {
      return false;
    }
    let keys = cardKeysOf.get(bug.parent.number);
    if (!keys) {
      const component = fetchComponent(root, slug, bug.parent.number);
      try {
        keys = cardKeys(readSharedSpec(root, config, slug, component).content);
      } catch {
        // Without its spec, nobody can say that the bug needs no approval.
        return true;
      }
      cardKeysOf.set(bug.parent.number, keys);
    }
    return keys.includes(deriveCardKey(bug.number, bug) ?? "");
  };
  const isFlaky = ({ labels }: ListedBug): boolean =>
    hasLabel(
      labels.map(({ name }) => name),
      FLAKY_LABEL,
    );
  const bugs: Bug[] = [];
  let flaky = false;
  for (const bug of candidates.sort(
    (a, b) =>
      Number(isFlaky(b)) - Number(isFlaky(a)) ||
      byPriority(
        { number: a.number, priority: itemOf(a)?.priority ?? null },
        { number: b.number, priority: itemOf(b)?.priority ?? null },
      ),
  )) {
    if (bugs.length === config.fixes.maxIssues || (flaky && !isFlaky(bug))) {
      break;
    }
    if (!taken.includes(itemOf(bug)?.statusName?.toLowerCase() ?? "") && !isPlanned(bug)) {
      bugs.push({ number: bug.number, title: bug.title.replace(/\s+/g, " ").trim() });
      flaky = isFlaky(bug);
    }
  }
  return { bugs, flaky };
}

/** Run the strict fail-closed pre-flight board gate for a card issue before opening a worktree. */
export function boardCheck(
  root: string,
  cardInput: string | number,
  options?: { key?: string; config?: ServoConfig },
): BoardCheckResult {
  const cfg = options?.config ?? loadConfig(root);
  if (!cfg.github.board.enabled) {
    return { enabled: false, ok: true };
  }

  const cardNumber = resolveCardNumber(cardInput);
  const slug = resolveRepoSlug(root);
  const issue = fetchIssue(root, slug, cardNumber);
  const snapshot = loadProjectSnapshot(root, cfg, slug);
  const { componentLabel } = cfg.github.board;
  const labels = extractLabelNames(issue.labels);
  const boardStatus = snapshot.itemsByNumber.get(cardNumber)?.statusName ?? null;

  judgeCard(cfg, issue, snapshot);

  // A multi-card Component requires a verified shared spec on origin/<defaultBranch>.
  let component: BoardCheckResult["component"];
  const parent = issue.parent;
  if (parent && hasLabel(extractLabelNames(parent.labels), componentLabel)) {
    const cardCount = parent.subIssues?.totalCount ?? parent.subIssues?.nodes?.length ?? 0;
    component = { number: parent.number, title: parent.title, cardCount };
    if (cardCount > 1) {
      const verified = readSharedSpec(root, cfg, slug, parent);
      const cardKey = deriveCardKey(cardInput, issue, options?.key);
      requireCondition(
        cardKey !== null,
        `Could not derive a card key for #${cardNumber} in multi-card component #${parent.number}; pass --key <card-key>.`,
      );
      const keyLinePattern = new RegExp(`^\\s*\\d+\\.\\s+\`${escapeRegex(cardKey)}\`:`, "im");
      requireCondition(
        keyLinePattern.test(verified.content),
        `Shared spec "${verified.specPath}" for component #${parent.number} lacks a numbered acceptance line for card key "${cardKey}".`,
      );
      component.specPath = verified.specPath;
    }
  }

  return {
    enabled: true,
    ok: true,
    card: {
      number: issue.number,
      title: issue.title,
      url: issue.url,
      status: boardStatus,
      labels,
    },
    ...(component ? { component } : {}),
    exclusiveOk: true,
  };
}

/** Move a card's status on GitHub Projects v2 and/or unblock eligible Backlog downstream issues. Fail-soft on API errors. */
export function boardSync(
  root: string,
  cardInput: string | number,
  statusKey?: BoardStatusKey | null,
  options?: { unblock?: boolean; config?: ServoConfig },
): BoardSyncResult {
  const cardNumber = resolveCardNumber(cardInput);
  if (statusKey !== undefined && statusKey !== null) {
    requireCondition(
      VALID_STATUS_KEYS.includes(statusKey),
      `Invalid board status key "${String(statusKey)}"; expected one of ${VALID_STATUS_KEYS.join(", ")}.`,
    );
  }
  const cfg = options?.config ?? loadConfig(root);
  if (!cfg.github.board.enabled) {
    return {
      enabled: false,
      ok: true,
      card: cardNumber,
      updated: [],
      unblocked: [],
      warnings: [],
    };
  }

  const targetStatus =
    statusKey !== undefined && statusKey !== null
      ? cfg.github.board.statuses[statusKey]
      : undefined;
  const updated: { number: number; status: string }[] = [];
  const unblocked: { number: number; status: string }[] = [];
  const warnings: string[] = [];

  try {
    const slug = resolveRepoSlug(root);
    const snapshot = loadProjectSnapshot(root, cfg, slug);
    const issue = fetchIssue(root, slug, cardNumber);
    const labels = extractLabelNames(issue.labels);

    if (targetStatus !== undefined) {
      const option = findStatusOption(snapshot, targetStatus);
      const item = ensureProjectItem(root, snapshot, cardNumber, issue.id, labels);
      setProjectItemStatus(root, snapshot, item, option);
      updated.push({ number: cardNumber, status: targetStatus });
    }

    if (options?.unblock) {
      const backlogLower = cfg.github.board.statuses.backlog.trim().toLowerCase();
      const readyStatus = cfg.github.board.statuses.ready;
      let readyOption: ProjectFieldOption | null = null;
      const candidateNumbers = new Set<number>();

      for (const node of issue.blocking?.nodes ?? []) {
        if (node.state.toUpperCase() === "OPEN" && node.number !== cardNumber) {
          candidateNumbers.add(node.number);
        }
      }
      if (hasLabel(labels, cfg.github.board.componentLabel)) {
        for (const child of issue.subIssues?.nodes ?? []) {
          if (child.state.toUpperCase() === "OPEN" && child.number !== cardNumber) {
            candidateNumbers.add(child.number);
          }
        }
      }

      for (const candidateNumber of candidateNumbers) {
        const candidateItem = snapshot.itemsByNumber.get(candidateNumber);
        if (
          !candidateItem?.statusName ||
          candidateItem.statusName.trim().toLowerCase() !== backlogLower
        ) {
          continue;
        }
        const candidateIssue = fetchIssue(root, slug, candidateNumber);
        const hasOpenBlocker = (candidateIssue.blockedBy?.nodes ?? []).some(
          (blocker) => blocker.state.toUpperCase() === "OPEN",
        );
        if (hasOpenBlocker) {
          continue;
        }
        readyOption ??= findStatusOption(snapshot, readyStatus);
        setProjectItemStatus(root, snapshot, candidateItem, readyOption);
        unblocked.push({ number: candidateNumber, status: readyStatus });
      }
    }

    return {
      enabled: true,
      ok: true,
      card: cardNumber,
      ...(targetStatus !== undefined ? { targetStatus } : {}),
      updated,
      unblocked,
      warnings,
    };
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    warnings.push(`Board sync warning: ${message}`);
    return {
      enabled: true,
      ok: false,
      card: cardNumber,
      ...(targetStatus !== undefined ? { targetStatus } : {}),
      updated,
      unblocked,
      warnings,
    };
  }
}

/** Verify a shared spec on `origin/<defaultBranch>`, record it idempotently on the Component issue, and unblock eligible children. */
export function boardLinkSpec(
  root: string,
  componentInput: string | number,
  specPath: string,
  options?: { config?: ServoConfig },
): BoardLinkSpecResult {
  const cfg = options?.config ?? loadConfig(root);
  if (!cfg.github.board.enabled) {
    return { enabled: false, ok: true };
  }

  const componentNumber = resolveCardNumber(componentInput);
  const verified = verifyOriginRegularFile(root, cfg.defaultBranch, specPath, cfg.paths.specsDir);
  const slug = resolveRepoSlug(root);
  const issue = fetchIssue(root, slug, componentNumber);

  requireCondition(
    issue.state.toUpperCase() === "OPEN",
    `Component issue #${componentNumber} is not open (state: ${issue.state}).`,
  );
  const labels = extractLabelNames(issue.labels);
  requireCondition(
    hasLabel(labels, cfg.github.board.componentLabel),
    `Issue #${componentNumber} does not carry component label "${cfg.github.board.componentLabel}".`,
  );

  const { body: nextBody, changed } = buildLinkedSpecBody(issue.body ?? "", verified.specPath);
  if (changed) {
    ghWithInput(root, nextBody, "issue", "edit", String(componentNumber), "--body-file", "-");
  }

  const unblock = boardSync(root, componentNumber, null, { unblock: true, config: cfg });
  return {
    enabled: true,
    ok: true,
    component: componentNumber,
    specPath: verified.specPath,
    updatedIssue: changed,
    unblock,
  };
}
