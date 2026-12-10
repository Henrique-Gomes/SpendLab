> **Historical context — not a specification.** Current behavior lives in
> `openspec/specs/`. The shipped stack is in `openspec/specs/platform-operations`; this file retains version pitfalls and upgrade notes.

# SpendLab — stack decision (2026-12-10)

**Verdict: (a) Next.js 16 App Router + TypeScript + Prisma 7 + Postgres 18 + pg-boss 12.**
One repo, one language, one database, three long-running containers (`db`, `web`, `worker`) + a one-shot `migrate`; no Redis, no auth service, no runtime external APIs. The worker imports the same `src/lib/domain` code as the UI, and jobs are enqueued transactionally with Prisma.
## 1. Candidate comparison
Higher is better (1-5); `Svc/Lang` = fewest services/languages, `Scaffold` = scaffolding maturity, `AI` = model familiarity, `Glue` = less custom glue, `Async` = worker support, `Types` = end-to-end type safety, `UI` = ecosystem, `Docker` = ops simplicity, `Test` = testing story, `Port` = portability; `Σ` = sum of 10.

| Candidate | Svc/Lang | Scaffold | AI | Glue | Async | Types | UI | Docker | Test | Port | Σ |
|---|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|--:|
| **(a) Next 16 + Prisma 7 + pg-boss** | 5 | 5 | 5 | 5 | 5 | 5 | 5 | 4 | 5 | 5 | **49** |
| (b) same, Drizzle | 5 | 4 | 4 | 4 | 5 | 5 | 5 | 4 | 5 | 5 | 46 |
| (c) Vite SPA + Fastify + BullMQ/Redis | 3 | 4 | 4 | 2 | 5 | 5 | 5 | 2 | 4 | 4 | 38 |
| (d) Remix / React Router v7 | 5 | 4 | 3 | 4 | 5 | 5 | 5 | 4 | 5 | 5 | 45 |
| (e) SvelteKit | 5 | 4 | 3 | 4 | 4 | 5 | 3 | 4 | 4 | 5 | 41 |
| (f) FastAPI + React | 2 | 4 | 4 | 2 | 5 | 2 | 5 | 2 | 4 | 4 | 34 |
| (g) Django | 2 | 5 | 4 | 3 | 4 | 2 | 3 | 2 | 4 | 4 | 33 |
| (h) Supabase / Convex / PocketBase | 3 | 4 | 3 | 4 | 3 | 3 | 4 | 2 | 2 | 2 | 30 |

- (b) is the close call: Drizzle removes codegen, but Prisma's schema, migrations and Studio are more AI-reliable and `fromPrisma(tx)` is documented for pg-boss. (c)/(f) lose on two processes/two languages and CORS/type duplication; (h) adds a platform or heavy local stack and locks the domain model. Next's router is not the simplest, but it is the most represented in training data and shadcn/ui assumes it.
## 2. Versions verified (npm/docs, 2026-12-10)
| Package | Pin | Pitfall / note |
|---|---|---|
| Node.js | **24.23.0 LTS** (`node:24-alpine`) | 26.14 is active LTS; this host's 24.11.1 satisfies every pin, and `node:24-alpine` pulls the latest 24.x. |
| Next.js / React | **16.5.1 / 19.3.1** | Turbopack default; `next lint` removed; `middleware.ts` → `proxy.ts` (Node only); `params`/`searchParams`/`cookies()` async; `revalidateTag(tag, profile)` needs 2 args; don't enable React Compiler. |
| TypeScript | **5.9.3** | 7.0.2 is the new Go compiler with removed legacy flags; too much tooling risk for 3 days. |
| Prisma CLI/client/adapter | **7.10.1** each | `prisma@latest` currently resolves to **8.0.0-rc.42** while client is 7.10.1: pin all three. v7 is ESM-only (`"type":"module"`), needs `@prisma/adapter-pg`, `prisma.config.ts` + dotenv (schema, datasource, `migrations.seed`), required `output`, explicit `generate`/`db seed`. |
| pg-boss | **12.41.0** | Node ≥22.12, Postgres ≥13; `createQueue()` required before `send()`; `work()` handler receives an array; default poll 2s; `start()` auto-migrates under advisory locks. |
| PostgreSQL | **18.7-alpine** | 19.0 is out; 18 is the mature choice. v18 image moved the volume to `/var/lib/postgresql` (not `.../data`). |
| Zod / Tailwind / shadcn | **4.6.7 / 4.3.5 / CLI 4.24.1** | Zod v4: prefer `z.email()`/`z.uuid()`, `.issues` not `.errors`. Tailwind 4 is CSS-first (`@import "tailwindcss"` + `@theme`, no `tailwind.config.js`); CLI can emit Radix components. |
| Vitest / Playwright / tsx | **5.1.2 / 1.65.2 / 4.23.15** | Vitest 5 needs Node ≥22.12, Vite 6.4-8; `test.sequential` removed. tsx runs worker/seed; with tsx, Prisma 7's `prisma-client` needs `importFileExtension = "ts"` (plus `allowImportingTsExtensions`) or it fails on `./internal/class.js`. |
| UI/runtime | **pg 8.23.1, date-fns 4.4.0, recharts 3.11.3, lucide-react 1.89.0, sonner 2.0.8** | `@types/pg` 8.23.1. Amounts are integer cents; no Decimal/FX library. |

