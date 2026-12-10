> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The shipped dataset is in `openspec/specs/spend-dataset`; this file retains queue and scale analysis.

# 04 — Data Model, Dataset, Features & Queue


Assumes the stack from `01-stack.md`: Next.js + Prisma + Postgres + pg-boss, one repo, one `docker compose up`. Single demo org (`org_demo`), no auth. All data is synthetic, seeded, generated locally; no runtime external calls.

## 0. Decisions

- 12 Prisma models; JSONB for policy config, metrics, and rule traces, plus a per-row feature vector; typed columns for hot features.
- 30,000 transactions over a fixed 2025 window; 120 employees, 200 merchants, 10 categories, 6 departments, 5 countries.
- Features are causal (prior-only aggregates, current-row flags) and policy-agnostic, computed once per dataset in SQL; the optimizer only re-evaluates policy config (no feature rebuild).
- Ground truth lives in a separate evaluator-only table (no leakage into simulation inputs).
- pg-boss over graphile-worker/BullMQ: same Postgres, no Redis, 3 queues, 1 worker.
- Queue only where it earns its keep: dataset rebuild + optimizer. Simulation can run inline in the minimal cut.

## 1. Prisma / Postgres schema

Conventions: DB snake_case via `@@map`/`@map`; money `Decimal(14,2)` USD-base; ids are app-generated strings (dataset rows deterministic); timestamps `timestamptz(3)`; `channel` is `CARD_PRESENT` or `ONLINE`; enums for closed sets (`Action`, `Department`, `Seniority`, `Category`, `RiskType`, `DatasetStatus`, `PolicyStatus`, `RunStatus`).

| Model | Key columns | Relations & indexes |
|---|---|---|
| Organization | id, name, slug, baseCurrency, timezone | root; `@@unique([slug])`; 1–N all org data; one seeded row |
| DatasetVersion | id, orgId, version, seed, params Json, txCount, checksum, status, generatedAt | 1–N transactions/features/simulations/runs; `@@unique([orgId, version])` |
| Employee | id, orgId, name, email, department, seniority, country, currency, startedAt | N–1 org; 1–N transactions; `@@unique([orgId, email])`, `@@index([orgId, department])` |
| Merchant | id, orgId, name, normalizedName, category, mcc, country, isRecurring, riskTier | N–1 org; `@@unique([orgId, normalizedName])`, `@@index([orgId, category])` |
| Transaction | id, orgId, datasetVersionId, employeeId, merchantId, occurredAt, amount, currency, amountBase, category, mcc, channel | FKs employee/merchant/dataset; indexes `[datasetVersionId, employeeId, occurredAt]`, `[employeeId, occurredAt]`, `[merchantId, occurredAt]` |
| TransactionLabel | transactionId @id, expectedAction, riskType, riskScore | 1–1 transaction; evaluator-only; `@@index([expectedAction])` |
| TransactionFeature | transactionId @id, datasetVersionId, employeeId, occurredAt, merchantId, category, mcc, currency, channel, feature columns (§3), vector Json, featureVersion, computedAt | 1–1 transaction; `@@index([datasetVersionId, occurredAt])`, `@@index([datasetVersionId, employeeId, occurredAt])` |
| Policy | id, orgId, familyId, version, name, status, config Json, configHash, createdAt | 1–N simulations; `@@unique([orgId, familyId, version])`, `@@index([orgId, status])`; immutable rows |
| Simulation | id, orgId, policyId, datasetVersionId, status, configHash, summary Json (counts/rates), startedAt, finishedAt, error, createdAt | 1–N decisions; `@@index([orgId, createdAt])`, `@@index([policyId, datasetVersionId])` |
| SimulationDecision | simulationId, transactionId, action, ruleId, reasons Json | composite `@@id([simulationId, transactionId])`, `@@index([simulationId, action])`; cascade |
| OptimizationRun | id, orgId, baselinePolicyId, datasetVersionId, objective Json, search Json, status, progress Json, bestCandidateId, summary Json, error, createdAt | 1–N candidates; `@@index([orgId, createdAt])` |
| OptimizationCandidate | id, runId, iteration, config Json, metrics Json (rates/constraints), score Float, feasible Boolean | N–1 run; `@@unique([runId, iteration])`, `@@index([runId, score])` |

