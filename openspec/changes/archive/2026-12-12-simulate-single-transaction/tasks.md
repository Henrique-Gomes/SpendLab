# Tasks

## 1. Hypothetical evaluation endpoint

- [x] 1.1 Add a zod context schema mirroring `PolicyContext` and a `POST /api/evaluate` handler that loads the policy version and calls the pure evaluator; verify valid, invalid, and unknown-version cases.
- [x] 1.2 Verify the endpoint writes no transaction or feature row and rejects/ignores labels and risk-score fields.

## 2. Single-transaction builder

- [x] 2.1 Add a simulator sub-route with a form for the policy version and every policy input; derive hour/day/weekend from the timestamp; verify the form submits the complete context.
- [x] 2.2 Render the action, reason, matched/suppressed hits, and every check; verify the result is not persisted and is lost on reload.
- [x] 2.3 Link the builder from the simulator; verify the link and navigation.

## 3. Verification

- [x] 3.1 Add an e2e POST evaluation check; verify the response decision.
- [x] 3.2 Run `npm run verify` and `openspec validate --all`; verify lint, tests, builds, and specs pass.
- [x] 3.3 Document the builder and its no-persistence behavior; verify the docs match the endpoint.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
