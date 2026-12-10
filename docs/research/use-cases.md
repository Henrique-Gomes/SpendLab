> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. Use cases are roadmap context; async acceptance criteria and run pages no longer apply.

# Requirements

## Goals

- Show policy impact before it goes live.
- Cut manual reviews without letting bad approvals exceed an explicit guardrail.
- Stay small enough for 3 days of agent-driven development.

## Personas

| Persona | Need | Demo surface |
| --- | --- | --- |
| Finance ops | Lower review cost, no risk spike | Dashboard, Simulator, Optimizer |
| Department manager | Fair limits for the team | Policy detail, Simulator |
| Demo operator | A reproducible story | Data reset, notable transactions |

## Use cases

| # | Use case | Capability | MVP |
| --- | --- | --- | --- |
| 1 | Max $500 per transaction | Amount limit | Yes |
| 2 | Monthly employee cap $2,000 | Monthly spend limit | Yes |
| 3 | Different limits by department or seniority | Limit/rule scope filters | Yes |
| 4 | Auto-approve <$100, manager $100–500, finance >$500, multi-level >$2,000 | Review rules with tier labels | Yes |
| 5 | Block gambling and entertainment | Merchant/category block | Yes |
| 6 | Meals allowed, capped at $80 | Category spend limit | Yes |
| 7 | Approved vendors bypass review | Exception rule | Yes |
| 8 | Meals only during business hours | Time window | Yes |
| 9 | Some categories weekdays only | Time window | Yes |
| 10 | Flag unusually frequent purchases | Velocity rule | Yes |
| 11 | Flag repeated purchases just below a threshold | Near-threshold rule | Yes |
| 12 | Flag repeated purchases from one merchant | Merchant velocity | Yes |
| 13 | Flag spend far from the employee's history | Amount-deviation rule | Yes |
| 14 | Flag transactions outside the employee's country | Country-mismatch rule | Yes |
| 15 | Engineering software subscriptions without review | Exception + scope | Yes |
| 16 | Marketing campaign budgets | Department/category spend limit | Yes |
| 17 | Travel expenses only during approved trips | Needs trip data | Deferred |
| 18 | Multi-currency policies | FX and conversion | Out |

## Functional requirements

### Policy manager

- Create a policy; versions are immutable; statuses `draft`, `active`, `archived`; one active version per policy.
- Three flat, form-friendly lists: `limits` (scoped caps), `rules` (flat conditions + action), and `exceptions` (review overrides).
- Limits cover per-transaction, daily, monthly, department-monthly, and employee-category-monthly caps; scope by department, seniority, and category.
- Rules use 13 optional condition fields. Conditions are ANDed; arrays are OR membership.
- Decisions aggregate by max severity: `deny > review > allow`. Priority is display/tie-break only.
- Exceptions run after rules and suppress review hits; `overrides: both` also suppresses deny.
- Review tiers union across matching hits; all levels required.
- Zod validation at every API boundary; invalid configs are rejected.
- Version diff shows added, changed, removed, toggled, and moved limits/rules/exceptions with old/new values.
- Seed a baseline policy with limits, 8–10 rules, one exception, and deliberate, measurable flaws.

### Simulator

- Run a policy version over the full dataset or a date range, optionally against a baseline version.
- Each transaction returns approve/review/deny, review tier, matched rules, reason, and the feature values used.
- Metrics: counts and amounts by decision, review rate, auto-approval rate, problematic approvals, incorrect rejections, unnecessary reviews, review cost.
- Persist decisions for the run; paginate and filter by decision, direction, changed, and notable.
- Compare versions: side-by-side metrics and flipped transactions with a “why this flipped” explanation.
- Runs are async, show progress, and are deterministic.

### Optimizer

- Inputs: baseline version, selected knobs with bounds and steps, target (e.g. −30% reviews), guardrails (e.g. bad approvals +5% relative max), train/validation split, seed, and budget.
- Search only the selected knobs; never invent rules or arbitrary code.
- Evaluate on train; report the selected candidate on validation.
- Output: schema-valid candidate config, baseline and candidate metrics for train and validation, feasibility, policy diff, flipped sample, iteration history, warnings, algorithm version, and runtime.
- Accepting a candidate creates a new draft version; the active policy is never mutated.
- Async status, cancel, and deterministic results for a given seed.

### Data and queue

- Deterministic synthetic dataset: 12 months, ~30k transactions, ~100 employees, ~200 merchants.
- Ground-truth labels are used only to score decisions, never as policy inputs.
- 3–5 story transactions are flagged for the demo.
- A backfill job computes per-transaction features used by the simulator and optimizer.
- Reset and reseed restores a known state.
- Queue jobs: feature backfill, simulation, optimization. Idempotency and progress; no automatic retries.

### UI

- Five nav items, nine routes, one shared run page for simulation and optimization.
- Every aggregate and every decision drills into an explanation.
- No auth, settings, notifications, exports, mobile layout, or dark/light toggle.
- Detailed screens and demo flow in `07-api-and-ui.md`.

## Non-functional requirements

- `docker compose up` starts database, app, and worker; `GET /api/health` returns 200.
- TypeScript strict; money in integer cents; domain logic pure and framework-free.
- Simulation evaluation under 1 second and end-to-end run under 15 seconds in Docker; an optimizer run under 2 minutes.
- Same seed + dataset version + policy version + algorithm version produces the same result.
- Tests: unit for evaluator, metrics, and optimizer; integration for API and jobs; one golden demo test.

## Demo acceptance criteria

1. Reset returns the dashboard to the seeded dataset badge and baseline metrics.
2. Simulation completes quickly and shows a review-heavy baseline.
3. A notable near-threshold transaction explains which rule fired and with what values.
4. Optimizer with −30% reviews, bad approvals ≤ +5% relative, and 3–4 knobs returns a candidate that cuts review rate by at least 20% on validation and passes the guardrail.
5. Policy diff shows 2–4 changes; flips include both review→approve and approve→review.
6. Accept as draft creates a new version; re-simulating it improves on baseline.
7. Every number is reproducible after reset/reseed.

## Out of scope

- Auth, multi-tenancy, roles, user management.
- Approval inbox, routing, notifications, and workflow execution.
- Real payments, bank/ERP integrations, CSV import. Card-network authorization, virtual cards, PO/ERP matching; the internal payment API supplies approval ids.
- Multi-currency and FX.
- Trip approval integration.
- LLM/ML runtime.
- Microservices, event sourcing, WebSockets, mobile.
- Nested rule-builder canvas or custom rule scripts.
