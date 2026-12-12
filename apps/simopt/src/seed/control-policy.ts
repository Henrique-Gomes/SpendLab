/**
 * Deterministic baseline control policy seed (`npm run db:seed:simopt`).
 *
 * The pre-split web seed created `pol_corp_spend` / `pv_baseline` together with
 * the dataset, including the baseline version's stored metrics. The split moves
 * policies to `db-control` and the metrics to a *derived* read of `db-analytics`,
 * so the baseline cannot be written before the event stream has been drained:
 * storing metrics without rows would fabricate the demo numbers. This command is
 * therefore the last step of initialization, after the ledger seed and the
 * simopt drain:
 *
 * 1. `npm run db:seed:ledger` — the ledger commits 30,010 transactions and
 *    publishes one event per transaction;
 * 2. `POST /admin/drain` on simopt (or the consumer catching up) — analytics holds
 *    the 30,010 feature rows and the `FeatureMeta` fingerprint;
 * 3. `npm run db:seed:simopt` — this command.
 *
 * The seed computes the baseline metrics from the analytics rows exactly as the
 * pre-split `seedDatabase()` did (default policy configuration, every row, the
 * dataset's label date) and then creates:
 *
 * - the `Policy` row `pol_corp_spend` ("Corporate spend policy", the pre-split
 *   description);
 * - the immutable `PolicyVersion` row `pv_baseline`, version `1`, the default
 *   configuration, its SHA-256 config hash, `status: "active"`, the computed
 *   metrics, and the note "Seeded baseline";
 * - the policy's `activeVersionId` pointer to `pv_baseline`.
 *
 * It is idempotent and never rewrites an existing baseline: a second run verifies
 * the policy/version/config hash and reports `created: { policy: false, version:
 * false }`. That matters because `POST /api/data/reset` deliberately preserves the
 * baseline (it clears drafts only), so init re-runs and e2e resets do not need to
 * recreate it. A control store whose `pv_baseline` config hash differs from the
 * documented default fails loudly (`BASELINE_CONFIG_MISMATCH`) instead of
 * silently replacing history.
 *
 * The command needs both stores:
 * `CONTROL_DATABASE_URL` (the write) and `ANALYTICS_DATABASE_URL` (the metrics
 * source). It never reads `db-ledger`: after the drain the analytics rows are the
 * dataset, and `FeatureMeta.rowCount` is the completeness check.
 */

import { evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import { computeMetrics, type Metrics } from "@spendlab/domain/metrics";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";
import type { ControlStore } from "../policies/store.js";
import { loadLabeledRows } from "../sim/labels.js";
import type { AnalyticsReader } from "../sim/types.js";
import { toScoredRow } from "../sim/view.js";

/** The pre-split policy identity; the dashboard and e2e resolve it by id. */
export const BASELINE_POLICY_ID = "pol_corp_spend";
/** The documented policy name. */
export const BASELINE_POLICY_NAME = "Corporate spend policy";
/** The documented policy description. */
export const BASELINE_POLICY_DESCRIPTION = "Baseline policy for corporate spend.";
/** The pre-split baseline version id. */
export const BASELINE_VERSION_ID = "pv_baseline";
/** The baseline is version 1, as it was in the pre-split seed. */
export const BASELINE_VERSION_NUMBER = 1;
/** The note the pre-split seed stored on the baseline version. */
export const BASELINE_VERSION_NOTE = "Seeded baseline";

/** What the seed wrote, or verified, for one run. */
export interface BaselinePolicySeedSummary {
  ok: true;
  policy: {
    id: string;
    name: string;
    activeVersionId: string | null;
  };
  version: {
    id: string;
    version: number;
    status: string;
    configHash: string;
    note: string | null;
    /** Metrics stored on the version (the computed ones on a fresh seed). */
    metrics: unknown;
  };
  created: { policy: boolean; version: boolean };
  /** Metrics computed from the analytics rows by this run. */
  computedMetrics: Metrics;
  dataset: {
    featureVersion: string;
    fingerprint: string;
    rowCount: number;
    labelAsOf: string;
    labeledRows: number;
    unknownRows: number;
    coverage: number;
  };
}

export interface BaselinePolicySeedDeps {
  control: ControlStore;
  analytics: AnalyticsReader;
}

/**
 * Compute the baseline metrics from the analytics store and seed the baseline.
 *
 * Throws (and writes nothing) when the analytics store is empty, when the feature
 * rows do not cover the `FeatureMeta.rowCount` the pipeline published, or when the
 * control store already holds a conflicting baseline.
 */
export async function seedBaselinePolicy(
  deps: BaselinePolicySeedDeps,
): Promise<BaselinePolicySeedSummary> {
  const labeled = await loadLabeledRows(deps.analytics);
  const { meta, rows } = labeled;

  if (rows.length === 0) {
    throw new Error("DATASET_NOT_SEEDED: the analytics store has no feature rows; drain the event stream first");
  }
  if (rows.length !== meta.rowCount) {
    throw new Error(
      `DATASET_INCOMPLETE: analytics holds ${rows.length} of ${meta.rowCount} feature rows; drain the event stream first`,
    );
  }

  const metrics = computeMetrics(
    rows.map((row) => ({
      row: toScoredRow(row, labeled.labels.get(row.transactionId)),
      decision: evaluatePolicy(row as unknown as PolicyContext, defaultPolicyConfig),
    })),
  );
  const configHash = hashConfig(defaultPolicyConfig);

  const seeded = await deps.control.seedBaseline({
    policyId: BASELINE_POLICY_ID,
    name: BASELINE_POLICY_NAME,
    description: BASELINE_POLICY_DESCRIPTION,
    versionId: BASELINE_VERSION_ID,
    version: BASELINE_VERSION_NUMBER,
    config: defaultPolicyConfig,
    configHash,
    metrics,
    note: BASELINE_VERSION_NOTE,
  });

  const version = seeded.policy.versions.find((candidate) => candidate.id === BASELINE_VERSION_ID);
  if (version === undefined) {
    throw new Error(`BASELINE_POLICY_MISSING: ${BASELINE_VERSION_ID} was not written`);
  }

  return {
    ok: true,
    policy: {
      id: seeded.policy.id,
      name: seeded.policy.name,
      activeVersionId: seeded.policy.activeVersionId,
    },
    version: {
      id: version.id,
      version: version.version,
      status: version.status,
      configHash: version.configHash,
      note: version.note,
      metrics: version.metrics,
    },
    created: seeded.created,
    computedMetrics: metrics,
    dataset: {
      featureVersion: meta.featureVersion,
      fingerprint: meta.fingerprint,
      rowCount: meta.rowCount,
      labelAsOf: labeled.labelAsOf.toISOString(),
      labeledRows: labeled.labelSummary.labeled,
      unknownRows: labeled.labelSummary.unknown,
      coverage: labeled.labelSummary.coverage,
    },
  };
}
