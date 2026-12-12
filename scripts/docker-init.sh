#!/bin/sh
#
# One-shot Compose init (split phase 6.2 + adopt-clickhouse-analytics phase 3).
#
# Product seed order, exactly:
#
#   1. apply the two Prisma migration chains: db-ledger and db-control. The
#      analytics store is ClickHouse, so there is no Postgres analytics migration
#      (`prisma/analytics` is retained for the task 4.3 rollback only)
#   2. bootstrap ClickHouse: create the database, the `policy_feature_rows` table,
#      and the `ingest_state` table, idempotently (the same command an operator
#      runs)
#   3. seed the ledger through its ingest path (this also publishes one
#      TransactionCreated v1 event per transaction to db-queue)
#   4. wait for simopt's health (it boots against the stores; init owns migrations)
#   5. POST /admin/drain: the deterministic drain of everything queued
#   6. seed the baseline policy from the *drained* analytics store
#
# It is restart-safe: every step re-applies or verifies instead of wiping. A
# restart against an existing volume applies no migrations, verifies the
# ClickHouse schema, re-ingests nothing (the seed reports the committed rows as
# duplicates and republishes no events), drains an empty queue, and verifies the
# existing baseline. Nothing here truncates a store: reset is a product action
# (`POST /api/data/reset`), not an init step.
#
# The merge/seed order is fixed and deterministic: the baseline policy's metrics
# are computed from the drained ClickHouse rows, so draining must finish before
# step 6 runs.

set -eu

SIMOPT_URL="${SIMOPT_URL:-http://simopt:4020}"
HEALTH_WAIT_SECONDS="${INIT_HEALTH_WAIT_SECONDS:-300}"
DRAIN_TIMEOUT_SECONDS="${INIT_DRAIN_TIMEOUT_SECONDS:-900}"

STARTED_AT=$(date +%s)

log() {
  printf '[init] %s\n' "$*"
}

elapsed() {
  printf '%ss' "$(( $(date +%s) - STARTED_AT ))"
}

die() {
  printf '[init] ERROR: %s\n' "$*" >&2
  exit 1
}

require() {
  [ -n "${1:-}" ] || die "$2"
}

require "${LEDGER_DATABASE_URL:-}" "LEDGER_DATABASE_URL is not set (db-ledger)"
require "${QUEUE_DATABASE_URL:-}" "QUEUE_DATABASE_URL is not set (db-queue)"
require "${CONTROL_DATABASE_URL:-}" "CONTROL_DATABASE_URL is not set (db-control)"
require "${CLICKHOUSE_URL:-}" "CLICKHOUSE_URL is not set (clickhouse)"

log "SpendLab init: migrations, ClickHouse bootstrap, ledger seed, drain, baseline policy"

# 1. Migrations. `migrate deploy` is idempotent and never resets data. The
#    analytics store is ClickHouse, so only the ledger and control chains run.
log "applying migrations: db-ledger"
npm run db:migrate:ledger
log "applying migrations: db-control"
npm run db:migrate:control

# 2. ClickHouse bootstrap. Idempotent: `CREATE ... IF NOT EXISTS` plus a schema
#    verification. A second init against the same volume creates nothing and
#    still proves the table matches the mapper's layout.
log "bootstrapping the ClickHouse analytics store"
npm run clickhouse:bootstrap

# 3. Ledger seed through the ingest path. On a seeded volume the rows come back
#    as duplicates, nothing is republished, and the loader still verifies the
#    reference fingerprint over the committed rows.
log "seeding the ledger through the ingest path"
if ! seed_output=$(npm run db:seed:ledger 2>&1); then
  printf '%s\n' "$seed_output" >&2
  die "ledger seed failed"
fi
printf '%s\n' "$seed_output"
printf '%s' "$seed_output" | grep -q '"fingerprintVerified": true' ||
  die "ledger seed did not verify the reference fingerprint"

# 4. Simopt boots as soon as its stores answer; its health is 200 only once the
#    control and analytics migrations exist. Wait instead of racing the drain.
log "waiting for simopt health at ${SIMOPT_URL}/health (up to ${HEALTH_WAIT_SECONDS}s)"
WAITED=0
while ! curl -fsS --max-time 5 "${SIMOPT_URL}/health" >/dev/null 2>&1; do
  if [ "$WAITED" -ge "$HEALTH_WAIT_SECONDS" ]; then
    log "last health response:"
    curl -sS --max-time 5 "${SIMOPT_URL}/health" || true
    die "simopt did not become healthy within ${HEALTH_WAIT_SECONDS}s"
  fi
  sleep 2
  WAITED=$((WAITED + 2))
done
log "simopt is healthy (waited ${WAITED}s)"

# 5. Drain. The response carries the processed count and the pipeline lag; a
#    successful init leaves zero queued events.
log "draining queued TransactionCreated events (POST ${SIMOPT_URL}/admin/drain)"
if ! drain_output=$(curl -fsS --max-time "$DRAIN_TIMEOUT_SECONDS" -X POST "${SIMOPT_URL}/admin/drain"); then
  die "drain request failed"
fi
printf '%s\n' "$drain_output"
printf '%s' "$drain_output" | node -e '
let raw = "";
process.stdin.on("data", (chunk) => { raw += chunk; });
process.stdin.on("end", () => {
  const body = JSON.parse(raw);
  if (body.ok !== true || body.lag !== 0) {
    console.error(`drain reported ok=${body.ok} lag=${body.lag}; expected ok=true lag=0`);
    process.exit(1);
  }
});
' || die "drain did not reach lag 0"

# 6. Baseline policy. Computes its metrics from the drained rows and is
#    idempotent: a second run verifies the existing policy, version, and pointer.
log "seeding the baseline policy from the drained analytics store"
npm run db:seed:simopt

log "init complete in $(elapsed): ClickHouse schema verified, 30,010 ledger rows seeded, queue drained to lag 0, baseline policy verified"
