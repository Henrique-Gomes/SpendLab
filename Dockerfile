# syntax=docker/dockerfile:1
#
# SpendLab images (split phase 6.1).
#
# One shared build stage produces every artifact; four final targets:
#
#   web     Next.js standalone output (`apps/web/.next/standalone/apps/web/server.js`)
#           plus the static and public trees Next does not trace.
#   ledger  The bundled `apps/ledger/dist/server.js`, its generated Prisma client
#           (`apps/ledger/generated`), the package `imports` aliases that resolve
#           `#prisma`, and the runtime externals (fastify, pg, pg-boss).
#   simopt  The same shape for `apps/simopt`: bundled `dist/server.js`, both
#           generated clients (`apps/simopt/generated/{control,analytics}`),
#           `#prisma/*` aliases, and the runtime externals (fastify, pg, pg-boss,
#           zod, @clickhouse/client). The service writes and reads the analytics
#           store through `@clickhouse/client` (external, so it must resolve from
#           node_modules at runtime). The generated Prisma analytics client stays
#           in the image only because `prisma/analytics` is retained for the task
#           4.3 rollback; nothing in the running service imports it.
#   init    One-shot migrations + seeds: the Prisma CLI (migrations), `tsx` (the
#           seed entrypoints and the ClickHouse bootstrap run TypeScript sources),
#           the generated clients, `curl` to wait for simopt and to call
#           `POST /admin/drain`, and `@clickhouse/client` for the bootstrap.
#
# The web rewrites are compiled into the Next build (see `apps/web/next.config.ts`),
# so `SIMOPT_URL` / `LEDGER_URL` are build args here and are also set as runtime
# env: the build needs them for `routes-manifest.json`, and the server components
# read them per request from `process.env`.

# ---------------------------------------------------------------------------
# Dependencies: every workspace dependency, dev included (next, esbuild, prisma,
# tsc, tsx). The workspace package.json files must exist before `npm ci` so npm
# can link workspaces.
# ---------------------------------------------------------------------------
FROM node:22-alpine AS deps

RUN apk add --no-cache libc6-compat openssl
WORKDIR /app

ENV NEXT_TELEMETRY_DISABLED=1

COPY package.json package-lock.json ./
COPY apps/web/package.json ./apps/web/package.json
COPY apps/ledger/package.json ./apps/ledger/package.json
COPY apps/simopt/package.json ./apps/simopt/package.json
COPY packages/domain/package.json ./packages/domain/package.json
COPY packages/optimizer/package.json ./packages/optimizer/package.json

RUN npm ci --include=dev

# ---------------------------------------------------------------------------
# Source + generated Prisma clients. `generate` runs inside the image so the
# engine binary matches this base (linux-musl), not the developer's machine.
# ---------------------------------------------------------------------------
FROM deps AS base

COPY . .

RUN npm run db:generate

# ---------------------------------------------------------------------------
# Build: the standalone Next app and the two esbuild service bundles.
# ---------------------------------------------------------------------------
FROM base AS build

ARG SIMOPT_URL=http://simopt:4020
ARG LEDGER_URL=http://ledger:4010

# The per-workspace typecheck regenerates the Prisma clients inside this build.
# Placeholders make the build independent of any local env file; they are scoped
# to this RUN and never reach a final image. `ANALYTICS_DATABASE_URL` is only
# here because `prisma/analytics` is still generated (retained for the task 4.3
# rollback); no runtime image reads a Postgres analytics URL.
RUN LEDGER_DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build \
    CONTROL_DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build \
    ANALYTICS_DATABASE_URL=postgresql://build:build@127.0.0.1:5432/build \
    SIMOPT_URL="${SIMOPT_URL}" \
    LEDGER_URL="${LEDGER_URL}" \
    npm run build

# ---------------------------------------------------------------------------
# Web: Next standalone. `output: "standalone"` emits
# `apps/web/.next/standalone/apps/web/server.js` and a traced node_modules; the
# static assets and public/ files are not traced and must be copied next to it.
# ---------------------------------------------------------------------------
FROM node:22-alpine AS web

