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
 *   GET    /ledger/master-data                  seeded master data for the manual builder
 *   POST   /ledger/transactions                 one manual transaction; consumed into a feature row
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
 *   POST   /api/policies/:id/versions           a named editor version; assert its metadata
 *   PATCH  /api/policies/:id                    404: the policy-level rename is gone
 *   POST   /api/policies/:id/activate           activate the named version; policy name unchanged
 *   POST   /api/policies/:id/versions/activate  Save and Activate: one new active version, previous archived
 *   GET    /api/policies, /api/data/summary     the dashboard/simulator default to the new active version
 *   POST   /api/policies/:id/versions           the draft path after Save and Activate still does not activate
 *   POST   /api/data/reset                      back to the seeded baseline metadata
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
const SEEDED_EMPLOYEES = 107;
const SEEDED_MERCHANTS = 207;
const SEEDED_DEPARTMENTS = 8;
const REFERENCE_FINGERPRINT = "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb";

/** The seeded baseline policy identity (`npm run db:seed:simopt`). */
const BASELINE_POLICY_ID = "pol_corp_spend";
const BASELINE_POLICY_NAME = "Corporate spend policy";
const BASELINE_VERSION_ID = "pv_baseline";
const BASELINE_VERSION_NAME = "Baseline";
const BASELINE_VERSION_DESCRIPTION = "Baseline policy for corporate spend.";

/** The explicit metadata the optimizer accept and the editor step send. */
const OPTIMIZER_VERSION_NAME = "Optimizer candidate";
const OPTIMIZER_VERSION_DESCRIPTION = "Accepted optimizer candidate";
const EDITOR_VERSION_NAME = "Named editor draft";
const EDITOR_VERSION_DESCRIPTION = "A version created through the editor API.";
/** The Save and Activate step (`save-and-activate-version`). */
const SAVE_ACTIVATE_VERSION_NAME = "Save and activate";
const SAVE_ACTIVATE_VERSION_DESCRIPTION = "Applied to the live policy in one step.";
const POST_ACTIVATE_DRAFT_NAME = "Draft after save and activate";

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
  /** Assert the success status (201 for a create, 200 for a read). */
  expectStatus?: number;
}

/** One JSON request through the web proxy; throws with the service envelope on failure. */
async function request<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const { timeoutMs = REQUEST_TIMEOUT_MS, expectStatus, ...init } = options;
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
  if (expectStatus !== undefined && response.status !== expectStatus) {
    throw new Error(`${path} -> ${response.status}, expected ${expectStatus}`);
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
  name: string;
  description: string | null;
  status: string;
  configHash: string;
}

interface PolicyRow {
  id: string;
  /** Stable policy identity; version metadata never changes it. */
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
  decisions: { transactionId: string; action: string }[];
  dataset: { rows: number; lag: number | null; ingest: { processedEventCount: number } };
}

interface SummaryBody {
  dataset: { fingerprint: string; rowCount: number } | null;
  labels: {
    labelAsOf: string;
    labeledRows: number;
    unknownRows: number;
    coverage: number;
  } | null;
  policy: {
    id: string;
    name: string;
    activeVersion: { id: string; name: string; description: string | null } | null;
  } | null;
  transactions: { count: number; amountCents: number; lastAt: string | null };
  featureRows: number;
  ledger: { status: string; transactions: number | null };
  lag: number | null;
}

interface MasterDataRow {
  id: string;
  name: string;
}

interface MasterDataBody {
  departments: MasterDataRow[];
  employees: {
    id: string;
    name: string;
    departmentId: string;
    departmentName: string;
    seniority: string;
    country: string;
  }[];
  merchants: {
    id: string;
    name: string;
    category: string;
    country: string;
    approvedVendor: boolean;
  }[];
}

interface IngestAcceptedBody {
  accepted: number;
  rejected: number;
}

