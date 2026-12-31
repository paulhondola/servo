import { requireCondition } from "../adapters/git.ts";

export interface PlanTask {
  number: number;
  title: string;
  marks: boolean[];
}

export interface PlanTaskSection {
  number: number;
  title: string;
  markdown: string;
  backtickPaths: string[];
  uiHint: boolean;
}

export interface DocumentHeaders {
  ruleFiles: string[];
  landsAfter: string[];
  sharedCode: string[];
  card?: string;
  approvedRuns: string[];
  takesOver: string[];
  /** The issues that a fix of small bugs closes. */
  fixes: number[];
}

export interface Plan {
  body: string;
  tasks: PlanTask[];
  stray: number;
  headers: DocumentHeaders;
}

export interface SpecDocument {
  body: string;
  headers: DocumentHeaders;
  hasMustSection: boolean;
  hasLaterSection: boolean;
}

interface FenceState {
  marker: "`" | "~";
  length: number;
}

type HeaderField =
  "ruleFiles" | "landsAfter" | "sharedCode" | "card" | "approvedRuns" | "takesOver" | "fixes";

const FENCE_LINE_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const TASK_HEADING_PATTERN = /^[ ]{0,3}###[ \t]+Task[ \t]+(\d+):[ \t]*(.+)$/;
const SECTION_HEADING_PATTERN = /^[ ]{0,3}#{1,2}[ \t]/;
const ANY_HEADING_PATTERN = /^[ ]{0,3}#{1,6}[ \t]/;
const MUST_SECTION_PATTERN = /^[ ]{0,3}#{2,3}[ \t]+Must\b/i;
const LATER_SECTION_PATTERN = /^[ ]{0,3}#{2,3}[ \t]+Later\b/i;
const ACCEPTANCE_HEADING_PATTERN =
  /^[ ]{0,3}#{1,6}[ \t]+(?:\d+(?:\.\d+)*\.?[ \t]+)?(?:Acceptance|Must|Later|Human-only)\b/i;
const CARD_LINE_PATTERN = /^\s*\d+\.\s+`([A-Za-z0-9][A-Za-z0-9._-]*)`:/;
const CHECKBOX_PATTERN = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])(\](?:[ \t].*)?)$/;
const BACKTICK_TOKEN_PATTERN = /`([^`\r\n]+)`/g;
const FILE_EXT_PATTERN = /\.[a-zA-Z0-9]+$/;
const UI_HINT_PATTERN = /^\*\*UI(?::\*\*|\*\*:)\s*(?:yes|true)\b/i;
const SURFACES_UI_HINT_PATTERN = /^\*\*Surfaces(?::\*\*|\*\*:).*\b(?:ui|browser|web|frontend)\b/i;

/** Only a bare `none` or one followed by a single parenthetical; any other wording keeps the names it lists. */
const NONE_PATTERN = /^none\.?(?:[ \t]*\([^()]*\)\.?)?$/i;

const HEADER_PATTERNS: readonly { field: HeaderField; pattern: RegExp }[] = [
  { field: "ruleFiles", pattern: /^\*\*Rule files changed(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "landsAfter", pattern: /^\*\*Lands after(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "sharedCode", pattern: /^\*\*Shared code(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "card", pattern: /^\*\*Card(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "approvedRuns", pattern: /^\*\*Approved runs(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "takesOver", pattern: /^\*\*Takes over(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "fixes", pattern: /^\*\*Fixes(?::\*\*|\*\*:)[ \t]*(.*)$/ },
];

const OTHER_BOLD_HEADER = /^\*\*[^*]+(?::\*\*|\*\*:)/;
const HEADER_CONTINUATION_PATTERN = /^(?:[ \t]*[-*+][ \t]+|[ \t]{2,})/;

function createEmptyHeaders(): DocumentHeaders {
  return {
    ruleFiles: [],
    landsAfter: [],
    sharedCode: [],
    approvedRuns: [],
    takesOver: [],
    fixes: [],
  };
}

function updateFenceState(
  line: string,
  current: FenceState | null,
): { next: FenceState | null; isFenceLine: boolean } {
  const match = FENCE_LINE_PATTERN.exec(line);
  if (!match) {
    return { next: current, isFenceLine: false };
  }

  const fence = match[1] ?? "";
  const rest = match[2] ?? "";
  const marker = fence[0] as "`" | "~";

  if (current !== null) {
    if (marker === current.marker && fence.length >= current.length && /^[ \t]*$/.test(rest)) {
      return { next: null, isFenceLine: true };
    }
    return { next: current, isFenceLine: false };
  }

  if (marker === "`" && rest.includes("`")) {
    return { next: null, isFenceLine: false };
  }

  return { next: { marker, length: fence.length }, isFenceLine: true };
}

