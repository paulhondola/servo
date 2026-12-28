# `servo`

A standalone, Orca-native autonomous software factory built around a thin, zero-dependency Bun TypeScript gatekeeper CLI and portable role prompts, skills, and an Orca Bot playbook.

- **Interactive planning** happens in an Orca worktree chat (`/phase` or `/fast`).
- **One local-TTY Green Flag** stamps the committed spec (or fast-track mini-plan) in `~/.local/state/servo/approvals.sqlite`.
- **Autonomous execution** runs through Orca's native CLI (`orca worktree`, `orca orchestration`, `orca automations`, `orca browser`/`computer`/`emulator`) while `servo` deterministically enforces every safety invariant: commit linearity, immutable `specBlob`/`planBlob`, task checkboxes, protected/forbidden paths, `Differs from the spec:` gates, waiver carry-forward, fail-closed repo hooks, `ownMerge` clean-merge proofs, and guarded auto-merge vs. human hold.

See [docs/spec.md](docs/spec.md) for the full architecture specification.

---

## Requirements

- [Bun](https://bun.sh) `>= 1.5` (native TypeScript execution, `Bun.TOML.parse`, built-in `node:sqlite` and `bun test`)
- `git >= 2.38` (required for `git merge-tree --write-tree`)
- [GitHub CLI](https://cli.github.com/) (`gh`), authenticated
- [Orca](https://orca.app) CLI (`orca`, optional for headless/M1 CLI use; used by M2+ skills and Bot orchestration)

## Quick Start

```sh
# Install dev tooling (TypeScript types only; zero runtime dependencies)
bun install

# Type-check and run the zero-network test suite
bun run check
bun test

# Install the global ~/.local/bin/servo shim and symlink global skills
bun bin/servo.ts setup
```

## Configuration (`.servo/config.toml`)

Any repository works with zero configuration using lean defaults (`core` 4 reviewers: `correctness`, `requirements`, `security`, `testing`; universal invariants: `main path`, `data integrity`, `privacy`, `security`).

To customize invariants, reviewer presets (`core` or `full` + `extra`), CI `slow_jobs`, protected paths, external skill enforcement, opt-in GitHub Projects v2 board sync, or JSON stdin/stdout repo hooks, add `.servo/config.toml`. Optional user-wide overrides live in `~/.local/state/servo/defaults.toml`.

See [examples/groundly.config.toml](examples/groundly.config.toml) and [examples/schema-clash.hook.ts](examples/schema-clash.hook.ts) for a complete reference configuration and `pre_land` hook.

## M1 CLI Surface

All commands emit JSON on stdout on success and a single-sentence refusal on stderr with exit code `1` on failure.

| Command | Purpose |
| --- | --- |
| `servo setup [--bin-dir <dir>]` | Install `~/.local/bin/servo` Bun-pinned shim, symlink global skills, and verify local tools |
| `servo init <kind>/<phase> [--home <dir>] [--fast]` | Create or reopen a phase worktree from `origin/<default_branch>` |
| `servo workspace register\|current\|list\|rename\|remove` | Register an Orca-created worktree or inspect/rename/remove phase workspaces |
| `servo claim acquire\|recover\|release` | Manage per-worktree single-writer SQLite claims (`SERVO_CLAIM`) |
| `servo greenflag <spec-or-plan> [--fast] [--review-plan] [--chat]` | Stamp tamper-proof approval in `approvals.sqlite` (TTY required for `autoMerge: true`) |
| `servo plan check <plan> \| bind <plan> <checked-sha>` | Validate plan structure/hooks and bind checked `planBlob` against pinned `specBlob` |
| `servo start [<spec-or-plan>] [--accept]` | Start or resume delivery in `full` (autonomous planning) or `fast` mode |
| `servo status` | Compute deterministic `next.step` (`plan`, `check-plan`, `review-plan`, `task`, `publish`, `ci`, `review`, `ready`, `land`, `resolve`, `held`, `ask`, `done`) |
| `servo task <n> \| fix \| note <text> \| round <plan\|ci\|review> [--extra]` | Gate commits, track spec differences, and enforce bounded retry budgets |
| `servo ci [--wait] \| review <report.json> \| ready \| update \| land` | Run short-job CI overlap, validate preset review coverage & waivers, prove `ownMerge`, run hooks, and merge or hold |

## Roadmap

| Milestone | Scope | Status |
| --- | --- | --- |
| **M1** | Generalized Core CLI on Bun, `.servo/config.toml`, Spec-level Green Flag, `--fast`, `servo setup` ([plan](docs/plans/2026-12-28-milestone-1-core-cli.md)) | Implemented |
| **M2** | Canonical `prompts/`, `src/core/skills.ts` (4-layer skill enforcement), `servo prepare`, global Orca skills | Planned |
| **M3** | `servo` Orca Bot (`bot/SOUL.md`), `watch-pr`, opt-in GitHub Projects v2 board & scrubbed `later` issues | Planned |
| **M4** | Orca-native `/wave`, `resources.sqlite` local Mac leases, automatic Claude → Antigravity quota failover | Planned |
| **M5** | Two-tier `/retro`, `telemetry.sqlite` + `servo stats`, transcript skill-attestation audit | Planned |