interface StoredEvaluationBody {
  row: {
    transactionId: string;
    riskOutcome: string;
    riskType: string;
    outcomeSource: string;
    labelMaturedAt: string;
    riskScore: number;
  };
  decision: { action: string };
  policyVersion: { id: string; version: number; status: string };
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

/** Read the baseline policy, requiring the seeded identity, version, and metadata. */
async function readBaselinePolicy(): Promise<PolicyRow> {
  const body = await request<PolicyBody>(`/api/policies/${BASELINE_POLICY_ID}`);
  const policy = body.policy;
  assert.equal(policy.name, BASELINE_POLICY_NAME, "the stable policy name is not the seeded one");
  assert.equal(policy.activeVersionId, BASELINE_VERSION_ID, "the active version is not pv_baseline");
  const active = policy.versions.find((version) => version.id === BASELINE_VERSION_ID);
  assert.ok(active, "pv_baseline is not in the version history");
  assert.equal(active.status, "active", "pv_baseline is not active");
  assert.equal(active.name, BASELINE_VERSION_NAME, "the baseline version name is not the seeded one");
  assert.equal(
    active.description,
    BASELINE_VERSION_DESCRIPTION,
    "the baseline version description is not the seeded one",
  );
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

/**
 * Wait for the consumer to apply the queued manual event.
 *
 * `POST /ledger/transactions` answers once the ledger has committed and published.
 * The consumer applies the event in its own process, so between those two moments
 * the data summary reports a ledger count one higher than the feature-row count:
 * that difference *is* the accepted-but-not-yet-consumed state. The step polls the
 * summary (bounded) instead of assuming a synchronous drain; the product exposes
 * no polling contract and the builder does not wait, but a test may.
 */
async function waitForCaughtUp(label: string, timeoutMs = 90_000): Promise<SummaryBody> {
  const startedAt = performance.now();
  for (;;) {
    const summary = await request<SummaryBody>("/api/data/summary", { timeoutMs: 30_000 });
    if (summary.lag === 0) {
      return summary;
    }
    if (performance.now() - startedAt > timeoutMs) {
      throw new Error(
        `${label}: lag stayed at ${summary.lag} for ${Math.round(timeoutMs / 1000)} s; ` +
          "the consumer did not apply the event",
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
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
      name: OPTIMIZER_VERSION_NAME,
      description: OPTIMIZER_VERSION_DESCRIPTION,
    }),
  });
  assert.equal(draft.version.status, "draft");
  assert.equal(draft.version.version, active.version + 1);
  // The optimizer accept sends explicit version metadata; the stable policy name
  // is not part of the request and cannot change here.
  assert.equal(draft.version.name, OPTIMIZER_VERSION_NAME, "the accepted draft lost its version name");
  assert.equal(
    draft.version.description,
    OPTIMIZER_VERSION_DESCRIPTION,
    "the accepted draft lost its version description",
  );
  log(`accepted draft v${draft.version.version}`, `${draft.version.name} · ${draft.version.id}`);

  // 7. Structural comparison of the baseline and the draft.
  const comparison = await request<{
    from: { id: string; name: string; description: string | null };
    to: { id: string; name: string; description: string | null };
    diffs: unknown[];
  }>(`${policyPath}/compare?from=${active.version}&to=${draft.version.version}`);
  assert.equal(comparison.from.id, active.id);
  assert.equal(comparison.to.id, draft.version.id);
  assert.equal(comparison.from.name, BASELINE_VERSION_NAME, "the compare lost the from version name");
  assert.equal(comparison.to.name, OPTIMIZER_VERSION_NAME, "the compare lost the to version name");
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
  assert.equal(activation.policy.name, BASELINE_POLICY_NAME, "activation changed the stable policy name");
  assert.equal(activation.policy.activeVersionId, draft.version.id);
  const activated = activation.policy.versions.find((version) => version.id === draft.version.id);
  assert.equal(activated?.status, "active");
  assert.equal(activated?.name, OPTIMIZER_VERSION_NAME, "activation changed the version name");
  assert.equal(
    activated?.description,
    OPTIMIZER_VERSION_DESCRIPTION,
    "activation changed the version description",
  );
  assert.equal(
    activation.policy.versions.find((version) => version.id === active.id)?.status,
    "archived",
    "activating the draft did not archive the baseline",
  );
  log(`activated v${draft.version.version}`, `${activated?.name} · the baseline is archived`);

  const archived = await failure(activatePath, {
    method: "POST",
    body: JSON.stringify({ versionId: active.id }),
  });
  assert.equal(archived.status, 400);
  assert.equal(archived.code, "VERSION_NOT_ACTIVATABLE");
  log("activation rejects the archived baseline", "400 VERSION_NOT_ACTIVATABLE");

  // 10. The policy list reports the activated draft, its version metadata, and
  //     the unchanged stable policy name; the active-policy replay is the draft's.
  const listed = await request<PoliciesBody>("/api/policies");
  const listedPolicy = listed.policies.find((policy) => policy.id === BASELINE_POLICY_ID);
  assert.equal(listedPolicy?.name, BASELINE_POLICY_NAME, "the list lost the stable policy name");
  assert.equal(listedPolicy?.activeVersionId, draft.version.id);
  const listedActive = listedPolicy?.versions.find((version) => version.id === draft.version.id);
  assert.equal(listedActive?.status, "active");
  assert.equal(listedActive?.name, OPTIMIZER_VERSION_NAME, "the list lost the active version name");
  assert.equal(
    listedActive?.description,
    OPTIMIZER_VERSION_DESCRIPTION,
    "the list lost the active version description",
  );
  assert.equal(
    listedPolicy?.versions.find((version) => version.id === active.id)?.name,
    BASELINE_VERSION_NAME,
    "the list lost the archived baseline version name",
  );
  const activeRun = await simulate(draft.version.id, active.id);
  assert.ok(activeRun.metrics.reviewRate < baseline.metrics.reviewRate);
  log("active-policy simulation", `${percent(activeRun.metrics.reviewRate)} review`);

  // 11. Version metadata contract (`version-policy-metadata`): the policy name is
  //     stable and has no rename path; version metadata is created with each
  //     version and follows activation.
  const renamed = await failure(policyPath, {
    method: "PATCH",
    body: JSON.stringify({ name: "Renamed policy" }),
  });
  assert.equal(renamed.status, 404, "PATCH /api/policies/:id still exists");
  log("policy-level rename is gone", "404 PATCH /api/policies/:id");

  // The activated optimizer draft is visible in the detail read with its own
  // metadata, while the policy name is unchanged.
  const activatedDetail = await request<PolicyBody>(policyPath);
  assert.equal(activatedDetail.policy.name, BASELINE_POLICY_NAME, "activation changed the policy name");
  const activatedOptimizer = activatedDetail.policy.versions.find(
    (version) => version.id === draft.version.id,
  );
  assert.equal(activatedOptimizer?.status, "active");
  assert.equal(activatedOptimizer?.name, OPTIMIZER_VERSION_NAME);
  assert.equal(activatedOptimizer?.description, OPTIMIZER_VERSION_DESCRIPTION);
  log(
    "optimizer draft metadata",
    `${OPTIMIZER_VERSION_NAME} · ${JSON.stringify(OPTIMIZER_VERSION_DESCRIPTION)}`,
  );

  // Create a named version through the editor's endpoint. It stays a draft and
  // the policy name does not move.
  const editorDraft = await request<{ version: VersionRow }>(`${policyPath}/versions`, {
    method: "POST",
    body: JSON.stringify({
      config: optimization.candidate.config,
      name: `  ${EDITOR_VERSION_NAME}  `,
      description: EDITOR_VERSION_DESCRIPTION,
    }),
  });
  assert.equal(editorDraft.version.status, "draft");
  assert.equal(editorDraft.version.version, draft.version.version + 1);
  assert.equal(editorDraft.version.name, EDITOR_VERSION_NAME, "the editor version name was not trimmed");
  assert.equal(editorDraft.version.description, EDITOR_VERSION_DESCRIPTION);
  log(`named editor version v${editorDraft.version.version}`, editorDraft.version.name);

  const withEditorDraft = await request<PolicyBody>(policyPath);
  assert.equal(withEditorDraft.policy.name, BASELINE_POLICY_NAME, "a version create changed the policy name");
  assert.equal(
    withEditorDraft.policy.activeVersionId,
    draft.version.id,
    "a version create activated the draft",
  );
  const editorHistory = withEditorDraft.policy.versions.find(
    (version) => version.id === editorDraft.version.id,
  );
  assert.equal(editorHistory?.status, "draft");
  assert.equal(editorHistory?.name, EDITOR_VERSION_NAME);
  assert.equal(editorHistory?.description, EDITOR_VERSION_DESCRIPTION);

  // Invalid metadata is the standard 400 and creates nothing.
  for (const [label, payload] of [
    ["missing name", { config: optimization.candidate.config }],
    ["empty name", { config: optimization.candidate.config, name: "   " }],
    ["81-character name", { config: optimization.candidate.config, name: "n".repeat(81) }],
    [
      "501-character description",
      { config: optimization.candidate.config, name: "Too long", description: "d".repeat(501) },
    ],
  ] as const) {
    const rejected = await failure(`${policyPath}/versions`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    assert.equal(rejected.status, 400, `version metadata (${label}) was accepted`);
    assert.equal(rejected.code, "INVALID_PAYLOAD");
  }
  log("version metadata rejections", "400 INVALID_PAYLOAD (missing/empty/81/501)");

  // Activate the named version: the version display changes and the stable policy
  // name does not.
  const editorActivation = await request<PolicyBody>(activatePath, {
    method: "POST",
    body: JSON.stringify({ versionId: editorDraft.version.id }),
  });
  assert.equal(editorActivation.policy.name, BASELINE_POLICY_NAME, "activation changed the policy name");
  assert.equal(editorActivation.policy.activeVersionId, editorDraft.version.id);
  const editorActive = editorActivation.policy.versions.find(
    (version) => version.id === editorDraft.version.id,
  );
  assert.equal(editorActive?.status, "active");
  assert.equal(editorActive?.name, EDITOR_VERSION_NAME);
  assert.equal(editorActive?.description, EDITOR_VERSION_DESCRIPTION);
  assert.equal(
    editorActivation.policy.versions.find((version) => version.id === draft.version.id)?.status,
    "archived",
    "activating the editor version did not archive the optimizer draft",
  );
  log(
    "activated the named editor version",
    `${editorActive?.name} · policy name unchanged`,
  );

  const activatedSummary = await request<SummaryBody>("/api/data/summary");
  assert.equal(activatedSummary.policy?.name, BASELINE_POLICY_NAME);
  assert.equal(activatedSummary.policy?.activeVersion?.id, editorDraft.version.id);
  assert.equal(activatedSummary.policy?.activeVersion?.name, EDITOR_VERSION_NAME);
  assert.equal(activatedSummary.policy?.activeVersion?.description, EDITOR_VERSION_DESCRIPTION);
  log(
    "summary version metadata",
    `${activatedSummary.policy?.name} · ${activatedSummary.policy?.activeVersion?.name}`,
  );

  // 12. Save and Activate (`save-and-activate-version`): the editor's combined
  //     action validates the same version-create payload, creates one new version
  //     already active, archives the previous active, and moves the policy pointer
  //     in one control transaction. The dashboard and simulator default to it.
  const saveAndActivateConfig = optimization.candidate.config;
  const beforeSaveAndActivate = await request<PolicyBody>(policyPath);
  const previousActiveId = beforeSaveAndActivate.policy.activeVersionId;
  const previousVersionCount = beforeSaveAndActivate.policy.versions.length;

  // A rejected payload and an unknown policy create nothing and move no pointer.
  const invalidSaveAndActivate = await failure(`${policyPath}/versions/activate`, {
    method: "POST",
    body: JSON.stringify({ config: saveAndActivateConfig, name: "   " }),
  });
  assert.equal(invalidSaveAndActivate.status, 400, "Save and Activate accepted an empty version name");
  assert.equal(invalidSaveAndActivate.code, "INVALID_PAYLOAD");
  const unknownSaveAndActivate = await failure("/api/policies/pol_missing/versions/activate", {
    method: "POST",
    body: JSON.stringify({ config: saveAndActivateConfig, name: SAVE_ACTIVATE_VERSION_NAME }),
  });
  assert.equal(unknownSaveAndActivate.status, 404);
  assert.equal(unknownSaveAndActivate.code, "POLICY_NOT_FOUND");
  const afterFailedSaves = await request<PolicyBody>(policyPath);
  assert.equal(
    afterFailedSaves.policy.activeVersionId,
    previousActiveId,
    "a failed Save and Activate moved the active pointer",
  );
  assert.equal(
    afterFailedSaves.policy.versions.length,
    previousVersionCount,
    "a failed Save and Activate created a version",
  );
  log(
    "Save and Activate failures",
    "400 INVALID_PAYLOAD, 404 POLICY_NOT_FOUND · no version, no pointer change",
  );

  const live = await request<{ version: VersionRow; policy: PolicyRow }>(
    `${policyPath}/versions/activate`,
    {
      method: "POST",
      expectStatus: 201,
      body: JSON.stringify({
        config: saveAndActivateConfig,
        name: `  ${SAVE_ACTIVATE_VERSION_NAME}  `,
        description: SAVE_ACTIVATE_VERSION_DESCRIPTION,
      }),
    },
  );
  assert.equal(live.version.status, "active", "Save and Activate did not create an active version");
  assert.equal(live.version.version, editorDraft.version.version + 1);
  assert.equal(live.version.name, SAVE_ACTIVATE_VERSION_NAME, "the new version name was not trimmed/stored");
  assert.equal(live.version.description, SAVE_ACTIVATE_VERSION_DESCRIPTION);
  assert.equal(live.policy.activeVersionId, live.version.id, "the policy pointer is not the new version");
  assert.equal(live.policy.name, BASELINE_POLICY_NAME, "Save and Activate changed the stable policy name");
  // Exactly one active version, and the previous active is archived in the same write.
  assert.deepEqual(
    live.policy.versions.filter((version) => version.status === "active").map((version) => version.id),
    [live.version.id],
    "Save and Activate did not leave exactly one active version",
  );
  assert.equal(
    live.policy.versions.find((version) => version.id === editorDraft.version.id)?.status,
    "archived",
    "Save and Activate did not archive the previous active version",
  );
  // One new version and nothing else: no intermediate draft, no rewritten version.
  assert.equal(live.policy.versions.length, previousVersionCount + 1, "Save and Activate wrote more than one version");
  const untouchedPrevious = live.policy.versions.find((version) => version.id === editorDraft.version.id);
  assert.equal(untouchedPrevious?.name, EDITOR_VERSION_NAME, "Save and Activate rewrote the previous version");
  assert.equal(
    untouchedPrevious?.description,
    EDITOR_VERSION_DESCRIPTION,
    "Save and Activate rewrote the previous version description",
  );
  assert.equal(
    untouchedPrevious?.configHash,
    editorDraft.version.configHash,
    "Save and Activate rewrote the previous version configuration",
  );
  log(
    `saved and activated v${live.version.version}`,
    `${live.version.name} · previous active archived · policy name unchanged`,
  );

  // The dashboard (summary) and the simulator (the active pointer of the policy
  // list, which is how the simulator picks its default) follow the new version.
  const liveSummary = await request<SummaryBody>("/api/data/summary");
  assert.equal(liveSummary.policy?.name, BASELINE_POLICY_NAME);
  assert.equal(liveSummary.policy?.activeVersion?.id, live.version.id, "the dashboard is not on the new active version");
  assert.equal(liveSummary.policy?.activeVersion?.name, SAVE_ACTIVATE_VERSION_NAME);
  assert.equal(liveSummary.policy?.activeVersion?.description, SAVE_ACTIVATE_VERSION_DESCRIPTION);
  const liveListed = await request<PoliciesBody>("/api/policies");
  const liveListedPolicy = liveListed.policies.find((policy) => policy.id === BASELINE_POLICY_ID);
  assert.equal(
    liveListedPolicy?.activeVersionId,
    live.version.id,
    "the simulator default is not the new active version",
  );
  log(
    "dashboard and simulator default",
    `${liveSummary.policy?.activeVersion?.id} · ${liveListedPolicy?.activeVersionId}`,
  );

  // The draft path is unchanged: a version saved after Save and Activate is a
  // draft and does not move the pointer.
  const postActivateDraft = await request<{ version: VersionRow }>(`${policyPath}/versions`, {
    method: "POST",
    expectStatus: 201,
    body: JSON.stringify({ config: saveAndActivateConfig, name: POST_ACTIVATE_DRAFT_NAME }),
  });
  assert.equal(postActivateDraft.version.status, "draft", "the draft path created an active version");
  const afterDraft = await request<PolicyBody>(policyPath);
  assert.equal(
    afterDraft.policy.activeVersionId,
    live.version.id,
    "saving a draft activated it after Save and Activate",
  );
  assert.equal(
    afterDraft.policy.versions.find((version) => version.id === postActivateDraft.version.id)?.status,
    "draft",
  );
  log("draft path after Save and Activate", `${postActivateDraft.version.id} stays a draft`);

  // 13. Manual transaction (`manual-transaction`): the data screen's builder
  //     reads the ledger's seeded master data, posts exactly one transaction
  //     through the unchanged intake, and the pipeline consumes it into one
  //     unlabeled feature row. Accepted and consumed are different states — lag is
  //     what separates them — and the reset at the end removes the row again.
  const masterData = await request<MasterDataBody>("/ledger/master-data", { timeoutMs: 30_000 });
  assert.equal(masterData.departments.length, SEEDED_DEPARTMENTS, "the master-data read lost departments");
  assert.equal(masterData.employees.length, SEEDED_EMPLOYEES, "the master-data read lost employees");
  assert.equal(masterData.merchants.length, SEEDED_MERCHANTS, "the master-data read lost merchants");
  const employee = masterData.employees[0];
  const merchant = masterData.merchants[0];
  assert.ok(employee !== undefined && merchant !== undefined, "the master-data read returned no selectable row");
  // Every field the builder puts in the payload is present.
  for (const field of ["id", "name", "departmentId", "departmentName", "seniority", "country"] as const) {
    assert.ok(employee[field].length > 0, `the master-data employee is missing ${field}`);
  }
  assert.ok(merchant.category.length > 0 && merchant.country.length > 0, "the merchant is incomplete");
  assert.equal(typeof merchant.approvedVendor, "boolean", "the merchant lost its approved-vendor flag");
  // The listing is read-only: no write verb is exposed on it.
  const masterDataWrite = await failure("/ledger/master-data", {
    method: "POST",
    body: JSON.stringify({ employees: [] }),
  });
  assert.equal(masterDataWrite.status, 404, "POST /ledger/master-data is a write path");
  log(
    "master data via the proxy",
    `${masterData.departments.length} departments, ${masterData.employees.length} employees, ` +
      `${masterData.merchants.length} merchants, read-only`,
  );

  const beforeManual = await request<SummaryBody>("/api/data/summary");
  assert.equal(beforeManual.ledger.transactions, SEEDED_TRANSACTIONS, "the ledger is not at the seeded size");
  assert.equal(beforeManual.featureRows, SEEDED_TRANSACTIONS, "the analytics store is not at the seeded size");
  assert.equal(beforeManual.lag, 0, "the pipeline was behind before the manual transaction");
  assert.ok(beforeManual.labels !== null, "the summary reported no label coverage");

  // One transaction, in the ledger's intake contract, with no label field: the
  // ledger applies `unknown` / `none` / `pending` and the row is never clean/bad.
  const manualId = `txn_manual_e2e_${Date.now().toString(36)}`;
  const manualOccurredAt = "2025-12-15T10:00:00.000Z";
  const accepted = await request<IngestAcceptedBody>("/ledger/transactions", {
    method: "POST",
    expectStatus: 201,
    body: JSON.stringify({
      transactions: [
        {
          id: manualId,
          occurredAt: manualOccurredAt,
          amountCents: 12_345,
          currency: "USD",
          description: "Manual e2e transaction",
          isStory: false,
          employee: {
            id: employee.id,
            name: employee.name,
            departmentId: employee.departmentId,
            departmentName: employee.departmentName,
            seniority: employee.seniority,
            country: employee.country,
          },
          merchant: {
            id: merchant.id,
            name: merchant.name,
            category: merchant.category,
            country: merchant.country,
            approvedVendor: merchant.approvedVendor,
          },
        },
      ],
    }),
  });
  assert.equal(accepted.accepted, 1, "the ledger did not accept the manual transaction");
  assert.equal(accepted.rejected, 0, "the ledger rejected the manual transaction");
  log("manual transaction accepted", `${manualId} · ${manualOccurredAt} · 12345 USD`);

  // Accepted ≠ consumed: the ledger count grew immediately; the feature row exists
  // only once lag reaches zero. While lag is non-zero the row must not be readable.
  const afterAccept = await request<SummaryBody>("/api/data/summary");
  assert.equal(
    afterAccept.ledger.transactions,
    SEEDED_TRANSACTIONS + 1,
    "the ledger total did not grow by one after the accepted transaction",
  );
  assert.equal(
    afterAccept.featureRows + (afterAccept.lag ?? 0),
    SEEDED_TRANSACTIONS + 1,
    "the feature-row count and lag do not account for the accepted transaction",
  );
  const pendingAtAccept = (afterAccept.lag ?? 0) > 0;
  if (pendingAtAccept) {
    const notYet = await failure(
      `/api/evaluate?policyVersionId=${live.version.id}&transactionId=${manualId}`,
      {},
    );
    assert.equal(notYet.status, 404, "the manual feature row was readable before lag reached zero");
    assert.equal(notYet.code, "TRANSACTION_NOT_FOUND");
    log("accepted, not yet consumed", `lag ${afterAccept.lag}, the feature row does not exist yet`);
  } else {
    log("accepted and already consumed", `lag 0, ${afterAccept.featureRows} feature rows`);
  }

  const consumed = await waitForCaughtUp("manual transaction consumption");
  assert.equal(consumed.lag, 0, "the consumer did not catch up after the manual transaction");
  assert.equal(
    consumed.featureRows,
    SEEDED_TRANSACTIONS + 1,
    "the manual transaction did not become exactly one feature row",
  );
  assert.equal(consumed.ledger.transactions, SEEDED_TRANSACTIONS + 1);
  assert.equal(consumed.transactions.count, SEEDED_TRANSACTIONS + 1);
  log("manual transaction consumed", `${consumed.featureRows} feature rows, lag ${consumed.lag}`);

  // The stored row is unlabeled: no fabricated outcome, no invented risk score.
  const storedManual = await request<StoredEvaluationBody>(
    `/api/evaluate?policyVersionId=${live.version.id}&transactionId=${manualId}`,
  );
  assert.equal(storedManual.row.transactionId, manualId, "the evaluated row is not the manual transaction");
  assert.equal(storedManual.row.riskOutcome, "unknown", "the manual row was labeled at intake");
  assert.equal(storedManual.row.riskType, "none", "the manual row invented a risk type");
  assert.equal(storedManual.row.outcomeSource, "pending", "the manual row invented an outcome source");
  assert.equal(storedManual.row.riskScore, 0, "the manual row invented a risk score");
  log(
    "manual feature row is unlabeled",
    `${storedManual.row.riskOutcome}/${storedManual.row.outcomeSource}, decision ${storedManual.decision.action}`,
  );

  // Label coverage: the manual row is unknown, never clean or bad.
  const beforeLabels = beforeManual.labels;
  const afterLabels = consumed.labels;
  assert.ok(beforeLabels !== null && afterLabels !== null);
  assert.equal(
    afterLabels.labeledRows,
    beforeLabels.labeledRows,
    "the unlabeled manual row was counted as labeled",
  );
  assert.equal(
    afterLabels.unknownRows,
    beforeLabels.unknownRows + 1,
    "the manual row is not reported as unknown",
  );
  log(
    "label coverage",
    `${afterLabels.labeledRows} labeled, ${afterLabels.unknownRows} unknown (was ${beforeLabels.unknownRows})`,
  );

  // It is available to a simulation that selects its range.
  const manualReplay = await request<SimulationBody>("/api/simulate", {
    method: "POST",
    body: JSON.stringify({
      policyVersionId: live.version.id,
      baselineVersionId: active.id,
      from: "2025-12-01T00:00:00.000Z",
      to: "2025-12-31T23:59:59.999Z",
    }),
  });
  assert.equal(manualReplay.decisions.length, 1, "the simulation range did not select exactly the manual row");
  assert.equal(manualReplay.decisions[0]?.transactionId, manualId, "the simulation did not evaluate the manual row");
  assert.equal(manualReplay.dataset.lag, 0);
  log(
    "manual transaction in a simulation",
    `${manualReplay.decisions.length} decision, ${manualReplay.decisions[0]?.action}`,
  );

  // One id, one row: re-posting it is a duplicate reject, which is why the form
  // mints a new id for every submission.
  const duplicate = await request<IngestAcceptedBody>("/ledger/transactions", {
    method: "POST",
    expectStatus: 201,
    body: JSON.stringify({
      transactions: [
        {
          id: manualId,
          occurredAt: manualOccurredAt,
          amountCents: 12_345,
          currency: "USD",
          description: "Manual e2e transaction",
          employee: {
            id: employee.id,
            name: employee.name,
            departmentId: employee.departmentId,
            departmentName: employee.departmentName,
            seniority: employee.seniority,
            country: employee.country,
          },
          merchant: {
            id: merchant.id,
            name: merchant.name,
            category: merchant.category,
            country: merchant.country,
            approvedVendor: merchant.approvedVendor,
          },
        },
      ],
    }),
  });
  assert.equal(duplicate.accepted, 0, "re-posting the manual id created a second row");
  assert.equal(duplicate.rejected, 1);
  const afterDuplicate = await request<SummaryBody>("/api/data/summary");
  assert.equal(afterDuplicate.ledger.transactions, SEEDED_TRANSACTIONS + 1, "the duplicate was committed");
  log("duplicate manual id", "rejected, no new ledger row");

  // 14. Final reset: the dataset **and** the baseline policy come back, so the
  //     activated versions must be gone, `pv_baseline` active, the stable policy
  //     name unchanged, and the baseline version metadata restored. The manual
  //     transaction goes with them: its ledger row and its feature row.
  await reset("final");
  const restored = await request<PolicyBody>(`/api/policies/${BASELINE_POLICY_ID}`);
  assert.equal(restored.policy.name, BASELINE_POLICY_NAME, "the final reset lost the stable policy name");
  assert.equal(restored.policy.activeVersionId, BASELINE_VERSION_ID);
  assert.deepEqual(
    restored.policy.versions.map((version) => [version.id, version.status]),
    [[BASELINE_VERSION_ID, "active"]],
    "the final reset did not remove the activated drafts",
  );
  const restoredBaseline = restored.policy.versions[0];
  assert.equal(restoredBaseline?.name, BASELINE_VERSION_NAME, "the baseline version name was not restored");
  assert.equal(
    restoredBaseline?.description,
    BASELINE_VERSION_DESCRIPTION,
    "the baseline version description was not restored",
  );
  log(
    "reset back to the seeded baseline",
    `${restored.policy.versions.length} version, ${restoredBaseline?.name} active, policy name unchanged`,
  );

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
  assert.equal(summary.policy?.name, BASELINE_POLICY_NAME, "the summary lost the stable policy name");
  assert.equal(
    summary.policy?.activeVersion?.id,
    BASELINE_VERSION_ID,
    "the summary does not report the restored baseline as active",
  );
  assert.equal(
    summary.policy?.activeVersion?.name,
    BASELINE_VERSION_NAME,
    "the summary lost the restored baseline version name",
  );
  assert.equal(
    summary.policy?.activeVersion?.description,
    BASELINE_VERSION_DESCRIPTION,
    "the summary lost the restored baseline version description",
  );
  log(
    "data summary",
    `${summary.featureRows} ClickHouse rows, lag ${summary.lag}, ${summary.policy?.activeVersion?.id} active`,
  );

  // The reset removed the manual transaction and its analytics row.
  assert.equal(summary.ledger.transactions, SEEDED_TRANSACTIONS, "the reset kept the manual ledger row");
  const restoredLedger = await request<LedgerHealthBody>("/ledger/health", { timeoutMs: 30_000 });
  assert.equal(
    restoredLedger.dataset?.transactions,
    SEEDED_TRANSACTIONS,
    "the ledger still holds the manual transaction after the reset",
  );
  const removedManual = await failure(
    `/api/evaluate?policyVersionId=${BASELINE_VERSION_ID}&transactionId=${manualId}`,
    {},
  );
  assert.equal(removedManual.status, 404, "the manual feature row survived the reset");
  assert.equal(removedManual.code, "TRANSACTION_NOT_FOUND");
  log(
    "manual transaction removed by the reset",
    `${restoredLedger.dataset?.transactions} ledger rows, ${summary.featureRows} feature rows, ${manualId} gone`,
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
