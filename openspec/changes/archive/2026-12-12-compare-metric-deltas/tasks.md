# Tasks

## 1. Metric deltas

- [x] 1.1 Add a formatter/helper for rate deltas in percentage points and cost deltas; verify unit tests for positive, negative, zero, and null metrics.
- [x] 1.2 Add the metrics-delta panel to the compare screen using the `from` and `to` stored metrics; verify the baseline value appears in each label.
- [x] 1.3 Verify the panel handles a version with no stored metrics without fabricating a delta.

## 2. Verification

- [x] 2.1 Run `npm run verify` and `openspec validate --all`; verify lint, tests, builds, and specs pass.
- [x] 2.2 Render a comparison with increased, decreased, and unchanged metrics; verify the labels and signs.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
