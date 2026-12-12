# Tasks

## 1. Contract and agent guidance

- [x] 1.1 Update `openspec/config.yaml` context and rules: three deployables, four Postgres stores, fire-and-forget ingestion allowed, no run records/progress/cancel/retries/outbox; note that ClickHouse is a separate follow-up; verify with `openspec validate --all`.
- [x] 1.2 Rewrite `AGENTS.md` hard rules and repository map for web + ledger + simopt and the four stores; verify no stale "one Next.js app + one Postgres" statements remain with a repo-wide grep.
- [x] 1.3 Add `docs/decisions.md` rows for the topology, fire-and-forget ingestion, dedicated queue Postgres, Postgres analytics store, control-store separation, and the ClickHouse follow-up; update `docs/backlog.md` so the service split is current and the contradiction is gone; verify links and statuses read correctly.
- [ ] 1.4 Update `README.md` and `docs/README.md` with the new architecture, ports, stores, and commands; verify every documented command matches `package.json`.
  - Phase 1 note: architecture, ports, and stores are documented. The README keeps the current root commands (they match `package.json`) and labels the workspace commands as pending. The command check against the workspace `package.json` files remains open for the workspace phase (task group 2).

## 2. Workspace scaffold

- [x] 2.1 Add npm workspaces and move the Next app to `apps/web` with `git mv`; verify `npm install --include=dev` succeeds and `npm run --workspace apps/web build` passes.
  - Phase 2 note: workspaces are `apps/*` and `packages/*`; `src`, `public`, `next.config.ts`, and the app `tsconfig.json` moved with `git mv` (`next-env.d.ts` is gitignored, so it moved with plain `mv`). Root `dev`, `build`, and `start` delegate to `apps/web`; root `lint` (root ESLint config pointed at `apps/web`) and root `test` (Vitest include `apps/web/src/**/*.test.ts`) stay repo-wide, and `prisma/seed.ts` imports the moved app modules. The root `Dockerfile` and `docker-compose.yml` still describe the pre-move single-app layout; phases 6.1 and 6.2 replace them.
- [x] 2.2 Create `packages/domain` and `packages/optimizer` by moving the pure code and its tests unchanged; verify the moved Vitest suites pass.
  - Phase 2 note: `packages/domain` holds `calibration`, `diff`, `evaluator`, `hash`, `labels`, `metrics`, `outcomes`, `policy`, `policy-lifecycle`, and `risk-engine` (the risk engine is pure and its `sha256` helper moved with it); `packages/optimizer` holds `knobs` and `search`. The two workspaces are named `@spendlab/domain` and `@spendlab/optimizer`, are `"type": "module"`, ship TypeScript sources through `exports` (root barrel plus one subpath per module), and `@spendlab/optimizer` depends on `@spendlab/domain`. Cross-package imports now use `@spendlab/domain/*`; intra-package imports stay relative and no moved file changed behavior. `apps/web` imports were rewritten mechanically, `apps/web/next.config.ts` lists both packages in `transpilePackages`, and root `vitest.config.mts` includes `packages/**/*.test.ts`. `npm install --include=dev`, `npm test` (68 tests), `npm run lint`, and `npm run verify` pass. `apps/web` keeps `seed.ts`, `policies.ts`, `dataset.ts`, `sim/simulate.ts`, `db.ts`, and Prisma until tasks 4.8 and 5.4.
