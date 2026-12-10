> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The API, run, and polling tables are historical; the explainability doctrine is retained.

# API and UI

## Routes

| # | Route | Screen | Must have |
| --- | --- | --- | --- |
| 1 | `/` | Dashboard | Dataset badge, KPI strip, active policy card, last run card, two CTAs |
| 2 | `/policies` | Policies | Name, active version, version count, last run metric, status |
| 3 | `/policies/[id]` | Policy detail | Version tabs, limits/rules/exceptions, Simulate / Optimize / Compare, draft banner |
| 4 | `/policies/[id]/v/[v]` | Policy editor | Add/edit/delete typed limits/rules/exceptions, Zod save as draft |
| 5 | `/policies/[id]/compare?a=&b=` | Version diff | Limit/rule/exception added/changed/removed, old struck → new bold |
| 6 | `/simulator/new` | Simulator setup | Policy version, date range, Run |
| 7 | `/optimizer/new` | Optimizer setup | Baseline, target, guardrail, knobs, split, Run |
| 8 | `/runs/[id]` | Run | Progress → simulation or optimization results |
| 9 | `/data` | Data | Counts, feature status, transactions, notable filter, reset |

Nav: Dashboard · Policies · Simulator · Optimizer · Data. Fixed 200 px sidebar. No breadcrumbs beyond `Policies / name`.

## Screens and behavior

- **Dashboard:** dataset count/date range/seed; review rate, deny rate, problematic-approval rate; active policy; last run; “Run simulation” and “Optimize policy”.
- **Policy editor:** separate flat lists for limits, rules, and exceptions; typed forms; no nested AND/OR canvas. Save creates or updates a draft version.
- **Simulator setup:** defaults to latest active version and the full date range. One button.
- **Optimizer setup:** baseline version; target review reduction; guardrail on problematic approvals; 2–4 knobs with bounds/steps; train/validation split; Run.
- **Run page:** renders progress immediately. Poll `GET /api/runs/:id` every second while queued/running; stop on terminal. Cancel available.
- **Simulation results:** metric cards, decision mix, monthly review-rate chart, decisions table with filters, compare mode.
- **Optimization results:** baseline vs candidate metrics side by side for train and validation; guardrail PASS/FAIL; policy diff; flips tab; best-so-far sparkline; “Accept as draft”.
- **Data:** row counts, backfill status, transactions table, search, `Notable` filter, `Reset & reseed` with confirm.

## Components

| Concern | Pick |
| --- | --- |
| Shell | Next.js App Router + TypeScript; server components for reads, route handlers for mutations |
| UI | shadcn/ui + Tailwind: Card, Table, Badge, Tabs, Sheet, Dialog, Select, Input, Button, Progress, Skeleton, Tooltip, sonner |
| Tables | Plain shadcn `Table`; server-side pagination, filters, and sorting via query params. No TanStack Table in MVP |
| Charts | Recharts: decision-mix bar, monthly review-rate line, optimizer best-so-far sparkline |
| Forms | react-hook-form + Zod; one schema shared by form and route handler |
| Polling | Small `useRun(id)` hook with `setInterval` and cleanup; no query library |
| Icons | Lucide |

## Explainability UX

Vocabulary is fixed: **Approve / Review / Deny**; badge = icon + label + color.

- **Row:** amount · merchant · category · department · date · decision badge · matched limit/rule chips (max 2 + `+n`) · truncated reason.
- **Hit chip:** limit or rule name, tinted by action. Hover = condition; click = drawer section.
- **Drawer:** verdict header → templated reason sentence → limits/rules evaluated table (failed expanded, passed collapsed as “n checks passed”) → features used → compare-mode “why this flipped”.
- **Why this flipped:** `Approve → Review` breadcrumb, the single changed limit/rule/exception, and the value that crossed it.
- **Baseline vs candidate:** same row set, two columns, signed deltas, guardrail badge on the metric it constrains, train and validation columns.
- Never show raw JSON, confidence scores, opaque candidate ids, or a metric without a link to the rows behind it.

## API surface

| Method | Path | Purpose |
| --- | --- | --- |
| GET | `/api/health` | Liveness + DB + queue check |
| GET | `/api/dashboard` | Dataset badge, active policy, baseline metrics, last run |
| GET | `/api/policies` | Policy list |
| POST | `/api/policies` | Create policy + first draft |
| GET | `/api/policies/:id` | Policy + versions |
| POST | `/api/policies/:id/versions` | Create draft from config or candidate |
| PATCH | `/api/policies/:id/versions/:versionId` | Edit draft |
| POST | `/api/policies/:id/versions/:versionId/activate` | Activate version |
| GET | `/api/policies/:id/compare?from=&to=` | Policy diff |
| POST | `/api/runs` | Create simulation or optimization run |
| GET | `/api/runs/:id` | Status, progress, warnings, error, resultAvailable |
| GET | `/api/runs/:id/result` | Metrics, candidate, policy diffs, flips |
| POST | `/api/runs/:id/cancel` | Cancel queued/running run |
| GET | `/api/runs/:id/decisions` | Paginated decisions; filters: decision, changed, notable, direction |
| GET | `/api/runs/:id/decisions/:transactionId` | Full explanation: evaluated rules, features, baseline |
| GET | `/api/runs/:id/flips` | Paginated flipped transactions |
| POST | `/api/runs/:id/accept` | Create draft version from optimization candidate |
| GET | `/api/transactions` | Paginated transactions; search, notable |
| GET | `/api/data/summary` | Counts, date range, seed, feature/backfill status |
| POST | `/api/data/backfill` | Queue feature backfill |
| POST | `/api/data/reset` | Reseed deterministic dataset |

- Scaffold status: health, policy reads, simulation create/status/result/decisions/flips, and data summary are implemented. Policy mutations, optimizer mode, accept, and reset are T6/T11/T12.
- Full request/response types and lifecycle: `05-optimizer-contract.md`.
- `POST /api/runs` and `POST /api/policies` accept `clientRequestId` for idempotency.
- Errors are `{ code, message, details? }` with stable codes; the UI shows the message and a manual retry where safe.
- Mutations call `revalidatePath` for affected server components; run results are stored and never recomputed on page load.

## States

- **Loading:** route-level skeletons shaped like the final layout; no full-page spinner.
- **Empty:** one line + one CTA.
- **Error:** segment `error.tsx`; mutation errors as toasts; failed runs show `failure_reason` and a manual Retry.
- **Progress:** real counters from the worker; no fake progress. A short minimum display avoids flicker.
