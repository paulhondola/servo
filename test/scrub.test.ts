import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { scrubPublicText } from "../src/core/scrub.ts";

let tempRoots: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(dir);
  return dir;
}

function fixture(...parts: string[]): string {
  return parts.join("");
}

afterEach(() => {
  for (const dir of tempRoots) {
    rmSync(dir, { recursive: true, force: true });
  }
  tempRoots = [];
});

describe("scrubPublicText", () => {
  test("returns text unchanged when publicRepo is false", () => {
    const token = fixture("ghp_", "0".repeat(36));
    const raw = `path=/Users/alice/secret\ntoken=${token}\n`;
    const result = scrubPublicText(raw, { root: "/tmp/some-repo", publicRepo: false });
    expect(result).toEqual({ text: raw, relativized: 0 });
  });

  test("relativizes logical root, realpath root, extraRoots, and file:// repo paths", () => {
    const base = makeTempDir("servo-scrub-");
    const realDir = join(base, "real-repo");
    mkdirSync(realDir, { recursive: true });
    const realRoot = realpathSync(realDir);
    const symlinkRoot = join(base, "link-repo");
    symlinkSync(realRoot, symlinkRoot);
    const extraDir = join(base, "extra-wt");
    mkdirSync(extraDir, { recursive: true });
    const extraRoot = realpathSync(extraDir);

    const input = [
      `See ${symlinkRoot}/src/a.ts`,
      `Spec at ${realRoot}/docs/spec.md`,
      `Link file://${realRoot}/bin/servo.ts`,
      `Extra at ${extraRoot}/README.md`,
      `Repo root ${realRoot}`,
    ].join("\n");

    const result = scrubPublicText(input, {
      root: symlinkRoot,
      publicRepo: true,
      extraRoots: [extraRoot],
    });

    expect(result.relativized).toBe(5);
    expect(result.text).toContain("See src/a.ts");
    expect(result.text).toContain("Spec at docs/spec.md");
    expect(result.text).toContain("Link bin/servo.ts");
    expect(result.text).toContain("Extra at README.md");
    expect(result.text).toContain("Repo root <repo-root>");
    expect(result.text).not.toContain(realRoot);
    expect(result.text).not.toContain(symlinkRoot);
    expect(result.text).not.toContain(extraRoot);
  });

  test("fails closed on secrets without leaking raw secret value in error message", () => {
    const ghClassic = fixture("ghp_", "0".repeat(36));
    const ghPat = fixture("github_pat_", "0".repeat(10), "_", "a".repeat(16));
    const awsKey = fixture("AKIA", "0".repeat(16));
    const anthropicKey = fixture("sk-ant-", "api03-", "a".repeat(26));
    const googleKey = fixture("AIza", "SyA", "0".repeat(32));
    const slackToken = fixture("xoxb-", "1234567890", "-", "abcdef");
    const pemHeader = fixture("-----BEGIN ", "RSA ", "PRIVATE KEY-----");
    const bearerLong = fixture("Bearer", " ", "a".repeat(30));
    const bearerPad2 = fixture("Bearer", " ", "a".repeat(18), "==");
    const bearerPad1 = fixture("Bearer", " ", "a".repeat(19), "=");
    const urlPass = fixture("synthetic", "pass");
    const envVal = fixture("synthetic", "value123");

    const cases: { category: string; secret: string; text: string }[] = [
      { category: "GitHub token", secret: ghClassic, text: `token ${ghClassic}` },
      { category: "GitHub token", secret: ghPat, text: `pat: ${ghPat}` },
      { category: "AWS access key", secret: awsKey, text: `aws=${awsKey}` },
      { category: "API key or token", secret: anthropicKey, text: `key ${anthropicKey}` },
      { category: "API key or token", secret: googleKey, text: googleKey },
      { category: "API key or token", secret: slackToken, text: `slack ${slackToken}` },
      { category: "private key block", secret: pemHeader, text: `line1\n${pemHeader}\nbody` },
      {
        category: "Bearer authorization header",
        secret: bearerLong,
        text: `Authorization: ${bearerLong}`,
      },
      {
        category: "Bearer authorization header",
        secret: bearerPad2,
        text: `Authorization: ${bearerPad2}`,
      },
      {
        category: "Bearer authorization header",
        secret: bearerPad1,
        text: `Header (${bearerPad1})`,
      },
      {
        category: "embedded URL credentials",
        secret: urlPass,
        text: `https://user:${urlPass}@example.com/repo`,
      },
      {
        category: "secret environment assignment",
        secret: envVal,
        text: `API_KEY=${envVal}`,
      },
    ];

    for (const entry of cases) {
      let caught: Error | undefined;
      try {
        scrubPublicText(entry.text, { root: "/tmp/repo", publicRepo: true });
      } catch (err: unknown) {
        caught = err instanceof Error ? err : new Error(String(err));
      }
      expect(caught, `expected refusal for ${entry.category}`).toBeDefined();
      expect(caught!.message).toContain(`Refused to publish sensitive data (${entry.category})`);
      expect(caught!.message).not.toContain(entry.secret);
    }
  });

  test("fails closed on non-repo local paths and private network endpoints", () => {
    const samples = [
      "/Users/bob/notes.txt",
      "/home/bob/.env",
      "/private/var/folders/xx/abc",
      "C:\\Users\\bob\\doc.txt",
      "file:///etc/passwd",
      "~/.ssh/id_ed25519",
      "~/.local/state/servo/approvals.sqlite",
      "https://my-mac.tail123.ts.net/api",
      "https://my-mac.tail123.ts.net in Tailscale",
      "`http://mybox.local`",
      "http://mybox.local:8080",
      "http://mybox.local#top",
      "(http://192.168.1.25)",
      "http://192.168.1.25:3000",
      "http://10.0.0.5.",
      "http://10.0.0.5/admin",
      "http://172.16.4.2?debug=1",
      "http://172.16.4.2/db",
    ];

    for (const sample of samples) {
      let caught: Error | undefined;
      try {
        scrubPublicText(`See ${sample}`, { root: "/tmp/other-repo", publicRepo: true });
      } catch (err: unknown) {
        caught = err instanceof Error ? err : new Error(String(err));
      }
      expect(caught, `expected refusal for ${sample}`).toBeDefined();
      expect(caught!.message).toMatch(/Refused to publish sensitive data/i);
      expect(caught!.message).not.toContain(sample);
    }
  });

  test("allows clean public markdown, non-private host suffixes, and sibling-prefix paths", () => {
    const input = [
      "Updated `src/core/run.ts` for https://github.com/owner/repo/issues/42.",
      "Public hosts https://foo.local.example.com and https://10.0.0.5.example.com are allowed.",
      "Sibling path /srv/app/demo-other/README.md must not be relativized.",
      "Local dev uses localhost without credentials.",
      "```ts",
      'const msg = "ok";',
      "```",
    ].join("\n");

    const result = scrubPublicText(input, { root: "/srv/app/demo", publicRepo: true });
    expect(result).toEqual({ text: input, relativized: 0 });
  });
});