- [x] 2.3 Create `apps/ledger` and `apps/simopt` Fastify skeletons with `/health`; verify both start locally, read their store URLs, and return 200/503 as appropriate.
  - Phase 2 note: both workspaces are `@spendlab/ledger` and `@spendlab/simopt` (`"type": "module"`, `src/server.ts` plus `config.ts` and `stores.ts`, `tsc` build to `dist/`, `dev` via `tsx`). `GET /health` probes each store with `SELECT 1` through `pg` and reports `200 { ok: true, service, version, stores }` or `503 { ok: false, ..., error }`; a missing URL boots the service and reports that store down. Env names are service-specific: ledger reads `LEDGER_DATABASE_URL`; simopt reads `CONTROL_DATABASE_URL`, `ANALYTICS_DATABASE_URL`, and `QUEUE_DATABASE_URL` (connectivity only until the pg-boss consumer lands in task group 4). `PORT` defaults to `4010` (ledger) and `4020` (simopt), `HOST` defaults to `127.0.0.1`, and Compose still publishes neither. Root scripts `dev|build|start:{ledger,simopt}` delegate to the workspaces; `apps/ledger/README.md` and `apps/simopt/README.md` document the variables and the health contract. Verified: `npm install --include=dev`, `npm run lint`, both `build`/`typecheck` runs, `npm test` (68 tests), and `npm run build` (web) pass; ledger and simopt start on their default ports, return 503 with an unset or unreachable store (including an unreachable queue for simopt), and return 200 against a reachable local Postgres, with `PORT` overrides observed. No Prisma schema, consumer, migration, or domain handler is part of this step.
- [x] 2.4 Add shared TypeScript, ESLint, and Vitest configuration for workspaces; verify `lint`, `test`, and `build` run from the root across all workspaces.
  - Phase 2 note: the root `tsconfig.base.json` holds the shared options (`target` ES2022, `lib` ES2023, strict, `noUnusedLocals`, `noUnusedParameters`, `noFallthroughCasesInSwitch`, `esModuleInterop`, `isolatedModules`, `skipLibCheck`, `resolveJsonModule`, `forceConsistentCasingInFileNames`) and every workspace extends it with only its runtime overrides: `apps/web` (DOM/`esnext` libs, `allowJs`, `noEmit`, esnext/bundler modules, `jsx`, `incremental`, the Next plugin, `@/*` paths) and `packages/domain` + `packages/optimizer` (new `tsconfig.json`, bundler resolution, `noEmit`, sources shipped as-is) keep Next/bundler resolution, while `apps/ledger` and `apps/simopt` set NodeNext, `types: ["node"]`, `verbatimModuleSyntax`, `rootDir`/`outDir`, and source maps. `packages/domain`, `packages/optimizer`, and `apps/web` gained a `typecheck` script and root `typecheck` runs `--workspaces --if-present` (all five pass); `verify` stays lint + test + build. The root ESLint config is still the single flat config for every workspace (`eslint .` lints 75 files across both `apps/*` and `packages/*`, plus `scripts/`, `prisma/seed.ts`, and the root configs) and now also ignores `dist`, `coverage`, and `*.tsbuildinfo` on top of `.next`, `out`, `build`, and `next-env.d.ts`; no lint dependency was added. Root `vitest.config.mts` includes `apps/*/src/**/*.test.ts` and `packages/**/*.test.ts`, so one `vitest run` covers every workspace (10 files, 68 tests). Root scripts: `build` chains `build:web`, `build:ledger`, and `build:simopt`; `lint` is `eslint .`; `verify` is lint + test + build; `dev`, `start`, the `db:*` scripts, and `e2e` are unchanged. Verified with `npm install --include=dev`, `npm run lint`, `npm test` (68 tests), `npm run build` (web plus both services), `npm run typecheck`, and `npm run verify`; `next build` did not rewrite `apps/web/tsconfig.json`. The README wording for workspace commands is still task 1.4's.

## 3. Ledger service

- [ ] 3.1 Add `prisma/ledger/schema.prisma` (Transaction, Employee, Merchant) and its migration; verify `prisma migrate deploy` and `prisma validate` succeed against `db-ledger`.
- [ ] 3.2 Implement `POST /transactions` batch validation and persistence; verify tests cover a valid batch, a malformed row, and an empty batch.
- [ ] 3.3 Implement commit-then-publish with pg-boss in `db-queue` (`retryLimit: 0`, no DLQ, no outbox); verify an integration test observes one event per committed transaction and a publish failure does not fail the request.
- [ ] 3.4 Add ledger `GET /health` (ledger database, queue, seeded totals) and `POST /admin/reset` (truncate ledger, purge queue, reseed, republish); verify health returns 503 on a stopped store and reset restores empty-then-seeded state.
- [ ] 3.5 Implement the deterministic seed loader (seed 1337, `features-v1`, 2025 window, 30,010 transactions) through the ingest path; verify the ledger fingerprint equals `63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb` and counts match the spec.

