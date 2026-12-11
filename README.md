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

Reset the sandbox from `/data` or `POST /api/data/reset`. Reset truncates and reseeds; drafts and any activation are lost.

## Demo flow

1. Dashboard: baseline review rate, bad approvals, review cost, dataset.
2. Simulator: run the active policy over 30k transactions; open any decision to see its checks.
3. Optimizer: select knobs, run the guarded search, inspect the diff and flips.
4. Accept the candidate as a draft from the optimizer.
5. Re-run the simulator with the draft against v1.
6. Activate the draft; the dashboard and simulator default to it.

Current seed: 30,010 transactions, 107 employees, 207 merchants, 57.9% baseline review rate, 11.8% bad approvals. The optimizer's default 3-knob run reaches 20.4% review with lower bad approvals and an unchanged deny rate.

## Labels and the risk score

Transactions are not judged against a stored oracle. The seed writes append-only `OutcomeEvent`
rows and labels are derived as of a label date with a 90-day maturation window:

| `riskOutcome` | Meaning | `outcomeSource` |
| --- | --- | --- |
| `bad` | a bad outcome was observed at or before the label date | `chargeback`, `audit_finding` |
| `clean` | the window elapsed with no bad outcome | `manager_override`, `assumed_clean` |
| `unknown` | the window is still open | `pending` |

The default label date is `2026-02-28` (dataset end + 90 days), where every seeded row is matured.
An earlier date leaves rows `unknown`: they are reported as coverage (labeled rows / total rows) and
excluded from label-dependent rates, never counted as clean. Bad approvals divide by matured allows
and false rejections by matured rows.

`riskScore` (0–100, `risk-engine-sim@1`) is a decision-time estimate, not a label. It is report-only
in this build: it never enters `PolicyContext`, no policy rule or optimizer knob references it, and
per-band calibration on the dashboard and data screen is diagnostic. See `docs/labels.md`.

## Stack

Next.js 16.5 · React 19 · TypeScript · Prisma 6 · Postgres 16 · Tailwind 4 · Vitest · Docker Compose.

## Data

| Table | Purpose |
| --- | --- |
| `Policy`, `PolicyVersion` | Immutable configs, one active version, optional metrics |
| `Employee`, `Merchant`, `Department` | Seeded master data |
| `Transaction`, `TransactionDecision`, `ApprovalRequest` | Schema-only in the current build; no approval API or inbox |
| `PolicyFeatureRow` | Live flat row per transaction; policy inputs + aggregates + risk-engine score |
| `OutcomeEvent` | Append-only observed outcomes; labels are derived as of the label date |
| `FeatureMeta` | Feature version, fingerprint, seed, row count, label date, calibration |

No dataset snapshots, no `datasetVersion`, no files. Simulators pin `occurredAt <= asOf` and `featureVersion`; labels pin `labelAsOf`.

## API

| Endpoint | Purpose |
| --- | --- |
| `GET /api/health` | DB and dataset status |
| `GET /api/data/summary` | Counts and baseline summary |
| `POST /api/data/reset` | Truncate and reseed |
| `GET /api/policies`, `/api/policies/:id` | Policy versions |
| `POST /api/policies/:id/versions` | Save a draft (policy editor or optimizer accept) |
| `POST /api/policies/:id/activate` | Activate a draft; archives the previous active |
| `GET /api/policies/:id/compare?from=&to=` | Structural diff |
| `POST /api/simulate` | Full replay; metrics + compact decisions + flips |
| `GET /api/evaluate` | One transaction's full check list |
| `POST /api/optimize` | Guarded coordinate hill climb; returns a proposal |

`POST /api/simulate` returns the full 30k decision list (~19 MB) for client paging. Server-side paging is the next scale step.

Label fields in responses:

- Compact decisions and the evaluation detail carry `riskOutcome`, `riskType`, `outcomeSource`, `labelMaturedAt`, and the risk-engine score (`riskScore`, `riskEngineVersion`, `riskScoreAsOf`). `expectedAction` is no longer returned.
- Simulation and optimizer responses report `labelAsOf`, labeled rows, unknown rows, and coverage; the data summary and health endpoint report the same metadata plus the calibration bands.

## Optimizer contract

- Deterministic coordinate hill climb over selected knobs.
- Train/validation time split; validation never guides the search.
- Guardrails: bad approvals ≤ +5% relative, false rejections +1pp, deny rate +1pp.
- Returns candidate config, train/validation/full metrics, diffs, flips, feasibility and budget.
- Accepting creates exactly one draft; activation is a separate explicit step; no `Run` record.
- Hard wall-clock budget; no retries, no background job.

## Commands

```bash
npm run verify   # lint + tests + production build
npm run e2e      # reset → simulate → optimize → accept → compare → simulate → activate → reset
npm run db:seed
npm run db:migrate
openspec list --specs
openspec validate --all
```

## Docs

- `openspec/specs/` — current behavior contract; start here.
- `openspec/changes/` — planned changes and archived baselines.
- `docs/demo.md` — current demo script.
- `docs/labels.md` — outcome labels, the risk-engine score, and their assumptions.
- `docs/decisions.md`, `docs/backlog.md` — decisions and deferred work.
- `docs/research/` — historical research; not authoritative.
- `AGENTS.md` — operating rules for future changes.

## Non-goals

Auth, approval inbox, card-network/virtual cards/PO matching, multi-tenancy, outbox, retries, DLQ, snapshots, analytics DB, service split, Redis, Kafka/RabbitMQ, cube, 3M scale, mobile.
