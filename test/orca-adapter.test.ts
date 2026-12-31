import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  listOrcaPorts,
  listOrcaWorkers,
  readOrcaItem,
  resolveOrcaCommand,
  type OrcaRunner,
} from "../src/adapters/orca.ts";

let tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("resolveOrcaCommand", () => {
  test("returns trimmed ORCA_CLI_COMMAND when set, otherwise 'orca'", () => {
    const saved = process.env.ORCA_CLI_COMMAND;
    try {
      delete process.env.ORCA_CLI_COMMAND;
      expect(resolveOrcaCommand()).toBe("orca");

      process.env.ORCA_CLI_COMMAND = "   ";
      expect(resolveOrcaCommand()).toBe("orca");

      process.env.ORCA_CLI_COMMAND = "  /opt/bin/orca-dev  ";
      expect(resolveOrcaCommand()).toBe("/opt/bin/orca-dev");
    } finally {
      if (saved === undefined) {
        delete process.env.ORCA_CLI_COMMAND;
      } else {
        process.env.ORCA_CLI_COMMAND = saved;
      }
    }
  });
});

describe("the workers of every Orca run", () => {
  test("are listed from a chat or terminal that is bound to one run", () => {
    // Like Orca, this one lists only the caller's own run when it knows the caller.
    const orca = join(makeTempDir("servo-orca-"), "orca");
    writeFileSync(
      orca,
      `#!/bin/sh
if [ -n "$ORCA_AGENT_SESSION_ID$ORCA_TERMINAL_HANDLE$ORCA_PANE_KEY" ]; then
  echo '{"ok":true,"result":{"workers":[],"scope":{"source":"bound","run":"run_1"}}}'
else
  echo '{"ok":true,"result":{"workers":[{"dispatchId":"d1","state":"running"}],"scope":{"source":"all"}}}'
fi
`,
      { mode: 0o755 },
    );
    const names = [
      "ORCA_CLI_COMMAND",
      "ORCA_AGENT_SESSION_ID",
      "ORCA_TERMINAL_HANDLE",
      "ORCA_PANE_KEY",
    ];
    const saved = names.map((name) => [name, process.env[name]] as const);
    try {
      for (const name of names) {
        process.env[name] = name === "ORCA_CLI_COMMAND" ? orca : "caller";
      }
      const listed = listOrcaWorkers();
      expect(listed.available).toBe(true);
      expect(listed.workers.map((worker) => worker.dispatchId)).toEqual(["d1"]);
    } finally {
      for (const [name, value] of saved) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
  });

  test("are unavailable when Orca lists only one run's", () => {
    const stdout = '{"ok":true,"result":{"workers":[],"scope":{"source":"bound"}}}';
    const listed = listOrcaWorkers({ runner: () => ({ ok: true, stdout, stderr: "" }) });
    expect(listed.available).toBe(false);
    expect(listed.warning).toMatch(/only one Orca run/);
  });
});

describe("listOrcaPorts", () => {
  test("invokes ports --all --json and deduplicates, sorts, and filters valid ports", () => {
    let seenArgs: readonly string[] = [];
    const runner: OrcaRunner = (args) => {
      seenArgs = args;
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: {
            ports: [
              { port: 18005 },
              { port: 18001 },
              { port: 18005 },
              { port: 0 },
              { port: 65536 },
              { port: 18002.5 },
              { port: "18003" },
              { port: 65535 },
              { port: 1 },
              null,
              {},
            ],
          },
        }),
        stderr: "",
      };
    };

    const result = listOrcaPorts({ runner });
    expect(seenArgs).toEqual(["ports", "--all", "--json"]);
    expect(result).toEqual({
      available: true,
      ports: [1, 18001, 18005, 65535],
    });
  });

  test("degrades cleanly when runner fails, returns invalid JSON, envelope ok: false, or unavailableReason", () => {
    const failedRunner: OrcaRunner = () => ({
      ok: false,
      stdout: "",
      stderr: "connection refused",
      error: "ENOENT",
    });
    const failed = listOrcaPorts({ runner: failedRunner });
    expect(failed.available).toBe(false);
    expect(failed.ports).toEqual([]);
    expect(failed.warning).toBeTruthy();

    const invalidJsonRunner: OrcaRunner = () => ({
      ok: true,
      stdout: "{not json",
      stderr: "",
    });
    const invalidJson = listOrcaPorts({ runner: invalidJsonRunner });
    expect(invalidJson.available).toBe(false);
    expect(invalidJson.ports).toEqual([]);
    expect(invalidJson.warning).toBeTruthy();

    const notOkEnvelopeRunner: OrcaRunner = () => ({
      ok: true,
      stdout: JSON.stringify({ ok: false, error: "daemon offline" }),
      stderr: "",
    });
    const notOkEnvelope = listOrcaPorts({ runner: notOkEnvelopeRunner });
    expect(notOkEnvelope.available).toBe(false);
    expect(notOkEnvelope.ports).toEqual([]);
    expect(notOkEnvelope.warning).toBeTruthy();

    const missingOkEnvelopeRunner: OrcaRunner = () => ({
      ok: true,
      stdout: JSON.stringify({ result: { ports: [{ port: 18001 }] } }),
      stderr: "",
    });
    const missingOk = listOrcaPorts({ runner: missingOkEnvelopeRunner });
    expect(missingOk.available).toBe(false);
    expect(missingOk.ports).toEqual([]);
    expect(missingOk.warning).toContain("missing ok: true");

    const unavailableRunner: OrcaRunner = () => ({
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        result: {
          unavailableReason: "port watcher disabled",
          ports: [{ port: 18001 }],
        },
      }),
      stderr: "",
    });
    const unavailable = listOrcaPorts({ runner: unavailableRunner });
    expect(unavailable.available).toBe(false);
    expect(unavailable.ports).toEqual([]);
    expect(unavailable.warning).toContain("port watcher disabled");
  });
});

