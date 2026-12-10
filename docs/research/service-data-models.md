> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The field lists are historical; the ownership matrix is retained.

# Service Data Models


## Shared contract: `PolicyFeatureRow`

Simulator and optimizer consume the same flat, immutable row per transaction. It is the policy DSL’s input contract.

| Group | Fields |
| --- | --- |
| Identity | `datasetVersion`, `transactionId`, `occurredAt` |
| Money | `amountCents`, `currency` |
| Time | `hourOfDay`, `dayOfWeek`, `isWeekend`, `localTimeMinutes` |
| Merchant | `merchantId`, `merchantName`, `merchantCategory`, `merchantCountry`, `approvedVendor` |
| Employee | `employeeId`, `employeeName`, `departmentId`, `seniority`, `employeeCountry` |
| Spend | `employeeDailySpendCents`, `employeeMonthlySpendCents`, `departmentMonthlySpendCents`, `employeeCategoryMonthlySpendCents` |
| Velocity | `employeeTxnCount24h`, `employeeTxnCount7d`, `employeeMerchantTxnCount30d` |
| Duplicates | `duplicateCount24h`, `duplicateCount48h`, `duplicateCount72h`, `sameMerchantAmountCount48h` |
| Behavior | `amountZscore`, `isNewMerchant`, `countryMismatch` |
| Evaluation | `expectedAction`, `riskType`, `riskScore`, `isStory` |

- PK `(datasetVersion, transactionId)`; partitioned by `occurredAt` month; index `(datasetVersion, occurredAt)`, `(datasetVersion, departmentId)`, `(datasetVersion, merchantCategory)`, `(datasetVersion, amountCents)`.
- Immutable per dataset version; no FKs to core; labels are for scoring only and never enter `PolicyContext`.
- If the policy DSL can reference a value, it must exist here. New condition = new schema version.

## Core DB (normalized, source of truth)

| Table | Purpose |
| --- | --- |
| `Department`, `Employee`, `Merchant` | Master data for ingest and feature computation |
| `Transaction` | Full ledger: ids, amount, currency, occurredAt, labels, story flag |
| `TransactionFeature` | Aggregate JSONB used to build the flat row |
| `Policy`, `PolicyVersion` | Immutable policy configs, hashes, status |
| `Run` | User-facing run: mode, status, progress, request, pinned versions, summary, error |
| `Outbox` | **Banned**; best-effort publish instead |
| `RunDecision` | v1 only; strict v2 moves decisions to sim |

Indexes: ingest and CRUD paths (`employeeId+occurredAt`, `merchantId+occurredAt`, `occurredAt`, run status). FKs, transactions, read-your-writes.

## Simulator DB

| Table/Artifact | Fields |
| --- | --- |
| `policy_feature_rows` | Shared row contract above |
| `decisions` artifact | One JSONL/Parquet row per run decision: `transactionId`, `occurredAt`, `amountCents`, `decision`, `baselineDecision`, `changed`, `primaryHitId`, `reason`, `notable` |
| `simulation_run` | Optional internal execution state/idempotency; core owns the user-facing `Run` |

- No `Policy`/`PolicyVersion`, `Employee`, `Merchant`, or `Department` tables. The policy config is pinned in the request; merchant/employee attributes are in the flat row.
- Decisions are an immutable artifact, not a table. The core/UI pages/filters it through the artifact reader or simulator API.
- If the run is a sync RPC, the simulator may keep only `policy_feature_rows` + the result artifact.

## Optimizer DB

| Table/Artifact | Fields |
| --- | --- |
| `policy_feature_rows` | Shared row contract above |
| Result artifact | `runId`, `datasetVersion`, `baselineConfigHash`, `candidateConfig`, train/val/all metrics, score/feasibility/diffs/flips/history/warnings, algorithm version, seed |
| Candidate history | Inside the result artifact; no separate table |

- No policy tables, master data, or decision table. Baseline/candidate configs are pinned in the request/result.
- Flips are a sample in the result; full flips are re-evaluated by the simulator on demand.
- The optimizer result is small enough for `Run.result` JSON in v1 or an artifact in strict v2; no result table.

## Results are artifacts, not DB tables

| Result | Storage |
| --- | --- |
| Simulation decisions | `artifacts/<runId>/decisions.jsonl` (Parquet later); `Run` stores the ref + summary |
| Simulation summary | `Run.result` JSON (small) |
| Optimizer result | `Run.result` JSON (small) or result artifact; no table |
| Baseline seed run | Same artifact path; dashboard reads the summary |

Why:

- The current 30k `RunDecision` inserts dominate the run (~11 s). An artifact write removes the bottleneck and the DB bloat.
- Results are immutable and tied to a `Run`/dataset fingerprint; an artifact is a natural fit.
- The decisions table/API becomes an artifact reader: page, filter, and sort while streaming; detail still re-evaluates one transaction. At scale, Parquet/DuckDB.
- Keep the `Run` row: it is control state (status, progress, pinned versions, summary, artifact ref), not a result table. Without it, async polling/cancel/history disappear.

If you want **zero durable results**, the run must be synchronous and one-shot: no history, no decision table, no flips after refresh, no accept-later. That is a different product; I would not choose it.

Migration:

1. Drop `RunDecision`, `simulation_result`, `simulation_decision`, `optimization_result`, `optimization_candidate`.
2. Worker writes the decisions artifact, then marks the run succeeded.
3. `Run` stores `result` summary + artifact refs.
4. `GET /decisions` / `/flips` read the artifact; detail re-evaluates.
5. Seed writes a baseline artifact; tests compare counts/metrics to the old table.

## What each side does not need

| Core has | Sim/opt need it? | Why |
| --- | --- | --- |
| `PolicyVersion` table | No | Config + hash pinned in the request |
| `Employee`/`Merchant`/`Department` | No | Denormalized into the flat row |
| `Run` status/progress | No | Core owns the user-facing run |
| `Outbox` | No | Banned; best-effort publish |
| Raw transaction history | No | Aggregates precomputed; one row per transaction |
| `TransactionFeature` JSONB | No | Typed columns avoid JSON parsing in the hot loop |

## Index/retention differences

| Concern | Core | Sim/opt |
| --- | --- | --- |
| Optimized for | Writes, CRUD, consistency | Scans, sampling, deterministic replay |
| Schema | Normalized, FKs | Flat, denormalized, immutable |
| Partition | By time for ledger queries | By month; drop old partitions |
| Retention | Full ledger / policy history | Last X months of feature rows + result retention |
| Freshness | Strict | Stale by design; pinned dataset version |

## Sync

- Cheap v2: core exports a `policy_feature_rows` snapshot per dataset version (JSONL/Parquet); sim and opt load their own copies. No per-transaction events.
- Strict v2: same snapshot, delivered to each service; optional event stream later with idempotent transaction ids and full-snapshot reconciliation.
- A request for a missing/expired `datasetVersion` returns a stable error; the result pins the version/fingerprint.
