> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The shipped UI is in `openspec/specs/dashboard` and `openspec/specs/policy-simulation`; the current demo is `docs/demo.md`. This file retains UX do/avoid notes.

# 05 · Minimal UI & Demo Narrative


SpendLab — UI scope, stack, explainability UX and the 3-minute demo. Depends on `02-domain` (rule shape), `03-optimizer` (run contract), `04-data-queue` (features).

## TL;DR decisions

- **5 nav items**: Dashboard · Policies · Simulator · Optimizer · Data. Reset lives inside Data.
- **One run shell**: Simulator and Optimizer are the same `Run` entity in 2 modes; progress + results chrome is built once.
- **Rule list, not a rule builder**: flat ordered list of typed rules. No nested AND/OR canvas.
- **Everything is drillable**: every aggregate and every decision opens an explanation drawer. No naked numbers.
- **9 routes total** (13 screens collapse into them); 2 overlays (decision drawer, confirm dialog).

## 1. Screens

| # | Screen | Route | Must have | Not building |
|---|---|---|---|---|
| 1 | Dashboard | `/` | dataset badge (count · date range · seed), KPI strip (review rate, deny rate, bad-approval rate), active policy card, last run card, 2 CTAs | trend charts, "insights" |
| 2 | Policies | `/policies` | rows: name, active version, #versions, last run metric, status chip | search, filters, folders |
| 3 | Policy detail | `/policies/[id]` | version tabs, rules table (id, name, scope, condition, effect), Simulate / Optimize / Compare buttons, draft banner | comments, authors, audit log |
| 4 | Policy editor | `/policies/[id]/v/[v]` | add/edit/delete/reorder rules, typed fields per rule kind, Zod-validated save, "Save as draft" | live impact preview, simulation-on-save |
| 5 | Version diff | `/policies/[id]/compare?a=&b=` | rule-level add/change/remove table, old value struck → new value bold | text/word diff, timeline |
| 6 | Simulator setup | `/simulator/new` | policy version (default: latest), date range (default: full year), Run button | scenario builder, cohort picker |
| 7 | Optimizer setup | `/optimizer/new` | baseline version, objective (reviews ↓ %), guardrail (bad approvals ↑ ≤ pp), editable knobs, train/validation split, Run | multi-objective slider UI, custom objectives |
| 8 | Run | `/runs/[id]` | one route, two phases: progress (bar, counters, iteration/best-so-far, cancel) → results (mode-specific body). Poll 1 s. | websockets, live log stream |
| 9 | Data | `/data` | row counts, backfill/feature status, transactions table (search by id/merchant, `Notable` filter chip), **Reset & reseed** + confirm | CSV import UI, editable rows |

Bedrock behaviors: run page must render progress **immediately** and hold ≥3 s even when compute is instant (easing floor) — the demo needs a beat, and it is honest because the job is real. Every run stores its own metrics snapshot so results never recompute on page load.

### Flows
- `Dashboard → Simulate → /runs/:id → drawer → Optimize this policy` (filter/version prefilled).
- `Optimizer results → Accept as draft → /policies/[id]/v/n (draft) → Re-simulate → compare vs baseline`.
- `Data → Reset & reseed → Dashboard` returns to a known state in <10 s.

### Cut list (recommend dropping)
Auth, org switcher, settings page, notifications, saved views, CSV export, dark-mode toggle (ship dark only), mobile/responsive layout, keyboard shortcuts, command palette, onboarding tour, multi-candidate gallery, approval workflow for drafts, per-user anything.

## 2. Stack & components

| Concern | Pick | Note |
|---|---|---|
| Shell | Next.js App Router + TS | server components for reads; route handlers for `/api/*` |
| Components | shadcn/ui + Tailwind | Card, Table, Badge, Tabs, Sheet, Dialog, Select, Input, Button, Progress, Skeleton, Tooltip, sonner |
| Tables | shadcn `Table` plain for Policies/Data; **TanStack Table v8** only for decisions + flips | manual pagination + sorting + column visibility; server returns page slices (50/page) — never ship 50k rows to the client |
| Charts | Recharts, 3 chart types max | bar = decision mix, line = monthly review rate, sparkline = optimizer best-so-far |
| Forms | react-hook-form + Zod | one Zod schema shared by form and route handler; `@hookform/resolvers` |
| Fetching | server components + `revalidatePath` | TanStack Query **only** for run polling (`refetchInterval: 1000` while `status=running`, stop on terminal) |
| Nav | 200 px fixed sidebar, plain `Link` + active state | no breadcrumbs beyond `Policies / name` |
| Run contract | `POST /api/runs {mode, policyVersionId, objective?, guardrails?, knobs?, split?} → {runId}` · `GET /api/runs/:id → {status, progress, metrics, candidate, diff, flips}` | UI depends on this shape only |

- **Loading**: `loading.tsx` skeletons shaped like the final layout (KPI row + 8 rows). Never a full-page spinner.
- **Empty**: one line + one CTA ("No runs yet → Run a simulation").
- **Error**: `error.tsx` per segment; mutations → toast with retry; failed run shows `failure_reason` + Retry button.

## 3. Explainability UX

Vocabulary is fixed everywhere: **Approve / Review / Deny** — badge = icon + label + color (never color alone).

