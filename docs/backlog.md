# Backlog

Deferred work and options that are not part of the current behavior contract. Current behavior lives in `openspec/specs/`.

## Current architecture

`split-ledger-and-simopt` is the current architecture: web (Next.js UI), ledger, and simopt over
`db-ledger`, `db-queue`, `db-control`, and the ClickHouse analytics store. Its follow-up,
`adopt-clickhouse-analytics`, replaced the analytics Postgres store and removed `db-analytics` from
the runtime. The rows below are deferred relative to that target; the previous deferrals of the
service split and the analytics engine are closed by those changes.

## Follow-ups from the OpenSpec baseline

| Item | Why it is deferred | Revisit trigger |
| --- | --- | --- |
| `targetReviewReduction` is echoed but not enforced | `minReviewReduction` is the current feasibility threshold; changing the search contract needs a behavior change | A product decision that the target must drive feasibility |
| Policy activation has no approval or RBAC | Activation is a one-click sandbox action; a production workflow needs roles and an approval step | An approval or RBAC requirement |
| `TransactionDecision`/`ApprovalRequest` are schema-only | The ledger writes transactions through `POST /transactions`, but no service writes decision history or approval requests; specifying them would invent behavior | A real approval or decision-history path |
| Simulation response is ~19 MB at 30k rows | Client-side paging works for the demo | Larger datasets or a paging/latency requirement |
| Wall-clock budget can truncate optimizer search | The evaluation budget is the deterministic limit | A need for bit-identical results under wall-clock limits |
| Scale work beyond the split and the ClickHouse store | Both changes adopt synchronous services, fire-and-forget ingestion, and a columnar analytics store; the research's async-run and worker assumptions do not apply. Remaining scale items (optimizer workers, 3M rows) have no evidence yet | Promoting a scale item into a change |

## Follow-ups from outcome feedback

| Item | Why it is deferred | Revisit trigger |
| --- | --- | --- |
| Fixed risk-score policy rule and optimizer knob | The score is report-only in this build; a rule would change the fixed policy schema, the editor, the knob contract, and the documented demo numbers | A product decision that the risk-engine score should influence a decision |
| Real outcome/feedback ingestion | `POST /transactions/:id/outcomes` and the seed write observations already, but there is no chargeback, audit, HR, or risk-engine feed pushing into it, no bulk import, and no per-source delay handling beyond the 90-day window | A real chargeback feed, audit export, or manager-override source wired to the feedback endpoint |

## Options ledger

Statuses: **Deferred** (future, with a trigger), **Rejected** (with a reason), **Open** (undecided).

| Option | Status | Note |
| --- | --- | --- |
| Approval/RBAC around policy activation | Deferred | Activation exists; roles and an approval step are not part of the sandbox. |
| Internal payments API and approval ledger writes | Deferred | The ledger ingest route writes transactions; no route writes approval records. Keep the sandbox as the focus. |
| Server-side decision paging or result artifact | Deferred | Client paging is enough at 30k; revisit at 3M or when the response size hurts. |
| Async run model with progress/cancel | Rejected for v1 | It was removed deliberately; revisit only if progress/cancel becomes a requirement. |
| Outbox, relay, automatic retries, DLQ, backoff | Rejected | Run failures surface and the operator re-runs; ingestion is fire-and-forget with accepted loss, visible as lag. |
| Dataset snapshots, files, or READY/v2 promotion | Rejected | The live table plus `asOf` and `featureVersion` is the chosen model. |
| Redis cache or feature store | Deferred | Revisit with real-time authorization or read QPS pressure. |
| Kafka/RabbitMQ event plane | Deferred | The current transport is pg-boss in `db-queue`. Revisit with many consumers, replay, or cross-language routing. |
| Aggregate cube or dashboard read cache | Deferred | ClickHouse serves the exact policy decisions; a cube is screening-only. Revisit with dashboard QPS or latency pressure. |
| Optimizer `worker-opt` replicas | Deferred | The web + ledger + simopt split is delivered by `split-ledger-and-simopt`; splitting the synchronous search into its own worker needs a scaling or isolation requirement (and a run model). |
| Rule masks, prefix sums, and sampling on ClickHouse | Deferred | ClickHouse is the analytics store (`adopt-clickhouse-analytics` phases 1–3); these search optimizations wait for a scale need. |
| Successive halving, Pareto, Bayesian/TPE, LLM proposals | Deferred | The contract supports alternatives; no current need. |
| Generic condition/rule builder | Rejected | The fixed form keeps the policy typed, diffable, and explainable. |
| Multi-currency and FX | Rejected | Single-currency demo; integer cents. |
| Card networks, virtual cards, PO/ERP matching | Rejected | Internal-payments scope only; sandbox is the product focus. |
| Multi-tenancy, auth, approval inbox, mobile, i18n | Rejected | Out of scope for the demo. |
| 3M-scale work | Deferred | Needs its own evidence and change; the current ceiling is 30k. |
| Fixed risk-score policy rule and optimizer knob | Deferred | Score is report-only; revisit when a decision should read it. |
| Real outcome/feedback ingestion (chargeback, audit, manager override) | Deferred | The feedback endpoint and the seed exist; an external feed, importer, or bulk backfill does not. Revisit with a real source. |

## Revisit triggers

| Trigger | Revisit |
| --- | --- |
| 3M-row decisions or a response-size problem | Server-side paging, a decision artifact, or a columnar engine. |
| Progress or cancel becomes required | Async run model with a result store. |
| Real-time authorization or high read QPS | Redis feature store, incremental features, rate limits. |
| Many event consumers or event replay | Kafka or another event plane; the current pg-boss queue is single-purpose. |
| Dashboard QPS or latency pressure | Aggregate cube or a read cache. |
| Optimizer misses its budget on ClickHouse | Sampling, masks, prefix sums, or successive halving on the ClickHouse read path. |
| Independent scaling or isolation of optimizer work | `worker-opt` replicas, or a separate optimizer deployable, once a run model or scaling evidence exists. |
| A real approval path | Internal-payments API, approval records, idempotency by transaction id. |
| An approval or RBAC requirement around activation | Add roles and an approval step before the active pointer changes. |
| A decision that should read the risk-engine score | A fixed policy rule plus an optimizer knob, with a policy schema change. |
| A real chargeback, audit, or manager-override source | The feedback endpoint exists (`POST /transactions/:id/outcomes`, `OutcomeObserved`, append-only source + replica); next is an importer/feed and per-source delays feeding the label view. |

## Open questions

- Should activation require an approval step or RBAC before the sandbox becomes a production workflow?
- When does the 19 MB response become a product problem rather than a demo detail?
- Should the approval tables be removed until an approval path exists?
