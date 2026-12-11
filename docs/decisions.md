# Decisions

Current decisions and the alternatives they rejected. Historical rows are labeled; the behavior contract lives in `openspec/specs/`.

| # | Decision | Why | Rejected | Status |
| --- | --- | --- | --- | --- |
| 1 | Next.js 16 App Router + TypeScript + Prisma 6 + Postgres 16 + Tailwind 4 + Vitest + Docker | One repo, one language, one database; the most familiar stack for the demo | Drizzle (migrations/Studio less reliable); Vite + Fastify + BullMQ/Redis (extra service); FastAPI + React (two languages); SvelteKit; Supabase/Convex/PocketBase (lock-in) | Current |
| 2 | Prisma 6.19.3 classic client | No ESM-only client, driver adapter, or `prisma.config.ts`; fits the build | Prisma 7 (viable but adapter + ESM + required output); Prisma 8 RC (unstable) | Current |
| 3 | Postgres 16-alpine | Stable with Prisma 6 and a simple volume path | Postgres 18 (moves the volume path, no needed feature) | Current |
| 4 | No auth, one demo org | The product focus is the simulator and optimizer; auth adds routes and UI with no demo value | Persona cookie switcher; Better Auth; Clerk | Current |
| 5 | Limits + rules + exceptions with max-severity aggregation | Order-independent, diffable, explainable, and form-friendly | First-match-wins (order surprises); generic condition tree or nested AND/OR (form complexity) | Current |
| 6 | Integer USD cents; no FX | Exact money without float or Decimal leakage; single-currency demo | Floats/Decimal; multi-currency conversion | Current |
| 7 | Optimizer is a pure proposal; accept creates one draft | No side effects or orphan drafts; the baseline stays immutable | Optimizer auto-creating drafts; auto-activation | Current |
| 8 | Numeric knobs + enable toggles, coordinate hill climb, train/validation | Contract over algorithm; explainable; overfitting guard | Pareto/Bayesian/LLM search; adding or removing rules; editing categories | Current |
| 9 | 30,010 deterministic transactions, including 10 story rows; labels independent of policy | Reproducible demo, notable rows for the script, no leakage | Faker/random; policy-derived labels | Current |
| 10 | Baseline tuned to 57.9% reviews and 11.8% bad approvals | Visible pain on both axes; the optimizer has room to improve | A $2k monthly cap (too extreme); a near-perfect baseline with no story | Current |
| 11 | Synchronous, stateless simulation and optimization | 30k rows fit in one request; no job record, polling, progress, or cancel | Async `/api/runs` with `Run`/`RunDecision`; worker; pg-boss | Current |
| 12 | Live `PolicyFeatureRow` + `asOf`/`featureVersion` cutoff | One data path; no snapshot copies or READY/v2 promotion | Dataset snapshots/files; `datasetVersion`; per-version copies; artifact pipeline | Current |
| 13 | Local Docker: Postgres host port 5433, web 3000, one-shot init | 5432 is commonly occupied; the init service guarantees schema and seed order | DB on 5432; running migrations inside the web service | Current |
| 14 | npm with `--include=dev`; Docker `npm ci --include=dev` | This machine's npm config omits dev dependencies | pnpm (extra setup, no benefit for one package) | Current |
| 15 | Standard dynamic route segments; no `cacheComponents`; `agentRules: false` | `force-dynamic` works; prevents Next from overwriting `AGENTS.md` | Experimental cache components | Current |
| 16 | No outbox, DLQ, backoff, or automatic retries | Simplicity; failures surface; the operator re-runs; loss is accepted | Durable outbox/retry machinery; hidden duplicate side effects | Current |
| 17 | Internal payments only; approval ids supplied by the caller; sandbox is the focus | Avoids card-network, virtual-card, and PO/ERP integration | Card authorization, virtual cards, PO/ERP matching, approval inbox | Current |
| 18 | Fixed-form policy editor | Keeps the config typed, diffable, and small | Generic condition/rule builder; nested rule canvas | Current |
| 19 | Client-side decision paging in the simulator | The 30k response is ~19 MB; server paging is a scale step, not a demo requirement | Server-side decision table or result artifact in v1 | Current |
| 20 | Explicit activation with one active version | Drafts can be promoted; the previous active is archived in one transaction; configuration and metrics stay immutable | Auto-activation on accept; multiple active versions; an approval inbox (deferred) | Current |
| 21 | Docs are not a behavior contract | Two stale documentation sets caused ambiguity; OpenSpec is authoritative | Keeping `docs/` or `spec/` as a parallel spec | Current |
| 22 | Observed outcome labels: append-only `OutcomeEvent` rows, a 90-day maturity window, and reported coverage (labeled rows / total) | Real systems see delayed, incomplete outcomes, not a counterfactual ground truth; a stored oracle column has no provenance and hides maturity. Missing labels are assumed independent of the policy — selection bias from reviewed rows is ignored by design and coverage is reported instead | Keeping the `expectedAction` column; a materialized per-transaction label table; per-source maturity windows; labeling a sample only; propensity weighting or off-policy correction | Current |
| 23 | The risk-engine score is a report-only decision-time input | The score and the label are different objects: the score is an imperfect input, the observed outcome is the judge; a rule would change the fixed policy schema, editor, knob contract, and demo numbers | Using the score as a label or as imputation for unknown rows; adding a score rule or optimizer knob in this change; dropping the score | Current |
| 24 | Activation is one-click and unauthenticated in the sandbox | The sandbox has no auth or approval workflow; activation is a deliberate operator action with a confirmation | An approval workflow or RBAC now; automatic activation from the optimizer | Current |

