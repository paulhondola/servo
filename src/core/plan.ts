import { requireCondition } from "../adapters/git.ts";

export interface PlanTask {
  number: number;
  title: string;
  marks: boolean[];
}

export interface DocumentHeaders {
  ruleFiles: string[];
  landsAfter: string[];
  sharedCode: string[];
  card?: string;
  approvedRuns: string[];
  takesOver: string[];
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
  | "ruleFiles"
  | "landsAfter"
  | "sharedCode"
  | "card"
  | "approvedRuns"
  | "takesOver";

const FENCE_LINE_PATTERN = /^[ ]{0,3}(`{3,}|~{3,})(.*)$/;
const TASK_HEADING_PATTERN = /^[ ]{0,3}###[ \t]+Task[ \t]+(\d+):[ \t]*(.+)$/;
const SECTION_HEADING_PATTERN = /^[ ]{0,3}#{1,2}[ \t]/;
const ANY_HEADING_PATTERN = /^[ ]{0,3}#{1,6}[ \t]/;
const MUST_SECTION_PATTERN = /^[ ]{0,3}#{2,3}[ \t]+Must\b/i;
const LATER_SECTION_PATTERN = /^[ ]{0,3}#{2,3}[ \t]+Later\b/i;
const CHECKBOX_PATTERN = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+\[)([ xX])(\](?:[ \t].*)?)$/;
const BACKTICK_TOKEN_PATTERN = /`([^`\r\n]+)`/g;

const HEADER_PATTERNS: readonly { field: HeaderField; pattern: RegExp }[] = [
  { field: "ruleFiles", pattern: /^\*\*Rule files changed(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "landsAfter", pattern: /^\*\*Lands after(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "sharedCode", pattern: /^\*\*Shared code(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "card", pattern: /^\*\*Card(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "approvedRuns", pattern: /^\*\*Approved runs(?::\*\*|\*\*:)[ \t]*(.*)$/ },
  { field: "takesOver", pattern: /^\*\*Takes over(?::\*\*|\*\*:)[ \t]*(.*)$/ },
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

function appendHeaderContent(
  headers: DocumentHeaders,
  field: HeaderField,
  text: string,
): void {
  if (field === "ruleFiles") {
    headers.ruleFiles.push(...extractBacktickTokens(text));
    return;
  }
  if (field === "landsAfter") {
    headers.landsAfter.push(...extractBacktickTokens(text));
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
