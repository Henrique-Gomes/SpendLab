# Backlog

Deferred work and options that are not part of the current behavior contract. Current behavior lives in `openspec/specs/`.

## Follow-ups from the OpenSpec baseline

| Item | Why it is deferred | Revisit trigger |
| --- | --- | --- |
| `targetReviewReduction` is echoed but not enforced | `minReviewReduction` is the current feasibility threshold; changing the search contract needs a behavior change | A product decision that the target must drive feasibility |
| Policy activation has no approval or RBAC | Activation is a one-click sandbox action; a production workflow needs roles and an approval step | An approval or RBAC requirement |
| `Transaction`/`TransactionDecision`/`ApprovalRequest` are schema-only | No internal-payments API or inbox is implemented; specifying them would invent behavior | A real approval path or ledger write path |
| Simulation response is ~19 MB at 30k rows | Client-side paging works for the demo | Larger datasets or a paging/latency requirement |
| Wall-clock budget can truncate optimizer search | The evaluation budget is the deterministic limit | A need for bit-identical results under wall-clock limits |
| Scale and service-boundary research assumes async runs | It predates the stateless pivot | Promoting any scale item into a change |

## Follow-ups from outcome feedback

| Item | Why it is deferred | Revisit trigger |
| --- | --- | --- |
| Fixed risk-score policy rule and optimizer knob | The score is report-only in this build; a rule would change the fixed policy schema, the editor, the knob contract, and the documented demo numbers | A product decision that the risk-engine score should influence a decision |
| Real outcome/feedback ingestion | Outcomes come from the deterministic seed; there is no chargeback, audit, HR, or risk-engine feed, and no ingestion delay handling beyond the 90-day window | A real chargeback feed, audit export, or manager-override source |

## Options ledger

Statuses: **Deferred** (future, with a trigger), **Rejected** (with a reason), **Open** (undecided).

| Option | Status | Note |
| --- | --- | --- |
| Approval/RBAC around policy activation | Deferred | Activation exists; roles and an approval step are not part of the sandbox. |
| Internal payments API and approval ledger writes | Deferred | The schema exists; no route writes it. Keep the sandbox as the focus. |
| Server-side decision paging or result artifact | Deferred | Client paging is enough at 30k; revisit at 3M or when the response size hurts. |
| Async run model with progress/cancel | Rejected for v1 | It was removed deliberately; revisit only if progress/cancel becomes a requirement. |
| Outbox, relay, automatic retries, DLQ, backoff | Rejected | Failures surface; the operator re-runs. |
| Dataset snapshots, files, or READY/v2 promotion | Rejected | The live table plus `asOf` and `featureVersion` is the chosen model. |
| Redis cache or feature store | Deferred | Revisit with real-time authorization or read QPS pressure. |
| Kafka/RabbitMQ event plane | Deferred | Revisit with many consumers, replay, or cross-language routing. |
| Cube, OLAP, or analytics database | Deferred | Screening/dashboards only; not exact policy decisions. |
| Service split or `worker-opt` replicas | Deferred | Revisit independent scaling or isolation requirements. |
| Columnar engine, rule masks, prefix sums, sampling | Deferred | Revisit when the optimizer budget misses at scale. |
| Successive halving, Pareto, Bayesian/TPE, LLM proposals | Deferred | The contract supports alternatives; no current need. |
| Generic condition/rule builder | Rejected | The fixed form keeps the policy typed, diffable, and explainable. |
| Multi-currency and FX | Rejected | Single-currency demo; integer cents. |
| Card networks, virtual cards, PO/ERP matching | Rejected | Internal-payments scope only; sandbox is the product focus. |
| Multi-tenancy, auth, approval inbox, mobile, i18n | Rejected | Out of scope for the demo. |
| 3M-scale work | Deferred | Needs its own evidence and change; the current ceiling is 30k. |
| Fixed risk-score policy rule and optimizer knob | Deferred | Score is report-only; revisit when a decision should read it. |
| Real outcome/feedback ingestion (chargeback, audit, manager override) | Deferred | Seed-only outcomes; revisit with a real feed or an ingestion API. |

## Revisit triggers

| Trigger | Revisit |
| --- | --- |
| 3M-row decisions or a response-size problem | Server-side paging, a decision artifact, or a columnar engine. |
| Progress or cancel becomes required | Async run model with a result store. |
| Real-time authorization or high read QPS | Redis feature store, incremental features, rate limits. |
| Many event consumers or event replay | Kafka or another event plane. |
| Dashboard QPS or latency pressure | Aggregate cube or a read cache. |
| Optimizer misses its budget | Sampling, masks, prefix sums, successive halving, or a columnar engine. |
| Multiple deployables or independent scaling | Worker split, then service extraction. |
| A real approval path | Internal-payments API, approval records, idempotency by transaction id. |
| An approval or RBAC requirement around activation | Add roles and an approval step before the active pointer changes. |
| A decision that should read the risk-engine score | A fixed policy rule plus an optimizer knob, with a policy schema change. |
| A real chargeback, audit, or manager-override source | Outcome ingestion endpoint or importer, with per-source delays feeding the label view. |

## Open questions

- Should the optimizer enforce `targetReviewReduction`, or should the target be removed from the request?
- Should activation require an approval step or RBAC before the sandbox becomes a production workflow?
- When does the 19 MB response become a product problem rather than a demo detail?
- Should the approval tables be removed until an approval path exists?
