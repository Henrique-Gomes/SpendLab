# Tasks

## 1. Rename API

- [ ] 1.1 Add `updatePolicyName` to `src/lib/policies.ts` with trimmed 1–80 validation and a `Policy.name`-only Prisma update; verify unit tests for valid, empty, and overlong names.
- [ ] 1.2 Add `PATCH /api/policies/[id]` with the stable error envelope (200, 400, 404, 500); verify typecheck and a request against the running app.

## 2. Rename UI

- [ ] 2.1 Add a client rename control to the policy detail page with edit, save, cancel, and error states; verify the new name appears after `router.refresh()`.
- [ ] 2.2 Verify the policy list, dashboard, and optimizer policy selector show the new name on their next load.

## 3. Verification

- [ ] 3.1 Add a rename step to `scripts/e2e.ts` (rename, assert, reset); verify the golden path passes.
- [ ] 3.2 Run `npm run verify` and `openspec validate --all`; verify lint, tests, builds, and specs pass.
- [ ] 3.3 Update README/decisions if they describe the policy name as fixed; verify the wording.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
