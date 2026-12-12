# Decisions

Current decisions and the alternatives they rejected. Historical rows are labeled; the behavior contract lives in `openspec/specs/`.

| # | Decision | Why | Rejected | Status |
| --- | --- | --- | --- | --- |
| 1 | Next.js 16 App Router for the UI + Fastify services + TypeScript + Prisma 6 + Postgres 16 + Tailwind 4 + Vitest + Docker + npm workspaces | One repo, one language, one owner per store; the most familiar stack for the demo | Drizzle (migrations/Studio less reliable); a single Next.js app owning every store; Vite + Fastify + BullMQ/Redis (extra service); FastAPI + React (two languages); SvelteKit; Supabase/Convex/PocketBase (lock-in) | Current |
| 2 | Prisma 6.19.3 classic client | No ESM-only client, driver adapter, or `prisma.config.ts`; fits the build | Prisma 7 (viable but adapter + ESM + required output); Prisma 8 RC (unstable) | Current |
| 3 | Postgres 16-alpine | Stable with Prisma 6 and a simple volume path | Postgres 18 (moves the volume path, no needed feature) | Current |
| 4 | No auth, one demo org | The product focus is the simulator and optimizer; auth adds routes and UI with no demo value | Persona cookie switcher; Better Auth; Clerk | Current |
| 5 | Limits + rules + exceptions with max-severity aggregation | Order-independent, diffable, explainable, and form-friendly | First-match-wins (order surprises); generic condition tree or nested AND/OR (form complexity) | Current |
| 6 | Integer USD cents; no FX | Exact money without float or Decimal leakage; single-currency demo | Floats/Decimal; multi-currency conversion | Current |
| 7 | Optimizer is a pure proposal; accept creates one draft | No side effects or orphan drafts; the baseline stays immutable | Optimizer auto-creating drafts; auto-activation | Current |
| 8 | Numeric knobs + enable toggles, coordinate hill climb, train/validation | Contract over algorithm; explainable; overfitting guard | Pareto/Bayesian/LLM search; adding or removing rules; editing categories | Current |
| 9 | 30,010 deterministic transactions, including 10 story rows; labels independent of policy | Reproducible demo, notable rows for the script, no leakage | Faker/random; policy-derived labels | Current |
| 10 | Baseline tuned to 57.9% reviews and 11.8% bad approvals | Visible pain on both axes; the optimizer has room to improve | A $2k monthly cap (too extreme); a near-perfect baseline with no story | Current |
| 11 | Synchronous, stateless simulation and optimization | 30k rows fit in one request; no job record, polling, progress, or cancel | Async `/api/runs` with `Run`/`RunDecision`; a worker or pg-boss for runs (pg-boss is used only for ingestion) | Current |
| 12 | Live `PolicyFeatureRow` + `asOf`/`featureVersion` cutoff | One data path; no snapshot copies or READY/v2 promotion | Dataset snapshots/files; `datasetVersion`; per-version copies; artifact pipeline | Current |
| 13 | Local Docker (split target): `db-ledger` 5433, `db-queue` 5434, `db-control` 5435, `db-analytics` 5436, web 3000, internal ledger and simopt services, one-shot init | 5432 is commonly occupied; the init service guarantees the three migration chains and seed order; only web and the stores need host ports | DB on 5432; publishing the service ports to the host; running migrations inside the web service | Current |
| 14 | npm with workspaces and `--include=dev`; Docker `npm ci --include=dev` | This machine's npm config omits dev dependencies; workspace packages keep one install graph | pnpm (extra setup, no benefit for the workspace graph) | Current |
| 15 | Standard dynamic route segments; no `cacheComponents`; `agentRules: false` | `force-dynamic` works; prevents Next from overwriting `AGENTS.md` | Experimental cache components | Current |
| 16 | No outbox, DLQ, backoff, or automatic retries for run execution or ingestion events | Run failures surface and the operator re-runs; ingestion is fire-and-forget with accepted loss, visible as lag; hidden duplicate side effects stay out | Durable outbox/retry machinery; at-least-once delivery guarantees | Current |
| 17 | Internal payments only; approval ids supplied by the caller; sandbox is the focus | Avoids card-network, virtual-card, and PO/ERP integration | Card authorization, virtual cards, PO/ERP matching, approval inbox | Current |
| 18 | Fixed-form policy editor | Keeps the config typed, diffable, and small | Generic condition/rule builder; nested rule canvas | Current |
| 19 | Client-side decision paging in the simulator | The 30k response is ~19 MB; server paging is a scale step, not a demo requirement | Server-side decision table or result artifact in v1 | Current |
| 20 | Explicit activation with one active version | Drafts can be promoted; the previous active is archived in one transaction; configuration and metrics stay immutable | Auto-activation on accept; multiple active versions; an approval inbox (deferred) | Current |
| 21 | Docs are not a behavior contract | Two stale documentation sets caused ambiguity; OpenSpec is authoritative | Keeping `docs/` or `spec/` as a parallel spec | Current |
| 22 | Observed outcome labels: append-only `OutcomeEvent` rows, a 90-day maturity window, and reported coverage (labeled rows / total) | Real systems see delayed, incomplete outcomes, not a counterfactual ground truth; a stored oracle column has no provenance and hides maturity. Missing labels are assumed independent of the policy — selection bias from reviewed rows is ignored by design and coverage is reported instead | Keeping the `expectedAction` column; a materialized per-transaction label table; per-source maturity windows; labeling a sample only; propensity weighting or off-policy correction | Current |
| 23 | The risk-engine score is a report-only decision-time input | The score and the label are different objects: the score is an imperfect input, the observed outcome is the judge; a rule would change the fixed policy schema, editor, knob contract, and demo numbers | Using the score as a label or as imputation for unknown rows; adding a score rule or optimizer knob in this change; dropping the score | Current |
| 24 | Activation is one-click and unauthenticated in the sandbox | The sandbox has no auth or approval workflow; activation is a deliberate operator action with a confirmation | An approval workflow or RBAC now; automatic activation from the optimizer | Current |
| 25 | Three deployables: web (Next.js UI), ledger (Fastify intake and publisher), simopt (Fastify ingestion consumer plus the synchronous policy, simulation, evaluation, and optimization API) | The target separates transaction intake from the policy lab; each deployable has one owner and one reason to change, and the UI loses database access | The pre-split single-package layout; one service with two entrypoints that still owns every store; a Python or Java port in this change | Current |
| 26 | Fire-and-forget ingestion: commit, then publish one `TransactionCreated` v1 event per transaction | Intake must not wait on analytics, and no cross-store transaction is possible; the consumer is idempotent by `transactionId`, reports a watermark and lag, and the demo does not need exactly-once delivery | An outbox or relay; automatic retries, DLQ, or backoff; a synchronous ingestion call; lossless delivery guarantees | Current |
| 27 | The queue is a dedicated `db-queue` Postgres instance holding only the `pgboss` schema | Queue state shares no transaction with ledger or control data, so co-location buys no atomicity; a separate instance keeps queue churn away from the stores | pg-boss inside `db-ledger`; `pgmq`; RabbitMQ or Kafka (another runtime and protocol for one producer) | Current |
| 28 | The analytics store is Postgres (`db-analytics`) in this change | Keeps the extraction reviewable independently of a storage-engine swap; the feature-row contract stays stable across engines | ClickHouse now (the follow-up `adopt-clickhouse-analytics`); one Postgres for control and analytics; DuckDB embedded | Current |
| 29 | The control store is a separate Postgres (`db-control`) | Policies need transactional uniqueness, read-after-write, and an active pointer; coupling the control plane to the analytics write path makes the later engine swap replace a shared store | Policies in `db-ledger`; policies in `db-analytics` | Current |
| 30 | ClickHouse is a follow-up (`adopt-clickhouse-analytics`), not part of the split | Topology risk and storage-engine risk land as separate changes, each with its own parity gate; the Postgres analytics store is the bridge | Doing the split and the engine swap in one change; never adding a columnar store | Current |
| 31 | Lag is `max(0, ledger transactions − analytics feature rows)`; the ledger is a peer read over HTTP (`LEDGER_URL`), and an unreachable ledger reports `unknown` with `lag: null` on a `200` | The row count is idempotent (one row per `transactionId`) while the processed-event counter counts duplicates again and the queue depth cannot tell failed from never-published jobs; measuring against the committed transactions makes a lost event a permanent visible lag. A peer outage must not restart-loop simopt, and "unmeasured" must not look like "caught up" | Lag from `processedEventCount` or queue depth; simopt reading `db-ledger`; treating the ledger as a simopt store (503 on its outage); reporting `0` when the ledger is unknown | Current |
| 32 | Reset restores the seeded baseline policy: delete every non-baseline version of `pol_corp_spend`, re-activate `pv_baseline`, and re-point the policy at it in one `db-control` transaction | The e2e accepts a candidate and activates it. A draft-only purge left that promoted version active, so "back at the seeded baseline" was false for the control plane. `pv_baseline` is the only version the reset can recreate, and deleting the rest keeps the version history and the active pointer in agreement | Draft-only purge (leaves an activated draft active); re-seeding policies from reset (metrics need drained rows, so the baseline seed stays a separate command); keeping activation history (it is experiment state a reset cannot replay) | Current |

