/**
 * Synchronous policy simulation and single-transaction evaluation.
 *
 * A direct port of the pre-split `apps/web/src/lib/sim/simulate.ts` with the same
 * inputs, algorithm, response fields, and sentinel errors; the only change is
 * where rows and version configs come from:
 *
 * - the policy version (and optional baseline) is read from `db-control` through
 *   the injected `getVersion` seam;
 * - feature rows and the dataset metadata are read from ClickHouse through
 *   `AnalyticsReader` (`FINAL`, analytics store only — no ledger table, no join);
 * - labels are derived at read time (`src/sim/labels.ts`) from the
 *   `transaction_outcomes` replica and each row's `occurredAt`, at the label
 *   date; nothing decides a label from a stored feature column.
 *
 * Everything else is behavior-preserving:
 *
 * - `asOf` defaults to the dataset's last transaction, `to` is capped at `asOf`,
 *   and rows are evaluated in occurrence order;
 * - metrics are computed over every evaluated row with its label;
 * - the compact decision array has one entry per row;
 * - when a baseline is supplied, flips count changed actions by destination and
 *   keep the first 50 in row order;
 * - no result is persisted: the response is the outcome and no run record, job,
 *   progress, or cancel exists.
 *
 * The dataset block gains the pipeline state the split's `policy-simulation`
 * delta requires (`ingest` watermark and `lag`) in the route layer, which reads
 * ClickHouse and the ledger peer after the simulation; this module keeps the
 * pre-split block so its shape is recognizable field-for-field.
 */

import { evaluatePolicy, type Decision, type PolicyContext } from "@spendlab/domain/evaluator";
import { DEFAULT_LABEL_AS_OF } from "@spendlab/domain/labels";
import { computeMetrics, type Metrics } from "@spendlab/domain/metrics";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import { derivedRowLabel, loadLabeledRows } from "./labels.js";
import type { AnalyticsReader } from "./types.js";
import type { PolicyVersionRow } from "../policies/types.js";
import {
  compactDecision,
  evaluationRowView,
  toScoredRow,
  type CompactDecision,
  type EvaluationRowView,
  type Flip,
} from "./view.js";

/** The version fields simulation and evaluation read from the control store. */
export interface PolicyVersionSource {
  getVersion(id: string): Promise<PolicyVersionRow | null>;
}

export interface SimulateDeps {
  policies: PolicyVersionSource;
  analytics: AnalyticsReader;
}

export interface SimulateInput {
  policyVersionId: string;
  baselineVersionId?: string | null;
  from?: Date;
  to?: Date;
  asOf?: Date;
}

/** The pre-split simulation dataset block. */
export interface SimulationDataset {
  featureVersion: string;
  fingerprint: string;
  rows: number;
  asOf: string;
  from: string | null;
  to: string | null;
  labelAsOf: string;
  labeledRows: number;
  unknownRows: number;
  coverage: number;
}

/** `POST /api/simulate` success body. */
export interface SimulationResponse {
  policyVersion: { id: string; version: number; status: string };
  baselineVersion: { id: string; version: number; status: string } | null;
  dataset: SimulationDataset;
  metrics: Metrics;
  baselineMetrics: Metrics | null;
  decisions: CompactDecision[];
  flips: {
    total: number;
    toAllow: number;
    toReview: number;
    toDeny: number;
    sample: Flip[];
  };
}

/** `GET /api/evaluate` success body. */
export interface EvaluationResponse {
  row: EvaluationRowView;
  decision: Decision;
  policyVersion: { id: string; version: number; status: string };
}

export interface EvaluateInput {
  policyVersionId: string;
  transactionId: string;
}

/** How many flips the simulation response embeds. */
export const FLIP_SAMPLE_LIMIT = 50;

