import { evaluateAction, evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import {
  DENY_COST_CENTS,
  REVIEW_COST_CENTS,
  computeMetrics,
  type Metrics,
  type ScoredRow,
} from "@spendlab/domain/metrics";
import { diffPolicy, type PolicyDiff } from "@spendlab/domain/diff";
import type { PolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";
import { clampKnob, getKnobValue, KNOBS, knobById, setKnobValue, type Knob } from "./knobs";

export const OPTIMIZER_VERSION = "coordinate-hill-climb@2";

/** Minimum rows the search needs; also the minimum matured, labeled population. */
export const MIN_DATASET_ROWS = 100;

/**
 * The one outcome the search minimizes (`optimizer-outcome-objective`). The other
 * outcomes are caps, not objectives: bad approvals and denials are different
 * harms and are not folded into an arbitrary weighted sum.
 */
export const OPTIMIZER_TARGETS = ["review_rate", "bad_approvals", "deny_rate", "review_cost"] as const;
export type OptimizerTarget = (typeof OPTIMIZER_TARGETS)[number];

/** How the bad-approval target and cap are measured for a run. */
export const BAD_APPROVAL_MEASURES = ["rate", "amount"] as const;
export type BadApprovalMeasure = (typeof BAD_APPROVAL_MEASURES)[number];

/** Screen labels, shared by the API result and the optimizer screen. */
export const OPTIMIZER_TARGET_LABELS: Record<OptimizerTarget, string> = {
  review_rate: "Manual approvals",
  bad_approvals: "Bad approvals",
  deny_rate: "Denials",
  review_cost: "Review cost",
};

/**
 * The documented defaults (`policy-optimization`): manual approvals first, the
 * rate measure, a 30% displayed target, a 20% review minimum, a 10% minimum for
 * the other targets, +5% relative on manual and bad approvals, and +1pp on false
 * rejections and denials.
 */
export const OPTIMIZER_DEFAULTS = {
  target: "review_rate",
  badApprovalMeasure: "rate",
  targetReviewReduction: 0.3,
  minReviewReduction: 0.2,
  minObjectiveReduction: 0.1,
  maxReviewRateRelative: 0.05,
  maxBadApprovalRelative: 0.05,
  maxFalseRejectionDelta: 0.01,
  maxDenyRateDelta: 0.01,
  seed: 1337,
  maxEvaluations: 300,
  maxWallClockMs: 20_000,
} as const satisfies {
  target: OptimizerTarget;
  badApprovalMeasure: BadApprovalMeasure;
  targetReviewReduction: number;
  minReviewReduction: number;
  minObjectiveReduction: number;
  maxReviewRateRelative: number;
  maxBadApprovalRelative: number;
  maxFalseRejectionDelta: number;
  maxDenyRateDelta: number;
  seed: number;
  maxEvaluations: number;
  maxWallClockMs: number;
};

export type OptimizerDataset = {
  featureVersion: string;
  fingerprint: string;
  rows: number;
  asOf: string;
  labelAsOf: string;
  labeledRows: number;
  unknownRows: number;
  coverage: number;
};

export type OptimizerInput = {
  baseline: PolicyConfig;
  rows: ScoredRow[];
  selectedKnobIds: string[];
  /** Displayed target only; feasibility uses `minReviewReduction`/`minObjectiveReduction`. */
  targetReviewReduction: number;
  /** Minimum relative review reduction when the target is `review_rate`. */
  minReviewReduction: number;
  /** Minimum relative reduction of the selected target for the other targets. */
  minObjectiveReduction: number;
  /** The objective; `review_rate` is the documented default. */
  target: OptimizerTarget;
  /** How bad approvals are measured for the target and the cap. */
  badApprovalMeasure: BadApprovalMeasure;
  /** Cap on the manual-approval (review) rate, relative to the baseline. */
  maxReviewRateRelative: number;
  /** Cap on the selected bad-approval measure, relative to the baseline. */
  maxBadApprovalRelative: number;
  maxFalseRejectionDelta: number;
  maxDenyRateDelta: number;
  seed: number;
  maxEvaluations: number;
  maxWallClockMs: number;
  dataset: OptimizerDataset;
};

export type OptimizerFlip = {
  transactionId: string;
  amountCents: number;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  from: string;
  to: string;
  reason: string;
};

/** The selected target's baseline, candidate, and relative reduction on one split. */
export type OptimizerTargetMetrics = {
  baseline: number;
  candidate: number;
  reduction: number;
};

export type OptimizerResult = {
  baseline: {
    config: PolicyConfig;
    train: Metrics;
    validation: Metrics;
    all: Metrics;
  };
  candidate: {
    config: PolicyConfig;
    train: Metrics;
    validation: Metrics;
    all: Metrics;
    hash: string;
  };
  score: { baseline: 100; candidate: number };
  /** The objective this run minimized. */
  target: OptimizerTarget;
  /** The measure the bad-approval target and cap used. */
  badApprovalMeasure: BadApprovalMeasure;
  /** The selected target on train, validation, and the full dataset. */
  targetMetrics: {
    train: OptimizerTargetMetrics;
    validation: OptimizerTargetMetrics;
    all: OptimizerTargetMetrics;
  };
  feasibility: {
    feasible: boolean;
    /** The minimum relative reduction enforced for this target. */
    minTargetReduction: number;
    trainReviewReduction: number;
    validationReviewReduction: number;
    trainTargetReduction: number;
    validationTargetReduction: number;
    trainReviewRateRelative: number;
    validationReviewRateRelative: number;
    trainBadApprovalRelative: number;
    validationBadApprovalRelative: number;
    trainFalseRejectionDelta: number;
    validationFalseRejectionDelta: number;
    trainDenyRateDelta: number;
    validationDenyRateDelta: number;
    violations: string[];
  };
  policyDiffs: PolicyDiff[];
  flipped: {
    total: number;
    toAllow: number;
    toReview: number;
    toDeny: number;
    sample: OptimizerFlip[];
  };
  history: {
    iteration: number;
    knobId: string;
    knobLabel: string;
    before: number | boolean;
    after: number | boolean;
    reviewRate: number;
    badApprovalRate: number;
  }[];
  warnings: string[];
  budget: {
    evaluations: number;
    elapsedMs: number;
    maxEvaluations: number;
    maxWallClockMs: number;
    exhausted: boolean;
  };
  selectedKnobIds: string[];
  targetReviewReduction: number;
  minReviewReduction: number;
  minObjectiveReduction: number;
  maxReviewRateRelative: number;
  maxBadApprovalRelative: number;
  maxFalseRejectionDelta: number;
  maxDenyRateDelta: number;
  seed: number;
  algorithmVersion: string;
  dataset: OptimizerDataset;
};

/**
 * The outcome fields a target or a cap reads. Both `FastMetrics` (the search loop)
 * and the full `Metrics` (the reported split metrics) satisfy it, so acceptance,
 * the guard, and the reported result always read the same values.
 */
type OutcomeMetrics = {
  reviewRate: number;
  denyRate: number;
  badApprovalRate: number;
  badApprovalAmountCents: number;
  reviewCostCents: number;
  falseRejectionRate: number;
};

/**
 * The search loop's accumulator. Exported so the parity test can assert it
 * against the full `computeMetrics` (bad-approval amount and review cost).
 */
export type FastMetrics = OutcomeMetrics & {
  total: number;
  allow: number;
  review: number;
  deny: number;
  badApprovals: number;
  falseRejections: number;
};

/** The bad-approval value on the operator's chosen measure. */
export function badApprovalValue(
  metrics: Pick<OutcomeMetrics, "badApprovalRate" | "badApprovalAmountCents">,
  measure: BadApprovalMeasure,
): number {
  return measure === "amount" ? metrics.badApprovalAmountCents : metrics.badApprovalRate;
}

/** The value of the selected target: what the search accepts, sorts, and scores. */
export function targetValue(
  metrics: OutcomeMetrics,
  target: OptimizerTarget,
  measure: BadApprovalMeasure,
): number {
  switch (target) {
    case "bad_approvals":
      return badApprovalValue(metrics, measure);
    case "deny_rate":
      return metrics.denyRate;
    case "review_cost":
      return metrics.reviewCostCents;
    case "review_rate":
      return metrics.reviewRate;
  }
}

/** Whether the target is reported as a rate or as money (USD cents). */
export function targetUnit(target: OptimizerTarget, measure: BadApprovalMeasure): "rate" | "cents" {
  if (target === "review_cost") return "cents";
  if (target === "bad_approvals") return measure === "amount" ? "cents" : "rate";
  return "rate";
}

/**
 * The fast path: one evaluator pass per candidate, the same outcomes
 * `computeMetrics` reports, without the categories, reasons, and per-row detail.
 */
export function fastMetrics(config: PolicyConfig, rows: ScoredRow[]): FastMetrics {
  let allow = 0;
  let review = 0;
  let deny = 0;
  let badApprovals = 0;
  let badApprovalAmountCents = 0;
  let falseRejections = 0;

  for (const row of rows) {
    const action = evaluateAction(row as unknown as PolicyContext, config);
    const bad = row.riskOutcome === "bad";
    const clean = row.riskOutcome === "clean";
    if (action === "allow") {
      allow += 1;
      if (bad) {
        badApprovals += 1;
        badApprovalAmountCents += row.amountCents;
      }
    } else if (action === "review") {
      review += 1;
      if (clean) falseRejections += 1;
    } else {
      deny += 1;
      if (clean) falseRejections += 1;
    }
  }

  const total = rows.length;
  return {
    total,
    allow,
    review,
    deny,
    reviewRate: total === 0 ? 0 : review / total,
    denyRate: total === 0 ? 0 : deny / total,
    badApprovals,
    badApprovalRate: allow === 0 ? 0 : badApprovals / allow,
    badApprovalAmountCents,
    // The same $12/$2 assumption `computeMetrics` reports (domain metrics).
    reviewCostCents: review * REVIEW_COST_CENTS + deny * DENY_COST_CENTS,
    falseRejections,
    falseRejectionRate: total === 0 ? 0 : falseRejections / total,
  };
}

function measure(config: PolicyConfig, rows: ScoredRow[]): Metrics {
  return computeMetrics(
    rows.map((row) => ({
      row,
      decision: evaluatePolicy(row as unknown as PolicyContext, config),
    })),
  );
}

function splitRows(rows: ScoredRow[]) {
  const trainEnd = new Date("2025-07-01T00:00:00Z");
  return {
    train: rows.filter((row) => row.occurredAt < trainEnd),
    validation: rows.filter((row) => row.occurredAt >= trainEnd),
  };
}

/**
 * The search only sees matured labels: `unknown` rows never reach the splits, the
 * in-loop guard, the reported metrics, the flips, or the history.
 */
function maturedRows(rows: ScoredRow[]): ScoredRow[] {
  return rows.filter((row) => row.riskOutcome !== "unknown");
}

function relativeReduction(candidate: number, baseline: number): number {
  return baseline === 0 ? 0 : 1 - candidate / baseline;
}

function relativeIncrease(candidate: number, baseline: number): number {
  return baseline === 0 ? (candidate === 0 ? 0 : Number.POSITIVE_INFINITY) : candidate / baseline - 1;
}

/**
 * Score normalized to the baseline target: 100 is the baseline, lower is better.
 *
 * Review mode keeps the score it has always reported (a zero-review baseline
 * scores 100). The other targets score 100 only when a zero baseline is matched,
 * and 0 when it is exceeded, so a zero baseline never reads as an improvement.
 */
export function optimizerScore(
  target: OptimizerTarget,
  baseline: number,
  candidate: number,
): number {
  if (baseline === 0) return target === "review_rate" ? 100 : candidate === 0 ? 100 : 0;
  return (candidate / baseline) * 100;
}

/** The minimum relative reduction the selected target must reach on both splits. */
function minTargetReduction(input: OptimizerInput): number {
  return input.target === "review_rate" ? input.minReviewReduction : input.minObjectiveReduction;
}

/** The cap values one candidate is measured against, on one split. */
type GuardReport = {
  reviewRateRelative: number;
  badApprovalRelative: number;
  falseRejectionDelta: number;
  denyRateDelta: number;
  /** Per-cap outcome; the search and the reported violations share one tolerance. */
  reviewRateExceeded: boolean;
  badApprovalExceeded: boolean;
  falseRejectionExceeded: boolean;
  denyRateExceeded: boolean;
  /** True when any cap is exceeded; the violations themselves are named by the caller. */
  violated: boolean;
};

const CAP_EPSILON = 1e-9;

/**
 * The four caps, relative to the split's baseline: manual approvals on the review
 * rate, bad approvals on the selected measure, false rejections, and denials.
 */
function guardReport(
  candidate: OutcomeMetrics,
  baseline: OutcomeMetrics,
  input: Pick<
    OptimizerInput,
    | "badApprovalMeasure"
    | "maxReviewRateRelative"
    | "maxBadApprovalRelative"
    | "maxFalseRejectionDelta"
    | "maxDenyRateDelta"
  >,
): GuardReport {
  const reviewRateRelative = relativeIncrease(candidate.reviewRate, baseline.reviewRate);
  const badApprovalRelative = relativeIncrease(
    badApprovalValue(candidate, input.badApprovalMeasure),
    badApprovalValue(baseline, input.badApprovalMeasure),
  );
  const falseRejectionDelta = candidate.falseRejectionRate - baseline.falseRejectionRate;
  const denyRateDelta = candidate.denyRate - baseline.denyRate;
  const reviewRateExceeded = reviewRateRelative > input.maxReviewRateRelative + CAP_EPSILON;
  const badApprovalExceeded = badApprovalRelative > input.maxBadApprovalRelative + CAP_EPSILON;
  const falseRejectionExceeded = falseRejectionDelta > input.maxFalseRejectionDelta + CAP_EPSILON;
  const denyRateExceeded = denyRateDelta > input.maxDenyRateDelta + CAP_EPSILON;
  return {
    reviewRateRelative,
    badApprovalRelative,
    falseRejectionDelta,
    denyRateDelta,
    reviewRateExceeded,
    badApprovalExceeded,
    falseRejectionExceeded,
    denyRateExceeded,
    violated:
      reviewRateExceeded || badApprovalExceeded || falseRejectionExceeded || denyRateExceeded,
  };
}

/** The violations a split contributes: target minimum first, then every cap. */
function splitViolations(
  report: GuardReport,
  targetReduction: number,
  minReduction: number,
  input: OptimizerInput,
  split: "TRAIN" | "VALIDATION",
): string[] {
  const violations: string[] = [];
  if (targetReduction < minReduction) {
    violations.push(`${split}_${input.target === "review_rate" ? "REVIEW" : "TARGET"}_REDUCTION`);
  }
  if (report.reviewRateExceeded) violations.push(`${split}_REVIEW_RATE`);
  if (report.badApprovalExceeded) violations.push(`${split}_BAD_APPROVAL`);
  if (report.falseRejectionExceeded) violations.push(`${split}_FALSE_REJECTION`);
  if (report.denyRateExceeded) violations.push(`${split}_DENY_RATE`);
  return violations;
}

type TopCandidate = {
  config: PolicyConfig;
  train: FastMetrics;
  validationFast: FastMetrics;
  hash: string;
  trainReduction: number;
  validationReduction: number;
  trainTargetReduction: number;
  validationTargetReduction: number;
  trainReviewRateRelative: number;
  validationReviewRateRelative: number;
  trainBadRelative: number;
  validationBadRelative: number;
  trainFalseDelta: number;
  validationFalseDelta: number;
  trainDenyDelta: number;
  validationDenyDelta: number;
  violations: string[];
  feasible: boolean;
};

export function runOptimizer(input: OptimizerInput): OptimizerResult {
  const startedAt = Date.now();
  const labeled = maturedRows(input.rows);
  if (input.rows.length < MIN_DATASET_ROWS) {
    throw new Error("INSUFFICIENT_DATA");
  }
  const { train, validation } = splitRows(labeled);
  if (labeled.length < MIN_DATASET_ROWS || train.length === 0 || validation.length === 0) {
    throw new Error("INSUFFICIENT_LABELED_DATA");
  }

  const selectedKnobs = input.selectedKnobIds
    .map((id) => knobById(id))
    .filter((knob): knob is Knob => Boolean(knob));
  if (selectedKnobs.length === 0) throw new Error("NO_KNOBS_SELECTED");

  const minReduction = minTargetReduction(input);
  const targetOf = (metrics: OutcomeMetrics) =>
    targetValue(metrics, input.target, input.badApprovalMeasure);

  const baselineTrainFast = fastMetrics(input.baseline, train);
  const baselineValidationFast = fastMetrics(input.baseline, validation);
  const baselineTrainTarget = targetOf(baselineTrainFast);

  const seen = new Set<string>([hashConfig(input.baseline)]);
  const candidates: { config: PolicyConfig; train: FastMetrics; hash: string }[] = [
    { config: input.baseline, train: baselineTrainFast, hash: hashConfig(input.baseline) },
  ];
  const history: OptimizerResult["history"] = [];

  let currentConfig = input.baseline;
  let currentTarget = baselineTrainTarget;
  let evalCount = 0;
  let elapsedMs = 0;
  let exhausted = false;
  const steps = new Map<string, number>();
  for (const knob of selectedKnobs) {
    if (knob.kind === "number" && knob.step) steps.set(knob.id, knob.step);
  }

  const guard = (metrics: FastMetrics) => !guardReport(metrics, baselineTrainFast, input).violated;

  while (evalCount < input.maxEvaluations && elapsedMs < input.maxWallClockMs) {
    let best: { config: PolicyConfig; train: FastMetrics; hash: string; target: number } | null = null;

    for (const knob of selectedKnobs) {
      const currentValue = getKnobValue(currentConfig, knob.id);
      const values: (number | boolean)[] = [];

      if (knob.kind === "boolean") {
        values.push(!Boolean(currentValue));
      } else {
        const step = steps.get(knob.id) ?? knob.step ?? 1;
        if (typeof currentValue === "number") {
          values.push(clampKnob(knob, currentValue - step));
          values.push(clampKnob(knob, currentValue + step));
        }
      }

      for (const value of values) {
        if (value === currentValue) continue;
        const config = setKnobValue(currentConfig, knob.id, value);
        const hash = hashConfig(config);
        if (seen.has(hash)) continue;
        seen.add(hash);
        const metrics = fastMetrics(config, train);
        evalCount += 1;
        candidates.push({ config, train: metrics, hash });
        // Strict improvement in the selected target that passes every cap.
        const candidateTarget = targetOf(metrics);
        if (guard(metrics) && candidateTarget < currentTarget) {
          if (!best || candidateTarget < best.target) {
            best = { config, train: metrics, hash, target: candidateTarget };
          }
        }
        if (evalCount >= input.maxEvaluations || Date.now() - startedAt >= input.maxWallClockMs) {
          exhausted = true;
          break;
        }
      }
      if (exhausted) break;
    }

    if (best) {
      const accepted = best;
      const knob = selectedKnobs.find((item) => {
        const before = getKnobValue(currentConfig, item.id);
        const after = getKnobValue(accepted.config, item.id);
        return before !== after;
      });
      if (knob) {
        history.push({
          iteration: history.length + 1,
          knobId: knob.id,
          knobLabel: knob.label,
          before: getKnobValue(currentConfig, knob.id),
          after: getKnobValue(accepted.config, knob.id),
          reviewRate: accepted.train.reviewRate,
          badApprovalRate: accepted.train.badApprovalRate,
        });
      }
      currentConfig = accepted.config;
      currentTarget = accepted.target;
    } else {
      let changed = false;
      for (const knob of selectedKnobs) {
        if (knob.kind !== "number" || !knob.step) continue;
        const step = steps.get(knob.id) ?? knob.step;
        const minStep = Math.max(1e-6, knob.step / 8);
        if (step > minStep) {
          steps.set(knob.id, Math.max(minStep, step / 2));
          changed = true;
        }
      }
      if (!changed) break;
    }

    elapsedMs = Date.now() - startedAt;
    if (elapsedMs >= input.maxWallClockMs) {
      exhausted = true;
      break;
    }
  }

  const feasibleCandidates = candidates
    .filter((candidate) => guard(candidate.train))
    .sort((a, b) => targetOf(a.train) - targetOf(b.train))
    .slice(0, 10);

  const top: TopCandidate[] = (feasibleCandidates.length > 0 ? feasibleCandidates : candidates).map(
    (candidate) => {
      const validationFast = fastMetrics(candidate.config, validation);
      const trainReport = guardReport(candidate.train, baselineTrainFast, input);
      const validationReport = guardReport(validationFast, baselineValidationFast, input);
      const trainReduction = relativeReduction(candidate.train.reviewRate, baselineTrainFast.reviewRate);
      const validationReduction = relativeReduction(
        validationFast.reviewRate,
        baselineValidationFast.reviewRate,
      );
      const trainTargetReduction = relativeReduction(targetOf(candidate.train), baselineTrainTarget);
      const validationTargetReduction = relativeReduction(
        targetOf(validationFast),
        targetOf(baselineValidationFast),
      );
      const violations = [
        ...splitViolations(trainReport, trainTargetReduction, minReduction, input, "TRAIN"),
        ...splitViolations(validationReport, validationTargetReduction, minReduction, input, "VALIDATION"),
      ];
      return {
        ...candidate,
        validationFast,
        trainReduction,
        validationReduction,
        trainTargetReduction,
        validationTargetReduction,
        trainReviewRateRelative: trainReport.reviewRateRelative,
        validationReviewRateRelative: validationReport.reviewRateRelative,
        trainBadRelative: trainReport.badApprovalRelative,
        validationBadRelative: validationReport.badApprovalRelative,
        trainFalseDelta: trainReport.falseRejectionDelta,
        validationFalseDelta: validationReport.falseRejectionDelta,
        trainDenyDelta: trainReport.denyRateDelta,
        validationDenyDelta: validationReport.denyRateDelta,
        violations,
        feasible: violations.length === 0,
      };
    },
  );

  top.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (a.feasible) return targetOf(a.validationFast) - targetOf(b.validationFast);
    return targetOf(a.train) - targetOf(b.train);
  });

  const chosen: TopCandidate = top[0] ?? {
    config: input.baseline,
    train: baselineTrainFast,
    validationFast: baselineValidationFast,
    hash: hashConfig(input.baseline),
    trainReduction: 0,
    validationReduction: 0,
    trainTargetReduction: 0,
    validationTargetReduction: 0,
    trainReviewRateRelative: 0,
    validationReviewRateRelative: 0,
    trainBadRelative: 0,
    validationBadRelative: 0,
    trainFalseDelta: 0,
    validationFalseDelta: 0,
    trainDenyDelta: 0,
    validationDenyDelta: 0,
    violations: ["NO_IMPROVEMENT"],
    feasible: false,
  };

  const baselineTrain = measure(input.baseline, train);
  const baselineValidation = measure(input.baseline, validation);
  const baselineAll = measure(input.baseline, labeled);
  const candidateTrain = measure(chosen.config, train);
  const candidateValidation = measure(chosen.config, validation);
  const candidateAll = measure(chosen.config, labeled);

  const flips: OptimizerFlip[] = [];
  let toAllow = 0;
  let toReview = 0;
  let toDeny = 0;
  let totalFlips = 0;
  for (const row of labeled) {
    const baselineAction = evaluateAction(row as unknown as PolicyContext, input.baseline);
    const candidateAction = evaluateAction(row as unknown as PolicyContext, chosen.config);
    if (baselineAction === candidateAction) continue;
    totalFlips += 1;
    if (candidateAction === "allow") toAllow += 1;
    if (candidateAction === "review") toReview += 1;
    if (candidateAction === "deny") toDeny += 1;
    if (flips.length < 50) {
      const decision = evaluatePolicy(row as unknown as PolicyContext, chosen.config);
      flips.push({
        transactionId: row.transactionId,
        amountCents: row.amountCents,
        employeeName: row.employeeName,
        merchantName: row.merchantName,
        merchantCategory: row.merchantCategory,
        from: baselineAction,
        to: candidateAction,
        reason: decision.reason,
      });
    }
  }

  const trainReviewReduction = relativeReduction(candidateTrain.reviewRate, baselineTrain.reviewRate);
  const validationReviewReduction = relativeReduction(
    candidateValidation.reviewRate,
    baselineValidation.reviewRate,
  );
  const trainTargetReduction = relativeReduction(
    targetOf(candidateTrain),
    targetOf(baselineTrain),
  );
  const validationTargetReduction = relativeReduction(
    targetOf(candidateValidation),
    targetOf(baselineValidation),
  );
  const trainReport = guardReport(candidateTrain, baselineTrain, input);
  const validationReport = guardReport(candidateValidation, baselineValidation, input);
  const violations = [
    ...splitViolations(trainReport, trainTargetReduction, minReduction, input, "TRAIN"),
    ...splitViolations(validationReport, validationTargetReduction, minReduction, input, "VALIDATION"),
  ];

  const warnings: string[] = [];
  if (violations.length > 0) warnings.push("NO_FEASIBLE_CANDIDATE");
  if (exhausted) warnings.push("BUDGET_EXHAUSTED");
  if (input.target === "review_rate") {
    if (trainReviewReduction < input.minReviewReduction) warnings.push("INSUFFICIENT_REVIEW_REDUCTION");
  } else if (trainTargetReduction < minReduction) {
    warnings.push("INSUFFICIENT_TARGET_REDUCTION");
  }
  if (totalFlips === 0) warnings.push("NO_FLIPS");
  if (chosen.hash === hashConfig(input.baseline)) warnings.push("BASELINE_RETURNED");

  const targetMetrics: OptimizerResult["targetMetrics"] = {
    train: {
      baseline: targetOf(baselineTrain),
      candidate: targetOf(candidateTrain),
      reduction: trainTargetReduction,
    },
    validation: {
      baseline: targetOf(baselineValidation),
      candidate: targetOf(candidateValidation),
      reduction: validationTargetReduction,
    },
    all: {
      baseline: targetOf(baselineAll),
      candidate: targetOf(candidateAll),
      reduction: relativeReduction(targetOf(candidateAll), targetOf(baselineAll)),
    },
  };

  return {
    baseline: {
      config: input.baseline,
      train: baselineTrain,
      validation: baselineValidation,
      all: baselineAll,
    },
    candidate: {
      config: chosen.config,
      train: candidateTrain,
      validation: candidateValidation,
      all: candidateAll,
      hash: chosen.hash,
    },
    score: {
      baseline: 100,
      candidate: optimizerScore(
        input.target,
        targetMetrics.all.baseline,
        targetMetrics.all.candidate,
      ),
    },
    target: input.target,
    badApprovalMeasure: input.badApprovalMeasure,
    targetMetrics,
    feasibility: {
      feasible: violations.length === 0,
      minTargetReduction: minReduction,
      trainReviewReduction,
      validationReviewReduction,
      trainTargetReduction,
      validationTargetReduction,
      trainReviewRateRelative: trainReport.reviewRateRelative,
      validationReviewRateRelative: validationReport.reviewRateRelative,
      trainBadApprovalRelative: trainReport.badApprovalRelative,
      validationBadApprovalRelative: validationReport.badApprovalRelative,
      trainFalseRejectionDelta: trainReport.falseRejectionDelta,
      validationFalseRejectionDelta: validationReport.falseRejectionDelta,
      trainDenyRateDelta: trainReport.denyRateDelta,
      validationDenyRateDelta: validationReport.denyRateDelta,
      violations,
    },
    policyDiffs: diffPolicy(input.baseline, chosen.config),
    flipped: {
      total: totalFlips,
      toAllow,
      toReview,
      toDeny,
      sample: flips,
    },
    history,
    warnings,
    budget: {
      evaluations: evalCount,
      elapsedMs: Date.now() - startedAt,
      maxEvaluations: input.maxEvaluations,
      maxWallClockMs: input.maxWallClockMs,
      exhausted,
    },
    selectedKnobIds: selectedKnobs.map((knob) => knob.id),
    targetReviewReduction: input.targetReviewReduction,
    minReviewReduction: input.minReviewReduction,
    minObjectiveReduction: input.minObjectiveReduction,
    maxReviewRateRelative: input.maxReviewRateRelative,
    maxBadApprovalRelative: input.maxBadApprovalRelative,
    maxFalseRejectionDelta: input.maxFalseRejectionDelta,
    maxDenyRateDelta: input.maxDenyRateDelta,
    seed: input.seed,
    algorithmVersion: OPTIMIZER_VERSION,
    dataset: input.dataset,
  };
}

export function optimizerKnobs() {
  return KNOBS.map((knob) => ({ ...knob }));
}
