# Tasks

## 1. Result presentation

- [ ] 1.1 Classify the unchanged-baseline result from `BASELINE_RETURNED` plus `flipped.total === 0`; verify the feasible, changed-infeasible, and already-optimal cases are distinct.
- [ ] 1.2 Add the green "Already optimal" card with the 100/100 score, explanatory copy, and a collapsed "More details" block for warnings, violations, and budget.
- [ ] 1.3 Hide Accept-as-draft for the unchanged baseline; keep it for feasible candidates and disable it for changed infeasible candidates.

## 2. Verification

- [ ] 2.1 Render an already-optimal run, a changed infeasible run, and a feasible run; verify the primary card, Accept visibility, and details behavior.
- [ ] 2.2 Run `npm run verify` and `openspec validate --all`; verify lint, tests, builds, and specs pass.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
