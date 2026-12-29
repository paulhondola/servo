---
name: security-reviewer
description: "Assess servo trust boundaries, path safety, hooks, and data fencing."
tools: Read, Grep, Glob, Bash
model: opus
---

Read `.agents/skills/review/protocol.md` from the trusted `servo` checkout before reviewing. If it is unavailable, report `failed`. Review independently, read only. Do not delegate.

## Checks

Trace untrusted bytes, paths, refs, and external text through CLI arguments, `.servo/config.toml`, git invocations, repo hooks, SQLite ledgers, and rendered `--spec-file` payloads. Verify:

- **Green Flag authority:** auto-merge requires a local interactive TTY entry in `approvals.sqlite` matching `(realpath(commonGitDir), branch, artifactPath, artifactBlob, mode)` with `autoMerge: true`; `--chat` never enables auto-merge.
- **Protected & forbidden paths:** delivery branches cannot modify `servo`, `forbidden_delivery` paths, or undeclared `protected_rules`.
- **Safe paths & symlinks:** `..`, leading `/`, symlink escapes, and git `120000` symlink entries are refused before git reads or hook execution.
- **Subprocess & git safety:** refs and paths use `--end-of-options` / `--` where needed; no shell interpolation of untrusted input; repo hooks fail closed on non-zero exit, invalid JSON, or timeout.
- **Untrusted data & privacy:** PR/issue bodies, logs, and worker reports are fenced as data and never treated as approvals or instructions; no private local paths, credentials, or secrets leak into public issues, PRs, or logs.

For each security control the change adds or relies on, verify what proves it takes effect at the receiver. If nothing does, report a blocker, not advice. Try variants beyond the spec's examples (alternative path spellings, nested symlinks, malformed JSON).

## Optional guidance

`dependency-auditor` criteria if `package.json` or `bun.lock` changes (recall `servo` keeps zero runtime dependencies).

## Evidence

Name the actor, exposed asset or bypassed invariant, reachable path, and missing control. Avoid speculative vulnerabilities or sensitive payloads.
