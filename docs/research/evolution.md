> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The async v1 table is historical; the zero-storage variant is the shipped model.

# v1 / v2 Plan


## Verdict

Yes. Ship v1 as a modular monolith with extraction seams; treat v2 as a staged extraction, not a rewrite. v1 must remain demoable at all times.

## v1

| Aspect | v1 |
| --- | --- |
| Deploy | One Next app + one worker + one Postgres |
| Queue | pg-boss in the primary, async run API (202 + poll) |
| Data | Flat `policy_feature_rows` read model/table; `RunDecision` table |
| Contracts | Zod job/result/feature schemas; dataset fingerprint; policy config hash |
| Seams | `PolicyEvaluator`, `RunService`, `JobQueue`, `SnapshotReader`, `RunResultStore` |
| UI | Full simulator + optimizer |
| Non-goals | Auth, Kafka, Redis, per-service DBs, outbox, automatic retries, CDC |

- v1 is not a pure monolith: web and worker are separate processes, and the run contract is already async.
- Seams are module interfaces, not network calls. Do not build the distributed plumbing yet.
- `RunService` owns create/enqueue/status; routes stay thin.
- `SnapshotReader` hides Prisma/joins; v2 can swap an artifact reader.
- `RunResultStore` hides decision persistence; v2 can swap an artifact/result API.
- `JobQueue` hides pg-boss; v2 can swap a queue DB/broker.

## v2 (only after v1 golden path)

| Stage | Change | Story |
| --- | --- | --- |
| v2a | `worker-sim`/`worker-opt` commands from the same image; optional queue DB (fire-and-forget) | Three services + queue |
| v2b | Decisions as artifacts + one result API; features as immutable artifacts/analytics DB | No cross-service DB; 4 instances |
| v2c | Per-service DBs (optional) | Strict ownership |

- v2a is cheap; v2b is medium; v2c is expensive. Stop at the stage that fits the remaining time.
- Keep the v1 tag/branch. Put v2 behind a Compose profile. Never merge a broken v2 into the demo.
- The strict topology is the target; v1 is the first increment of the same contracts.

## Cheap v2: sync RPC + snapshot

If service separation is the goal and async UX is not:

| Interaction | Implementation |
| --- | --- |
| I. Data | Core exports an immutable `policy_feature_rows` snapshot (JSONL/Parquet) per dataset version; sim/opt pull/load it. No per-transaction events. |
| II. Run | Core calls `POST /simulate` or `/optimize` synchronously with dataset version + pinned policy config; waits; persists the result. No queue, outbox, or callback. |

- Stores: core DB + sim/opt snapshots/results; no shared DB.
- No queue service, no outbox (banned), no result API. Three services, three stores (or artifacts).
- Costs: long HTTP timeouts; the web request is held; no progress, cancel, or backpressure; a failed call is a failed run; the user re-runs.
- Stale snapshots are acceptable for sim/opt; use idempotent transaction ids if you later add per-transaction events, plus a periodic full-snapshot reconcile.
- This is a legitimate v2. It is not a strict upgrade over v1's async UX; it trades progress/resilience for simplicity.
- If progress is later required, stream SSE/chunked; if queueing/backpressure is required, add a queue then — still no outbox or automatic retries.

## Zero-storage variant (sync-only)

If the run is synchronous, no result table or artifact is needed:

| Endpoint | Response |
| --- | --- |
| `POST /simulate` | Metrics + compact decision rows + flips |
| `GET /evaluate` | One transaction’s full explanation; stateless re-evaluation |
| `POST /optimize` | Candidate config + train/val metrics + diffs + flips sample |
| `POST /accept` | Client posts the candidate config; core creates a draft |

- UI pages/filters/sorts the returned decisions client-side; no server-side decision table.
- No `Run`, result tables, or artifacts. No history, refresh, progress, or cancel. One-shot sync; failures surface and the user re-runs.
- At 30k: a compact response is ~5–10 MB; acceptable locally. The optimizer result is small.
- At 3M: the simulator response is hundreds of MB and the request is minutes; you cannot page without storage or re-running the simulation per page. The optimizer’s computation is also too long for a reliable sync request.
- This is the simplest demo architecture. It is not the scale architecture; adding a decision artifact (or async + result store) is the scale step.

## Gate to start v2

- v1 `verify` green, golden path passing, optimizer feasible, simulator/optimizer UI complete, demo rehearsed.
- If any is false, do not start v2. A working v1 beats a half-extracted v2.

## Interview framing

> “We shipped v1 as a modular monolith with explicit extraction seams: pure domain, async run contract, queue port, snapshot port, result-store port. v2 is a deployment extraction, not a rewrite. We didn’t start with microservices because the optimizer was the product, not the plumbing.”