Org-level tables carry `orgId`; decisions/candidates inherit tenancy via their parent (no duplicate `orgId`). Policy/DatasetVersion FKs from simulations and runs are `Restrict` (history never orphans); decision/candidate children `Cascade`. `bestCandidateId` is a scalar, not an FK, to avoid a run↔candidate cycle. Feature rows denormalize merchant/category/mcc/currency/channel so simulation reads one table. Composite tenant FKs are skipped for the single-org demo. Decisions are rows, not a JSON blob, because flipped/rule queries are SQL; at 20 simulations that is ~600k rows (~60 MB), still trivial.

Policy config (the only policy input to both simulator and optimizer):

```json
{
  "params": {
    "txnReviewUsd": 250, "txnDenyUsd": 5000,
    "mtdReviewUsd": 5000, "mtdDenyUsd": 10000,
    "deptMtdReviewUsd": 200000, "zReview": 4.0,
    "velocity24h": 10, "maxNearThresholdGap": 0.0,
    "blockedCategories": [], "reviewForeign": false,
    "reviewAfterHours": false, "reviewDuplicates": false
  },
  "rules": [
    {"id":"blocked_category","feature":"category","op":"in","param":"blockedCategories","action":"DENY"},
    {"id":"txn_deny","feature":"amountBase","op":"gt","param":"txnDenyUsd","action":"DENY"},
    {"id":"monthly_deny","feature":"mtdSpendEffective","op":"gt","param":"mtdDenyUsd","action":"DENY"},
    {"id":"duplicate_review","feature":"dupCount24h","op":"gte","value":1,"enabledParam":"reviewDuplicates","action":"REVIEW"},
    {"id":"txn_review","feature":"amountBase","op":"gt","param":"txnReviewUsd","action":"REVIEW"},
    {"id":"monthly_review","feature":"mtdSpendEffective","op":"gt","param":"mtdReviewUsd","action":"REVIEW"},
    {"id":"dept_review","feature":"deptMtdSpendEffective","op":"gt","param":"deptMtdReviewUsd","action":"REVIEW"},
    {"id":"z_review","feature":"amountZEmployee","op":"gt","param":"zReview","action":"REVIEW"},
    {"id":"velocity_review","feature":"count24h","op":"gt","param":"velocity24h","action":"REVIEW"},
    {"id":"near_threshold_review","feature":"nearThresholdGap","op":"lt","param":"maxNearThresholdGap","action":"REVIEW"},
    {"id":"foreign_review","feature":"isForeign","op":"eq","value":true,"enabledParam":"reviewForeign","action":"REVIEW"},
    {"id":"after_hours_review","feature":"isBusinessHours","op":"eq","value":false,"enabledParam":"reviewAfterHours","action":"REVIEW"}
  ],
  "fallback": "APPROVE"
}
```

Rules are single-condition, ordered, first-match-wins; DENY rules precede REVIEW; `enabledParam: false` skips a rule. Stable `id` per rule gives explanation + flip attribution. The optimizer mutates only `params` (numbers, booleans, category lists), never rule order/shape; `configHash = sha256(canonical(config))`. `maxNearThresholdGap: 0` means off (optimizer may set 0.08–0.12). `mtdSpendEffective`/`deptMtdSpendEffective` are derived at eval as `*SpendBase + amountBase`; stored spend aggregates stay prior-only. Merchant/currency allow/block lists use the same `{feature, op, param}` shape (`merchantId`, `currency`); the subset above is what the optimizer searches.

