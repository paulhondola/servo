---
name: decision
description: Record or change a servo architecture decision in every place that states it. Use when deciding, changing, or reversing a technology, scope, CLI contract, or invariant.
---

# Record a decision

[docs/spec.md](../../../docs/spec.md) is the architecture source of truth.

1. **Get the reason.** Record the choice, the deciding reason, what it costs, and the alternative it beat. If no reason was given, ask before editing.
2. **Find every statement of the old decision.** Search `docs/spec.md`, `AGENTS.md`, `README.md`, `.agents/skills/`, `.claude/agents/`, and unbuilt milestone specs/plans under `docs/specs/` and `docs/plans/`. Leave completed milestone plans as historical record unless they would actively mislead future work.
3. **Check what follows from it.** Check impact on the zero-dependency Bun constraint, the CLI JSON/stderr contract, `.servo/config.toml` zero-config defaults, SQLite ledgers, trust boundaries, the CLI-vs-Orca layer boundary, and acceptance criteria of unbuilt milestones.
4. **Update them all in one commit.** State the new decision as current fact. Keep the old option only where trade-offs or alternatives are documented.
5. **Report** the decision in one line, the files changed, and any existing code that no longer matches it. Updating code is separate work.
