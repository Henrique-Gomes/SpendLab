> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The worker-split sections are historical; the feature-only input and read-model analysis is retained.

# Service Boundaries

## Recommendation

**Modular monolith + separate worker deployments.** Not network microservices for this build.

The system already has a real service boundary: the web never calls the simulator or optimizer synchronously. It writes a `Run` and enqueues a job; workers consume independent queues. Splitting the workers by queue gives independent scaling without service-to-service calls.

## Deployables

| Unit | Role | Scaling |
| --- | --- | --- |
| `web` | API + UI, stateless | Horizontal replicas behind a load balancer |
| `worker-sim` | Consumes `simulation.run` | CPU/memory per pod; horizontal replicas |
| `worker-opt` | Consumes `optimizer.run` | More CPU/RAM per pod; horizontal replicas |
| `db` | Postgres + `pgboss` | Vertical / managed instance; read replicas later |

Today one `worker` consumes simulation; T11 adds the optimizer handler. The target is two commands from the same image:

```
worker-sim: npx tsx src/worker/simulation.ts
worker-opt: npx tsx src/worker/optimizer.ts
```

Scale independently: `docker compose up --scale worker-sim=2` / `--scale worker-opt=2`; in production, two Deployments with different resource requests/limits.

## Why this is already service-oriented

- Separate processes, crash domains, deployment lifecycles, and resource limits.
- Independent queues; a slow optimizer cannot starve simulations.
- Async API (`202` + poll) decouples web latency from compute time.
- The optimizer contract is transport-agnostic: today the handler runs in-process; later it can call a remote service behind the same queue without changing the API or UI.

## Feature-only optimizer input

Yes, possible — with the right definition. The optimizer does **not** need the normalized transactional snapshot; it needs one flat row per transaction containing every value the policy DSL can reference, plus a label for scoring.

```ts
type PolicyFeatureRow = {
  transactionId: string;
  amountCents: number; currency: "USD"; occurredAt: string;
  hourOfDay: number; dayOfWeek: Weekday; isWeekend: boolean;
  merchant: { id; category; country; approvedVendor };
  employee: { departmentId; seniority; country };
  features: FeatureValues;              // MTD, rolling, counts, duplicates, z-score
  label: { expectedAction; riskType; riskScore }; // scoring only, never PolicyContext
};
```

| Requirement | Why |
| --- | --- |
| transaction id | flips and detail lookup |
| amount, currency | limits and amount rules |
| time fields | after-hours/weekend rules |
| merchant id/category/country/approvedVendor | merchant, category, country, exceptions |
| employee department/seniority/country | scopes |
| precomputed aggregates | monthly caps, velocity, duplicates, outliers, near-cap |
| label | objective metrics; excluded from policy inputs |

The policy schema is the feature contract: **any field a condition can reference must exist in the row.** Flattening removes joins and the normalized snapshot, and the rows are much smaller.

What does **not** work: aggregate-only features (no per-transaction decisions or flips), missing raw fields, no transaction ids, or no labels (the optimizer cannot score bad approvals).

This enables a real service boundary: keep the rows in a flat live table; the optimizer reads it once per job with an `asOf`/`featureVersion` cutoff — not per candidate — and needs no transactional DB access. No snapshot files. It still needs a way to return decisions/flips (summary + sample, or a write-back API), and the feature schema must be versioned with the policy schema.

## Optimizer read model: now vs later

| Option | Now? | Why |
| --- | --- | --- |
| Flat `policy_feature_rows` table/view in Postgres | **Yes** | Derived, no new infra; removes joins; stable contract; indexes/sampling; rebuildable |
| Separate optimizer DB (flat read model, stale OK) | **Bounded split** | Enables the independent service; costs a sync job + result callback; use a Compose profile |
| Separate columnar store | Later | Only if sample + masks still miss the budget |

Rules:

- Source of truth stays the normalized transaction/feature/policy tables.
- The read model is derived and rebuildable; version it with the dataset fingerprint.
- Include labels for scoring; `PolicyContext` must exclude them.
- One row per transaction: all policy inputs + aggregates + label + id.
- Same live Postgres table now; no dataset artifact/export.
- “Stale” means lagged relative to ingestion, not torn or inconsistent: pin one `asOf` + `featureVersion` and fingerprint and use it for baseline, candidate, labels, and metrics. Record the cutoff/age. Never apply this tolerance to user-facing reads (run status, decisions, policy edits) — those need read-your-writes.

## Separate optimizer DB: the defensible split

If an independent optimizer service is an explicit goal:

