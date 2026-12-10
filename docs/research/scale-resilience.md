> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The async run and worker assumptions are historical; the bottleneck and scale analysis is retained.

# Scale and Resilience

30k rows is the demo fixture, not the design limit. The rules: bounded memory per run, idempotent work, horizontal workers, and no single stateful service beyond Postgres by default.

## What actually breaks first

| Bottleneck | 30k now | 3M (100×) | Fix | Redis? |
| --- | --- | --- | --- | --- |
| Snapshot in memory | ~50 MB | ~5 GB | Page/stream replay; SQL aggregates; per-entity chunks | No — serialization makes it worse |
| Decision writes | 30k rows/run, ~10 s | 3M rows/run | `COPY`/`unnest`, partition by run, retention policy | No |
| Optimizer replays | 300 × 30k | 300 × 3M | Search on a deterministic sample; vectorized masks; prefix sums | No — in-process beats cache |
| Dashboard/policy reads | indexed Postgres | multi-instance, high QPS | Read replica, materialized views, cache-aside | **Yes** |
| Progress fan-out | 1 row poll/s | SSE across replicas | Postgres LISTEN/NOTIFY or Redis pub/sub | Optional |
| Public API limits | none | auth + rate limits | Redis counters/token buckets | Later |
| Real-time features | precomputed batch | authorization-time rolling spend | Redis hashes/sorted sets | **Yes (future)** |

## Aggregate cubes: what they can and cannot do

| Question | Cube |
| --- | --- |
| Spend/review counts by dept/category/month/amount bucket | Exact if bucket edges align |
| Threshold rule metrics per dimension | Approximate when the threshold falls inside a bucket |
| Combined policy decisions (multiple rules, severity-max, exceptions) | No — overlaps and suppression are per-row |
| Flips, decision IDs, explanations | No — the cube has no row identity |
| Candidate screening before exact replay | Yes |

- The exact cube key is every field the DSL can reference: dataset, month, department, category, merchant, employee, amount bucket, velocity, duplicate, z-score. Its cardinality approaches the per-row table; it becomes a discretized row table, not a small cube.
- A coarse cube (12 months × 8 departments × 13 categories × 20 amount buckets ≈ 25k cells) is small, but it cannot answer merchant, employee, velocity, duplicate, or near-cap rules.
- Numeric buckets quantize thresholds. Exactness requires bucket edges aligned with every policy threshold, which continuous optimization violates; you get boundary error or need finer buckets.
- Rules can overlap on the same transaction. Summing per-rule counts overcounts; severity-max and exception suppression need the row’s full hit set.
- Use cubes for dashboard KPIs and approximate candidate screening, then replay the top candidates exactly. The exact engine remains the flat feature row + columnar/vectorized evaluation + masks/prefix sums + sampling.

## Redis: where it earns a place

| Use | Verdict |
| --- | --- |
| Cache-aside for read-heavy aggregates (data summary, policy detail, dashboard KPIs) | **Take it seriously.** ~50 lines, standard, degrades to Postgres |
| Pub/sub for progress/SSE across web replicas | Optional; polling is the fallback |
| Rate limiting / public API quotas | When auth/public API exists |
| Real-time feature store (rolling spend/velocity) | The strongest future use |
| Queue / job state | No — pg-boss already owns it |
| Primary datastore for runs/decisions/policies | No — Redis is not the source of truth |
| Distributed locks (Redlock) | No — Postgres advisory locks are simpler and safer |

## Optional cache design (vibecodable)

- `src/lib/cache.ts`: `Cache` interface (`get`, `set`, `del`), in-memory default, Redis adapter only when `REDIS_URL` is set.
- `redis:7-alpine` under a Compose profile, so the default stack keeps one stateful service:
  `docker compose --profile cache up`.
- Cache only immutable-ish reads: `data/summary`, policy detail, dashboard aggregates. TTL 5–30 s; explicit `del` after seed/reset/policy write.
- Cache-aside with **graceful fallback**: Redis errors log a warning and hit Postgres; `/api/health` reports cache status but never fails because of it.
- Key scheme: `spendlab:v1:<entity>:<id>`; no user data; no run decisions/results (already immutable DB rows).
- No Redis source of truth. Losing Redis must only cost latency.

## Scale-out order

1. **Chunked replay**: page transactions by `(occurredAt,id)`, evaluate and write decisions in batches; memory stays flat.
2. **Bulk writes**: `COPY`/`unnest` for `RunDecision`; partition by run/date; retention.
3. **Worker replicas**: `docker compose up --scale worker=3`; pg-boss distributes; per-run claim/idempotent writes.
4. **Optimizer sampling**: deterministic search sample + full validation of the winner; columnar rule masks; prefix sums.
5. **Read replicas/materialized views** for dashboards; add the optional Redis cache in front.
6. **Real-time feature store**: Redis rolling counters if authorization-time controls become a product requirement.

## Resilience tests to demo

| Kill | Expected |
| --- | --- |
| Worker mid-run | Run marked `failed` on boot with `WORKER_RESTARTED`; manual re-run works |
| Redis (cache profile) | App serves from Postgres; latency rises; no failures |
| Duplicate POST | Same `clientRequestId` returns the same run; different body → 409 |
| DB down | `/api/health` 503; API returns stable errors; no crash |
| Scale worker to 3 | Jobs processed once, progress consistent |

## Prisma boundary

Prisma is fine for CRUD, policy versions, run metadata, migrations, and indexed paginated reads. It should not own the hot replay path.

| Path | Keep Prisma? | Scale fix |
| --- | --- | --- |
| Policy/version CRUD, run metadata | Yes | None |
| Snapshot load | No at 100× | Keyset chunks or raw SQL/stream; `select` only needed columns; avoid parsing 3M JSONB feature blobs |
| Decision writes | No | `COPY`/`unnest` via `pg`; keep Prisma for the `Run` row |
| Decision pagination | Yes, with keyset | Cursor on `(runId, occurredAt, id)`; `skip/take` degrades on deep pages |
| Metrics/results | No | Compute in worker memory from the replay |
| Optimizer | No | One snapshot, pure evaluator; never a DB call per candidate |
| Connection pools | Tune | Separate web/worker/pg-boss pools; PgBouncer only with `pgbouncer=true` caveats |

Concrete current signal: simulation evaluation is <1 s, but the run takes ~11 s because 30k `createMany` decision inserts dominate. That is an ORM write-path cost, not a reason to drop Prisma. Use raw bulk writes for decisions and keep Prisma at the edges.

## Guardrails

- Redis is optional and cache-only; the default demo remains Postgres-only.
- Every cached read has a DB fallback and an explicit invalidation point.
- No Redlock, no Redis Streams as a job queue, no cache of decisions.
- The scale work that matters is chunking, bulk writes, worker concurrency, and optimizer sampling — Redis is a complement, not the plan.