## Rejected alternatives not tied to a single row

| Alternative | Reason |
| --- | --- |
| Stored oracle label (`PolicyFeatureRow.expectedAction`) as ground truth | The column has no provenance or maturity; labels are derived from outcome events as of a label date, and the column was dropped in migration `20261211150000_drop_expected_action`. |
| Risk score as a label, a proxy label, or imputation for unknown rows | The score is a decision-time estimate, not the judge; using it to fill labels reintroduces an oracle with a model's bias and a feedback loop. |
| Risk-score policy rule or optimizer knob in this change | Out of scope: it would change the fixed policy schema, the editor, the knob contract, and the documented demo numbers. Tracked in `docs/backlog.md`. |
| pg-boss or another queue for run execution | Simulation and optimization run in the request; a run queue would reintroduce the deleted async scaffold. pg-boss is used only for fire-and-forget ingestion in `db-queue` (rows 26–27). |
| Unified `Run` + `RunDecision` | Only useful for async jobs, progress, and history; the synchronous response is the result. |
| JSON decision blobs in a run row | No run row exists; decisions are compact response rows. |
| Dataset snapshots, files, or artifact-based topology | Banned; the live feature table plus cutoff is simpler and reproducible. |
| Redis, Kafka/RabbitMQ, or an aggregate cube | No current requirement justifies them: the queue is Postgres-backed, policies and features use separate Postgres stores, and the demo's analytics are exact scans rather than dashboard aggregates. Revisit with many independent consumers, replay, or read-QPS pressure. |
| ClickHouse in this change | Deferred to the separate `adopt-clickhouse-analytics` change so topology risk and storage-engine risk have separate parity gates (row 30). |
| LLM or ML runtime | No runtime external APIs or model calls; the optimizer is deterministic. |
| Multi-tenancy, approval inbox, notifications, mobile, i18n | Out of scope for the demo. |
| 3M-scale work | The current ceiling is 30k rows; scale is a future change with its own evidence. |

## Upgrade paths

### Prisma 6 → 7

1. Bump `prisma`, `@prisma/client`, and `@prisma/adapter-pg` in every workspace that uses Prisma.
2. Switch the generator to `prisma-client` with an explicit output and add `prisma.config.ts` per schema.
3. Instantiate Prisma with `PrismaPg`; keep one client per service per store.
4. Add the required server external packages.
5. Re-run migrate deploy for each schema (ledger, control, analytics), seed through the ledger, and run the golden path with an explicit drain. Domain contracts do not change.

### Postgres 16 → 18

Change the image for all four stores and move the volume from `/var/lib/postgresql/data` to `/var/lib/postgresql`; reseed and drain. No schema changes are required.