## 2. Synthetic dataset

Fixed window `2025-01-01T00:00:00Z`–`2025-12-31T23:59:59Z`. 120 employees (Eng 40, Sales 30, Marketing 20, Ops 15, Finance 10, Exec 5), 200 merchants, 10 categories/MCCs (SAAS 5734, CLOUD 7372, AIR 4511, LODGING 7011, MEALS 5812, RIDESHARE 4121, ENTERTAINMENT 7999, GAMBLING 7995, OFFICE 5943, TRAINING 8299), 5 seniorities (IC, Senior, Manager, Director, Exec), 5 countries (US/GB/DE/BR/SG). USD base; fixed FX (EUR 1.08, GBP 1.27, BRL 0.20, SGD 0.74). Amounts generated as integer cents.

- `seed=20250101`, `mulberry32`, sub-seed `hash(seed|scope|id)`; no Faker, `Math.random`, or wall clock. Names from fixed arrays.
- Allocate exactly 30,000 transactions to employees by largest-remainder weights (dept × seniority × activity × tenure); distribute by day weights (weekday 1.0, weekend 0.2).
- Per employee: merchant mix by department, lognormal amount by category × seniority, then inject patterns below. A unique per-employee second offset guarantees no timestamp ties.
- `DatasetVersion` (BUILDING) → reference data → transactions+labels (`unnest()` bulk insert) → feature SQL → checksum → READY. Failed/incomplete builds delete and retry; READY versions are immutable.
- Labels are generated in the same pass but written to `transaction_labels`; the simulation repository selects explicit feature columns and never joins labels.

| Pattern | Share | Data signature | Truth |
|---|---|---|---|
| Recurring SaaS | 10% | 1–3 subscriptions/employee, same merchant monthly, stable amount | APPROVE |
| Travel | 6% | 2–3 trips/year, air $400–$6,500 (5% premium), lodging/meals/rideshare cluster in a foreign city over 3–6 days | APPROVE |
| Meals/office/cloud | 35% | weekdays, business hours, $10–$150 | APPROVE |
| Entertainment | 8% | evenings/weekends, $80–$600 | REVIEW if >$300 or weekend |
| High outlier | 3% | amountZEmployee >2.5 or amountZCategory >3 | REVIEW |
| Gambling | 2% | MCC 7995, $20–$900, risk-prone employees | DENY |
| Threshold gaming | 4% | 92–99% of $250/$500/$1k/$2.5k, or 3 splits within 48h | REVIEW |
| Velocity burst | 2.5% | 4–8 txns in 2h at high-risk merchants | DENY if 24h total >$2k, else REVIEW |
| Duplicate | 0.5% | same merchant+amount within 15 min | DENY |
| Foreign / after-hours | 10% overlap | card-present country ≠ home; outside Mon–Fri 08–19 org TZ | REVIEW if foreign >$1k or entertainment after hours |
| Over limit | 1.5% | employee MTD >$8k or department MTD >$120k | DENY |

Shares are overlapping; the generator normalizes by employee weights. Latent score `3*(gambling+duplicate+velocity_high+over_limit) + 1.5*(near_threshold+foreign_high+after_hours_high+z_high) + U(0,0.4)`; label = DENY if any hard flag, REVIEW if any moderate flag, else APPROVE. A 0.5% deterministic flip creates irreducible error. Risk types: `GAMBLING, DUPLICATE, VELOCITY, OVER_LIMIT, THRESHOLD_GAMING, FOREIGN, AFTER_HOURS, HIGH_Z, NONE`.