RUN apk add --no-cache libc6-compat openssl

WORKDIR /app

ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    HOSTNAME=0.0.0.0 \
    PORT=3000

# Baked into the build (routes-manifest.json) and read again at runtime by the
# server components. Compose passes the same values as build args and env.
ARG SIMOPT_URL=http://simopt:4020
ARG LEDGER_URL=http://ledger:4010
ENV SIMOPT_URL=${SIMOPT_URL} \
    LEDGER_URL=${LEDGER_URL}

COPY --from=build /app/apps/web/.next/standalone ./
COPY --from=build /app/apps/web/.next/static ./apps/web/.next/static
COPY --from=build /app/apps/web/public ./apps/web/public

EXPOSE 3000

CMD ["node", "apps/web/server.js"]

# ---------------------------------------------------------------------------
# Ledger runtime: production dependencies for this workspace only, then the
# bundle and the generated client. `apps/ledger/package.json` is what carries
# `"type": "module"` and the `#prisma` import alias the bundle leaves external.
# ---------------------------------------------------------------------------
FROM node:22-alpine AS ledger

RUN apk add --no-cache libc6-compat openssl

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4010

COPY package.json package-lock.json ./
COPY apps/ledger/package.json ./apps/ledger/package.json
COPY apps/simopt/package.json ./apps/simopt/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/domain/package.json ./packages/domain/package.json
COPY packages/optimizer/package.json ./packages/optimizer/package.json

RUN npm ci --omit=dev --workspace @spendlab/ledger --ignore-scripts

# The workspace packages ship TypeScript sources; they are bundled into
# dist/server.js, but the sources are copied too so the workspace symlinks npm
# created are never dangling.
COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/ledger/package.json ./apps/ledger/package.json
COPY --from=build /app/apps/ledger/dist ./apps/ledger/dist
COPY --from=build /app/apps/ledger/generated ./apps/ledger/generated

EXPOSE 4010

CMD ["node", "apps/ledger/dist/server.js"]

# ---------------------------------------------------------------------------
# Simopt runtime: same pattern, with both generated clients, zod, and the
# ClickHouse client (the analytics store since adopt-clickhouse-analytics phase
# 2; the bundle leaves it external, so it must be installed here).
# ---------------------------------------------------------------------------
FROM node:22-alpine AS simopt

RUN apk add --no-cache libc6-compat openssl

WORKDIR /app

ENV NODE_ENV=production \
    HOST=0.0.0.0 \
    PORT=4020

COPY package.json package-lock.json ./
COPY apps/ledger/package.json ./apps/ledger/package.json
COPY apps/simopt/package.json ./apps/simopt/package.json
COPY apps/web/package.json ./apps/web/package.json
COPY packages/domain/package.json ./packages/domain/package.json
COPY packages/optimizer/package.json ./packages/optimizer/package.json

RUN npm ci --omit=dev --workspace @spendlab/simopt --ignore-scripts

COPY --from=build /app/packages ./packages
COPY --from=build /app/apps/simopt/package.json ./apps/simopt/package.json
COPY --from=build /app/apps/simopt/dist ./apps/simopt/dist
COPY --from=build /app/apps/simopt/generated ./apps/simopt/generated

EXPOSE 4020

CMD ["node", "apps/simopt/dist/server.js"]

# ---------------------------------------------------------------------------
# Init: one-shot. The ledger and control migrations, the ClickHouse bootstrap,
# the ledger seed, the simopt drain, and the baseline policy seed all run from
# this image, so it needs the Prisma CLI, tsx, the sources, the generated
# clients, the ClickHouse client, and an HTTP client.
# ---------------------------------------------------------------------------
FROM base AS init

RUN apk add --no-cache curl

ENV SIMOPT_URL=http://simopt:4020

COPY scripts/docker-init.sh /usr/local/bin/spendlab-init
RUN chmod +x /usr/local/bin/spendlab-init

ENTRYPOINT ["/usr/local/bin/spendlab-init"]