**Flags:** Prisma 8 is RC — do not use; `@prisma/client@latest` ≠ `prisma@latest`. Next 16 build no longer lints; use `tsc --noEmit` + Biome (scaffold with `--biome`). TypeScript 7 is tempting but not worth debugging generated Prisma imports. Set `serverExternalPackages: ['pg-boss', 'pg', '@prisma/adapter-pg']`; every DB page reads `cookies()` (persona) so it stays dynamic, and DB route handlers set `dynamic = 'force-dynamic'` — never prerender DB pages at build.
## 3. Queue: pg-boss 12 (pick)
| | pg-boss | graphile-worker 0.18.1 | BullMQ 6.7.13 |
|---|---|---|---|
| Extra service | none (Postgres) | none (Postgres) | **Redis** |
| Prisma transaction | `fromPrisma(tx)` | no adapter; raw pg | no |
| Next integration | producer in route handler; worker process | producer + worker process | producer + worker + Redis client |
| Cron / retries / timeout | `schedule()`, queue options | crontab, task list | Job Schedulers (v6 changed repeatables) |
| Maturity/AI familiarity | v12, solid | 0.x, smaller | mature, common |
| **Call** | **PICK** | no | no |

- 30k txns is small: the job payload is just `runId`; precompute denormalized feature columns/aggregates at ingest, then simulation/optimization reads Postgres and writes progress/results. Never serialize datasets into jobs.
- One fewer container and failure mode than Redis. `graphile-worker` is fine but its 0.x API/task-file conventions add learning for no gain.
- Two queues: `simulation` (`expireInSeconds: 300`) and `optimization` (`expireInSeconds: 1800`), both `retryLimit: 0`; dedupe by `runId` in the API. The optimizer is CPU-bound TS; checkpoint progress every N candidates. `scripts/queue-migrate.ts` creates both queues (shared `QUEUES` config) before web/worker start; polling 1s in dev; no `useListenNotify`.

```ts
// src/lib/queue/boss.ts
import { PgBoss } from 'pg-boss'
const g = globalThis as typeof globalThis & { boss?: PgBoss }
let ready: Promise<PgBoss> | undefined
export function getBoss() {
  if (!g.boss) g.boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, supervise: false, schedule: false, registerInstance: false, max: 3 })
  return (ready ??= g.boss.start().then(() => g.boss!))
}
```
```ts
// src/app/api/simulations/route.ts (POST)
const boss = await getBoss()
const run = await prisma.$transaction(async (tx) => {
  const run = await tx.simulationRun.create({ data: { policyVersionId, status: 'queued' } })
  await boss.send('simulation', { runId: run.id }, { db: fromPrisma(tx), retryLimit: 0, expireInSeconds: 300 })
  return run
})
return Response.json({ id: run.id }, { status: 202 })
```
```ts
// worker/main.ts
import 'dotenv/config'
import { PgBoss } from 'pg-boss'
import { prisma } from '../src/lib/db'
import { runSimulationJob } from './handlers/simulate'
import { runOptimizationJob } from './handlers/optimize'
const boss = new PgBoss({ connectionString: process.env.DATABASE_URL!, max: 5 })
boss.on('error', console.error); await boss.start({ attempts: 10 })
for (const [name, expireInSeconds] of [['simulation', 300], ['optimization', 1800]] as const)
  if (!(await boss.getQueue(name))) await boss.createQueue(name, { retryLimit: 0, expireInSeconds, deleteAfterSeconds: 3600 })

await boss.work<{ runId: string }>('simulation', { batchSize: 1, pollingIntervalSeconds: 1 }, ([j]) => runSimulationJob(j.data.runId, j.signal))
await boss.work<{ runId: string }>('optimization', { batchSize: 1, pollingIntervalSeconds: 1 }, ([j]) => runOptimizationJob(j.data.runId, j.signal))
const stop = async () => { await boss.stop({ graceful: true, timeout: 10_000 }); await prisma.$disconnect(); process.exit(0) }
process.once('SIGTERM', stop); process.once('SIGINT', stop)
```
On worker boot, mark orphaned `queued|running` runs as `failed` (or requeue) before registering workers; `tsx watch` restarts otherwise leave a spinner forever.
## 4. Auth: none + demo persona switcher
| Option | Cost | Demo value | Call |
|---|---|---|---|
| No auth | 0 | low: no approver role | no |
| **Persona cookie switcher** | ~30 min | high: employee/manager/finance, approval flow | **PICK** |
| Better Auth 1.7.30 | 2-4 h | medium: judges won't sign up | no (later if needed) |
| Auth.js / Clerk | 1-4 h | low; v4 legacy, v5 beta; Clerk is external SaaS | no |