- Baseline v1: `txnReviewUsd=250`, `txnDenyUsd=5000`, `mtdReviewUsd=5000`, `mtdDenyUsd=10000`, `deptMtdReviewUsd=200000`, `zReview=4`, `velocity24h=10`, `maxNearThresholdGap=0`, all category/foreign/after-hours/duplicate rules off. A plausible naive v1: one global amount limit + monthly cap.
- Design targets (golden test asserts ±1pp): truth 4–5% DENY / 11–13% REVIEW; baseline review 18–22%, bad approvals 3–5% of approvals, missed reviews 5–7%, false rejects 0.1–0.3%.
- Rates: `reviewRate=REVIEW/total`; `badApprovalRate=#(APPROVE∧DENY-label)/#APPROVE`; `missedReviewRate=#(APPROVE∧REVIEW-label)/#total`; `falseRejectRate=#(DENY∧APPROVE-label)/#total`. Objective: minimize `reviewRate` s.t. `badApprovalRate ≤ 1.05×baseline` and `missedReviewRate ≤ 1.10×baseline`; tie-break lower `badApprovalRate`.
- Optimizer can reach ~13–14% review by blocking GAMBLING, enabling velocity/duplicate/near-threshold/after-hours, and raising `txnReviewUsd` to ~450; bad approvals fall because targeted rules replace the blunt threshold.
- Ambiguity is intentional: travel >$5k is labeled APPROVE (baseline false-denies it); some after-hours meals are APPROVE. This prevents a single-rule dataset and makes constraints bite.

## 3. Features

Computed once per dataset in SQL, after all transactions load. Spend/count/z features use rows strictly earlier than `occurred_at`; time/foreign/near-gap flags use the current row only. Replaying a prefix yields identical values.

| Typed column | Definition (causal) |
|---|---|
| `mtdSpendBase` | sum `amountBase` for employee in same calendar month |
| `rolling7dSpendBase`, `rolling30dSpendBase` | sum over `[t-7d,t)`, `[t-30d,t)` |
| `spend24h` | sum over `[t-24h,t)` |
| `count24h`, `count7d` | counts over the same windows |
| `merchantCount30d` | count same employee+merchant in `[t-30d,t)` |
| `daysSinceMerchant` | `(t - max prior occurredAt same merchant)/86400`, null if first |
| `categoryMtdSpendBase` | sum same employee+category in same month |
| `deptMtdSpendBase` | sum same department in same month |
| `amountZEmployee` | `(amount - avg prior employee amounts)/sd`, 0 if <5 priors |
| `amountZCategory` | same per employee+category, fallback employee z |
| `nearThresholdGap` | min over `{250,500,1000,2500}` of `(floor(amount/step)*step + step - amount)/amount` |
| `isBusinessHours` | Mon–Fri 08:00–19:00 org TZ |
| `isWeekend` | Sat/Sun org TZ |
| `isForeign` | merchant country ≠ employee home country AND channel = `CARD_PRESENT` |
| `dupCount24h` | count same employee+merchant+amount in `[t-24h,t)` |
| `hourOfDay`, `dow` | analysis/UI only (not policy rules) |

- One `INSERT ... SELECT` with CTEs. Expanding stats use `ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING`; time windows use `RANGE BETWEEN INTERVAL '30 days' PRECEDING AND INTERVAL '1 second' PRECEDING`; MTD uses `PARTITION BY employee_id, date_trunc('month', occurred_at)` with a `ROWS` frame.
- Two passes: a `stats` CTE computes prior `AVG`/`STDDEV_SAMP`/counts, the outer select computes z-scores with the `<5 priors → 0` fallback. `SET LOCAL work_mem='64MB'`.
- Ordering: `ORDER BY employee_id, occurred_at`; the generator guarantees unique `(employee_id, occurred_at)`, so RANGE windows have no peer ties and no `id` tiebreaker is needed.
- SQL vs JS: all window math in SQL (one round trip, set-based); JS only for generation, policy evaluation, and metric aggregation. No per-row JS feature loop. Incremental ingest is out of scope; if added, recompute the affected employee from the new txn forward.
- `vector` JSONB stores the full named vector for debugging/export. The evaluator reads typed columns (no JSON casts in the hot loop), and simulation loads them via raw SQL as `amountBase::float8` to avoid `Decimal` per rule.
- Do **not** store policy-specific distances: every optimizer candidate changes thresholds, so `amountBase` vs `param` is an O(1) comparison. Only the policy-agnostic round-threshold gap is precomputed; derive `mtdSpendEffective`/`deptMtdSpendEffective` at eval as base + `amountBase`.
- Backfill order: transactions committed → labels → feature SQL → validate non-null required fields → DatasetVersion READY. Feature computation is ~20 expressions over 30k rows.