/** Evaluate one policy version over the analytics rows selected by the cutoff. */
export async function simulatePolicy(
  input: SimulateInput,
  deps: SimulateDeps,
): Promise<SimulationResponse> {
  const version = await deps.policies.getVersion(input.policyVersionId);
  if (version === null) throw new Error("POLICY_VERSION_NOT_FOUND");

  const baselineVersion = input.baselineVersionId
    ? await deps.policies.getVersion(input.baselineVersionId)
    : null;
  if (input.baselineVersionId && baselineVersion === null) {
    throw new Error("BASELINE_VERSION_NOT_FOUND");
  }

  const config = parsePolicyConfig(version.config);
  const baselineConfig = baselineVersion ? parsePolicyConfig(baselineVersion.config) : null;
  const labeled = await loadLabeledRows(deps.analytics, {
    from: input.from,
    to: input.to,
    asOf: input.asOf,
  });
  const { meta, rows, labels } = labeled;

  const scored = rows.map((row) => {
    const baselineDecision = baselineConfig
      ? evaluatePolicy(row as unknown as PolicyContext, baselineConfig)
      : null;
    const decision = evaluatePolicy(row as unknown as PolicyContext, config);
    return {
      row,
      scoredRow: toScoredRow(row, labels.get(row.transactionId)),
      decision,
      baselineDecision,
    };
  });

  const metrics = computeMetrics(
    scored.map(({ scoredRow, decision }) => ({ row: scoredRow, decision })),
  );
  const baselineMetrics = baselineConfig
    ? computeMetrics(
        scored.map(({ scoredRow, baselineDecision }) => ({
          row: scoredRow,
          decision: baselineDecision!,
        })),
      )
    : null;

  const flips: Flip[] = [];
  let totalFlips = 0;
  let toAllow = 0;
  let toReview = 0;
  let toDeny = 0;
  for (const item of scored) {
    if (!item.baselineDecision || item.baselineDecision.action === item.decision.action) continue;
    totalFlips += 1;
    if (item.decision.action === "allow") toAllow += 1;
    if (item.decision.action === "review") toReview += 1;
    if (item.decision.action === "deny") toDeny += 1;
    if (flips.length < FLIP_SAMPLE_LIMIT) {
      flips.push({
        transactionId: item.row.transactionId,
        amountCents: item.row.amountCents,
        employeeName: item.row.employeeName,
        merchantName: item.row.merchantName,
        merchantCategory: item.row.merchantCategory,
        from: item.baselineDecision.action,
        to: item.decision.action,
        reason: item.decision.reason,
      });
    }
  }

  return {
    policyVersion: { id: version.id, version: version.version, status: version.status },
    baselineVersion: baselineVersion
      ? { id: baselineVersion.id, version: baselineVersion.version, status: baselineVersion.status }
      : null,
    dataset: {
      featureVersion: meta.featureVersion,
      fingerprint: meta.fingerprint,
      rows: rows.length,
      asOf: (input.asOf ?? meta.lastTransactionAt ?? new Date()).toISOString(),
      from: input.from ? input.from.toISOString() : null,
      to: input.to ? input.to.toISOString() : null,
      labelAsOf: labeled.labelAsOf.toISOString(),
      labeledRows: labeled.labelSummary.labeled,
      unknownRows: labeled.labelSummary.unknown,
      coverage: labeled.labelSummary.coverage,
    },
    metrics,
    baselineMetrics,
    decisions: scored.map(({ row, decision, baselineDecision }) =>
      compactDecision(row, decision, baselineDecision, labels.get(row.transactionId)),
    ),
    flips: {
      total: totalFlips,
      toAllow,
      toReview,
      toDeny,
      sample: flips,
    },
  };
}

/**
 * Evaluate one transaction under one policy version.
 *
 * Uses the dataset's label date (default `2026-02-28`) for the label view, like
 * the pre-split endpoint, and reads only that transaction's observations from the
 * replica; a missing `FeatureMeta` falls back to the default label date instead
 * of failing, because the row is what the request names.
 */
export async function evaluateTransaction(
  input: EvaluateInput,
  deps: SimulateDeps,
): Promise<EvaluationResponse> {
  const version = await deps.policies.getVersion(input.policyVersionId);
  if (version === null) throw new Error("POLICY_VERSION_NOT_FOUND");

  const [row, meta, outcomes] = await Promise.all([
    deps.analytics.findFeatureRow(input.transactionId),
    deps.analytics.findFeatureMeta(),
    deps.analytics.findOutcomeRows(input.transactionId),
  ]);
  if (row === null) throw new Error("TRANSACTION_NOT_FOUND");

  const labelAsOf = meta?.labelAsOf ?? DEFAULT_LABEL_AS_OF;
  const label = derivedRowLabel(row, labelAsOf, outcomes);

  return {
    row: evaluationRowView(row, label),
    decision: evaluatePolicy(row as unknown as PolicyContext, parsePolicyConfig(version.config)),
    policyVersion: { id: version.id, version: version.version, status: version.status },
  };
}
