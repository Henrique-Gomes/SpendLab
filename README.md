# SpendLab

Corporate spending policy manager: versioned policies, a deterministic simulator, and a guarded optimizer over seeded transaction history.

One Next.js app, one Postgres, no worker, no queue, no `Run` table. Simulation and optimization are synchronous and stateless.

## Run

Docker (one-shot migrate + seed, then the standalone web image):

```bash
docker compose up --build
# http://localhost:3000
```

Local development:

```bash
cp .env.example .env
docker compose up -d db
npm install --include=dev
npm run db:migrate
npm run db:seed
npm run dev
```

Reset the sandbox from `/data` or `POST /api/data/reset`. Reset truncates and reseeds; drafts are lost.

## Demo flow

1. Dashboard: baseline review rate, bad approvals, review cost, dataset.
2. Simulator: run the active policy over 30k transactions; open any decision to see its checks.
3. Optimizer: select knobs, run the guarded search, inspect the diff and flips.
4. Accept the candidate as a draft from the optimizer.
5. Re-run the simulator with the draft against v1.

Current seed: 30,010 transactions, 107 employees, 207 merchants, 57.9% baseline review rate, 11.8% bad approvals. The optimizer's default 3-knob run reaches 20.4% review with lower bad approvals and an unchanged deny rate.

## Stack

Next.js 16.5 · React 19 · TypeScript · Prisma 6 · Postgres 16 · Tailwind 4 · Vitest · Docker Compose.

## Data

| Table | Purpose |
| --- | --- |
| `Policy`, `PolicyVersion` | Immutable configs, one active version, optional metrics |
| `Employee`, `Merchant`, `Department` | Seeded master data |
| `Transaction`, `TransactionDecision`, `ApprovalRequest` | Schema-only in the current build; no approval API or inbox |
| `PolicyFeatureRow` | Live flat row per transaction; policy inputs + aggregates + label |
| `FeatureMeta` | Feature version, fingerprint, seed, row count |

No dataset snapshots, no `datasetVersion`, no files. Simulators pin `occurredAt <= asOf` and `featureVersion`.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | DB and dataset status |
| `GET /api/data/summary` | Counts and baseline summary |
| `POST /api/data/reset` | Truncate and reseed |
| `GET /api/policies`, `/api/policies/:id` | Policy versions |
| `POST /api/policies/:id/versions` | Save a draft (policy editor or optimizer accept) |
| `GET /api/policies/:id/compare?from=&to=` | Structural diff |
| `POST /api/simulate` | Full replay; metrics + compact decisions + flips |
| `GET /api/evaluate` | One transaction's full check list |
| `POST /api/optimize` | Guarded coordinate hill climb; returns a proposal |

`POST /api/simulate` returns the full 30k decision list (~19 MB) for client paging. Server-side paging is the next scale step.

## Optimizer contract

- Deterministic coordinate hill climb over selected knobs.
- Train/validation time split; validation never guides the search.
- Guardrails: bad approvals ≤ +5% relative, false rejections +1pp, deny rate +1pp.
- Returns candidate config, train/validation/full metrics, diffs, flips, feasibility and budget.
- Accepting creates exactly one draft; no activation, no `Run` record.
- Hard wall-clock budget; no retries, no background job.

## Commands

```bash
npm run verify   # lint + tests + production build
npm run e2e      # reset → simulate → optimize → accept → compare → simulate → reset
npm run db:seed
npm run db:migrate
openspec list --specs
openspec validate --all
```

## Docs

- `openspec/specs/` — current behavior contract; start here.
- `openspec/changes/` — planned changes and archived baselines.
- `docs/demo.md` — current demo script.
- `docs/decisions.md`, `docs/backlog.md` — decisions and deferred work.
- `docs/research/` — historical research; not authoritative.
- `AGENTS.md` — operating rules for future changes.

## Non-goals

Auth, approval inbox, card-network/virtual cards/PO matching, multi-tenancy, outbox, retries, DLQ, snapshots, analytics DB, service split, Redis, Kafka/RabbitMQ, cube, 3M scale, mobile.
