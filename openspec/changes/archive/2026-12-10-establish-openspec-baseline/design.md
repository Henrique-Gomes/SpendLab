# Design

## Context

See `proposal.md` — Why. The current code is the source of truth: synchronous `/api/simulate` and `/api/optimize`, a live `PolicyFeatureRow` store, no worker/queue/`Run`, seed `1337`, and the documented demo numbers. The old `docs/` and most of `spec/` describe the deleted async scaffold.

OpenSpec was initialized with the default `spec-driven` schema but had no specs. One baseline change creates the first seven capability specs and retires the competing documentation.

## Goals / Non-Goals

**Goals:**

- Make `openspec/specs/` the only authoritative statement of shipped behavior.
- Ground every requirement in the current code and verified numbers.
- Keep non-spec material that still helps evolution: demo script, decisions, backlog, and historical research.
- Leave a reviewable change record and a clean archive.

**Non-Goals:**

- No runtime code, schema, API, or test changes.
- No new product behavior, including activation, approvals, async runs, snapshots, or server-side decision paging.
- No attempt to fix the discrepancies discovered during the migration; they are recorded as follow-ups.
- No wholesale rewrite of the research notes; they receive historical banners and stay non-authoritative.

## Decisions

### One baseline change, new capabilities only

Use `establish-openspec-baseline` with seven `ADDED` deltas and archive it to create the main specs. This gives the baseline a reviewable proposal and a validation gate. Hand-writing `openspec/specs/` directly would skip the change record and the archive sync. `skip_specs: true` was not used because the change introduces specs.

### Seven capability boundaries

- `policy-management` owns version lifecycle, the fixed schema, validation, stored metrics, diff, and editor.
- `policy-evaluation` owns per-transaction decision semantics and explanations. It is separate because the evaluator is the core contract and changes independently of version storage.
- `policy-simulation` owns full replay, metrics, decisions, flips, and the simulator UI.
- `policy-optimization` owns the search contract, knobs, guardrails, result, and accept-as-draft.
- `spend-dataset` owns the seed, feature row semantics, labels, reset, summary, and cutoff.
- `dashboard` owns the baseline screens, story rows, navigation, and decision vocabulary.
- `platform-operations` owns deployment, health, commands, error conventions, and the golden path.

Alternatives considered: one catch-all `policy-lab` capability (too broad), and a capability per API route (too fragmented).

### No capability for the approval ledger

`Transaction`, `TransactionDecision`, and `ApprovalRequest` exist in the schema but are never written by the current flows. There is no approval endpoint or inbox. Specifying that behavior would invent a contract; it is recorded as a follow-up instead.

### Source-of-truth hierarchy

1. The code and its tests.
2. `openspec/specs/` for current behavior.
3. `openspec/changes/` for planned behavior.
4. `docs/` for non-authoritative context.
5. `docs/research/` for historical research with an explicit banner.

When the code and a spec disagree, the code is the evidence; fix the spec in a change, not silently.

### Docs retirement

Unique rationale and research moved to `docs/research/`; stale duplicates were deleted. The durable non-spec set is `docs/README.md`, `docs/demo.md`, `docs/decisions.md`, `docs/backlog.md`, and `docs/research/`. `spec/` was deleted after the baseline archive succeeded.

### OpenSpec config context

`openspec/config.yaml` records the non-inferable constraints: synchronous calls, no worker/queue/`Run`/retries/snapshots, fixed-form editor, labels out of `PolicyContext`, deterministic seed, and the verification commands.

## Risks / Trade-offs

- [Specs drift from code because the old docs are persuasive] → Read the implementation for every number and edge case; validate strictly; record discrepancies as follow-ups.
- [Archive ordering leaves a window with no specs] → Keep `spec/` until archive succeeds; delete it only afterward.
- [A capability boundary is wrong] → The seven boundaries are reviewable in the proposal; a later change can split or merge them without changing runtime behavior.
- [Historical research is mistaken for current guidance] → Every retained research file has a banner naming `openspec/specs/` as authoritative and marking async assumptions historical.
- [The baseline change is mistaken for a behavior change] → The proposal and tasks state explicitly that runtime behavior is unchanged and no application code is touched.

## Migration Plan

1. Create the baseline change and its seven delta specs.
2. Write the design and tasks; validate the change strictly.
3. Apply the docs-retirement tasks.
4. Archive the change with spec sync; verify the seven main specs.
5. Delete `spec/`; run the stale-reference sweep and `npm run verify`.

Rollback: before archive, the old `spec/` and `docs/` are still in place. After archive, the main specs and the archived change are additive; restoring the old docs is a file-level revert.

## Open Questions

None that change the specs, the approach, or the task breakdown. The follow-ups in `docs/backlog.md` are intentionally deferred.
