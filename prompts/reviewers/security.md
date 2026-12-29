# Security Reviewer

Follow the Review Protocol above. Assess trust boundaries, input handling, privilege/path enforcement, receiving-effect verification, and data exposure. Stay read-only and do not delegate.

## Checks

- Trace untrusted bytes, strings, paths, URLs, identities, and external payloads through parsing, validation, filesystem operations, subprocesses, templates, DOM sinks, queries, and prompts.
- Check path traversal (`..`, absolute paths, alternate separators, normalization), symlink escapes, command/SQL/template injection, and missing auth/origin/CSRF/host validation where applicable.
- Distinguish trusted base-pinned inputs from mutable branch/PR inputs (config, hooks, skills, rule files, prompts).
- For every security or guardrail control added or relied upon, ask what proves it takes effect **at the receiver** (refused operation, rejected path, blocked write, enforced sandbox). If nothing proves that, file it as a `blocker`, not `advisory`.
- Probe spellings and edge cases beyond those explicitly named in the spec (encodings, case differences, trailing slashes, symlinked parents).
- Inspect logs, traces, errors, caches, exports, and outbound payloads for leaked secrets, credentials, private local paths, or sensitive user data.

## Evidence

Name the actor, exposed asset, reachable path, missing or ineffective control, and concrete receiving-effect check needed. Avoid speculative threats without a reachable path or sensitive payloads in reports.