| Piece | Responsibility |
| --- | --- |
| Primary DB | Web, policy CRUD, simulator, run status/result, write model |
| `optimizer-db` | Only flat `policy_feature_rows` per dataset version; immutable; stale allowed; rebuilt by a sync job |
| `worker-opt` | Same image, consumes `optimizer.run`, reads only `optimizer-db` |
| Result callback | `worker-opt` POSTs a small idempotent result to `/internal/runs/:id/result` with a service token |
| Compose profile | `--profile split`; default demo stays single-DB |

- The optimizer never writes the primary DB. The web owns `Run` status/result.
- Full decisions are re-evaluated by the simulator from the candidate config, or stored as an artifact; never copy 30k decisions back over HTTP.
- Costs: sync/materialization job, second DB and credentials, callback auth, second deployment. Freshness/consistency is not a cost — stale is acceptable.
- Do not split web, policy CRUD, or the simulator; they share the transactional model and the evaluator.

## OLTP vs analytics split

Real-time payments and simulation/optimization have different load profiles. The split should be by data plane, not by table.

| Plane | Holds | Writes | Reads | Freshness |
| --- | --- | --- | --- | --- |
| Primary OLTP | transactions, employees, merchants, policies, run status/summary | ingest, policy CRUD, run create | web/API | Strict / read-your-writes |
| Analytics DB | flat `policy_feature_rows`, last X months, monthly partitions | CDC/sync job | `worker-sim`, `worker-opt` | Stale by design |
| Results | `RunDecision` rows; no dataset artifacts | sim/opt workers | web/API | Derived |

- The primary never runs heavy scans or writes 30k decision rows per simulation.
- The analytics DB is derived and rebuildable; it is never the source of truth.
- Keep a live/CDC read model; retain X months by dropping partitions; record the cutoff and age.
- Put pinned policy configs in the job payload or a policy config copy so workers need no live primary reads.
- Keep run status/progress in the primary (read-your-writes); keep decisions/results in analytics/results.
- Physical read replica vs separate analytics DB: a replica is a full OLTP copy with joins and primary-controlled retention; a separate flat analytics DB is better for scan isolation, retention, and the feature schema. Use a live replica/CDC now; no snapshot files.
- Scope: implement the flat read model first, then add `analytics-db` as a Compose profile. Do not build a CDC/Kafka pipeline for the demo.

## Simulator + optimizer default

The simulator and optimizer share one flat feature store and one evaluator. Default: one “policy lab” service/module with `/simulate` and `/optimize`; the optimizer is a search loop over the simulator. Separate deployments are for scaling only; there is no reason for separate input databases.

No dataset snapshots/files: the chosen path is the live `policy_feature_rows` table + `asOf`/`featureVersion` cutoff. The analytics/read-replica/artifact sections below are alternatives, not the default.

## Strict topology (target): 4 instances

If no service reads another service’s database:

| Service | Owns | Talks to |
| --- | --- | --- |
| Core | Core DB (transactions, policies, run status/summary), UI/API, best-effort publisher | Queue (fire-and-forget), sim/opt result APIs |
| Queue | Best-effort feature replication (DB/broker); no outbox | Core and workers |
| Simulator | Sim DB (live feature table + decisions) | Queue, core result API |
| Optimizer | Optimizer DB (live feature table + candidates) | Queue, core result API |

- Core publishes feature rows through a bounded fire-and-forget publisher; loss is accepted; **no outbox/relay**; workers consume best-effort.
- Workers receive the pinned policy config + `asOf`/`featureVersion` in the job payload.
- Workers post small, idempotent results to the core result API; core owns run state.
- Sim/opt read a live feature table or their own copy; no dataset artifacts, no shared write DB if strict.
- DBs: core, queue, sim, optimizer; object storage optional. Four deployables.
- Cost: best-effort publisher, result APIs, feature distribution, 3+ DBs, four deployments. This is the target, not the current scaffold.

The pragmatic demo (previous section) keeps pg-boss in the primary and lets workers share it for jobs/status. That is a 3-day compromise, not strict ownership.

## Database topology

| DB | Role | Source of truth | Contents | Freshness |
| --- | --- | --- | --- | --- |
| **Primary Postgres** | OLTP + control plane | **Yes** | transactions, employees, merchants, policies, `Run` status/summary, `pgboss` schema | Strict / read-your-writes |
| **Analytics Postgres** | Derived read model | No | `policy_feature_rows` (last X months), simulation decisions/results | Stale by design |
| Optimizer Postgres (optional) | Extracted optimizer live table | No | `policy_feature_rows` | Stale |
| Object storage (optional) | Result artifacts only | No | No dataset snapshots | N/A |
| Redis (optional) | Cache only | No | read cache | N/A |