- **Row** (decisions table): amount+currency · merchant · category · dept · date · decision badge · matched-rule chips (max 2 + `+1`) · one-line reason (truncated).
- **Rule chip**: `#R4 Dept cap`, tinted by that rule's effect; hover = condition, click = drawer section. Rules that *passed* are collapsed into "5 rules passed".
- **Drawer** (right Sheet, ~480 px), sections in this order:
  - ① verdict header (amount, merchant, date, decision badge)
  - ② **Reason** — templated string from structured fields, never an LLM: `Review by "Dept monthly cap" (R4): 18220 vs limit 18000 for Engineering, 2024-03.`
  - ③ rules evaluated: table of rule / condition with actual values / result — failing rows expanded, passing collapsed ("5 rules passed")
  - ④ features used: rolling 30 d, month-to-date, merchant frequency, p95 amount
  - ⑤ compare-mode only: **Why this flipped**
- **Why this flipped**: `Approve → Review` breadcrumb, plus the single changed rule (`R7 added`, `R2 500→900`) and the number that crossed it.
- **Baseline vs candidate**: same row set, two columns, signed delta chips (`−31%`, `+1.2 pp`), guardrail badge `PASS`/`FAIL` pinned to the metric it constrains, train and validation columns side by side.
- **Rule diff**: compact table, `+ added` / `~ changed` / `− removed`, old value struck, new bold.
- **Flips tab**: direction filter (`review→approve`, `approve→review`, …) with counts on the filter chips; each row opens the same drawer.
- Never: raw JSON payloads, "confidence 0.73", opaque candidate ids, a metric without a link to the rows behind it.

## 4. Three-minute demo script

Assumption: baseline sends ≈⅓ of volume to review. Quote **relative** outcomes; never read a hardcoded absolute off the screen.

| t | Click | Say |
|---|---|---|
| 0:00 | `/` Dashboard | "SpendLab — 12 months, 100 employees, one deterministic seed. Whatever you see, I can reproduce." |
| 0:10 | KPI strip; hover dataset badge | "The baseline policy sends roughly a third of spend to a human. That's the cost we're attacking." |
| 0:20 | Policies → Baseline policy | "One policy, versioned — rules are plain: per-tx amount, dept cap, merchant lists, category." |
| 0:35 | `Run simulation` (prefilled: latest version, full year) | "A run is a full replay over the whole year — it's a background job." |
| 0:45 | progress ticking | "Counts and progress come from the queue, not a fake bar." |
| 1:00 | results KPI cards + decision-mix bar | "Here's the shape: reviews dominate." |
| 1:10 | decisions tab → filter `Review` → sort amount ↓ → open top row | "Every decision explains itself: which rule fired, with the actual numbers." |
| 1:25 | filter chip `Notable` → open the near-threshold transaction | "This is the pattern: sits just under the limit, so it sails through. Flat thresholds are noisy *and* gameable." |
| 1:40 | `Optimize this policy` | "Same data, now we ask for a better policy." |
| 1:45 | setup prefilled: −30% reviews, bad approvals ≤ +5 pp, 3 knobs, Jan–Sep train / Oct–Dec validation → Run | "Constraint in, candidate out." |
| 1:55 | progress: iteration counter + best-so-far sparkline | "Hill climbing — each iteration is a replay, scored on train, checked on validation." |
| 2:10 | results: baseline vs candidate, train + validation columns | "Review rate down about a third — and it holds on validation, so it isn't overfit." |
| 2:20 | rule diff (3 rows) | "Three edits: threshold up, dept cap added to catch the gamed pattern, merchant rule tightened." |
| 2:30 | flips tab `review → approve` | "Here is exactly what stopped being reviewed." |
| 2:40 | open one flip → drawer | "And why: this approval moved because R2's threshold changed." |
| 2:50 | `Accept as draft` → toast → policy detail banner `v4 draft · from run #N` | "Draft, not live." |
| 2:55 | `Simulate v4` → results vs baseline | "Same data, fewer humans, guardrail held." |

## 5. Five details that make it feel real · five things to avoid

**Do**
1. Deterministic badge + identical numbers on every re-run — the demo is reproducible in front of skeptics.
2. Jobs that visibly progress: polled bar, ticking counters, iteration counter, cancel. No dead air.
3. Full traceability: every number clicks through to rows, every row to a rule and its numbers.
4. Relative framing everywhere: baseline vs candidate side by side, signed deltas, `PASS`/`FAIL` guardrail badge.
5. Recovery in one click: skeletons shaped like real content, and `Reset & reseed` restores the known state fast.
6. (Bonus, worth it) Seed 3–5 **story transactions** flagged `is_story` so the script filters `Notable` instead of hunting — ask `04-data-queue` for it.

**Avoid**
1. A general rule-builder DSL (nested AND/OR canvas) — a flat typed rule list wins; a tree eats day 2.
2. Websockets / live log streaming — polled status is enough and cannot break on stage.
3. Black-box optimizer output: no bare scores, no unnamed candidates, no missing baseline column.
4. Scope drag: auth, settings, responsive layout, light/dark toggle, export, empty onboarding tours.
5. Hardcoded demo numbers in copy, and non-deterministic seeds (`Math.random()`, `Date.now()` in data). Also: don't put TanStack Table on every table.

## 6. Build order

| Day | UI work | Est. |
|---|---|---|
| 1 | shell + sidebar, Data page + transactions table, Policies list/detail/editor, reset | 8 h |
| 2 | Run route (progress + results), decisions table, explanation drawer, version diff | 9 h |
| 3 | Optimizer setup + results, rule diff, flips tab, accept-draft, skeletons, demo polish | 9 h |