describe("listOrcaWorkers", () => {
  test("invokes orchestration worker-list --json, normalizes workspaces, and computes active flags", () => {
    const existingDir = makeTempDir("servo-orca-wt-");
    const expectedReal = realpathSync(existingDir);
    const missingDir = "/tmp/does-not-exist-servo-orca-worker-xyz";

    let seenArgs: readonly string[] = [];
    const runner: OrcaRunner = (args) => {
      seenArgs = args;
      return {
        ok: true,
        stdout: JSON.stringify({
          ok: true,
          result: {
            workers: [
              {
                dispatchId: "d-1",
                taskId: "t-1",
                state: "running",
                liveness: "running",
                workspace: `repo-abc::${existingDir}`,
                host: "local",
              },
              {
                dispatchId: "d-2",
                taskId: null,
                state: "succeeded",
                liveness: "exited",
                workspace: `repo-abc::${missingDir}`,
                host: "local",
              },
              {
                dispatchId: "d-3",
                taskId: "t-3",
                state: "failed",
                liveness: "RUNNING",
                workspace: existingDir,
                host: null,
              },
              {
                dispatchId: "d-4",
                taskId: "t-4",
                state: "stopped",
                liveness: null,
                workspace: null,
                host: null,
              },
              {
                dispatchId: "d-5",
                taskId: "t-5",
                state: "cancelled",
                liveness: "stopped",
                workspace: "",
                host: "remote",
              },
              {
                dispatchId: "d-6",
                taskId: "t-6",
                state: "abandoned",
                liveness: "exited",
                workspace: missingDir,
                host: "local",
              },
            ],
          },
        }),
        stderr: "",
      };
    };

    const result = listOrcaWorkers({ runner });
    expect(seenArgs).toEqual(["orchestration", "worker-list", "--json"]);
    expect(result).toEqual({
      available: true,
      workers: [
        {
          dispatchId: "d-1",
          taskId: "t-1",
          state: "running",
          liveness: "running",
          workspacePath: expectedReal,
          host: "local",
          active: true,
        },
        {
          dispatchId: "d-2",
          taskId: null,
          state: "succeeded",
          liveness: "exited",
          workspacePath: missingDir,
          host: "local",
          active: false,
        },
        {
          dispatchId: "d-3",
          taskId: "t-3",
          state: "failed",
          liveness: "RUNNING",
          workspacePath: expectedReal,
          host: null,
          active: true,
        },
        {
          dispatchId: "d-4",
          taskId: "t-4",
          state: "stopped",
          liveness: null,
          workspacePath: null,
          host: null,
          active: false,
        },
        {
          dispatchId: "d-5",
          taskId: "t-5",
          state: "cancelled",
          liveness: "stopped",
          workspacePath: null,
          host: "remote",
          active: false,
        },
        {
          dispatchId: "d-6",
          taskId: "t-6",
          state: "abandoned",
          liveness: "exited",
          workspacePath: missingDir,
          host: "local",
          active: false,
        },
      ],
    });
  });

  test("degrades cleanly on runner failure or malformed JSON", () => {
    const failedRunner: OrcaRunner = () => ({
      ok: false,
      stdout: "",
      stderr: "command not found",
      error: "ENOENT",
    });
    const failed = listOrcaWorkers({ runner: failedRunner });
    expect(failed.available).toBe(false);
    expect(failed.workers).toEqual([]);
    expect(failed.warning).toBeTruthy();

    const malformedRunner: OrcaRunner = () => ({
      ok: true,
      stdout: "not-json",
      stderr: "",
    });
    const malformed = listOrcaWorkers({ runner: malformedRunner });
    expect(malformed.available).toBe(false);
    expect(malformed.workers).toEqual([]);
    expect(malformed.warning).toBeTruthy();

    const missing = listOrcaWorkers({
      runner: () => ({ ok: true, stdout: JSON.stringify({ ok: true, result: {} }), stderr: "" }),
    });
    expect(missing).toMatchObject({ available: false, workers: [] });

    const notOkRunner: OrcaRunner = () => ({
      ok: true,
      stdout: JSON.stringify({ ok: false, error: "server unavailable" }),
      stderr: "",
    });
    const notOk = listOrcaWorkers({ runner: notOkRunner });
    expect(notOk.available).toBe(false);
    expect(notOk.workers).toEqual([]);
    expect(notOk.warning).toContain("server unavailable");
  });
});

