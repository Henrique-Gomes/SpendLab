# Tasks

## 1. Product-facing copy

- [ ] 1.1 Replace the dashboard transaction-section labels: eyebrow "Story rows" → "Policy cases" and heading "Designed for a demo" → "Transactions"; replace the app-shell footer with "SpendLab · deterministic replay · explainable decisions · versioned policies."; verify a grep for "Story rows", "Designed for a demo", and "no auth|production payments" returns no matches in `src/`.
- [ ] 1.2 Replace the reset-action ("deterministic demo"), policy-editor ("fixed for the demo"), policies-page ("Seed the demo dataset"), and version-editor ("the demo's policy editor") copy with the product-facing wording in the design; verify a grep for those phrases returns no matches in `src/`.
- [ ] 1.3 Change the seeded policy description to "Baseline policy for corporate spend."; reseed or reset, verify the active policy description through `GET /api/policies`, and confirm the dataset fingerprint is unchanged.
- [ ] 1.4 Run the source audit `grep -RniE '\bdemo\b|no auth|production payments|non-goal' src`; verify it returns no user-visible matches.
- [ ] 1.5 Run `npm run verify`; verify lint, unit tests, and the production build pass.
- [ ] 1.6 Render the dashboard, footer, data screen, policies page, and editor; verify the "Policy cases / Transactions" section header, footer strengths, and all replaced copy appear as designed and no demo or non-goal string is visible.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