function extractBacktickTokens(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.matchAll(BACKTICK_TOKEN_PATTERN)) {
    const token = match[1];
    if (token !== undefined && token.length > 0) {
      tokens.push(token);
    }
  }
  return tokens;
}

function appendHeaderContent(headers: DocumentHeaders, field: HeaderField, text: string): void {
  const listsNothing = NONE_PATTERN.test(text.trim());
  if (listsNothing && ["ruleFiles", "landsAfter", "sharedCode", "takesOver"].includes(field)) {
    return;
  }
  if (field === "ruleFiles") {
    headers.ruleFiles.push(...extractBacktickTokens(text));
    return;
  }
  if (field === "landsAfter") {
    headers.landsAfter.push(...extractBacktickTokens(text));
    return;
  }
  if (field === "fixes") {
    headers.fixes.push(...[...text.matchAll(/#(\d+)\b/g)].map((match) => Number(match[1])));
    return;
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) {
    return;
  }
  if (field === "card") {
    if (headers.card === undefined) {
      headers.card = trimmed;
    }
    return;
  }
  headers[field].push(trimmed);
}

function matchHeaderField(line: string): { field: HeaderField; rest: string } | null {
  for (const entry of HEADER_PATTERNS) {
    const match = entry.pattern.exec(line);
    if (match) {
      return { field: entry.field, rest: match[1] ?? "" };
    }
  }
  return null;
}

function scanHeaderLine(
  headers: DocumentHeaders,
  line: string,
  activeHeader: HeaderField | null,
): HeaderField | null {
  if (line.trim().length === 0) {
    return null;
  }
  const headerMatch = matchHeaderField(line);
  if (headerMatch) {
    appendHeaderContent(headers, headerMatch.field, headerMatch.rest);
    return headerMatch.field;
  }
  if (OTHER_BOLD_HEADER.test(line) || ANY_HEADING_PATTERN.test(line)) {
    return null;
  }
  if (activeHeader !== null && HEADER_CONTINUATION_PATTERN.test(line)) {
    appendHeaderContent(headers, activeHeader, line);
    return activeHeader;
  }
  return null;
}

/**
 * Parse a Markdown plan into normalized body text, numbered task checkboxes, stray checkbox count,
 * and pre-Task-1 header metadata while ignoring fenced code blocks.
 */
export function parsePlan(text: string): Plan {
  requireCondition(typeof text === "string", "Plan content must be a string.");

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const normalizedLines: string[] = [];
  const tasks: PlanTask[] = [];
  const headers = createEmptyHeaders();

  let fence: FenceState | null = null;
  let currentTask: PlanTask | null = null;
  let seenFirstTask = false;
  let stray = 0;
  let activeHeader: HeaderField | null = null;

  for (const line of lines) {
    const fenceUpdate = updateFenceState(line, fence);
    fence = fenceUpdate.next;
    if (fenceUpdate.isFenceLine || fence !== null) {
      if (fenceUpdate.isFenceLine) {
        activeHeader = null;
      }
      normalizedLines.push(line);
      continue;
    }

    const taskMatch = TASK_HEADING_PATTERN.exec(line);
    if (taskMatch) {
      const title = (taskMatch[2] ?? "").trim();
      if (title.length > 0) {
        currentTask = {
          number: Number(taskMatch[1]),
          title,
          marks: [],
        };
        tasks.push(currentTask);
        seenFirstTask = true;
        activeHeader = null;
        normalizedLines.push(line);
        continue;
      }
    }

    if (SECTION_HEADING_PATTERN.test(line)) {
      currentTask = null;
      activeHeader = null;
      normalizedLines.push(line);
      continue;
    }

    const checkboxMatch = CHECKBOX_PATTERN.exec(line);
    if (checkboxMatch) {
      activeHeader = null;
      const checked = checkboxMatch[2] !== " ";
      if (currentTask !== null) {
        currentTask.marks.push(checked);
      } else {
        stray += 1;
      }
      normalizedLines.push(`${checkboxMatch[1]} ${checkboxMatch[3]}`);
      continue;
    }

    if (!seenFirstTask) {
      activeHeader = scanHeaderLine(headers, line, activeHeader);
    }

    normalizedLines.push(line);
  }

  return {
    body: normalizedLines.join("\n"),
    tasks,
    stray,
    headers,
  };
}

/**
 * List the distinct lowercase card keys that number a spec's acceptance items, in order of
 * appearance. Numbered lists elsewhere in the spec are not cards.
 */
export function cardKeys(specText: string): string[] {
  const keys = new Set<string>();
  let fence: FenceState | null = null;
  let acceptanceLevel: number | null = null;
  for (const line of specText.split(/\r?\n/)) {
    const fenceUpdate = updateFenceState(line, fence);
    fence = fenceUpdate.next;
    if (fenceUpdate.isFenceLine || fence !== null) {
      continue;
    }
    if (ANY_HEADING_PATTERN.test(line)) {
      const level = line.trimStart().search(/[^#]/);
      if (acceptanceLevel === null || level <= acceptanceLevel) {
        acceptanceLevel = ACCEPTANCE_HEADING_PATTERN.test(line) ? level : null;
      }
      continue;
    }
    const key = acceptanceLevel !== null ? CARD_LINE_PATTERN.exec(line)?.[1] : undefined;
    if (key !== undefined) {
      keys.add(key.toLowerCase());
    }
  }
  return [...keys];
}

/**
 * Parse a Markdown spec document for header metadata and Must/Later acceptance sections
 * while ignoring fenced code blocks.
 */
export function parseSpec(text: string): SpecDocument {
  requireCondition(typeof text === "string", "Spec content must be a string.");

  const body = text.replace(/\r\n/g, "\n");
  const lines = body.split("\n");
  const headers = createEmptyHeaders();

  let fence: FenceState | null = null;
  let activeHeader: HeaderField | null = null;
  let hasMustSection = false;
  let hasLaterSection = false;

  for (const line of lines) {
    const fenceUpdate = updateFenceState(line, fence);
    fence = fenceUpdate.next;
    if (fenceUpdate.isFenceLine || fence !== null) {
      if (fenceUpdate.isFenceLine) {
        activeHeader = null;
      }
      continue;
    }

    if (MUST_SECTION_PATTERN.test(line)) {
      hasMustSection = true;
      activeHeader = null;
      continue;
    }
    if (LATER_SECTION_PATTERN.test(line)) {
      hasLaterSection = true;
      activeHeader = null;
      continue;
    }

    activeHeader = scanHeaderLine(headers, line, activeHeader);
  }

  return {
    body,
    headers,
    hasMustSection,
    hasLaterSection,
  };
}

function isRepoRelativePath(token: string): boolean {
  if (
    /\s/.test(token) ||
    token.includes("://") ||
    token.startsWith("-") ||
    token.startsWith("/") ||
    token.includes("..")
  ) {
    return false;
  }
  return token.includes("/") || FILE_EXT_PATTERN.test(token);
}

/**
 * Isolate the markdown section for `### Task <taskNumber>:` up to (excluding) the next
 * `### Task` or `#`/`##` heading outside fenced code blocks, extracting deduplicated
 * repo-relative backticked paths and UI hint flags from non-fenced lines.
 */
export function extractTaskSection(text: string, taskNumber: number): PlanTaskSection | null {
  requireCondition(typeof text === "string", "Plan content must be a string.");

  const lines = text.replace(/\r\n/g, "\n").split("\n");
  const sectionLines: string[] = [];
  const backtickPaths: string[] = [];
  const seenPaths = new Set<string>();

  let fence: FenceState | null = null;
  let capturing = false;
  let title = "";
  let uiHint = false;

  for (const line of lines) {
    const fenceUpdate = updateFenceState(line, fence);
    fence = fenceUpdate.next;
    if (fenceUpdate.isFenceLine || fence !== null) {
      if (capturing) {
        sectionLines.push(line);
      }
      continue;
    }

    const taskMatch = TASK_HEADING_PATTERN.exec(line);
    if (taskMatch) {
      const matchedTitle = (taskMatch[2] ?? "").trim();
      if (matchedTitle.length > 0) {
        if (capturing) {
          break;
        }
        if (Number(taskMatch[1]) === taskNumber) {
          capturing = true;
          title = matchedTitle;
          sectionLines.push(line);
          continue;
        }
      }
    }

    if (!capturing) {
      continue;
    }

    if (SECTION_HEADING_PATTERN.test(line)) {
      break;
    }

    sectionLines.push(line);

    for (const token of extractBacktickTokens(line)) {
      if (isRepoRelativePath(token) && !seenPaths.has(token)) {
        seenPaths.add(token);
        backtickPaths.push(token);
      }
    }

    if (UI_HINT_PATTERN.test(line) || SURFACES_UI_HINT_PATTERN.test(line)) {
      uiHint = true;
    }
  }

  if (!capturing) {
    return null;
  }

  return {
    number: taskNumber,
    title,
    markdown: sectionLines.join("\n"),
    backtickPaths,
    uiHint,
  };
}
