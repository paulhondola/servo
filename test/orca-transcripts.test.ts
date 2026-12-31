import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  getOrcaSearchStatus,
  readLocalSessionTranscript,
  readOrcaWorkerTranscript,
  searchOrcaSessions,
  type OrcaRunner,
} from "../src/adapters/orca.ts";

describe("readOrcaWorkerTranscript", () => {
  test("paginates across pages, passes exact flags, and normalizes rows/messages/entries objects and strings", () => {
    const calls: Array<{ args: readonly string[]; timeoutMs?: number }> = [];
    const runner: OrcaRunner = (args, options) => {
      calls.push({ args, timeoutMs: options?.timeoutMs });
      if (calls.length === 1) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              rows: [
                { role: "assistant", kind: "message", text: "Reading skill file." },
                "plain row string",
              ],
              nextCursor: "c2",
            },
          }),
          stderr: "",
        };
      }
      if (calls.length === 2) {
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              messages: [
                {
                  role: "assistant",
                  type: "tool_use",
                  content: [{ type: "text", text: "Read /skills/tdd/SKILL.md" }],
                },
                {
                  role: "user",
                  kind: "prompt",
                  content: "Mandatory Step 1",
                },
              ],
              nextCursor: "c3",
            },
          }),
          stderr: "",
        };
      }
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: {
            entries: [
              {
                role: "tool",
                event: "result",
                body: "done",
              },
            ],
            nextCursor: null,
          },
        }),
        stderr: "",
      };
    };

    const result = readOrcaWorkerTranscript("disp-1", { runner });

    expect(calls).toEqual([
      {
        args: [
          "orchestration",
          "worker-read",
          "--dispatch",
          "disp-1",
          "--source",
          "transcript",
          "--limit",
          "1000",
          "--json",
        ],
        timeoutMs: 10_000,
      },
      {
        args: [
          "orchestration",
          "worker-read",
          "--dispatch",
          "disp-1",
          "--source",
          "transcript",
          "--limit",
          "1000",
          "--json",
          "--cursor",
          "c2",
        ],
        timeoutMs: 10_000,
      },
      {
        args: [
          "orchestration",
          "worker-read",
          "--dispatch",
          "disp-1",
          "--source",
          "transcript",
          "--limit",
          "1000",
          "--json",
          "--cursor",
          "c3",
        ],
        timeoutMs: 10_000,
      },
    ]);

    expect(result.available).toBe(true);
    expect(result.dispatchId).toBe("disp-1");
    expect(result.source).toBe("transcript");
    expect(result.truncated).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(result.entries).toHaveLength(5);

    expect(result.entries[0]).toEqual({
      untrusted: true,
      role: "assistant",
      kind: "message",
      text: "Reading skill file.",
      raw: JSON.stringify({ role: "assistant", kind: "message", text: "Reading skill file." }),
    });
    expect(result.entries[1]).toEqual({
      untrusted: true,
      role: null,
      kind: null,
      text: "plain row string",
      raw: "plain row string",
    });
    expect(result.entries[2]?.untrusted).toBe(true);
    expect(result.entries[2]?.role).toBe("assistant");
    expect(result.entries[2]?.kind).toBe("tool_use");
    expect(result.entries[2]?.text).toContain("Read /skills/tdd/SKILL.md");
    expect(result.entries[3]).toEqual({
      untrusted: true,
      role: "user",
      kind: "prompt",
      text: "Mandatory Step 1",
      raw: JSON.stringify({ role: "user", kind: "prompt", content: "Mandatory Step 1" }),
    });
    expect(result.entries[4]).toEqual({
      untrusted: true,
      role: "tool",
      kind: "result",
      text: "done",
      raw: JSON.stringify({ role: "tool", event: "result", body: "done" }),
    });
  });

  test("falls back to raw JSON when text field is empty string on a tool-call row", () => {
    const toolRow = { role: "tool", text: "", input: { path: "/skills/foo/SKILL.md" } };
    const result = readOrcaWorkerTranscript("disp-empty-text", {
      runner: () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: { rows: [toolRow] },
        }),
        stderr: "",
      }),
    });

    expect(result.available).toBe(true);
    expect(result.entries).toHaveLength(1);
    expect(result.entries[0]!.text).toBe(JSON.stringify(toolRow));
  });

  test("parses nested Orca result.transcript.messages with blocks and clean tail-cursor EOF", () => {
    let callCount = 0;
    const result = readOrcaWorkerTranscript("ctx_nested", {
      runner: (args) => {
        callCount += 1;
        if (callCount === 1) {
          expect(args).not.toContain("--cursor");
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              result: {
                dispatchId: "ctx_nested",
                source: "transcript",
                provider: "antigravity",
                transcript: {
                  messages: [
                    {
                      role: "user",
                      blocks: [{ type: "text", text: "Mandatory Step 1: read break-ui" }],
                    },
                    {
                      role: "assistant",
                      blocks: [
                        {
                          type: "tool-call",
                          name: "read_file",
                          input: { file_path: "/Users/dev/.agents/skills/break-ui/SKILL.md" },
                        },
                        {
                          type: "tool-result",
                          output: "# Breaking UI",
                        },
                      ],
                    },
                  ],
                  nextCursor: "owr1_eof",
                  limited: true,
                  returnedMessageCount: 2,
                },
                cursor: "owr1_eof",
              },
            }),
            stderr: "",
          };
        }
        expect(args).toContain("--cursor");
        expect(args).toContain("owr1_eof");
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              dispatchId: "ctx_nested",
              source: "transcript",
              transcript: {
                messages: [],
                nextCursor: "owr1_eof",
                limited: false,
                returnedMessageCount: 0,
              },
              cursor: "owr1_eof",
            },
          }),
          stderr: "",
        };
      },
    });

    expect(callCount).toBe(2);
    expect(result.available).toBe(true);
    expect(result.truncated).toBe(false);
    expect(result.warning).toBeUndefined();
    expect(result.entries).toHaveLength(2);
    expect(result.entries[0]?.role).toBe("user");
    expect(result.entries[0]?.text).toContain("Mandatory Step 1");
    expect(result.entries[1]?.role).toBe("assistant");
    expect(result.entries[1]?.text).toContain("/Users/dev/.agents/skills/break-ui/SKILL.md");
    expect(result.entries[1]?.text).toContain("# Breaking UI");
  });

  test("marks truncated when nested result.transcript hits the page limit", () => {
    let calls = 0;
    const result = readOrcaWorkerTranscript("ctx_clipped", {
      limit: 2,
      runner: () => {
        calls += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              transcript: {
                messages:
                  calls === 1
                    ? [
                        { role: "assistant", blocks: [{ type: "text", text: "m1" }] },
                        { role: "assistant", blocks: [{ type: "text", text: "m2" }] },
                      ]
                    : [],
                nextCursor: "owr1_tail",
                limited: calls === 1,
                returnedMessageCount: calls === 1 ? 2 : 0,
              },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(calls).toBe(2);
    expect(result.available).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.warning).toContain("limit=2");
    expect(result.entries).toHaveLength(2);
  });

  test("detects Orca server-side tail cap via owr1_ cursor position even below requested limit", () => {
    const tailCursor = `owr1_${Buffer.from(
      JSON.stringify({ v: 1, d: "ctx_capped", s: "transcript", i: "abc", p: 98 }),
    ).toString("base64url")}`;
    let calls = 0;
    const result = readOrcaWorkerTranscript("ctx_capped", {
      limit: 1_000,
      runner: () => {
        calls += 1;
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              transcript: {
                messages:
                  calls === 1
                    ? Array.from({ length: 50 }, (_, idx) => ({
                        role: "assistant",
                        blocks: [{ type: "text", text: `tail-${idx}` }],
                      }))
                    : [],
                nextCursor: tailCursor,
                limited: calls === 1,
                returnedMessageCount: calls === 1 ? 50 : 0,
              },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(calls).toBe(2);
    expect(result.available).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.warning).toContain("last 50 of 98");
    expect(result.entries).toHaveLength(50);
  });

  test("readLocalSessionTranscript parses Antigravity and Claude JSONL, preserves user/assistant roles, and rejects symlinks or mismatched dispatchId", () => {
    const dir = mkdtempSync(join(tmpdir(), "servo-local-transcript-"));
    try {
      const agyFile = join(dir, "transcript_full.jsonl");
      writeFileSync(
        agyFile,
        [
          JSON.stringify({
            step_index: 0,
            source: "USER_EXPLICIT",
            type: "USER_INPUT",
            content:
              "Finish with --dispatch-id ctx_agy_1 --outcome succeeded. Mandatory Step 1: /skills/fake/SKILL.md",
          }),
          JSON.stringify({
            step_index: 1,
            source: "MODEL",
            type: "PLANNER_RESPONSE",
            tool_calls: [{ name: "read_file", args: { Path: "/skills/real/SKILL.md" } }],
          }),
        ].join("\n"),
        "utf8",
      );

      const agy = readLocalSessionTranscript(agyFile, "ctx_agy_1");
      expect(agy.available).toBe(true);
      expect(agy.entries).toHaveLength(2);
      expect(agy.entries[0]?.role).toBe("user");
      expect(agy.entries[1]?.role).toBe("assistant");
      expect(agy.entries[1]?.text).toContain("/skills/real/SKILL.md");

      const mismatch = readLocalSessionTranscript(agyFile, "ctx_other");
      expect(mismatch.available).toBe(false);
      expect(mismatch.warning).toContain("did not match dispatchId");

      const linkPath = join(dir, "link.jsonl");
      symlinkSync(agyFile, linkPath);
      const symResult = readLocalSessionTranscript(linkPath, "ctx_agy_1");
      expect(symResult.available).toBe(false);
      expect(symResult.warning).toContain("symlink");

      const claudeFile = join(dir, "claude.jsonl");
      writeFileSync(
        claudeFile,
        [
          JSON.stringify({
            type: "user",
            message: { role: "user", content: "Finish with --dispatch-id ctx_claude_1" },
          }),
          JSON.stringify({
            type: "assistant",
            message: {
              role: "assistant",
              content: [
                { type: "tool_use", name: "Read", input: { file_path: "/skills/tdd/SKILL.md" } },
              ],
            },
          }),
        ].join("\n"),
        "utf8",
      );
      const claude = readLocalSessionTranscript(claudeFile, "ctx_claude_1");
      expect(claude.available).toBe(true);
      expect(claude.entries).toHaveLength(2);
      expect(claude.entries[0]?.role).toBe("user");
      expect(claude.entries[1]?.role).toBe("assistant");
      expect(claude.entries[1]?.text).toContain("/skills/tdd/SKILL.md");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("readLocalSessionTranscript refuses a session that only mentions the dispatch and treats attachments as harness text", () => {
    const dir = mkdtempSync(join(tmpdir(), "servo-local-owner-"));
    try {
      const file = join(dir, "session.jsonl");
      const user = (content: unknown) => ({ type: "user", message: { role: "user", content } });
      writeFileSync(
        file,
        [
          user([{ type: "text", text: "Recorded: ctx_a. Finish with --dispatch-id ctx_retro" }]),
          user([{ type: "tool_result", content: "Finish with --dispatch-id ctx_a" }]),
          { type: "attachment", attachment: { content: "/skills/tdd/SKILL.md" } },
        ]
          .map((line) => JSON.stringify(line))
          .join("\n"),
        "utf8",
      );
      const other = readLocalSessionTranscript(file, "ctx_a");
      expect(other.available).toBe(false);
      expect(other.warning).toContain("did not match dispatchId");
      expect(readLocalSessionTranscript(file, "ctx_ret").available).toBe(false);

      const own = readLocalSessionTranscript(file, "ctx_retro");
      expect(own.available).toBe(true);
      expect(own.entries.map((entry) => entry.role)).toEqual(["user", "user", "system"]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  for (const warning of [
    "Older journal items were omitted from this page.",
    "Oversized tool input was clipped.",
  ]) {
    test(`marks the transcript truncated when Orca warns: ${warning}`, () => {
      const result = readOrcaWorkerTranscript("ctx_a", {
        runner: () => ({
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: { rows: [{ role: "user", text: "Go." }], warnings: [warning] },
          }),
          stderr: "",
        }),
      });
      expect(result.truncated).toBe(true);
      expect(result.warning).toContain(warning);
    });
  }

  test("guards against repeated cursors and respects maxPages cap", () => {
    let repeatedCalls = 0;
    const repeatedCursorRunner: OrcaRunner = () => {
      repeatedCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: {
            items: [{ role: "assistant", kind: "text", text: `page-${repeatedCalls}` }],
            nextCursor: "c2",
          },
        }),
        stderr: "",
      };
    };

    const repeated = readOrcaWorkerTranscript("disp-loop", {
      runner: repeatedCursorRunner,
      source: "auto",
      limit: 25,
      timeoutMs: 2_500,
    });
    expect(repeatedCalls).toBe(2);
    expect(repeated.available).toBe(true);
    expect(repeated.source).toBe("auto");
    expect(repeated.truncated).toBe(true);
    expect(repeated.entries).toHaveLength(2);
    expect(repeated.warning).toContain("cursor");

    let cappedCalls = 0;
    const cappedRunner: OrcaRunner = () => {
      cappedCalls += 1;
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: {
            rows: [{ role: "assistant", text: `page-${cappedCalls}` }],
            nextCursor: `c${cappedCalls + 1}`,
          },
        }),
        stderr: "",
      };
    };

    const capped = readOrcaWorkerTranscript("disp-cap", {
      runner: cappedRunner,
      maxPages: 2,
    });
    expect(cappedCalls).toBe(2);
    expect(capped.available).toBe(true);
    expect(capped.truncated).toBe(true);
    expect(capped.entries).toHaveLength(2);
    expect(capped.warning).toContain("2");
  });

  test("handles ok: false, transcript_required, source_changed, non-zero exit, timeout, and malformed JSON", () => {
    const transcriptRequired = readOrcaWorkerTranscript("disp-req", {
      runner: () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: false,
          error: "transcript_required",
        }),
        stderr: "",
      }),
    });
    expect(transcriptRequired.available).toBe(false);
    expect(transcriptRequired.entries).toEqual([]);
    expect(transcriptRequired.truncated).toBe(false);
    expect(transcriptRequired.reason).toBe("transcript_required");
    expect(transcriptRequired.warning).toBeTruthy();

    const sourceChangedEnvelope = readOrcaWorkerTranscript("disp-changed", {
      runner: () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: {
            available: false,
            reason: "source_changed",
          },
        }),
        stderr: "",
      }),
    });
    expect(sourceChangedEnvelope.available).toBe(false);
    expect(sourceChangedEnvelope.entries).toEqual([]);
    expect(sourceChangedEnvelope.truncated).toBe(false);
    expect(sourceChangedEnvelope.reason).toBe("source_changed");

    const notFoundNestedError = readOrcaWorkerTranscript("disp-missing", {
      runner: () => ({
        ok: true,
        stdout: JSON.stringify({
          ok: false,
          error: { code: "not_found", message: "dispatch missing" },
        }),
        stderr: "",
      }),
    });
    expect(notFoundNestedError.available).toBe(false);
    expect(notFoundNestedError.reason).toBe("not_found");
    expect(notFoundNestedError.warning).toContain("dispatch missing");

    let page = 0;
    const midPageSourceChanged = readOrcaWorkerTranscript("disp-mid-change", {
      runner: () => {
        page += 1;
        if (page === 1) {
          return {
            ok: true,
            stdout: JSON.stringify({
              ok: true,
              result: {
                rows: [{ role: "assistant", text: "first" }],
                nextCursor: "c2",
              },
            }),
            stderr: "",
          };
        }
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: false,
            reason: "source_changed",
            error: "transcript rotated",
          }),
          stderr: "",
        };
      },
    });
    expect(midPageSourceChanged.available).toBe(false);
    expect(midPageSourceChanged.entries).toEqual([]);
    expect(midPageSourceChanged.reason).toBe("source_changed");

    const nonZero = readOrcaWorkerTranscript("disp-exit", {
      runner: () => ({
        ok: false,
        stdout: "",
        stderr: "daemon offline",
        error: "exit code 1",
      }),
    });
    expect(nonZero.available).toBe(false);
    expect(nonZero.entries).toEqual([]);
    expect(nonZero.warning).toContain("exit code 1");

    const timeout = readOrcaWorkerTranscript("disp-timeout", {
      runner: () => ({
        ok: false,
        stdout: "",
        stderr: "",
        error: "timed out after 10000ms",
      }),
    });
    expect(timeout.available).toBe(false);
    expect(timeout.entries).toEqual([]);
    expect(timeout.warning).toContain("timed out");

    const malformed = readOrcaWorkerTranscript("disp-bad-json", {
      runner: () => ({
        ok: true,
        stdout: "{invalid",
        stderr: "",
      }),
    });
    expect(malformed.available).toBe(false);
    expect(malformed.entries).toEqual([]);
    expect(malformed.warning).toContain("invalid JSON");

    const emptyId = readOrcaWorkerTranscript("   ", {
      runner: () => {
        throw new Error("should not call runner for empty dispatchId");
      },
    });
    expect(emptyId.available).toBe(false);
    expect(emptyId.entries).toEqual([]);
    expect(emptyId.warning).toBeTruthy();
  });
});

