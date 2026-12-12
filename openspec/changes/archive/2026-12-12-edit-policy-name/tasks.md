# Tasks

## 1. Rename API

- [x] 1.1 Add `updatePolicyName` to `src/lib/policies.ts` with trimmed 1–80 validation and a `Policy.name`-only Prisma update; verify unit tests for valid, empty, and overlong names.
  - Landed in the split layout: `updatePolicyName` on `PolicyService` and `ControlStore` (`apps/simopt/src/policies/{service,store}.ts`), with `policyNameSchema` / `normalizePolicyName` as the trimmed 1–80 rule. `service.test.ts` covers valid (trimmed, 1 char, 80 chars), empty, whitespace-only, 81 chars, and an unknown policy, and asserts no version is created or activated.
- [x] 1.2 Add `PATCH /api/policies/[id]` with the stable error envelope (200, 400, 404, 500); verify typecheck and a request against the running app.
  - `apps/simopt/src/policies/routes.ts` serves `PATCH /api/policies/:id` (`200 { policy }`, `400 INVALID_PAYLOAD`, `404 POLICY_NOT_FOUND`, `500 POLICY_UPDATE_FAILED`, `503 STORE_UNAVAILABLE`). Verified live through the web proxy: 200 with the trimmed name, 400 for empty/81 chars/missing `name`, 404 for `pol_missing`; the version list, active pointer, and config hash were unchanged.

## 2. Rename UI

- [x] 2.1 Add a client rename control to the policy detail page with edit, save, cancel, and error states; verify the new name appears after `router.refresh()`.
  - `apps/web/src/components/rename-policy.tsx` (Rename → input + Save/Cancel, client-side 1–80 validation, service error line, `router.refresh()` after `PATCH`), wired into `apps/web/src/app/policies/[id]/page.tsx`. `apps/web/src/lib/policy-name.test.ts` covers the validation rule; `apps/web/src/app/policies/[id]/page.test.tsx` renders the page and asserts the title, the control, and the unchanged activation/version controls.
- [x] 2.2 Verify the policy list, dashboard, and optimizer policy selector show the new name on their next load.
  - All three read `policy.name` from `GET /api/policies` / `GET /api/data/summary` on a force-dynamic load; verified live: `/policies`, `/`, and the detail h1 rendered the renamed value.

## 3. Verification

- [x] 3.1 Add a rename step to `scripts/e2e.ts` (rename, assert, reset); verify the golden path passes.
  - Step 10 renames to `"<name> (renamed)"`, asserts the trimmed name on the PATCH body, the detail read, and the list, asserts every version's id/status/config hash and the active pointer are unchanged, asserts `400 INVALID_PAYLOAD` (empty, 81 chars) and `404 POLICY_NOT_FOUND` (unknown policy), then restores the original name and re-asserts. The final reset keeps running after it.
- [x] 3.2 Run `npm run verify` and `openspec validate --all`; verify lint, tests, builds, and specs pass.
  - `npm run lint`, `npm run typecheck`, `npm test` (635 passed, 64 env-gated integration tests skipped), `npm run build`, and `openspec validate --all` (15/15) all pass. The simopt and web images were rebuilt, the services restarted, and the live API and pages verified.
- [x] 3.3 Update README/decisions if they describe the policy name as fixed; verify the wording.
  - Neither `README.md` nor `docs/decisions.md` described the name as fixed, so no wording was corrected. `README.md`'s API table and `apps/simopt/README.md`'s policy API section now document `PATCH /api/policies/:id` and that the name is policy-level metadata.

## Workflow follow-up

- Archive this change with `openspec-archive-change` after review and a green verification run.