test("listOrcaWorkers reads every page or is unavailable", () => {
  const list = (pages: Record<string, string | undefined>) =>
    listOrcaWorkers({
      runner: (args) => {
        const cursor = args[2] === "--cursor" ? args[3]! : "first";
        const result = {
          workers: [{ dispatchId: cursor, state: "running" }],
          nextCursor: pages[cursor],
        };
        return cursor in pages
          ? { ok: true, stdout: JSON.stringify({ ok: true, result }), stderr: "" }
          : { ok: false, stdout: "", stderr: "", error: "socket closed" };
      },
    });
  expect(list({ first: "c2", c2: undefined }).workers.map((entry) => entry.dispatchId)).toEqual([
    "first",
    "c2",
  ]);
  expect(list({ first: "c2" })).toMatchObject({ available: false, workers: [] });
  expect(list({ first: "c2", c2: "c2" })).toMatchObject({ available: false, workers: [] });
  expect(list({ first: "--help", "--help": undefined }).available).toBe(false);
});

describe("readOrcaItem", () => {
  const event = (id: string): unknown => ({
    id,
    kind: "commented",
    at: 1798673765203,
    actor: { kind: "owner" },
    data: { text: "Approve", answers: "e0" },
  });
  const page = (events: unknown, nextCursor?: unknown): string =>
    JSON.stringify({ ok: true, result: { item: { number: 3 }, events, nextCursor } });

  function pagesRunner(pages: string[]): { runner: OrcaRunner; calls: (readonly string[])[] } {
    const calls: (readonly string[])[] = [];
    const runner: OrcaRunner = (args) => {
      const stdout = pages[calls.length];
      calls.push(args);
      return stdout === undefined
        ? { ok: false, stdout: "", stderr: "", error: "socket closed" }
        : { ok: true, stdout, stderr: "" };
    };
    return { runner, calls };
  }

  test("reads every page", () => {
    const { runner, calls } = pagesRunner([
      page([event("e1"), event("e2")], "e2"),
      page([event("e3")]),
    ]);
    const result = readOrcaItem("3", { runner });
    expect(result.available && result.events.map((entry) => entry.id)).toEqual(["e1", "e2", "e3"]);
    expect(result.available && result.events[0]?.at).toBe(1798673765203);
    expect(calls).toEqual([
      ["bot", "item", "show", "3", "--json"],
      ["bot", "item", "show", "3", "--after", "e2", "--json"],
    ]);
  });

  test("is unavailable unless it read everything", () => {
    const endless = Array.from({ length: 200 }, (_, index) => page([], `e${index + 1}`));
    const cases: Record<string, string[]> = {
      "failing second page": [page([event("e1")], "e1")],
      "repeated cursor": [page([event("e1")], "e1"), page([event("e2")], "e1"), page([], null)],
      "too many pages": endless,
      "invalid JSON": ["not json"],
      "ok false": [JSON.stringify({ ok: false, error: "no such item" })],
      "missing events": [page(undefined, null)],
      "cursor that is an option": [page([event("e1")], "--help"), page([], null)],
    };
    for (const [name, pages] of Object.entries(cases)) {
      expect(readOrcaItem("3", { runner: pagesRunner(pages).runner }).available, name).toBe(false);
    }
  });

  test("refuses an item id that isn't a number", () => {
    for (const id of ["--help", "3 4", ""]) {
      const { runner, calls } = pagesRunner([page([], null)]);
      expect(readOrcaItem(id, { runner }).available, id).toBe(false);
      expect(calls).toHaveLength(0);
    }
  });
});