## 4. Queue

| Criterion | pg-boss | graphile-worker | BullMQ |
|---|---|---|---|
| Datastore | Postgres (same DB) | Postgres (same DB) | Redis (new service) |
| Extra container | none | none | `redis` |
| API model | `send`/`work`, explicit queues, batch handlers | task files + `addJob`, SQL-first | Queue/Worker/Events, Redis semantics |
| Retries / dedupe | retryLimit + backoff, singletonKey, queue policies | max_attempts, job_key, cron | attempts/backoff, jobId dedupe, repeatables |
| Progress | none native → domain row | none native | `updateProgress` native |
| Next.js fit | TS lib, own schema, Prisma adapter (v7+) | TS, tasks dir + own migrations | TS lib, Redis + ioredis settings |
| Ops / debug | SQL + optional dashboard | SQL + worker CLI | Redis + bull-board |
| Risk here | low; one datastore | low-medium; task layout friction | medium; extra stateful service |
| Verdict | **pick** | viable runner-up | overkill |

**Recommendation:** `pg-boss@12` (Node 22.12+, Postgres 13+), schema `pgboss`, `useListenNotify: true` and `notify: true` queues to avoid the 2s polling lag (fallback `pollingIntervalSeconds: 1`). One worker process, `src/worker.ts`; web enqueues from Node-runtime route handlers (`export const runtime = 'nodejs'`).

| Queue (policy `exclusive` + `singletonKey=<runId>`) | Payload | Retries / expire | Idempotency |
|---|---|---|---|
| `data.build` (ingest + feature backfill) | `{datasetVersionId, seed, phase, force}` | 1 / 300s | delete failed/incomplete version rows, rebuild, checksum, status guard |
| `simulation.run` | `{simulationId}` | 2 / 120s | delete decisions for sim, insert all, set status in one tx |
| `optimization.run` | `{runId}` | 1 / 600s | deterministic seed ⇒ retry recomputes same candidates; upsert `(runId, iteration)` |

- The domain row is the source of truth: `QUEUED → RUNNING → SUCCEEDED/FAILED`, `progress Json {phase, evals, bestScore, elapsedMs}` updated every 10 evaluations. UI polls `GET /api/.../:id` every 1s; never read pg-boss tables from app code.
- Enqueue only after creating the row; if `send` throws, mark FAILED. Handlers re-read the row, ignore jobs for terminal/other-input rows, and use `job.retryCount` only for logging.
- Handler shape (v12 passes an array): `await boss.work(q, { batchSize: 1 }, async ([job]) => { ... })`; `boss.createQueue(q, { policy: 'exclusive' })` at worker boot.
- Batching: bulk-write decisions with `COPY` or `INSERT ... SELECT FROM unnest($1::..., $2::...)`; avoid `createMany` above ~2k rows (Postgres 65,535 bind-param limit). Chunk at 2,000 if using Prisma ORM.

Docker Compose (one image, two commands):

