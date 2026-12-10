# Agent Workflow

> **Historical context — not a specification.** Current behavior lives in `openspec/specs/`. This file predates the stateless pivot; async, worker, queue, and run references below are historical.

Reusable notes from the earlier build plan. The current operating manual is `AGENTS.md`; this file keeps the workflow and risk lessons that still apply.

## Environment

- This machine's npm config has `omit=dev`. Use `npm install --include=dev`; Docker already uses `npm ci --include=dev`.
- The full check is `npm run verify` (lint, unit tests, production build).
- The golden path is `npm run e2e`; it resets the database, so do not point it at data you want to keep.

## Parallel work

- Maximum three concurrent agents.
- One writer per shared file: `package.json`, Compose, layout, UI primitives, schema, and shared config.
- Each lane uses its own branch or worktree; rebase before merge.
- Merge order: spine → core → infrastructure → policy UI → run UI → demo. End-to-end checks only on trunk.
- Freeze the schema and contracts before parallel UI work; later changes need an explicit migration.

## Task discipline

- Stay inside the task's file list; do not touch shared schema or config unless the task says so.
- Run the task's verification before marking it complete.
- Write the test or document the behavior in the same task group as the implementation; do not defer both to a final group.
- New ideas go to `docs/backlog.md`; do not absorb them into the current change.
- A behavior change starts as an OpenSpec change. Read the relevant `openspec/specs/` capability first.

## Risk register

| Risk | Mitigation |
| --- | --- |
| Optimizer overfits seed noise | Bounded knobs, train/validation split, guardrails, show both splits |
| Seed nondeterminism | Fixed PRNG and dates; lint ban on `Math.random`/`Date.now`; fingerprint check |
| UI state sprawl | Server components plus URL params; one client state owner per screen |
| Scope creep | Hard non-goals; new ideas to the backlog; cut polish before the simulator/optimizer path |
| 30k rows in the UI | Client-side paging; never render the full decision list at once |
| Contract drift | Freeze the optimizer and policy contracts; consumers import shared types |
| E2E flake | Fresh database, poll for readiness, no fixed sleeps; API-level fallback |
| npm `omit=dev` | Always install with `--include=dev`; Docker uses the same |
| Stale documentation | Treat `openspec/specs/` as authoritative; label research as historical |

## Demo discipline

- Quote direction and validation status when a number is uncertain; never fake a feasible result.
- A failed request fails visibly; re-run it. There is no automatic retry.
- Keep the simulator and optimizer path working before adding breadth.
