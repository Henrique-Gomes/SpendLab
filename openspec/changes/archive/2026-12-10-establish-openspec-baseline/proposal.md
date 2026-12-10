# Proposal

## Why

The project carried two overlapping documentation sets. `docs/` was the pre-pivot full reference and still specified a pg-boss worker, a `Run` table, async polling, and dataset snapshots that were deleted; its demo numbers were wrong. `spec/` was a mixed handoff: a few files matched the stateless implementation, but most still described the old async scaffold and were not labeled stale. OpenSpec was initialized but empty, so there was no authoritative behavior contract.

## What Changes

- Establish seven capability specs under `openspec/specs/` by archiving one baseline change. The specs describe behavior that already ships; no runtime behavior changes.
- Keep the specs grounded in the code: synchronous `/api/simulate` and `/api/optimize`, the live `PolicyFeatureRow` feature store, seed `1337`, and the current demo numbers.
- Retire `spec/` as a second source of truth and shrink `docs/` to non-spec context: demo script, decision log, backlog, and historical research.
- Update `README.md`, `AGENTS.md`, and `docs/README.md` to point at OpenSpec as the behavior source of truth.
- Record known gaps as follow-ups rather than specifying unimplemented behavior.

## Capabilities

### New Capabilities

- `policy-management`: versioned policies, immutable drafts, the fixed policy config, validation, saved metrics, structural diff, and the fixed-form editor.
- `policy-evaluation`: deterministic per-transaction decisions across limits, blocked categories, review rules, approved-vendor suppression, severity max, and the full explanation payload.
- `policy-simulation`: synchronous full replay over live feature rows, metrics, compact decisions, flips, decision re-evaluation, and the simulator UI.
- `policy-optimization`: the synchronous guarded coordinate search, the 17 knobs, train/validation split, guardrails, result contract, warnings, and accept-as-draft.
- `spend-dataset`: the deterministic seed, live flat feature rows, feature semantics, label isolation, reset, summary, and cutoff rules.
- `dashboard`: the baseline KPI dashboard, active policy and dataset status, story rows, seed-empty state, and navigation.
- `platform-operations`: one app plus Postgres, Docker Compose, health, API error conventions, and the verify/E2E commands.

### Modified Capabilities

None. The OpenSpec capabilities are new; no existing OpenSpec spec is being changed.

## Impact

- Documentation only. No application code, database schema, API behavior, or tests change.
- `openspec/specs/` gains seven capability specs; `openspec/changes/establish-openspec-baseline/` records the baseline.
- `spec/` is deleted after the baseline is archived.
- `docs/` keeps the demo script, decision log, backlog, and a curated `research/` tree; stale numbered documents are removed.
- `README.md`, `AGENTS.md`, and `docs/README.md` gain OpenSpec pointers and lose stale `spec/` links.