```ts
// src/lib/persona.ts
import { cookies } from 'next/headers'
export const PERSONAS = [{ id: 'emp-1', name: 'Maya', role: 'employee' }, { id: 'mgr-1', name: 'Jon', role: 'manager' }, { id: 'fin-1', name: 'Priya', role: 'finance' }] as const
export async function getPersona() {
  const id = (await cookies()).get('persona')?.value
  return PERSONAS.find(p => p.id === id) ?? PERSONAS[0]
}
```
Server action sets the `persona` cookie (`httpOnly`, `sameSite: 'lax'`). Gate approve/deny by `role === 'finance'`. Never deploy publicly: no security boundary.
## 5. Final stack
- App/data: Next.js 16.5.1 + React 19.3.1 + TypeScript 5.9.3; Postgres 18.7 + Prisma 7.10.1 (`prisma-client` generator, `@prisma/adapter-pg`), JSONB for policy/rules/results, integer cents, no FX.
- Jobs: pg-boss 12.41.0 in a separate `worker/` entrypoint; same image as web; no Redis.
- Validation/UI: Zod 4.6.7 at all boundaries (policy DSL, API bodies, job payloads) + Tailwind 4.3.5 + shadcn/ui (Radix) + lucide-react + sonner + recharts; server components, small client islands for polling/switcher.
- Tests: Vitest 5.1.2 for pure domain (evaluator, simulator, optimizer); Playwright 1.65.2 for one end-to-end demo path.
- Auth: persona cookie only. `/api/health` reports DB + queue status.
## 6. Packages
```jsonc
// dependencies
next@16.5.1 react@19.3.1 react-dom@19.3.1
@prisma/client@7.10.1 @prisma/adapter-pg@7.10.1 pg@8.23.1
pg-boss@12.41.0 zod@4.6.7 dotenv@18.0.10 date-fns@4.4.0
recharts@3.11.3 lucide-react@1.89.0 sonner@2.0.8
clsx@2.1.1 tailwind-merge@3.7.3 class-variance-authority@0.7.1
// devDependencies
prisma@7.10.1 typescript@5.9.3 tsx@4.23.15
@types/node@24.19.4 @types/react@19.3.3 @types/react-dom@19.3.0 @types/pg@8.23.1
tailwindcss@4.3.5 @tailwindcss/postcss@4.3.5 tw-animate-css@1.4.0
vitest@5.1.2 vite@8.4.2 @playwright/test@1.65.2 concurrently@10.1.0 @biomejs/biome@2.6.10
```
The `shadcn` CLI (not a runtime dep) adds Radix packages (pick Radix if prompted); don't pin those. Seed data uses fixed employee/merchant arrays + mulberry32 (deterministic, no network).
## 7. Repo layout
```
spendlab/
  Dockerfile  docker-compose.yml  .env.example  prisma.config.ts
  prisma/               schema.prisma, migrations/, seed.ts (loads dotenv)
  src/app/              dashboard, policies/[id], simulations/[id], optimizer, api/*
  src/components/       ui/ (shadcn), policy-editor, run-status, flip-table
  src/lib/              db.ts (PrismaPg singleton), persona.ts, queue/{boss,jobs}.ts, domain/{policy,simulate,optimize,schema}.ts
  src/generated/prisma/ gitignored; `prisma generate`
  worker/               main.ts, handlers/{simulate,optimize}.ts
  tests/                unit/*.test.ts, e2e/smoke.spec.ts
  scripts/              queue-migrate.ts (loads dotenv)
```
## 8. package.json scripts
```jsonc
"predev": "prisma generate", "prebuild": "prisma generate",
"dev": "next dev", "dev:worker": "prisma generate && tsx watch worker/main.ts",
"dev:all": "prisma generate && concurrently -n web,worker -c blue,magenta \"next dev\" \"tsx watch worker/main.ts\"",
"build": "next build", "start": "next start", "worker": "tsx worker/main.ts",
"typecheck": "prisma generate && tsc --noEmit", "test": "vitest run", "e2e": "playwright test",
"db:migrate": "prisma migrate dev && prisma generate", "db:deploy": "prisma migrate deploy",
"db:seed": "prisma generate && prisma db seed", "db:reset": "prisma migrate reset --force && prisma generate && prisma db seed", "queue:migrate": "tsx scripts/queue-migrate.ts"
```
## 9. Docker
```dockerfile
FROM node:24-alpine
WORKDIR /app
ENV NEXT_TELEMETRY_DISABLED=1 CHECKPOINT_DISABLE=1 \
    DATABASE_URL=postgresql://spendlab:spendlab@db:5432/spendlab?schema=public
COPY . .
RUN npm ci && npx prisma generate && npm run build
CMD ["npm", "run", "start"]
```
```yaml
services:
  db:
    image: postgres:18.7-alpine
    environment: { POSTGRES_USER: spendlab, POSTGRES_PASSWORD: spendlab, POSTGRES_DB: spendlab }
    ports: ["5432:5432"]
    volumes: ["pgdata:/var/lib/postgresql"]   # v18 path, not /data
    healthcheck: { test: ["CMD-SHELL", "pg_isready -U spendlab -d spendlab"], interval: 2s, retries: 30 }
  migrate:
    build: .
    command: sh -c "npx prisma migrate deploy && npx prisma db seed && npm run queue:migrate"
    environment: &env { DATABASE_URL: "postgresql://spendlab:spendlab@db:5432/spendlab?schema=public", NEXT_TELEMETRY_DISABLED: "1", CHECKPOINT_DISABLE: "1" }
    depends_on: { db: { condition: service_healthy } }
  web:
    build: .
    ports: ["3000:3000"]
    environment: *env
    depends_on: { migrate: { condition: service_completed_successfully } }
  worker:
    build: .
    command: npm run worker
    environment: *env
    depends_on: { migrate: { condition: service_completed_successfully } }
volumes: { pgdata: {} }
```
`db:seed` must be idempotent (`if (await prisma.transaction.count()) return`); `migrate` runs on every `up`, so re-seeding must no-op. `.dockerignore`: `node_modules`, `.next`, `.git`, `.env`, `src/generated`; `db:reset` leaves pg-boss jobs, so use `docker compose down -v` for a clean slate.
## 10. Commands
```bash
cp .env.example .env && docker compose up -d db
npm install && npm run db:migrate && npm run db:seed && npm run queue:migrate
npm run dev:all            # web :3000 + worker (host)
docker compose up --build  # full demo stack
npm run db:reset           # wipe + regenerate + seed
npm run typecheck && npm test && npm run e2e
```
## 11. Do not use
- No Redis/BullMQ, Celery, or a second datastore: pg-boss is enough at this scale.
- No Prisma 8 RC, `prisma@latest`, `prisma-client-js`, or `@prisma/client` default import (v7 changed all three).
- No TypeScript 7 / ESLint/Prettier bikeshedding; `tsc` + Biome + tests.
- No Next `middleware.ts` (now `proxy.ts`), Edge runtime for DB/queue routes, `cacheComponents`, or `next/font/google` (needs network at build).
- No tRPC/GraphQL/OpenAPI codegen, Redux/Zustand/TanStack Query, microservices, monorepo or Turborepo: route handlers + Zod + shared TS are less glue.
- No Supabase/Convex/PocketBase/Clerk: external service or lock-in, and the policy engine is custom anyway.
- No client-side simulation: jobs must be async for the optimizer contract. No floats/Decimal/FX: integer cents + currency code.
Sources: nextjs.org/docs/app/guides/upgrading/version-16 · prisma.io/docs/guides/upgrade-prisma-orm/v7 · pgboss.io/api/{jobs,workers,queues,ops} · github.com/docker-library/docs/tree/master/postgres
