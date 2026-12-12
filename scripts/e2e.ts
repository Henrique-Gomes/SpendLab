/**
 * Golden path end to end against the composed stack (split task 7.1).
 *
 * The script drives the **product surface**: every request goes through the web
 * proxy on `BASE_URL` (default `http://localhost:3000`), so the run proves the
 * rewrites, the services, and the four stores together — three Postgres stores
 * plus the ClickHouse analytics store. Nothing here talks to simopt or the ledger
 * directly, and nothing reads a database.
 *
 * ClickHouse is the analytics store since `adopt-clickhouse-analytics` phase 2:
 * the reset truncates `policy_feature_rows` and `ingest_state`, the drain inserts
 * the republished 30,010 feature rows in ordered batches, health probes ClickHouse
 * under both `analytics` and `clickhouse`, and every simulation/optimization read
 * uses `FINAL`. The assertions below therefore prove the ClickHouse path end to
 * end: the drained row count and the fingerprint come from the `FINAL` view, the
 * health probe is the ClickHouse connection, and the data summary is derived from
 * the same `FINAL` rows. The HTTP contract is unchanged.
 *
 *   GET    /api/health                          health via the proxy (simopt)
 *   GET    /ledger/health                       health via the proxy (ledger)
 *   POST   /api/data/reset                      orchestrated reset; drains synchronously
 *   GET    /api/policies                        seeded baseline policy
 *   POST   /api/simulate                        30k baseline replay
 *   POST   /api/evaluate                        hypothetical transaction; every check, nothing persisted
 *   POST   /api/optimize                        default knobs, default target and budgets
 *   POST   /api/optimize                        non-review target: review cost, then bad approvals by amount
 *   POST   /api/policies/:id/versions           accept the candidate as one draft
 *   GET    /api/policies/:id/compare            structural diff v1 → v2
 *   POST   /api/simulate                        draft replay
 *   POST   /api/policies/:id/activate           404, idempotent, success, archived
 *   POST   /api/simulate                        replay of the activated policy
 *   PATCH  /api/policies/:id                    rename (valid, invalid, unknown, restore)
 *   POST   /api/data/reset                      back to the seeded baseline
 *   GET    /api/policies, /api/health           the baseline is active again
 *   POST   /api/simulate                        the restored baseline is the seeded one
 *
 * The reset is synchronous and slow: it reseeds 30,010 transactions, republishes
 * one event per row, and drains them before answering (measured through the proxy
 * in the Compose stack: 194 s baseline reset, 166 s final reset; ~120 s for the
 * same work outside containers). The web proxy allows 240 s
 * (`experimental.proxyTimeout` in `apps/web/next.config.ts`); this script allows
 * `RESET_TIMEOUT_MS` (default 300 s) so the client never cuts a healthy reset
 * short. Every other call uses `REQUEST_TIMEOUT_MS`.
 *
 * The reset restores the **seeded baseline policy**, not just the dataset: it
 * deletes every non-baseline version and re-points the policy at `pv_baseline`.
 * The final assertions therefore check that the draft created here is gone and
 * that the restored baseline reproduces the baseline metrics exactly — the
 * `pv_baseline` half of "back at the seeded baseline" (platform-operations).
 *
 * Usage:
 *
 *   npm run e2e                         # against the Compose stack on :3000
 *   BASE_URL=http://127.0.0.1:3000 npm run e2e
 */

import assert from "node:assert/strict";

const base = (process.env.BASE_URL ?? "http://localhost:3000").replace(/\/+$/, "");

/** Health, policy, and simulation calls: generous, but bounded. */
const REQUEST_TIMEOUT_MS = 120_000;

/**
 * The reset runs the seed plus a full drain inside one request. The proxy allows
 * 240 s; the client must not impose anything shorter, so it allows 300 s.
 */
const RESET_TIMEOUT_MS = Number(process.env.RESET_TIMEOUT_MS ?? 300_000);

/** The documented seed size and dataset identity. */
const SEEDED_TRANSACTIONS = 30_010;
const REFERENCE_FINGERPRINT = "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb";

/** The seeded baseline policy identity (`npm run db:seed:simopt`). */
const BASELINE_POLICY_ID = "pol_corp_spend";
const BASELINE_VERSION_ID = "pv_baseline";

