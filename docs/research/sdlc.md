> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The artifact-based topology is rejected; the stage gates and agent rules are retained.

# Buildability and SDLC


## Verdict

The product domain is small: one policy evaluator, one deterministic dataset, two worker types, a small API/UI. The original 4-service/4-DB topology is not small — the distributed plumbing (per-service DBs, sync, result APIs, feature distribution) is larger than the product. Outbox/relay is banned; delivery is best-effort.

It becomes agent-buildable by replacing per-service databases with **immutable artifacts + one result API**.

## Why service separation is not innocuous

| In-process | Split becomes |
| --- | --- |
| Function call | Network/queue call: timeouts, partial failure, ordering, idempotency |
| `Run` + `enqueue` in one transaction | Transactional enqueue in the same Postgres, or best-effort delivery with accepted loss; no outbox |
| Worker updates the `Run` row | Result API + service auth + “work done but not acked” state |
| One DB read for features | Feature distribution, dataset readiness, schema versions, stale checks |
| One stack trace | Four logs, traces, correlation ids, service health |
| One `verify` | E2E across services, failure injection, eventual consistency |
| One deploy | Four deployments, envs, startup order, connection pools |

- Splitting **compute** is cheap: same code, different command, queue. The web/worker split is already innocuous.
- Splitting **data ownership** is expensive: every transaction or dataset boundary needs a durable store, an artifact, or accepted loss; outbox is banned.
- Rule: split where the payload is small and the state is independent; do not split a transaction or a dataset without a durable store or accepted loss.

## Minimal strict-ish topology

| Component | Owns | Reads | Writes |
| --- | --- | --- | --- |
| Core (web/API) | Core DB: policies, run status/summary, best-effort publisher | Core DB | Core DB, feature artifacts |
| Queue | Best-effort feature replication (DB/broker) | — | Feature rows |
| `worker-sim` | Sim result artifact | Feature artifact + job payload | Decision artifact, result callback |
| `worker-opt` | Optimizer result artifact | Feature artifact + job payload | Candidate artifact, result callback |
| Artifact store | Immutable datasets/results (volume/S3) | — | Written by core/workers |

- Workers never read the core DB. The job payload carries the dataset version/artifact ref and pinned policy configs.
- Workers POST a small idempotent summary to the core result API; core owns run state.
- Decisions are artifacts, not 30k DB rows. Core serves artifact pages to the UI.
- DBs: core + queue. The artifact store is a volume/S3, not a DB. No per-service DBs.
- If strict per-service storage is required, copy the artifact into each worker’s local volume; still no shared DB.
- 4 instances: core, queue, `worker-sim`, `worker-opt`; artifact store is shared infrastructure.

## Simplifications (priority order)

1. **Artifacts instead of analytics/result DBs.** Feature rows JSONL now; decisions JSONL; Parquet/DuckDB later.
2. **One result API on core.** No per-service result endpoints, no cross-service DB reads.
3. **One policy worker.** Simulator and optimizer share the evaluator and feature store; split commands/deployments only for scale.
4. **pg-boss, not Kafka/RabbitMQ.** Command queue; no event bus.
5. **Queue in core first.** If a dedicated queue Postgres is added, use fire-and-forget; no outbox.
6. **No auth.** A static internal token for the result callback.
7. **No real-time payment ingest.** Seed/ingest adapter; the demo is historical.
8. **One Next.js app.** Nine routes; no micro-frontends.
9. **No CDC/Kafka/K8s/service mesh.** Compose profiles and workers.
10. **JSONL now, Parquet/DuckDB only at scale.** Do not build a columnar store before the optimizer works.

## SDLC stages

| Stage | Deliverable | Exit criteria |
| --- | --- | --- |
| S0 Contracts | Zod schemas: job payload, result payload, `PolicyFeatureRow`, artifact naming, dataset version | Fixture round-trip; contract tests |
| S1 Walking skeleton | Core DB + `Run` + queue + echo worker + callback + health | One run completes end-to-end |
| S2 Data | Deterministic seed + feature JSONL + labels + fingerprint | `seed:check` identical |
| S3 Simulator | Policy kernel + `worker-sim` + decision artifact + simulator UI | Baseline metrics + explanation drawer |
| S4 Optimizer | Contract + hill climb on artifact + `worker-opt` + optimizer UI + accept | Preset feasible; flips both ways |
| S5 Strict split | Queue Postgres (fire-and-forget), separate `worker-sim`/`worker-opt`, no core DB access | Scale/kill tests, smoke |
| S6 E2E | Golden path, reset, demo polish | `verify` + E2E twice |

Rules:

- One stage per prompt; do not start the next stage until the current acceptance passes.
- No automatic retries, DLQ, or backoff; failures surface and the operator re-runs.
- Freeze contracts at S0; changes require a schema version and contract test.
- Prefer the collocated profile first; the strict profile reuses the same contracts.
- Each stage produces a runnable state, a test, and a note in the change or `docs/backlog.md`.
- Do not add a dependency or a service without a stated reason.

## What is still hard

- Policy editor forms and the explanation drawer.
- Optimizer UI and the accept-as-draft flow.
- Artifact pagination (JSONL stream now; Parquet/DuckDB at scale).
- Distributed failure paths: lost feature rows, callback failure, orphaned runs (no outbox, no retries).
- E2E flakiness.
- The services are not the hard part; contracts, UI, and failure paths are.

## Agent rules for the build

1. Read the relevant `openspec/specs/` capability first; `policy-optimization` and `policy-simulation` are the contracts.
2. Keep domain pure; no Prisma/React/pg-boss in `src/lib/domain`.
3. Zod at every boundary; money integer cents; UTC.
4. No `any`, no silent catch, stable error codes.
5. Every stage runs `npm run verify` and its own acceptance command.
6. Determinism: same seed/dataset/policy/seed → same fingerprint/result.
7. No auth, Kafka, Redis, K8s, CDC, or service mesh unless explicitly requested.
8. Leave the default demo collocated; the strict split is a Compose profile.
9. Do not fake progress or results; failed runs must fail visibly.
10. Update `spec/` and `docs/` when a contract changes.