- **pg-boss lives in the primary**, schema `pgboss`. Not a separate instance: `Run` + job are atomic, queue volume is tiny, and the worker needs the primary anyway for status/progress.
- Today the scaffold has one Postgres (app + `pgboss`). The target adds the analytics instance; it is a Compose profile, not a rewrite.
- Results: `Run` status/summary in primary; `RunDecision` rows in analytics (`sim` schema); optimizer result summary in primary.
- The optimizer reads analytics by default; a separate optimizer DB exists only when the optimizer is extracted and needs its own failure/scale domain.
- Env: `DATABASE_URL` (primary), `ANALYTICS_DATABASE_URL` (read/result model), optional `OPTIMIZER_DATABASE_URL`.
- A separate database on the same instance is not a separate load/failure domain. For real isolation, use a separate container/instance.
- If pg-boss ever moves out of the primary: do not add an outbox/relay; keep it in the primary or accept loss with a best-effort publisher. **Outbox is banned in this project.**

## Queue semantics: commands vs events

Core → simulator/optimizer is a **command**, not an event. The service count doesn’t change the semantics.

| Flow | Semantics | Right tool |
| --- | --- | --- |
| Core → simulator/optimizer | “Run this pinned dataset/policy” | Job queue: pg-boss |
| Payments → features/fraud/ledger | “TransactionCreated happened,” many consumers, replay | Kafka |
| Cross-language/team job routing | Command | RabbitMQ, if ever needed |

- pg-boss lives in the primary Postgres: `Run` + job can be created in one transaction; workers read features from analytics. No outbox/relay.
- No automatic retries: `retryLimit: 0`; no DLQ/backoff. A failed run is marked failed; the operator re-runs. Idempotency handles duplicate requests.
- Kafka is a log, not a task queue: no per-job retry/expiry/cancel; you build those. It is justified by high-volume event streams, replay, and multiple independent consumers — not by simulation triggers.
- RabbitMQ is a real job broker, but adds a second stateful service; with outbox banned, delivery is best-effort. It only wins for cross-language routing or a separate team.
- Do not publish 30k transactions as messages for a simulation. The simulator reads the live table with a cutoff, not a per-transaction stream.
- Revisit Kafka when the payment core needs a `TransactionCreated` event plane; keep pg-boss for jobs. They can coexist.

## Why not network microservices now

| Cost | Consequence |
| --- | --- |
| Snapshot transfer | 30k rows ≈ 50 MB per call; at 3M ≈ 5 GB; optimizing over HTTP copies the dataset |
| Shared DB | Services sharing Postgres are a distributed monolith; separate DBs need duplication and consistency |
| Domain duplication | Simulator and optimizer share the evaluator; separate services need a versioned shared package |
| Ops | Discovery, failure handling, tracing, auth, versioning, deployment topology |
| Time | 3-day build; no scaling need that the queue/worker split does not solve |

The optimizer is a pure function over the pinned rows. A network boundary buys nothing unless it moves to a different runtime, team, or isolation domain.

## Extract the optimizer only when

- It needs a different runtime/language or GPU.
- It has an independent team/release cadence or external consumers.
- The snapshot can be materialized server-side so transfer cost disappears.
- Regulatory/security isolation requires it.

Then put the optimizer service behind `optimizer.run`; the API, UI, contract, and result shape stay unchanged.

## 30-second reviewer explanation

> “The API is stateless and asynchronous. Simulation and optimization are separate worker deployments consuming independent queues; we can give the optimizer more CPU/RAM or replicas without touching the web. They share one Postgres and one domain library intentionally: the snapshot is large, and splitting it would mean network copies and distributed consistency for no gain. The optimizer contract is queue-based, so it can be extracted later without changing the API or UI.”

## Cheap implementation path

1. Extract `startWorker({ queue, handler })` into `src/worker/runtime.ts`.
2. Add `src/worker/simulation.ts` and, at T11, `src/worker/optimizer.ts`.
3. Compose: `worker-sim` and `worker-opt`, same image, different commands.
4. Per-worker Postgres connection budgets; tune `connection_limit`.
5. Optional: transactional enqueue using pg-boss's Prisma adapter to close the `Run`/job dual-write gap.
6. Demo: scale `worker-opt` to 2 and show independent queue processing; kill one worker and show the other keeps running.

## Do not

- Split web, policy CRUD, or the simulator into separate services.
- Send datasets over the network per call; materialize the read model instead.
- Split services that share the transactional database (a distributed monolith).
- Run simulations against the primary OLTP database.
- Add Kafka/RabbitMQ for inter-service messaging.
- Deploy a service mesh for four processes.
