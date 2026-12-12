# Tasks

## 1. Metric deltas

- [ ] 1.1 Add a formatter/helper for rate deltas in percentage points and cost deltas; verify unit tests for positive, negative, zero, and null metrics.
- [ ] 1.2 Add the metrics-delta panel to the compare screen using the `from` and `to` stored metrics; verify the baseline value appears in each label.
- [ ] 1.3 Verify the panel handles a version with no stored metrics without fabricating a delta.

## 2. Verification

- [ ] 2.1 Run `npm run verify` and `openspec validate --all`; verify lint, tests, builds, and specs pass.
- [ ] 2.2 Render a comparison with increased, decreased, and unchanged metrics; verify the labels and signs.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