## 4. Simulator/optimizer service

- [ ] 4.1 Add `prisma/analytics/schema.prisma` (PolicyFeatureRow) and its migration; verify `prisma migrate deploy` and `prisma validate` succeed against `db-analytics`.
- [ ] 4.2 Add `prisma/control/schema.prisma` (Policy, PolicyVersion) and its migration; verify `prisma migrate deploy` and `prisma validate` succeed against `db-control`.
- [ ] 4.3 Implement the queue consumer with ordered micro-batches and Postgres upserts by `transactionId`; verify tests cover duplicate delivery, out-of-order delivery within a batch, unknown schema version, and invalid payload.
- [ ] 4.4 Implement the feature pipeline in the consumer (spend aggregates, velocity, duplicate, z-score, new-merchant, country mismatch) and the parity integration test; verify seeded events drained into the analytics database produce rows identical to the reference output.
- [ ] 4.5 Add ingest watermark and lag to `GET /health` and `GET /api/data/summary` using analytics counts; verify lag is positive with pending events and zero after a drain.
- [ ] 4.6 Add `POST /admin/drain` and the reset pause/purge flow (queue purge, analytics truncate, control drafts cleared); verify drain returns the processed count and reset restores a clean analytics state.
- [ ] 4.7 Port the policy, simulation, evaluation, and optimization handlers to Fastify with the stable error envelope (policies via the control store, analytics via the analytics database); verify contract tests for 400/404/422/500 and the documented payload shapes.
- [ ] 4.8 Port the remaining server-side glue (`policies.ts`, `sim/simulate.ts`) into the service and delete dead code; verify unit and integration suites pass.

## 5. Web UI

- [ ] 5.1 Add `next.config.ts` rewrites (`/api/*` to simopt, `/ledger/*` to ledger) and service fetch helpers; verify client components work through the proxy without CORS changes.
- [ ] 5.2 Convert the six Prisma-backed server pages (`/`, `/data`, `/policies`, policy detail, compare, editor shell) to HTTP fetches; verify each page renders against seeded services and no `@/lib/db` import remains.
- [ ] 5.3 Add the data-screen pipeline panel (ledger totals, processed events, lag) and orchestrated reset; verify the panel shows zero lag after a drain and the reset restores the baseline.
- [ ] 5.4 Remove Prisma, seeding, and backend logic from the web app; verify `apps/web` has no Prisma dependency and the production build passes.

## 6. Compose and deployment

- [ ] 6.1 Add multi-target Dockerfile stages (`web`, `ledger`, `simopt`, `init`); verify each image target builds.
- [ ] 6.2 Add `db-ledger` (host 5433), `db-queue` (host 5434), `db-control` (host 5435), `db-analytics` (host 5436), `init`, `ledger`, `simopt`, and `web` to Compose with healthchecks and ordering; verify a clean `docker compose up --build` from an empty volume reaches a serving web app.
- [ ] 6.3 Update `.env.example` and deployment docs for the four database URLs; verify `docker compose config` and the documented commands.

## 7. Verification

- [ ] 7.1 Rewrite `scripts/e2e.ts` for the orchestrated reset, deterministic drain, and the full golden path; verify it exits successfully against the composed stack.
- [ ] 7.2 Verify seed parity and demo numbers after a clean seed and drain: 30,010 rows in the analytics database, fingerprint `63ada325…d7fb`, 57.9% review, 11.8% bad approvals, 6.1% deny, $212,072 review cost, optimizer 7 evaluations to 20.4% review and 5.8% bad approvals.
- [ ] 7.3 Verify determinism and loss tolerance: repeated simulate/optimize against an unchanged watermark are identical; skipped events produce visible lag and still serve stale analytics.
- [ ] 7.4 Run `openspec validate --all`, lint, unit tests, and production builds for every workspace; verify all pass.

## Workflow follow-up

- The outcome-feedback and activation changes are already archived; preserve their label and activation behavior while moving the stores and services.
- ClickHouse is the separate follow-up change `adopt-clickhouse-analytics`; apply it only after this change is applied and archived.
- Archive this change with `openspec-archive-change` after review and a green verification run; verify the archived specs are the new baseline.
