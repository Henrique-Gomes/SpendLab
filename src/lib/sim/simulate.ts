import type { PolicyFeatureRow } from "@prisma/client";
import { prisma } from "../db";
import { evaluatePolicy, type Action, type Decision, type PolicyContext, type ReviewTier } from "../domain/evaluator";
import { computeMetrics, type Metrics, type ScoredRow } from "../domain/metrics";
import { parsePolicyConfig, type PolicyConfig } from "../domain/policy";
import { hashConfig } from "../hash";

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
  expectedAction: string;
  riskType: string;
  riskScore: number;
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
};

export async function getFeatureMeta(): Promise<FeatureMetaRow> {
  const meta = await prisma.featureMeta.findUnique({ where: { id: "current" } });
  if (!meta) throw new Error("DATASET_NOT_SEEDED");
  return {
    featureVersion: meta.featureVersion,
    fingerprint: meta.fingerprint,
    rowCount: meta.rowCount,
    lastTransactionAt: meta.lastTransactionAt,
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

export function toScoredRow(row: PolicyFeatureRow): ScoredRow {
  return row as unknown as ScoredRow;
}

export function evaluateRows(rows: ScoredRow[], config: PolicyConfig) {
  return rows.map((row) => ({
    row,
    decision: evaluatePolicy(row as unknown as PolicyContext, config),
  }));
}

function compactDecision(
  row: PolicyFeatureRow,
  decision: Decision,
  baseline: Decision | null,
): CompactDecision {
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
    expectedAction: row.expectedAction,
    riskType: row.riskType,
    riskScore: row.riskScore,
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
  const { meta, rows } = await loadFeatureRows({ from: input.from, to: input.to, asOf: input.asOf });

  const scored = rows.map((row) => {
    const baselineDecision = baselineConfig ? evaluatePolicy(row, baselineConfig) : null;
    const decision = evaluatePolicy(row, config);
    return {
      row,
      decision,
      baselineDecision,
    };
  });

  const metrics = computeMetrics(scored.map(({ row, decision }) => ({ row: toScoredRow(row), decision })));
  const baselineMetrics = baselineConfig
    ? computeMetrics(
        scored.map(({ row, baselineDecision }) => ({
          row: toScoredRow(row),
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
    },
    metrics,
    baselineMetrics,
    decisions: scored.map(({ row, decision, baselineDecision }) =>
      compactDecision(row, decision, baselineDecision),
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
  row: PolicyFeatureRow;
  decision: Decision;
  policyVersion: { id: string; version: number; status: string };
}> {
  const version = await prisma.policyVersion.findUnique({
    where: { id: input.policyVersionId },
    select: { id: true, version: true, status: true, config: true },
  });
  if (!version) throw new Error("POLICY_VERSION_NOT_FOUND");

  const row = await prisma.policyFeatureRow.findUnique({ where: { transactionId: input.transactionId } });
  if (!row) throw new Error("TRANSACTION_NOT_FOUND");

  return {
    row,
    decision: evaluatePolicy(row, parsePolicyConfig(version.config)),
    policyVersion: { id: version.id, version: version.version, status: version.status },
  };
}

export function policyConfigHash(config: PolicyConfig): string {
  return hashConfig(config);
}
