<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->

<!-- BEGIN:nextjs-agent-upgrade -->

## Next.js upgrade reminders

Upgrade reminders emitted by this project's installed Next.js CLI during `next dev` or `next build` are part of the `experimental.agentUpgrade` workflow. Follow these reminders' instructions while respecting user instructions declining upgrades.

<!-- END:nextjs-agent-upgrade -->

# AGENTS

Operating manual for this repo. Read before changing code.

## Product

One demo org, one seeded dataset, versioned spend policies. The differentiator is the optimizer contract, not a sophisticated search algorithm.

## Hard rules

- One Next.js app + one Postgres. No worker, queue, `Run` table, polling, progress, or cancel.
- Simulation and optimization are synchronous HTTP calls. Results are response bodies.
- `PolicyFeatureRow` is live: `transactionId` key, `asOf` + `featureVersion` cutoff. No snapshots, files, `datasetVersion`, READY/v2 promotion, or per-row versions.
- No outbox, relay, retries, DLQ, or automatic backoff. Failures surface; the operator re-runs.
- Outcome labels (`riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`) never enter `PolicyContext` or the evaluator. `riskScore` is a report-only decision-time input and is not read in this build.
- No auth, approval inbox, card networks, virtual cards, PO/ERP, multi-tenancy, Redis, Kafka/RabbitMQ, analytics DB, service split, cube, or 3M-scale work.
- The policy editor is a fixed form; no generic condition/rule builder.
- Optimizer accepts only a feasible candidate; accepting creates one draft, never activates.
- Keep the build deterministic: same seed + policy + feature version → identical decisions.

## Stack

Next.js 16.5 App Router · TypeScript strict · Prisma 6 · Postgres 16 · Tailwind 4 · Vitest · Docker Compose.

## OpenSpec

- `openspec/specs/` is the behavior contract. Read the relevant capability before changing code.
- `openspec/changes/` holds planned changes. Start one with the `openspec-propose` skill; apply and archive with the matching skills.
- Validate with `openspec validate --all` before archiving.
- `docs/` is non-spec context: demo, decisions, backlog, and historical research. Never treat it as a contract.

## Commands

```bash
npm run dev
npm run verify       # lint + unit tests + build
npm run e2e          # requires a running app; resets the DB
npm run db:migrate
npm run db:seed
openspec list --specs
openspec validate --all
docker compose up --build
```

## Map

| Path | Contents |
| --- | --- |
| `src/lib/domain` | Policy schema, evaluator, metrics, diff; pure and tested |
| `src/lib/sim` | Prisma loading, replay, compact decisions, evaluate-one |
| `src/lib/optimizer` | Knobs, guarded coordinate hill climb |
| `src/lib/seed.ts` | Deterministic 30,010-row seed + feature pipeline |
| `src/app/api` | Stateless route handlers |
| `src/app` | Dashboard, policies, editor, compare, simulator, optimizer, data |
| `src/components` | UI shell, decision table/drawer, editor, simulator/optimizer clients |
| `prisma/schema.prisma` | Ledger, policies, live feature rows |
| `openspec/specs/` | Current behavior contract, one spec per capability |
| `openspec/changes/` | Planned changes and archived baselines |
| `docs/` | Demo, decisions, backlog, historical research |

## Evaluation

1. Resolve limits; `amount > cap` = deny, `amount >= cap × (1 - nearCapPct)` = review.
2. Blocked categories = deny.
3. Time/merchant/velocity/duplicate/outlier rules add review.
4. Approved-vendor bypass suppresses time, country, and new-merchant reviews only.
5. Final action = max severity (`deny > review > allow`); every check is explained.
6. Outcome labels are used only by `computeMetrics` and optimizer scoring; the derived label is `bad`/`clean`/`unknown`, and the risk-engine score is never read by a rule.

## Optimizer

- Input: baseline config, selected knobs, target/min review cut, guardrails, seed, budgets.
- Search: train-only coordinate hill climb, step halving; top candidates validated at the end.
- Output: candidate config, metrics, policy diffs, flips sample, feasibility, history.
- Guardrails: bad approvals +5% relative, false rejections +1pp, deny rate +1pp.
- Default knobs: after-hours, weekend, new-merchant toggles (3 changes).
- No result persistence; accept posts the config to `POST /api/policies/:id/versions`.

## Current seed

- 30,010 transactions; 107 employees; 207 merchants; 2025 window.
- Total spend $4,640,582.00; review rate 57.9%; bad approvals 11.8%; review cost $212,072.
- Fingerprint `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb`.
- Default optimizer: 7 evaluations, ~1–2s, 20.4% review, 5.8% bad approvals, 6.1% deny.

## Local notes

- Compose exposes Postgres on `5433`; the app uses `db:5432` internally.
- Compose builds two targets from one Dockerfile: `init` (migrate + seed) and `web` (standalone).
- `/data` reset truncates the dataset, policies, and drafts.
- The old async scaffold was deleted. Do not reintroduce `Run`, `RunDecision`, snapshots, or a worker.
- This machine's npm config omits dev dependencies; use `npm install --include=dev`.
