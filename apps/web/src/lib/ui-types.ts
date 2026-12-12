import type { Action, Decision, ReviewTier } from "@spendlab/domain/evaluator";
import type { OutcomeSource, RiskOutcome } from "@spendlab/domain/labels";
import type { Metrics } from "@spendlab/domain/metrics";
import type { PolicyConfig } from "@spendlab/domain/policy";
import type { IngestWatermark } from "./services/types";

export type PolicyVersionView = {
  id: string;
  version: number;
  /** Version label (1–80 characters); metadata, not configuration. */
  name: string;
  /** Optional version description (at most 500 characters). */
  description: string | null;
  status: string;
  config: PolicyConfig;
  configHash: string;
  metrics: Metrics | null;
  createdAt: string;
};

export type PolicyView = {
  id: string;
  /** Stable policy identity; set at creation/seed, never versioned. */
  name: string;
  activeVersionId: string | null;
  activeVersion: PolicyVersionView | null;
  versions: PolicyVersionView[];
};

/** Mirrors `CompactDecision` in the simopt service (`apps/simopt/src/sim/view.ts`). */
export type CompactDecisionView = {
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

export type FlipView = {
  transactionId: string;
  amountCents: number;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  from: Action;
  to: Action;
  reason: string;
};

export type SimulationView = {
  policyVersion: { id: string; version: number; status: string };
  baselineVersion: { id: string; version: number; status: string } | null;
  /**
   * The replay context plus the pipeline report the simulate route adds: label
   * coverage is derived from the outcome replica at `labelAsOf`, and both
   * streams report their own watermark and lag (see `apps/simopt/src/sim/routes.ts`).
   */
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
    ingest: IngestWatermark;
    /** Undrained transaction events; `null` when the ledger is unknown. */
    lag: number | null;
    outcomeIngest: IngestWatermark;
    /** Unreplicated outcome observations; `null` when the ledger is unknown. */
    outcomeLag: number | null;
  };
  metrics: Metrics;
  baselineMetrics: Metrics | null;
  decisions: CompactDecisionView[];
  flips: {
    total: number;
    toAllow: number;
    toReview: number;
    toDeny: number;
    sample: FlipView[];
  };
};

/** Mirrors `EvaluationRowView` in the simopt service (`apps/simopt/src/sim/view.ts`). */
export type FeatureDetailView = {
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

export type EvaluationDetailView = {
  row: FeatureDetailView;
  decision: Decision;
  policyVersion: { id: string; version: number; status: string };
};

/** Mirrors `HypotheticalEvaluationResponse` in the simopt service (`apps/simopt/src/sim/hypothetical.ts`). */
export type HypotheticalEvaluationView = {
  decision: Decision;
  policyVersion: { id: string; version: number; status: string };
};