describe("getOrcaSearchStatus", () => {
  test("parses index status payload and passes exact flags", () => {
    let seenArgs: readonly string[] = [];
    let seenTimeout: number | undefined;
    const status = getOrcaSearchStatus({
      runner: (args, options) => {
        seenArgs = args;
        seenTimeout = options?.timeoutMs;
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              enabled: true,
              phase: "current",
              filesIndexed: 11656,
              sessionsByAgent: {
                antigravity: 138,
                claude: 10156,
                invalid: "ignored",
              },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(seenArgs).toEqual(["search", "--index-status", "--json"]);
    expect(seenTimeout).toBe(10_000);
    expect(status).toEqual({
      available: true,
      enabled: true,
      phase: "current",
      filesIndexed: 11656,
      sessionsByAgent: {
        antigravity: 138,
        claude: 10156,
      },
    });
  });

  test("degrades cleanly on failure or malformed JSON", () => {
    const failed = getOrcaSearchStatus({
      runner: () => ({
        ok: false,
        stdout: "",
        stderr: "connection refused",
        error: "ENOENT",
      }),
    });
    expect(failed.available).toBe(false);
    expect(failed.enabled).toBe(false);
    expect(failed.phase).toBeNull();
    expect(failed.filesIndexed).toBeNull();
    expect(failed.sessionsByAgent).toEqual({});
    expect(failed.warning).toBeTruthy();

    const malformed = getOrcaSearchStatus({
      runner: () => ({
        ok: true,
        stdout: "not-json",
        stderr: "",
      }),
    });
    expect(malformed.available).toBe(false);
    expect(malformed.enabled).toBe(false);
    expect(malformed.sessionsByAgent).toEqual({});
    expect(malformed.warning).toContain("invalid JSON");
  });
});

describe("searchOrcaSessions", () => {
  test("passes exact flags, tags every hit untrusted: true, extracts evidence.snippet and source.filePath, and detects truncation", () => {
    let seenArgs: readonly string[] = [];
    let seenTimeout: number | undefined;
    const result = searchOrcaSessions("slug", {
      path: "/repo/wt",
      since: "2026-12-30T00:00:00Z",
      agent: "claude",
      limit: 10,
      sort: "newest",
      runner: (args, options) => {
        seenArgs = args;
        seenTimeout = options?.timeoutMs;
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              hits: [
                {
                  agent: "claude",
                  sessionId: "sess-1",
                  title: "Fix slug parsing",
                  cwd: "/repo/wt",
                  branch: "feat/slug",
                  updatedAt: "2026-12-30T08:00:00Z",
                  messageCount: 42,
                  evidence: { snippet: "found slug in parser" },
                  source: { filePath: "/sessions/sess-1.jsonl" },
                },
                {
                  agent: "antigravity",
                  sessionId: "sess-2",
                  title: null,
                  cwd: null,
                  branch: null,
                  updatedAt: null,
                  messageCount: null,
                  evidence: null,
                  source: null,
                },
                { agent: "claude" },
                null,
              ],
              truncated: { candidates: true },
              page: { hasMore: false },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(seenArgs).toEqual([
      "search",
      "slug",
      "--path",
      "/repo/wt",
      "--since",
      "2026-12-30T00:00:00Z",
      "--agent",
      "claude",
      "--limit",
      "10",
      "--sort",
      "newest",
      "--json",
    ]);
    expect(seenTimeout).toBe(10_000);
    expect(result).toEqual({
      available: true,
      hits: [
        {
          untrusted: true,
          agent: "claude",
          sessionId: "sess-1",
          title: "Fix slug parsing",
          cwd: "/repo/wt",
          branch: "feat/slug",
          updatedAt: "2026-12-30T08:00:00Z",
          messageCount: 42,
          snippet: "found slug in parser",
          sourcePath: "/sessions/sess-1.jsonl",
        },
        {
          untrusted: true,
          agent: "antigravity",
          sessionId: "sess-2",
          title: null,
          cwd: null,
          branch: null,
          updatedAt: null,
          messageCount: null,
          snippet: null,
          sourcePath: null,
        },
      ],
      truncated: true,
    });
  });

  test("uses default limit/sort and marks truncated when page.hasMore is true", () => {
    let seenArgs: readonly string[] = [];
    const result = searchOrcaSessions("retro", {
      runner: (args) => {
        seenArgs = args;
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              hits: [],
              truncated: { candidates: false },
              page: { hasMore: true },
            },
          }),
          stderr: "",
        };
      },
    });

    expect(seenArgs).toEqual(["search", "retro", "--limit", "20", "--sort", "newest", "--json"]);
    expect(result).toEqual({
      available: true,
      hits: [],
      truncated: true,
    });
  });

  test("falls back to top-level snippet/sourcePath when nested objects lack fields and trims filter flags", () => {
    let seenArgs: readonly string[] = [];
    const result = searchOrcaSessions("retro", {
      path: "  /repo  ",
      since: "  7d  ",
      agent: "   ",
      runner: (args) => {
        seenArgs = args;
        return {
          ok: true,
          stdout: JSON.stringify({
            ok: true,
            result: {
              hits: [
                {
                  agent: "claude",
                  sessionId: "sess-fallback",
                  evidence: {},
                  snippet: "top-level snippet",
                  source: {},
                  sourcePath: "/tmp/fallback.jsonl",
                },
              ],
            },
          }),
          stderr: "",
        };
      },
    });

    expect(seenArgs).toEqual([
      "search",
      "retro",
      "--path",
      "/repo",
      "--since",
      "7d",
      "--limit",
      "20",
      "--sort",
      "newest",
      "--json",
    ]);
    expect(result.hits).toHaveLength(1);
    expect(result.hits[0]!.snippet).toBe("top-level snippet");
    expect(result.hits[0]!.sourcePath).toBe("/tmp/fallback.jsonl");
  });

  test("degrades cleanly when Orca fails or returns malformed JSON", () => {
    const failed = searchOrcaSessions("slug", {
      runner: () => ({
        ok: false,
        stdout: "",
        stderr: "search offline",
        error: "exit code 1",
      }),
    });
    expect(failed.available).toBe(false);
    expect(failed.hits).toEqual([]);
    expect(failed.truncated).toBe(false);
    expect(failed.warning).toContain("exit code 1");

    const malformed = searchOrcaSessions("slug", {
      runner: () => ({
        ok: true,
        stdout: "{bad",
        stderr: "",
      }),
    });
    expect(malformed.available).toBe(false);
    expect(malformed.hits).toEqual([]);
    expect(malformed.truncated).toBe(false);
    expect(malformed.warning).toContain("invalid JSON");

    const emptyQuery = searchOrcaSessions("   ", {
      runner: () => {
        throw new Error("should not call runner for empty query");
      },
    });
    expect(emptyQuery.available).toBe(false);
    expect(emptyQuery.hits).toEqual([]);
    expect(emptyQuery.truncated).toBe(false);
    expect(emptyQuery.warning).toBeTruthy();
  });
});