```yaml
x-env: &env { DATABASE_URL: "postgres://app:app@db:5432/app" }
services:
  db:     { image: postgres:16-alpine, environment: { POSTGRES_USER: app, POSTGRES_PASSWORD: app, POSTGRES_DB: app }, healthcheck: { test: ["CMD-SHELL","pg_isready -U app"], interval: 2s, retries: 30 }, volumes: ["pgdata:/var/lib/postgresql/data"] }
  app:    { build: ., command: "sh -c 'npx prisma migrate deploy && npm run seed && npm start'", ports: ["3000:3000"], environment: *env, depends_on: { db: { condition: service_healthy } } }
  worker: { build: ., command: "npm run worker", environment: *env, depends_on: { db: { condition: service_healthy } }, restart: unless-stopped }
volumes: { pgdata: {} }
```

- One Dockerfile, full `node_modules` including dev deps (no standalone optimization); `app` = `next start`, `worker` = `tsx src/worker.ts`. Do not run the worker inside a Next API route in production; a separate process survives restarts and HMR.
- Worker owns `boss.start()`, `createQueue`, `work`, SIGTERM → `boss.stop()`; web calls `start()` + an idempotent `ensureQueues()` (same `createQueue` calls) before its first send, or uses `migrate: false` after the worker's first boot. Schema installs are advisory-locked, so both processes can start concurrently. Skip `fromPrisma` unless already on Prisma 7; enqueue after commit and make handlers idempotent.
- One `PrismaClient` per process; `globalThis` singleton in Next dev to survive HMR. Keep total connections ≤40 (app + worker + pg-boss pools; Postgres default max is 100).
- Seed at boot via `prisma migrate deploy && npm run seed` (idempotent: skip if a READY dataset exists) so `docker compose up` never depends on worker ordering. The `data.build` job is for admin-triggered regeneration.
- Is the queue over-engineering? At 30k, simulation is <2s, so **not for throughput**. It buys an async API, progress UX, retries, and survival across Next restarts. The optimizer (10–40s) is the real justification.
- Minimal cut: keep only `optimization.run` + `data.build`; run simulation inline and persist decisions. If queue work exceeds ~4h, fall back to `setImmediate` + a status column (no retries) and spend the time on simulator/optimizer UI. Do not add Redis, cron, dead-letter queues, per-rule fan-out, or a job dashboard.

## 5. Dataset versioning & performance

- `DatasetVersion.version = syn-2025-v1`, plus `seed`, `generatedAt`, `params` (counts, FX, window), `txCount`, `checksum = sha256(version|seed|sorted txn csv)`. Immutable once READY.
- `Simulation` and `OptimizationRun` FK `datasetVersionId`; `TransactionFeature.featureVersion` is stored. Comparing two policies is only valid on the same dataset version (API guard).
- Policies are immutable `(familyId, version)` rows; simulations store `policyId` + `configHash`, so history cannot drift. Seed tests: regenerate → same checksum; append future txns → existing features unchanged; baseline metrics stay inside the target bands.
- Rebuild policy: a failed/incomplete version is deleted and rebuilt (retry-safe); READY versions are immutable — new seed/params creates a new version + txn id prefix, and rebuild is refused while simulations/runs reference it.

| Operation | Scale | Estimate | Notes |
|---|---|---|---|
| Generate dataset | 30k txns, 320 entities | 2–4s | pure JS, integer cents |
| Bulk insert txns + labels | 60k rows | 0.5–1.5s | `unnest()` / COPY; chunked `createMany` ~2k |
| Feature backfill | 30k rows × ~20 expressions | 0.5–2s | one SQL statement, work_mem 64MB |
| Simulate | 30k × 12 rules + 30k decisions | 0.5–2s | evaluation ~20–50ms; decision write dominates |
| Hill climb | 250–300 candidates × 30k | 10–40s | 7.5–9M txn-evals; typed arrays, early exit |
| Read decisions | 30k per simulation | <150ms | PK `(simulationId, transactionId)` + `(simulationId, action)` |

Estimates assume a 4-vCPU laptop/container, Postgres 16 local, Node 22, and loading feature rows via raw SQL into flat arrays. Measure with `EXPLAIN ANALYZE` and `console.time`; pg-boss adds <100ms dispatch when `notify` is on.