## Rejected alternatives not tied to a single row

| Alternative | Reason |
| --- | --- |
| Stored oracle label (`PolicyFeatureRow.expectedAction`) as ground truth | The column has no provenance or maturity; labels are derived from outcome events as of a label date, and the column was dropped in migration `20261211150000_drop_expected_action`. |
| Risk score as a label, a proxy label, or imputation for unknown rows | The score is a decision-time estimate, not the judge; using it to fill labels reintroduces an oracle with a model's bias and a feedback loop. |
| Risk-score policy rule or optimizer knob in this change | Out of scope: it would change the fixed policy schema, the editor, the knob contract, and the documented demo numbers. Tracked in `docs/backlog.md`. |
| pg-boss, BullMQ, graphile-worker | The stateless model has no background jobs; adding a queue would reintroduce the deleted async scaffold. |
| Unified `Run` + `RunDecision` | Only useful for async jobs, progress, and history; the synchronous response is the result. |
| JSON decision blobs in a run row | No run row exists; decisions are compact response rows. |
| Dataset snapshots, files, or artifact-based topology | Banned; the live feature table plus cutoff is simpler and reproducible. |
| Redis, Kafka/RabbitMQ, a cube, an analytics DB, or a service split | No current requirement justifies the operational tax. |
| LLM or ML runtime | No runtime external APIs or model calls; the optimizer is deterministic. |
| Multi-tenancy, approval inbox, notifications, mobile, i18n | Out of scope for the demo. |
| 3M-scale work | The current ceiling is 30k rows; scale is a future change with its own evidence. |

## Upgrade paths

### Prisma 6 → 7

1. Bump `prisma`, `@prisma/client`, and `@prisma/adapter-pg`.
2. Switch the generator to `prisma-client` with an explicit output and add `prisma.config.ts`.
3. Instantiate Prisma with `PrismaPg`; keep one client per process.
4. Add the required server external packages.
5. Re-run migrate deploy, seed, and the golden path. Domain contracts do not change.

### Postgres 16 → 18

Change the image and move the volume from `/var/lib/postgresql/data` to `/var/lib/postgresql`; reseed. No schema changes are required.
