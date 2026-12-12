import type { Decision, PolicyContext } from "./evaluator";
import type { RiskOutcome } from "./labels";

export type ScoredRow = PolicyContext & {
  riskType: string;
  riskScore: number;
  riskOutcome: RiskOutcome;
};

export type ScoredDecision = {
  row: ScoredRow;
  decision: Decision;
};

export type Metrics = {
  total: number;
  labeled: number;
  unknown: number;
  coverage: number;
  allow: number;
  review: number;
  deny: number;
  allowRate: number;
  reviewRate: number;
  denyRate: number;
  badApprovals: number;
  badApprovalRate: number;
  badApprovalAmountCents: number;
  reviewCostCents: number;
  falseRejections: number;
  falseRejectionRate: number;
  unnecessaryReviews: number;
  unnecessaryReviewRate: number;
  reviewPrecision: number;
  riskCatchRate: number;
  spendCoverage: number;
  approvedAmountCents: number;
  totalAmountCents: number;
  byCategory: { category: string; total: number; review: number; deny: number }[];
  topReasons: { id: string; label: string; count: number }[];
};

const rate = (part: number, total: number) => (total === 0 ? 0 : part / total);

/**
 * The review-cost assumption: a manual review costs $12 and an automatic denial
 * $2. The optimizer's fast path reads the same constants, so a review-cost
 * target and the reported metrics can never drift apart.
 */
export const REVIEW_COST_CENTS = 1_200;
export const DENY_COST_CENTS = 200;

const isBad = (row: ScoredRow) => row.riskOutcome === "bad";
const isClean = (row: ScoredRow) => row.riskOutcome === "clean";
const isLabeled = (row: ScoredRow) => isBad(row) || isClean(row);

/**
 * Decision-mix counts cover every evaluated row. Label-dependent rates use only matured
 * labels (`bad`/`clean`); `unknown` rows are excluded from those rates and reported.
 */
export function computeMetrics(results: ScoredDecision[]): Metrics {
  let allow = 0;
  let review = 0;
  let deny = 0;
  let labeled = 0;
  let labeledAllows = 0;
  let labeledReviews = 0;
  let labeledBad = 0;
  let badApprovals = 0;
  let badApprovalAmountCents = 0;
  let falseRejections = 0;
  let unnecessaryReviews = 0;
  let reviewBad = 0;
  let caughtBad = 0;
  let approvedAmountCents = 0;
  let totalAmountCents = 0;

  const categories = new Map<string, { total: number; review: number; deny: number }>();
  const reasons = new Map<string, { label: string; count: number }>();

  for (const { row, decision } of results) {
    const category = row.merchantCategory;
    const cat = categories.get(category) ?? { total: 0, review: 0, deny: 0 };
    cat.total += 1;
    totalAmountCents += row.amountCents;

    const labeledRow = isLabeled(row);
    if (labeledRow) labeled += 1;
    if (isBad(row)) labeledBad += 1;

    if (decision.action === "allow") {
      allow += 1;
      approvedAmountCents += row.amountCents;
      if (labeledRow) labeledAllows += 1;
      if (isBad(row)) {
        badApprovals += 1;
        badApprovalAmountCents += row.amountCents;
      }
    } else if (decision.action === "review") {
      review += 1;
      cat.review += 1;
      if (labeledRow) labeledReviews += 1;
      if (isBad(row)) {
        reviewBad += 1;
        caughtBad += 1;
      } else if (isClean(row)) {
        unnecessaryReviews += 1;
        falseRejections += 1;
      }
    } else {
      deny += 1;
      cat.deny += 1;
      if (isBad(row)) caughtBad += 1;
      else if (isClean(row)) falseRejections += 1;
    }

    categories.set(category, cat);

    if (decision.primary) {
      const current = reasons.get(decision.primary.id) ?? { label: decision.primary.label, count: 0 };
      current.count += 1;
      reasons.set(decision.primary.id, current);
    }
  }

  const total = results.length;
  return {
    total,
    labeled,
    unknown: total - labeled,
    coverage: rate(labeled, total),
    allow,
    review,
    deny,
    allowRate: rate(allow, total),
    reviewRate: rate(review, total),
    denyRate: rate(deny, total),
    badApprovals,
    badApprovalRate: rate(badApprovals, labeledAllows),
    badApprovalAmountCents,
    reviewCostCents: review * REVIEW_COST_CENTS + deny * DENY_COST_CENTS,
    falseRejections,
    falseRejectionRate: rate(falseRejections, labeled),
    unnecessaryReviews,
    unnecessaryReviewRate: rate(unnecessaryReviews, labeled),
    reviewPrecision: rate(reviewBad, labeledReviews),
    riskCatchRate: rate(caughtBad, labeledBad),
    spendCoverage: rate(approvedAmountCents, totalAmountCents),
    approvedAmountCents,
    totalAmountCents,
    byCategory: [...categories.entries()]
      .map(([category, values]) => ({ category, ...values }))
      .sort((a, b) => b.total - a.total),
    topReasons: [...reasons.entries()]
      .map(([id, value]) => ({ id, ...value }))
      .sort((a, b) => b.count - a.count)
      .slice(0, 8),
  };
}

/**
 * Signed movement from `baseline` to `candidate`.
 *
 * Rate deltas are fractions (`candidate - baseline`); the compare screen renders
 * them as percentage points.
 */
export function metricsDelta(candidate: Metrics, baseline: Metrics) {
  return {
    reviewRate: candidate.reviewRate - baseline.reviewRate,
    badApprovalRate: candidate.badApprovalRate - baseline.badApprovalRate,
    falseRejectionRate: candidate.falseRejectionRate - baseline.falseRejectionRate,
    denyRate: candidate.denyRate - baseline.denyRate,
    allowRate: candidate.allowRate - baseline.allowRate,
    reviewCostCents: candidate.reviewCostCents - baseline.reviewCostCents,
    reviewRelative: baseline.reviewRate === 0 ? 0 : candidate.reviewRate / baseline.reviewRate - 1,
    badApprovalRelative:
      baseline.badApprovalRate === 0 ? 0 : candidate.badApprovalRate / baseline.badApprovalRate - 1,
  };
}
