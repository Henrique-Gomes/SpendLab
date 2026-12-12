# Tasks

## 1. Target contract and fast metrics

- [x] 1.1 Add the target enum, bad-approval measure, `maxReviewRateRelative`, and `minObjectiveReduction` to the optimizer input/result types; verify defaults and typecheck.
- [x] 1.2 Extend `FastMetrics` with bad-approval amount and review cost; verify the values against the full `computeMetrics` for a fixed config.

## 2. Target-aware search

- [x] 2.1 Add a target accessor for review rate, bad-approval rate/amount, deny rate, and review cost; verify each target's value on the baseline.
- [x] 2.2 Make acceptance, sorting, and the final top list use the selected target; verify the default review run still matches the documented numbers.
- [x] 2.3 Add the four caps to the guard and target-specific feasibility; verify a manual-cap block, a bad-approval amount cap, a deny-cap block, and a non-review minimum.
- [x] 2.4 Add the target-normalized score and result fields, including the zero-baseline rule; verify review mode keeps the existing score.

## 3. UI and verification

- [x] 3.1 Add the target selector, bad-approval rate/amount toggle, and cap inputs to the optimizer screen; verify the default and one non-review target.
- [x] 3.2 Add unit tests for each target and both bad-approval measures; verify determinism and cap violations.
- [x] 3.3 Extend e2e with a non-review target; verify the default run is unchanged and the non-review result is feasible or reports its violations.
- [x] 3.4 Update README/optimizer docs for the target/caps and cost assumptions; run `npm run verify` and `openspec validate --all`.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