/** The documented baseline numbers (57.9% review, 11.8% bad, 6.1% deny, $212,072). */
const BASELINE_REVIEW_RATE = 0.579;
const BASELINE_BAD_APPROVAL_RATE = 0.118;
const BASELINE_DENY_RATE = 0.061;
const BASELINE_REVIEW_COST_CENTS = 21_207_200;
/** Rates are rounded in the docs; compare them at a percentage-point tolerance. */
const RATE_TOLERANCE = 0.005;

/** The 2025 occurrence window the seed covers. */
const WINDOW = { from: "2025-01-01T00:00:00.000Z", to: "2025-11-30T23:59:59.999Z" } as const;

type ErrorBody = { error?: { code?: string; message?: string } };

interface RequestOptions extends Omit<RequestInit, "signal"> {
  /** Abort the request after this many milliseconds. */
  timeoutMs?: number;
}

/** One JSON request through the web proxy; throws with the service envelope on failure. */
async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, ...init } = options;
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(timeoutMs),
  });
  const text = await response.text();
  let payload: (T & ErrorBody) | undefined;
  try {
    payload = text.length === 0 ? undefined : (JSON.parse(text) as T & ErrorBody);
  } catch {
    throw new Error(
      `${path} -> ${response.status} (non-JSON body, ${text.length} bytes: ${text.slice(0, 200)})`,
    );
  }
  if (!response.ok) {
    throw new Error(
      `${path} -> ${response.status} ${payload?.error?.code ?? ""} ${payload?.error?.message ?? ""}`.trim(),
    );
  }
  if (payload === undefined) {
    throw new Error(`${path} -> ${response.status} with an empty body`);
  }
  return payload;
}

/** One request whose status and error code the caller expects to be a failure. */
async function failure(
  path: string,
  init: RequestInit,
): Promise<{ status: number; code: string | undefined }> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init.headers ?? {}) },
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const text = await response.text();
  const payload = text.length === 0 ? {} : (JSON.parse(text) as ErrorBody);
  return { status: response.status, code: payload.error?.code };
}

function log(step: string, detail?: string) {
  console.log(detail === undefined ? `✓ ${step}` : `✓ ${step} (${detail})`);
}

function seconds(startedAt: number): string {
  return `${((performance.now() - startedAt) / 1000).toFixed(1)}s`;
}

function percent(value: number): string {
  return `${(value * 100).toFixed(1)}%`;
}

function assertRate(actual: number, expected: number, label: string) {
  assert.ok(
    Math.abs(actual - expected) <= RATE_TOLERANCE,
    `${label}: expected ${percent(expected)} ± ${RATE_TOLERANCE * 100}pp, got ${percent(actual)}`,
  );
}

/* -------------------------------------------------------------------------- */
/* Response shapes (the subset this script reads)                              */
/* -------------------------------------------------------------------------- */

