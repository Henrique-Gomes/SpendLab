import type { PolicyFeatureRow } from "@prisma/client";
import { prisma } from "../db";
import { evaluatePolicy, type Action, type Decision, type PolicyContext, type ReviewTier } from "@spendlab/domain/evaluator";
import {
  DEFAULT_LABEL_AS_OF,
  deriveLabels,
  labelMaturedAt,
  summarizeLabels,
  type EventSource,
  type LabelSummary,
  type OutcomeEventLike,
  type OutcomeKind,
  type OutcomeSource,
  type RiskOutcome,
  type RowLabel,
} from "@spendlab/domain/labels";
import { computeMetrics, type Metrics, type ScoredRow } from "@spendlab/domain/metrics";
import { parsePolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";

export type CompactDecision = {
  transactionId: string;
  occurredAt: string;
  amountCents: number;
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;
  action: Action;
  reviewTier: ReviewTier;
  reason: string;
  primary: { id: string; label: string; severity: "review" | "deny"; message: string } | null;
  matchedCount: number;
  baselineAction: Action | null;
  changed: boolean;
  isStory: boolean;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: string;
  riskScore: number;
  riskEngineVersion: string | null;
  riskScoreAsOf: string | null;
};

export type EvaluationRowView = {
  transactionId: string;
  featureVersion: string;
  occurredAt: string;
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  employeeCountry: string;
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;
  amountCents: number;
  currency: string;
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;
  employeeTxnCount24h: number;
  employeeTxnCount7d: number;
  employeeMerchantTxnCount30d: number;
  duplicateCount48h: number;
  amountZscore: number;
  isNewMerchant: boolean;
  countryMismatch: boolean;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: string;
  riskScore: number;
  riskEngineVersion: string | null;
  riskScoreAsOf: string | null;
  isStory: boolean;
  createdAt: string;
};

export type Flip = {
  transactionId: string;
  amountCents: number;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  from: Action;
  to: Action;
  reason: string;
};

export type SimulationResponse = {
  policyVersion: { id: string; version: number; status: string };
  baselineVersion: { id: string; version: number; status: string } | null;
  dataset: {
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
  };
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
};

export type FeatureMetaRow = {
  featureVersion: string;
  fingerprint: string;
  rowCount: number;
  lastTransactionAt: Date | null;
  labelAsOf: Date | null;
};

export async function getFeatureMeta(): Promise<FeatureMetaRow> {
  const meta = await prisma.featureMeta.findUnique({ where: { id: "current" } });
  if (!meta) throw new Error("DATASET_NOT_SEEDED");
  return {
    featureVersion: meta.featureVersion,
    fingerprint: meta.fingerprint,
    rowCount: meta.rowCount,
    lastTransactionAt: meta.lastTransactionAt,
    labelAsOf: meta.labelAsOf,
  };
}

export async function loadFeatureRows(options?: {
  asOf?: Date;
  from?: Date;
  to?: Date;
}): Promise<{ meta: FeatureMetaRow; rows: PolicyFeatureRow[] }> {
  const meta = await getFeatureMeta();
  const asOf = options?.asOf ?? meta.lastTransactionAt ?? new Date();
  const to = options?.to ?? asOf;
  const from = options?.from;
  const upper = to.getTime() < asOf.getTime() ? to : asOf;

  const rows = await prisma.policyFeatureRow.findMany({
    where: {
      featureVersion: meta.featureVersion,
      occurredAt: {
        ...(from ? { gte: from } : {}),
        lte: upper,
      },
    },
    orderBy: { occurredAt: "asc" },
  });

  return { meta, rows };
}

export type LabeledRows = {
  meta: FeatureMetaRow;
  rows: PolicyFeatureRow[];
  labels: Map<string, RowLabel>;
  labelSummary: LabelSummary;
  labelAsOf: Date;
};

/** Narrows stored outcome-event rows to the label-derivation shape. */
export function toOutcomeEventLikes(
  events: readonly {
    transactionId: string;
    source: string;
    outcome: string;
    riskType: string;
    observedAt: Date;
  }[],
): OutcomeEventLike[] {
  return events.map((event) => ({
    transactionId: event.transactionId,
    source: event.source as EventSource,
    outcome: event.outcome as OutcomeKind,
    riskType: event.riskType,
    observedAt: event.observedAt,
  }));
}

/** Loads feature rows plus the outcome label view as of the dataset (or requested) label date. */
export async function loadLabeledRows(options?: {
  asOf?: Date;
  from?: Date;
  to?: Date;
  labelAsOf?: Date;
}): Promise<LabeledRows> {
  const { meta, rows } = await loadFeatureRows({
    asOf: options?.asOf,
    from: options?.from,
    to: options?.to,
  });
  const labelAsOf = options?.labelAsOf ?? meta.labelAsOf ?? DEFAULT_LABEL_AS_OF;

  const stored = await prisma.outcomeEvent.findMany({
    where: { observedAt: { lte: labelAsOf } },
    select: { transactionId: true, source: true, outcome: true, riskType: true, observedAt: true },
  });
  const events = toOutcomeEventLikes(stored);

  const derived = deriveLabels(rows, events, labelAsOf);
  const labels = new Map(derived.map((label) => [label.transactionId, label]));

  return { meta, rows, labels, labelSummary: summarizeLabels(derived), labelAsOf };
}

export function toScoredRow(row: PolicyFeatureRow, label?: RowLabel | null): ScoredRow {
  return { ...row, riskOutcome: label?.riskOutcome ?? "unknown" } as unknown as ScoredRow;
}

export function evaluateRows(rows: ScoredRow[], config: PolicyConfig) {
  return rows.map((row) => ({
    row,
    decision: evaluatePolicy(row as unknown as PolicyContext, config),
  }));
}

function pendingLabel(row: PolicyFeatureRow): RowLabel {
  return {
    transactionId: row.transactionId,
    riskOutcome: "unknown",
    riskType: "none",
    outcomeSource: "pending",
    labelMaturedAt: labelMaturedAt(row.occurredAt),
  };
}

export function compactDecision(
  row: PolicyFeatureRow,
  decision: Decision,
  baseline: Decision | null,
  label?: RowLabel | null,
): CompactDecision {
  const resolved = label ?? pendingLabel(row);
  return {
    transactionId: row.transactionId,
    occurredAt: row.occurredAt.toISOString(),
    amountCents: row.amountCents,
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    departmentId: row.departmentId,
    departmentName: row.departmentName,
    merchantId: row.merchantId,
    merchantName: row.merchantName,
    merchantCategory: row.merchantCategory,
    merchantCountry: row.merchantCountry,
    approvedVendor: row.approvedVendor,
    action: decision.action,
    reviewTier: decision.reviewTier,
    reason: decision.reason,
    primary: decision.primary
      ? {
          id: decision.primary.id,
          label: decision.primary.label,
          severity: decision.primary.severity,
          message: decision.primary.message,
        }
      : null,
    matchedCount: decision.matched.length,
    baselineAction: baseline?.action ?? null,
    changed: baseline ? baseline.action !== decision.action : false,
    isStory: row.isStory,
    riskOutcome: resolved.riskOutcome,
    riskType: resolved.riskType,
    outcomeSource: resolved.outcomeSource,
    labelMaturedAt: resolved.labelMaturedAt.toISOString(),
    riskScore: row.riskScore,
    riskEngineVersion: row.riskEngineVersion,
    riskScoreAsOf: row.riskScoreAsOf ? row.riskScoreAsOf.toISOString() : null,
  };
}

/** Single-transaction view: policy inputs plus the derived label and the score's provenance. */
export function evaluationRowView(row: PolicyFeatureRow, label: RowLabel): EvaluationRowView {
  return {
    transactionId: row.transactionId,
    featureVersion: row.featureVersion,
    occurredAt: row.occurredAt.toISOString(),
    employeeId: row.employeeId,
    employeeName: row.employeeName,
    departmentId: row.departmentId,
    departmentName: row.departmentName,
    seniority: row.seniority,
    employeeCountry: row.employeeCountry,
    merchantId: row.merchantId,
    merchantName: row.merchantName,
    merchantCategory: row.merchantCategory,
    merchantCountry: row.merchantCountry,
    approvedVendor: row.approvedVendor,
    amountCents: row.amountCents,
    currency: row.currency,
    hourOfDay: row.hourOfDay,
    dayOfWeek: row.dayOfWeek,
    isWeekend: row.isWeekend,
    employeeDailySpendCents: row.employeeDailySpendCents,
    employeeMonthlySpendCents: row.employeeMonthlySpendCents,
    departmentMonthlySpendCents: row.departmentMonthlySpendCents,
    employeeCategoryMonthlySpendCents: row.employeeCategoryMonthlySpendCents,
    employeeTxnCount24h: row.employeeTxnCount24h,
    employeeTxnCount7d: row.employeeTxnCount7d,
    employeeMerchantTxnCount30d: row.employeeMerchantTxnCount30d,
    duplicateCount48h: row.duplicateCount48h,
    amountZscore: row.amountZscore,
    isNewMerchant: row.isNewMerchant,
    countryMismatch: row.countryMismatch,
    riskOutcome: label.riskOutcome,
    riskType: label.riskType,
    outcomeSource: label.outcomeSource,
    labelMaturedAt: label.labelMaturedAt.toISOString(),
    riskScore: row.riskScore,
    riskEngineVersion: row.riskEngineVersion,
    riskScoreAsOf: row.riskScoreAsOf ? row.riskScoreAsOf.toISOString() : null,
    isStory: row.isStory,
    createdAt: row.createdAt.toISOString(),
  };
}

export async function simulatePolicy(input: {
  policyVersionId: string;
  baselineVersionId?: string | null;
  from?: Date;
  to?: Date;
  asOf?: Date;
}): Promise<SimulationResponse> {
  const version = await prisma.policyVersion.findUnique({
    where: { id: input.policyVersionId },
    select: { id: true, version: true, status: true, config: true },
  });
  if (!version) throw new Error("POLICY_VERSION_NOT_FOUND");

  const baselineVersion = input.baselineVersionId
    ? await prisma.policyVersion.findUnique({
        where: { id: input.baselineVersionId },
        select: { id: true, version: true, status: true, config: true },
      })
    : null;
  if (input.baselineVersionId && !baselineVersion) throw new Error("BASELINE_VERSION_NOT_FOUND");

  const config = parsePolicyConfig(version.config);
  const baselineConfig = baselineVersion ? parsePolicyConfig(baselineVersion.config) : null;
  const labeled = await loadLabeledRows({ from: input.from, to: input.to, asOf: input.asOf });
  const { meta, rows, labels } = labeled;

  const scored = rows.map((row) => {
    const baselineDecision = baselineConfig ? evaluatePolicy(row, baselineConfig) : null;
    const decision = evaluatePolicy(row, config);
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
    if (flips.length < 50) {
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

export async function evaluateTransaction(input: {
  policyVersionId: string;
  transactionId: string;
}): Promise<{
  row: EvaluationRowView;
  decision: Decision;
  policyVersion: { id: string; version: number; status: string };
}> {
  const version = await prisma.policyVersion.findUnique({
    where: { id: input.policyVersionId },
    select: { id: true, version: true, status: true, config: true },
  });
  if (!version) throw new Error("POLICY_VERSION_NOT_FOUND");

  const [row, meta] = await Promise.all([
    prisma.policyFeatureRow.findUnique({ where: { transactionId: input.transactionId } }),
    prisma.featureMeta.findUnique({ where: { id: "current" } }),
  ]);
  if (!row) throw new Error("TRANSACTION_NOT_FOUND");

  const labelAsOf = meta?.labelAsOf ?? DEFAULT_LABEL_AS_OF;
  const events = await prisma.outcomeEvent.findMany({
    where: { transactionId: row.transactionId, observedAt: { lte: labelAsOf } },
    select: { transactionId: true, source: true, outcome: true, riskType: true, observedAt: true },
  });
  const [label] = deriveLabels([row], toOutcomeEventLikes(events), labelAsOf);

  return {
    row: evaluationRowView(row, label),
    decision: evaluatePolicy(row, parsePolicyConfig(version.config)),
    policyVersion: { id: version.id, version: version.version, status: version.status },
  };
}

export function policyConfigHash(config: PolicyConfig): string {
  return hashConfig(config);
}
