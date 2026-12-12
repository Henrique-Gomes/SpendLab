import { evaluateAction, evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import { computeMetrics, type Metrics, type ScoredRow } from "@spendlab/domain/metrics";
import { diffPolicy, type PolicyDiff } from "@spendlab/domain/diff";
import type { PolicyConfig } from "@spendlab/domain/policy";
import { hashConfig } from "@spendlab/domain/hash";
import { clampKnob, getKnobValue, KNOBS, knobById, setKnobValue, type Knob } from "./knobs";

export const OPTIMIZER_VERSION = "coordinate-hill-climb@2";

/** Minimum rows the search needs; also the minimum matured, labeled population. */
export const MIN_DATASET_ROWS = 100;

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
  targetReviewReduction: number;
  minReviewReduction: number;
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
  feasibility: {
    feasible: boolean;
    trainReviewReduction: number;
    validationReviewReduction: number;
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
  maxBadApprovalRelative: number;
  maxFalseRejectionDelta: number;
  maxDenyRateDelta: number;
  seed: number;
  algorithmVersion: string;
  dataset: OptimizerDataset;
};

type FastMetrics = {
  total: number;
  allow: number;
  review: number;
  deny: number;
  reviewRate: number;
  denyRate: number;
  badApprovals: number;
  badApprovalRate: number;
  falseRejections: number;
  falseRejectionRate: number;
};

function measureFast(config: PolicyConfig, rows: ScoredRow[]): FastMetrics {
  let allow = 0;
  let review = 0;
  let deny = 0;
  let badApprovals = 0;
  let falseRejections = 0;

  for (const row of rows) {
    const action = evaluateAction(row as unknown as PolicyContext, config);
    const bad = row.riskOutcome === "bad";
    const clean = row.riskOutcome === "clean";
    if (action === "allow") {
      allow += 1;
      if (bad) badApprovals += 1;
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
 * The search only sees matured labels: `unknown` rows never reach the splits, the in-loop
 * guard, the reported metrics, the flips, or the history.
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

  const baselineTrainFast = measureFast(input.baseline, train);
  const baselineValidationFast = measureFast(input.baseline, validation);

  const seen = new Set<string>([hashConfig(input.baseline)]);
  const candidates: { config: PolicyConfig; train: FastMetrics; hash: string }[] = [
    { config: input.baseline, train: baselineTrainFast, hash: hashConfig(input.baseline) },
  ];
  const history: OptimizerResult["history"] = [];

  let currentConfig = input.baseline;
  let currentTrain = baselineTrainFast;
  let evalCount = 0;
  let elapsedMs = 0;
  let exhausted = false;
  const steps = new Map<string, number>();
  for (const knob of selectedKnobs) {
    if (knob.kind === "number" && knob.step) steps.set(knob.id, knob.step);
  }

  const guard = (metrics: FastMetrics) =>
    metrics.badApprovalRate <= baselineTrainFast.badApprovalRate * (1 + input.maxBadApprovalRelative) + 1e-9 &&
    metrics.falseRejectionRate <=
      baselineTrainFast.falseRejectionRate + input.maxFalseRejectionDelta + 1e-9 &&
    metrics.denyRate <= baselineTrainFast.denyRate + input.maxDenyRateDelta + 1e-9;

  while (evalCount < input.maxEvaluations && elapsedMs < input.maxWallClockMs) {
    let best: { config: PolicyConfig; train: FastMetrics; hash: string } | null = null;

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
        const metrics = measureFast(config, train);
        evalCount += 1;
        candidates.push({ config, train: metrics, hash });
        if (guard(metrics) && metrics.reviewRate < currentTrain.reviewRate) {
          if (!best || metrics.reviewRate < best.train.reviewRate) {
            best = { config, train: metrics, hash };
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
      const knob = selectedKnobs.find((item) => {
        const before = getKnobValue(currentConfig, item.id);
        const after = getKnobValue(best!.config, item.id);
        return before !== after;
      });
      if (knob) {
        history.push({
          iteration: history.length + 1,
          knobId: knob.id,
          knobLabel: knob.label,
          before: getKnobValue(currentConfig, knob.id),
          after: getKnobValue(best.config, knob.id),
          reviewRate: best.train.reviewRate,
          badApprovalRate: best.train.badApprovalRate,
        });
      }
      currentConfig = best.config;
      currentTrain = best.train;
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
    .sort((a, b) => a.train.reviewRate - b.train.reviewRate)
    .slice(0, 10);

  const top = (feasibleCandidates.length > 0 ? feasibleCandidates : candidates).map((candidate) => {
    const validationFast = measureFast(candidate.config, validation);
    const trainReduction = relativeReduction(candidate.train.reviewRate, baselineTrainFast.reviewRate);
    const validationReduction = relativeReduction(
      validationFast.reviewRate,
      baselineValidationFast.reviewRate,
    );
    const trainBadRelative = relativeIncrease(
      candidate.train.badApprovalRate,
      baselineTrainFast.badApprovalRate,
    );
    const validationBadRelative = relativeIncrease(
      validationFast.badApprovalRate,
      baselineValidationFast.badApprovalRate,
    );
    const trainFalseDelta = candidate.train.falseRejectionRate - baselineTrainFast.falseRejectionRate;
    const validationFalseDelta =
      validationFast.falseRejectionRate - baselineValidationFast.falseRejectionRate;
    const trainDenyDelta = candidate.train.denyRate - baselineTrainFast.denyRate;
    const validationDenyDelta = validationFast.denyRate - baselineValidationFast.denyRate;
    const violations: string[] = [];
    if (trainReduction < input.minReviewReduction) violations.push("TRAIN_REVIEW_REDUCTION");
    if (validationReduction < input.minReviewReduction) violations.push("VALIDATION_REVIEW_REDUCTION");
    if (trainBadRelative > input.maxBadApprovalRelative) violations.push("TRAIN_BAD_APPROVAL");
    if (validationBadRelative > input.maxBadApprovalRelative) violations.push("VALIDATION_BAD_APPROVAL");
    if (trainFalseDelta > input.maxFalseRejectionDelta) violations.push("TRAIN_FALSE_REJECTION");
    if (validationFalseDelta > input.maxFalseRejectionDelta) violations.push("VALIDATION_FALSE_REJECTION");
    if (trainDenyDelta > input.maxDenyRateDelta) violations.push("TRAIN_DENY_RATE");
    if (validationDenyDelta > input.maxDenyRateDelta) violations.push("VALIDATION_DENY_RATE");
    return {
      ...candidate,
      validationFast,
      trainReduction,
      validationReduction,
      trainBadRelative,
      validationBadRelative,
      trainFalseDelta,
      validationFalseDelta,
      trainDenyDelta,
      validationDenyDelta,
      violations,
      feasible: violations.length === 0,
    };
  });

  top.sort((a, b) => {
    if (a.feasible !== b.feasible) return a.feasible ? -1 : 1;
    if (a.feasible) return a.validationFast.reviewRate - b.validationFast.reviewRate;
    return a.train.reviewRate - b.train.reviewRate;
  });

  const chosen = top[0] ?? {
    config: input.baseline,
    train: baselineTrainFast,
    validationFast: baselineValidationFast,
    hash: hashConfig(input.baseline),
    trainReduction: 0,
    validationReduction: 0,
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
  const trainBadApprovalRelative = relativeIncrease(
    candidateTrain.badApprovalRate,
    baselineTrain.badApprovalRate,
  );
  const validationBadApprovalRelative = relativeIncrease(
    candidateValidation.badApprovalRate,
    baselineValidation.badApprovalRate,
  );
  const trainFalseRejectionDelta = candidateTrain.falseRejectionRate - baselineTrain.falseRejectionRate;
  const validationFalseRejectionDelta =
    candidateValidation.falseRejectionRate - baselineValidation.falseRejectionRate;
  const trainDenyRateDelta = candidateTrain.denyRate - baselineTrain.denyRate;
  const validationDenyRateDelta = candidateValidation.denyRate - baselineValidation.denyRate;
  const violations: string[] = [];
  if (trainReviewReduction < input.minReviewReduction) violations.push("TRAIN_REVIEW_REDUCTION");
  if (validationReviewReduction < input.minReviewReduction) violations.push("VALIDATION_REVIEW_REDUCTION");
  if (trainBadApprovalRelative > input.maxBadApprovalRelative) violations.push("TRAIN_BAD_APPROVAL");
  if (validationBadApprovalRelative > input.maxBadApprovalRelative)
    violations.push("VALIDATION_BAD_APPROVAL");
  if (trainFalseRejectionDelta > input.maxFalseRejectionDelta) violations.push("TRAIN_FALSE_REJECTION");
  if (validationFalseRejectionDelta > input.maxFalseRejectionDelta)
    violations.push("VALIDATION_FALSE_REJECTION");
  if (trainDenyRateDelta > input.maxDenyRateDelta) violations.push("TRAIN_DENY_RATE");
  if (validationDenyRateDelta > input.maxDenyRateDelta) violations.push("VALIDATION_DENY_RATE");

  const warnings: string[] = [];
  if (violations.length > 0) warnings.push("NO_FEASIBLE_CANDIDATE");
  if (exhausted) warnings.push("BUDGET_EXHAUSTED");
  if (chosen.trainReduction < input.minReviewReduction) warnings.push("INSUFFICIENT_REVIEW_REDUCTION");
  if (totalFlips === 0) warnings.push("NO_FLIPS");
  if (chosen.hash === hashConfig(input.baseline)) warnings.push("BASELINE_RETURNED");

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
      candidate: baselineAll.reviewRate === 0 ? 100 : (candidateAll.reviewRate / baselineAll.reviewRate) * 100,
    },
    feasibility: {
      feasible: violations.length === 0,
      trainReviewReduction,
      validationReviewReduction,
      trainBadApprovalRelative,
      validationBadApprovalRelative,
      trainFalseRejectionDelta,
      validationFalseRejectionDelta,
      trainDenyRateDelta,
      validationDenyRateDelta,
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