interface StoreStatus {
  name: string;
  envVar: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

interface HealthBody {
  ok: boolean;
  service: string;
  control?: string;
  analytics?: string;
  queue?: string;
  /** The analytics store's probe detail: ClickHouse since the store swap. */
  clickhouse?: StoreStatus;
  stores?: StoreStatus[];
  featureRows?: number;
  lag?: number | null;
  dataset?: { fingerprint: string; rowCount: number } | null;
  ledger?: { status: string; transactions: number | null; fingerprint: string | null };
}

interface LedgerHealthBody {
  ok: boolean;
  service: string;
  database: string;
  queue: string;
  dataset?: { transactions: number; fingerprint: string | null };
}

interface ResetBody {
  ok: true;
  cleared: {
    purgedEvents: number;
    featureRows: number;
    processedEvents: number;
    drafts: number;
    versions: number;
    baselineRestored: boolean;
  };
  ledger: {
    dataset: { transactions: number; fingerprint: string; seed: number };
    events: { published: number; failed: number };
  };
  drain: {
    processed: number;
    batches: number;
    featureRows: number;
    fingerprint: string | null;
    lag: number | null;
  };
  lag: number | null;
  durationMs: number;
}

interface VersionRow {
  id: string;
  version: number;
  status: string;
  configHash: string;
}

interface PolicyRow {
  id: string;
  name: string;
  activeVersionId: string | null;
  versions: VersionRow[];
}

interface PoliciesBody {
  policies: PolicyRow[];
}

interface PolicyBody {
  policy: PolicyRow;
}

interface MetricsBody {
  reviewRate: number;
  badApprovalRate: number;
  badApprovalAmountCents: number;
  denyRate: number;
  reviewCostCents: number;
}

interface SimulationBody {
  metrics: MetricsBody;
  decisions: unknown[];
  dataset: { rows: number; lag: number | null; ingest: { processedEventCount: number } };
}

interface SummaryBody {
  dataset: { fingerprint: string; rowCount: number } | null;
  policy: { id: string; activeVersion: { id: string } | null } | null;
  featureRows: number;
  lag: number | null;
}

interface OptimizationBody {
  feasibility: { feasible: boolean; violations: string[]; minTargetReduction: number };
  baseline: { all: MetricsBody };
  candidate: { config: unknown; all: MetricsBody };
  target: string;
  badApprovalMeasure: string;
  targetMetrics: { all: { baseline: number; candidate: number; reduction: number } };
  score: { baseline: number; candidate: number };
  maxReviewRateRelative: number;
  maxBadApprovalRelative: number;
  policyDiffs: unknown[];
  budget: { evaluations: number; elapsedMs: number };
  dataset: { lag: number | null };
}

interface HypotheticalEvaluationBody {
  policyVersion: { id: string; version: number; status: string };
  decision: {
    action: string;
    reason: string;
    matched: { id: string; label: string; severity: string; message: string }[];
    suppressed: unknown[];
    evaluations: unknown[];
  };
}

/* -------------------------------------------------------------------------- */
/* Steps                                                                      */
/* -------------------------------------------------------------------------- */

/** Read the baseline policy, requiring the seeded identity and version. */
async function readBaselinePolicy(): Promise<PolicyRow> {
  const body = await request<PolicyBody>(`/api/policies/${BASELINE_POLICY_ID}`);
  const policy = body.policy;
  assert.equal(policy.activeVersionId, BASELINE_VERSION_ID, "the active version is not pv_baseline");
  const active = policy.versions.find((version) => version.id === BASELINE_VERSION_ID);
  assert.ok(active, "pv_baseline is not in the version history");
  assert.equal(active.status, "active", "pv_baseline is not active");
  return policy;
}

async function simulate(policyVersionId: string, baselineVersionId: string): Promise<SimulationBody> {
  const body = await request<SimulationBody>("/api/simulate", {
    method: "POST",
    body: JSON.stringify({
      policyVersionId,
      baselineVersionId,
      from: WINDOW.from,
      to: WINDOW.to,
    }),
  });
  assert.equal(body.decisions.length, SEEDED_TRANSACTIONS, "the replay did not cover the seed");
  assert.equal(body.dataset.rows, SEEDED_TRANSACTIONS, "the dataset block does not report 30,010 rows");
  assert.equal(body.dataset.lag, 0, "a simulation ran against a lagging analytics store");
  return body;
}

async function reset(label: string): Promise<ResetBody> {
  const startedAt = performance.now();
  const body = await request<ResetBody>("/api/data/reset", {
    method: "POST",
    body: "{}",
    timeoutMs: RESET_TIMEOUT_MS,
  });
  log(
    `${label} reset`,
    `${body.ledger.dataset.transactions} transactions, ${body.drain.featureRows} rows drained, ` +
      `${body.cleared.versions} versions removed, ${seconds(startedAt)}`,
  );

  // The reset is a state transition, not a queue kick: it answers only once
  // analytics holds the reseeded dataset.
  assert.equal(body.ok, true);
  assert.equal(body.ledger.dataset.transactions, SEEDED_TRANSACTIONS);
  assert.equal(body.ledger.dataset.seed, 1337);
  assert.equal(body.ledger.dataset.fingerprint, REFERENCE_FINGERPRINT);
  assert.equal(body.ledger.events.failed, 0, "the reseed could not publish every event");
  assert.equal(body.drain.featureRows, SEEDED_TRANSACTIONS, "the drain did not catch up");
  assert.equal(body.drain.fingerprint, REFERENCE_FINGERPRINT, "the analytics dataset is not the seed");
  assert.equal(body.drain.lag, 0, "the reset left undrained events");
  assert.equal(body.lag, 0, "the reset reported non-zero lag");
  assert.equal(body.cleared.baselineRestored, true, "the reset did not restore the seeded baseline");
  return body;
}

async function main() {
  const startedAt = performance.now();

  // 1. Health, through the proxy: simopt's own health first, then the ledger's.
  const health = await request<HealthBody>("/api/health", { timeoutMs: 30_000 });
  assert.equal(health.ok, true);
  assert.equal(health.service, "simopt");
  assert.equal(health.control, "up");
  assert.equal(health.analytics, "up");
  assert.equal(health.queue, "up");
  // The analytics store is ClickHouse: the probe is the ClickHouse connection and
  // is the same object reported under `analytics` and `clickhouse`.
  assert.equal(health.clickhouse?.ok, true, "the ClickHouse probe is not up");
  assert.equal(
    health.clickhouse?.envVar,
    "CLICKHOUSE_URL",
    "the analytics store is not probed through CLICKHOUSE_URL",
  );
  const analyticsStore = health.stores?.find((store) => store.name === "analytics");
  assert.equal(analyticsStore?.ok, true, "the analytics store is not healthy");
  assert.equal(analyticsStore?.envVar, "CLICKHOUSE_URL");
  assert.equal(health.featureRows, SEEDED_TRANSACTIONS);
  assert.equal(health.dataset?.fingerprint, REFERENCE_FINGERPRINT);
  assert.equal(health.ledger?.status, "up");
  assert.equal(health.ledger.transactions, SEEDED_TRANSACTIONS);
  assert.equal(health.lag, 0);
  log("health via the proxy", `simopt 200, ${health.featureRows} feature rows, lag ${health.lag}`);

  const ledgerHealth = await request<LedgerHealthBody>("/ledger/health", { timeoutMs: 30_000 });
  assert.equal(ledgerHealth.ok, true);
  assert.equal(ledgerHealth.service, "ledger");
  assert.equal(ledgerHealth.database, "up");
  assert.equal(ledgerHealth.queue, "up");
  assert.equal(ledgerHealth.dataset?.transactions, SEEDED_TRANSACTIONS);
  assert.equal(ledgerHealth.dataset?.fingerprint, REFERENCE_FINGERPRINT);
  log("ledger health via the proxy", `${ledgerHealth.dataset?.transactions} transactions`);

  // 2. First reset: discards whatever the sandbox held, reseeds, and drains.
  await reset("baseline");
  const baselinePolicy = await readBaselinePolicy();
  // The reset deletes every non-baseline version, so the seeded baseline is the
  // only version left — including on a stack a previous run left drafts on.
  assert.deepEqual(
    baselinePolicy.versions.map((version) => [version.id, version.status]),
    [[BASELINE_VERSION_ID, "active"]],
    "the reset did not leave exactly the seeded baseline version",
  );
  const active = baselinePolicy.versions.find(
    (version) => version.id === baselinePolicy.activeVersionId,
  );
  assert.ok(active);
  log(`active policy v${active.version}`, `${active.id} (${active.status})`);

  // 3. Baseline replay over the whole seed.
  const baseline = await simulate(active.id, active.id);
  assertRate(baseline.metrics.reviewRate, BASELINE_REVIEW_RATE, "baseline review rate");
  assertRate(baseline.metrics.badApprovalRate, BASELINE_BAD_APPROVAL_RATE, "baseline bad approvals");
  assertRate(baseline.metrics.denyRate, BASELINE_DENY_RATE, "baseline deny rate");
  assert.equal(baseline.metrics.reviewCostCents, BASELINE_REVIEW_COST_CENTS);
  log(
    "baseline simulation",
    `${baseline.decisions.length} decisions, ${percent(baseline.metrics.reviewRate)} review, ` +
      `${percent(baseline.metrics.badApprovalRate)} bad approvals, $${(baseline.metrics.reviewCostCents / 100).toFixed(0)} review cost`,
  );

  // 4. Hypothetical single-transaction evaluation (`simulate-single-transaction`):
  //    a complete context is evaluated in the request and returns every check.
  //    Nothing is persisted — the hypothetical id is still unknown to the stored
  //    row path — and the blocked category denies regardless of the time rules.
  const hypotheticalContext = {
    transactionId: "hyp_e2e_0001",
    occurredAt: "2025-03-01T23:30:00.000Z", // Saturday, after hours
    employeeId: "emp_hyp",
    employeeName: "Hypothetical Employee",
    departmentId: "dep_hyp",
    departmentName: "Hypothetical Department",
    seniority: "senior",
    employeeCountry: "US",
    merchantId: "mer_hyp",
    merchantName: "Hypothetical Merchant",
    merchantCategory: "gambling",
    merchantCountry: "US",
    approvedVendor: false,
    amountCents: 48_000,
    currency: "USD",
    hourOfDay: 23,
    dayOfWeek: 6,
    isWeekend: true,
    employeeDailySpendCents: 48_000,
    employeeMonthlySpendCents: 120_000,
    departmentMonthlySpendCents: 8_400_000,
    employeeCategoryMonthlySpendCents: 48_000,
    employeeTxnCount24h: 1,
    employeeTxnCount7d: 4,
    employeeMerchantTxnCount30d: 9,
    duplicateCount48h: 0,
    amountZscore: 0.4,
    isNewMerchant: false,
    countryMismatch: false,
    isStory: false,
  };

  const hypothetical = await request<HypotheticalEvaluationBody>("/api/evaluate", {
    method: "POST",
    body: JSON.stringify({
      policyVersionId: active.id,
      context: hypotheticalContext,
    }),
  });
  assert.equal(hypothetical.policyVersion.id, active.id, "the evaluation used another policy version");
  assert.equal(hypothetical.decision.action, "deny", "the blocked category did not deny");
  assert.equal(hypothetical.decision.evaluations.length, 12, "the check list is incomplete");
  assert.ok(
    hypothetical.decision.matched.some((hit) => hit.id === "rule.blocked_category"),
    "the blocked-category hit is missing",
  );
  const hypotheticalRow = await failure(
    `/api/evaluate?policyVersionId=${active.id}&transactionId=${hypotheticalContext.transactionId}`,
    {},
  );
  assert.equal(hypotheticalRow.status, 404, "the hypothetical transaction was persisted");
  assert.equal(hypotheticalRow.code, "TRANSACTION_NOT_FOUND");
  const unknownEvaluation = await failure("/api/evaluate", {
    method: "POST",
    body: JSON.stringify({ policyVersionId: "pv_missing", context: hypotheticalContext }),
  });
  assert.equal(unknownEvaluation.status, 404);
  assert.equal(unknownEvaluation.code, "POLICY_VERSION_NOT_FOUND");
  log(
    "hypothetical evaluation",
    `${hypothetical.decision.action}, ${hypothetical.decision.evaluations.length} checks, nothing persisted`,
  );

  // 5. Optimizer with the defaults: the three documented knobs, the default
  //    budgets, and no explicit thresholds.
  const optStartedAt = performance.now();
  const optimization = await request<OptimizationBody>("/api/optimize", {
    method: "POST",
    body: JSON.stringify({ baselineVersionId: active.id }),
  });
  assert.equal(optimization.feasibility.feasible, true, optimization.feasibility.violations.join("; "));
  assert.ok(optimization.policyDiffs.length > 0, "the candidate did not change the policy");
  assert.ok(
    optimization.candidate.all.reviewRate < baseline.metrics.reviewRate,
    "the candidate does not reduce review volume",
  );
  assert.ok(
    optimization.candidate.all.denyRate <= 0.08,
    `the candidate's deny rate ${percent(optimization.candidate.all.denyRate)} exceeds the guardrail`,
  );
  assert.equal(optimization.dataset.lag, 0);
  // The target contract is echoed: manual approvals is the default objective and
  // the caps are the documented ones.
  assert.equal(optimization.target, "review_rate", "the optimizer did not default to manual approvals");
  assert.equal(optimization.badApprovalMeasure, "rate", "the bad-approval measure is not the rate");
  assert.equal(optimization.feasibility.minTargetReduction, 0.2, "review mode did not keep the 20% minimum");
  assert.equal(optimization.maxReviewRateRelative, 0.05);
  assert.equal(optimization.maxBadApprovalRelative, 0.05);
  assert.equal(
    optimization.targetMetrics.all.baseline,
    optimization.baseline.all.reviewRate,
    "the target metrics are not the review rate",
  );
  assert.equal(optimization.targetMetrics.all.candidate, optimization.candidate.all.reviewRate);
  log(
    "optimizer (default knobs)",
    `${optimization.budget.evaluations} evaluations in ${seconds(optStartedAt)}, ` +
      `${percent(optimization.candidate.all.reviewRate)} review, ` +
      `${percent(optimization.candidate.all.badApprovalRate)} bad approvals`,
  );

  // 5b. A non-review target: review cost. The same search, a different objective —
  //     it must return the optimizer contract with the target, measure, caps, and
  //     per-split target metrics, and it is either feasible or says why not.
  const costStartedAt = performance.now();
  const costOptimization = await request<OptimizationBody>("/api/optimize", {
    method: "POST",
    body: JSON.stringify({ baselineVersionId: active.id, target: "review_cost" }),
  });
  assert.equal(costOptimization.target, "review_cost", "the target was not echoed");
  assert.equal(costOptimization.badApprovalMeasure, "rate");
  assert.equal(costOptimization.feasibility.minTargetReduction, 0.1, "the cost target did not use the 10% minimum");
  assert.equal(
    costOptimization.targetMetrics.all.baseline,
    costOptimization.baseline.all.reviewCostCents,
    "the target metrics are not the baseline review cost",
  );
  assert.equal(
    costOptimization.targetMetrics.all.candidate,
    costOptimization.candidate.all.reviewCostCents,
    "the target metrics are not the candidate review cost",
  );
  assert.equal(
    costOptimization.feasibility.feasible,
    costOptimization.feasibility.violations.length === 0,
    "feasibility and the violation list disagree",
  );
  if (costOptimization.feasibility.feasible) {
    assert.ok(
      costOptimization.candidate.all.reviewCostCents < costOptimization.baseline.all.reviewCostCents,
      "a feasible review-cost candidate does not lower the review cost",
    );
    assert.ok(
      Math.abs(
        costOptimization.score.candidate -
          (costOptimization.candidate.all.reviewCostCents /
            costOptimization.baseline.all.reviewCostCents) *
            100,
      ) < 0.001,
      "the score is not normalized to the baseline review cost",
    );
  }
  log(
    "optimizer (review cost target)",
    `${costOptimization.budget.evaluations} evaluations in ${seconds(costStartedAt)}, ` +
      `$${(costOptimization.candidate.all.reviewCostCents / 100).toFixed(0)} review cost, ` +
      `score ${costOptimization.score.candidate.toFixed(1)}, ` +
      `${costOptimization.feasibility.feasible ? "feasible" : costOptimization.feasibility.violations.join("; ")}`,
  );

  // 5c. The bad-approvals target with the amount measure: the measure is a
  //     per-run operator choice and the result must say which one it used.
  const badStartedAt = performance.now();
  const badOptimization = await request<OptimizationBody>("/api/optimize", {
    method: "POST",
    body: JSON.stringify({
      baselineVersionId: active.id,
      target: "bad_approvals",
      badApprovalMeasure: "amount",
    }),
  });
  assert.equal(badOptimization.target, "bad_approvals", "the bad-approval target was not echoed");
  assert.equal(badOptimization.badApprovalMeasure, "amount", "the measure was not echoed");
  assert.equal(
    badOptimization.targetMetrics.all.baseline,
    badOptimization.baseline.all.badApprovalAmountCents,
    "the target metrics are not the bad-approval amount",
  );
  assert.equal(
    badOptimization.feasibility.feasible,
    badOptimization.feasibility.violations.length === 0,
    "feasibility and the violation list disagree",
  );
  log(
    "optimizer (bad approvals by amount)",
    `${badOptimization.budget.evaluations} evaluations in ${seconds(badStartedAt)}, ` +
      `$${(badOptimization.candidate.all.badApprovalAmountCents / 100).toFixed(0)} bad approval amount, ` +
      `${badOptimization.feasibility.feasible ? "feasible" : badOptimization.feasibility.violations.join("; ")}`,
  );

  // 6. Accept the candidate as a draft. It is version 2 because the reset left
  //    exactly one version (the baseline).
  const policyPath = `/api/policies/${BASELINE_POLICY_ID}`;
  const draft = await request<{ version: VersionRow }>(`${policyPath}/versions`, {
    method: "POST",
    body: JSON.stringify({
      config: optimization.candidate.config,
      note: "E2E accepted candidate",
    }),
  });
  assert.equal(draft.version.status, "draft");
  assert.equal(draft.version.version, active.version + 1);
  log(`accepted draft v${draft.version.version}`, draft.version.id);

  // 7. Structural comparison of the baseline and the draft.
  const comparison = await request<{
    from: { id: string };
    to: { id: string };
    diffs: unknown[];
  }>(`${policyPath}/compare?from=${active.version}&to=${draft.version.version}`);
  assert.equal(comparison.from.id, active.id);
  assert.equal(comparison.to.id, draft.version.id);
  assert.ok(comparison.diffs.length > 0, "the draft and the baseline are structurally identical");
  log("version diff", `${comparison.diffs.length} changed parameters`);

  // 8. Replay the draft against the baseline.
  const draftRun = await simulate(draft.version.id, active.id);
  assert.ok(
    draftRun.metrics.reviewRate < baseline.metrics.reviewRate,
    "the draft does not reduce review volume",
  );
  log(
    "draft simulation",
    `${percent(draftRun.metrics.reviewRate)} review, ${percent(draftRun.metrics.badApprovalRate)} bad approvals`,
  );

  // 9. Activation contract: unknown → 404, the already-active version → 200 with
  //    no write, the draft → 200 (archiving the baseline), the archived version
  //    → 400.
  const activatePath = `${policyPath}/activate`;

  const unknown = await failure(activatePath, {
    method: "POST",
    body: JSON.stringify({ versionId: "pv_missing" }),
  });
  assert.equal(unknown.status, 404);
  assert.equal(unknown.code, "POLICY_VERSION_NOT_FOUND");
  log("activation rejects an unknown version", "404 POLICY_VERSION_NOT_FOUND");

  const idempotent = await request<PolicyBody>(activatePath, {
    method: "POST",
    body: JSON.stringify({ versionId: active.id }),
  });
  assert.equal(idempotent.policy.activeVersionId, active.id);
  assert.equal(
    idempotent.policy.versions.find((version) => version.id === active.id)?.status,
    "active",
  );
  log("activation is idempotent for the active baseline");

  const activation = await request<PolicyBody>(activatePath, {
    method: "POST",
    body: JSON.stringify({ versionId: draft.version.id }),
  });
  assert.equal(activation.policy.activeVersionId, draft.version.id);
  const activated = activation.policy.versions.find((version) => version.id === draft.version.id);
  assert.equal(activated?.status, "active");
  assert.equal(
    activation.policy.versions.find((version) => version.id === active.id)?.status,
    "archived",
    "activating the draft did not archive the baseline",
  );
  log(`activated v${draft.version.version}`, "the baseline is archived");

  const archived = await failure(activatePath, {
    method: "POST",
    body: JSON.stringify({ versionId: active.id }),
  });
  assert.equal(archived.status, 400);
  assert.equal(archived.code, "VERSION_NOT_ACTIVATABLE");
  log("activation rejects the archived baseline", "400 VERSION_NOT_ACTIVATABLE");

  // 10. The policy list reports the activated draft, and the active-policy replay
  //    is the draft's.
  const listed = await request<PoliciesBody>("/api/policies");
  const listedPolicy = listed.policies.find((policy) => policy.id === BASELINE_POLICY_ID);
  assert.equal(listedPolicy?.activeVersionId, draft.version.id);
  assert.equal(
    listedPolicy?.versions.find((version) => version.id === draft.version.id)?.status,
    "active",
  );
  const activeRun = await simulate(draft.version.id, active.id);
  assert.ok(activeRun.metrics.reviewRate < baseline.metrics.reviewRate);
  log("active-policy simulation", `${percent(activeRun.metrics.reviewRate)} review`);

  // 11. Rename contract (`edit-policy-name`): the name is policy-level
  //     metadata. A valid PATCH trims and stores it — creating, activating, and
  //     modifying no version — and the detail and list reads return it. The
  //     name rule is the 400 answer, an unknown policy the 404 one. The original
  //     name is restored so the final reset starts from the seeded identity.
  const beforeRename = await request<PolicyBody>(policyPath);
  const originalName = beforeRename.policy.name;
  const renamedName = `${originalName} (renamed)`;
  // Every version's identity, lifecycle status, and configuration hash: a rename
  // must leave all three untouched.
  const versionsBefore = beforeRename.policy.versions.map((version) => [
    version.id,
    version.status,
    version.configHash,
  ]);

  const renamed = await request<PolicyBody>(policyPath, {
    method: "PATCH",
    body: JSON.stringify({ name: `  ${renamedName}  ` }),
  });
  assert.equal(renamed.policy.name, renamedName, "the trimmed name was not stored");
  assert.equal(
    renamed.policy.activeVersionId,
    beforeRename.policy.activeVersionId,
    "renaming moved the active pointer",
  );
  assert.deepEqual(
    renamed.policy.versions.map((version) => [version.id, version.status, version.configHash]),
    versionsBefore,
    "renaming created, activated, or modified a version",
  );

  const renamedDetail = await request<PolicyBody>(policyPath);
  assert.equal(renamedDetail.policy.name, renamedName, "the detail read did not return the new name");
  const renamedList = await request<PoliciesBody>("/api/policies");
  assert.equal(
    renamedList.policies.find((policy) => policy.id === BASELINE_POLICY_ID)?.name,
    renamedName,
    "the policy list did not return the new name",
  );
  log("rename", `${JSON.stringify(originalName)} -> ${JSON.stringify(renamedName)}`);

  const emptyName = await failure(policyPath, {
    method: "PATCH",
    body: JSON.stringify({ name: "   " }),
  });
  assert.equal(emptyName.status, 400);
  assert.equal(emptyName.code, "INVALID_PAYLOAD");

  const longName = await failure(policyPath, {
    method: "PATCH",
    body: JSON.stringify({ name: "n".repeat(81) }),
  });
  assert.equal(longName.status, 400);
  assert.equal(longName.code, "INVALID_PAYLOAD");

  const unknownPolicy = await failure("/api/policies/pol_missing", {
    method: "PATCH",
    body: JSON.stringify({ name: "Nope" }),
  });
  assert.equal(unknownPolicy.status, 404);
  assert.equal(unknownPolicy.code, "POLICY_NOT_FOUND");
  log("rename rejections", "400 INVALID_PAYLOAD (empty, 81 chars), 404 POLICY_NOT_FOUND");

  const restoredName = await request<PolicyBody>(policyPath, {
    method: "PATCH",
    body: JSON.stringify({ name: originalName }),
  });
  assert.equal(restoredName.policy.name, originalName, "the original name was not restored");
  assert.equal(
    restoredName.policy.activeVersionId,
    beforeRename.policy.activeVersionId,
    "restoring the name moved the active pointer",
  );
  assert.deepEqual(
    restoredName.policy.versions.map((version) => [version.id, version.status, version.configHash]),
    versionsBefore,
    "restoring the name changed the version history",
  );
  log("restored the policy name", JSON.stringify(originalName));

  // 12. Final reset: the dataset **and** the baseline policy come back, so the
  //     activated draft must be gone and `pv_baseline` active again.
  await reset("final");
  const restored = await request<PolicyBody>(`/api/policies/${BASELINE_POLICY_ID}`);
  assert.equal(restored.policy.activeVersionId, BASELINE_VERSION_ID);
  assert.deepEqual(
    restored.policy.versions.map((version) => [version.id, version.status]),
    [[BASELINE_VERSION_ID, "active"]],
    "the final reset did not remove the activated draft",
  );
  log("reset back to the seeded baseline", `${restored.policy.versions.length} version, pv_baseline active`);

  const restoredHealth = await request<HealthBody>("/api/health", { timeoutMs: 30_000 });
  assert.equal(restoredHealth.lag, 0);
  assert.equal(restoredHealth.featureRows, SEEDED_TRANSACTIONS);
  assert.equal(restoredHealth.dataset?.fingerprint, REFERENCE_FINGERPRINT);
  assert.equal(restoredHealth.clickhouse?.ok, true, "ClickHouse is not healthy after the reset");

  // The data summary is the ClickHouse read model the dashboard and the data
  // screen render: `FINAL` rows, the derived fingerprint, and the restored
  // baseline policy, with no lag left behind.
  const summary = await request<SummaryBody>("/api/data/summary");
  assert.equal(summary.featureRows, SEEDED_TRANSACTIONS, "the summary does not report 30,010 rows");
  assert.equal(summary.dataset?.rowCount, SEEDED_TRANSACTIONS);
  assert.equal(summary.dataset?.fingerprint, REFERENCE_FINGERPRINT);
  assert.equal(summary.lag, 0, "the summary reports undrained events after the reset");
  assert.equal(summary.policy?.id, BASELINE_POLICY_ID);
  assert.equal(
    summary.policy?.activeVersion?.id,
    BASELINE_VERSION_ID,
    "the summary does not report the restored baseline as active",
  );
  log(
    "data summary",
    `${summary.featureRows} ClickHouse rows, lag ${summary.lag}, ${summary.policy?.activeVersion?.id} active`,
  );

  // The restored baseline is the seeded one, not just a row with the right id:
  // the replay reproduces the baseline metrics exactly.
  const restoredRun = await simulate(BASELINE_VERSION_ID, BASELINE_VERSION_ID);
  assert.equal(restoredRun.metrics.reviewRate, baseline.metrics.reviewRate);
  assert.equal(restoredRun.metrics.badApprovalRate, baseline.metrics.badApprovalRate);
  assert.equal(restoredRun.metrics.denyRate, baseline.metrics.denyRate);
  assert.equal(restoredRun.metrics.reviewCostCents, baseline.metrics.reviewCostCents);
  log("restored baseline replay", `${percent(restoredRun.metrics.reviewRate)} review, lag ${restoredHealth.lag}`);

  console.log(`\nGolden path passed in ${seconds(startedAt)}.`);
}

main().catch((error) => {
  console.error("\nGolden path failed.");
  console.error(error);
  process.exitCode = 1;
});
