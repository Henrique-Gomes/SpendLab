# Proposal

## Why

The user-facing UI currently frames the product as a demo and its footer lists non-goals ("no auth, no production payments"). That copy tells a reader what the system lacks before what it does and undersells the deterministic simulator and optimizer. The presentation is user-visible behavior, so the copy contract belongs in OpenSpec.

## What Changes

- Replace every user-visible demo or non-goal string under `src/` and the seeded policy description with capability-oriented copy:
  - Dashboard transaction-section header "Story rows" / "Designed for a demo" becomes "Policy cases" / "Transactions".
  - App-shell footer "deterministic replay, no auth, no production payments" becomes a statement of strengths (for example, "deterministic replay · explainable decisions · versioned policies").
  - Reset action "rebuilds the deterministic demo" becomes "rebuilds the deterministic dataset".
  - Policy editor "Category blocks are fixed for the demo" becomes "fixed by the policy schema".
  - Policies page "Seed the demo dataset" becomes "Seed the dataset".
  - Version editor "the demo's policy editor" becomes "the policy editor".
  - Seeded policy description "Baseline policy for the SpendLab demo." becomes a product-facing description.
- Add a copy audit: no user-visible "demo" or non-goal phrase remains under `src/`.
- No runtime behavior, API, schema, or metric change. The seeded policy description changes only when the sandbox is reset or reseeded.
- Explicitly out of scope: `README.md`, `docs/`, `openspec/` specs and research, and archived changes. This change touches user-visible copy only.

## Capabilities

### New Capabilities

- `product-presentation`: user-facing copy states the product's actual capabilities, avoids demo framing, presents story rows as notable policy cases, and states system strengths in the footer instead of missing features.

### Modified Capabilities

None.

## Impact

- Copy files: `src/app/page.tsx`, `src/components/app-shell.tsx`, `src/components/reset-button.tsx`, `src/components/policy-editor.tsx`, `src/app/policies/page.tsx`, `src/app/policies/[id]/v/[version]/page.tsx`, and the seeded policy description in `src/lib/seed.ts`.
- Verification: a source audit for forbidden copy, `npm run verify`, and a reset/reseed to observe the new policy description.
- No API payload, database schema, seed fingerprint, or metric change.
