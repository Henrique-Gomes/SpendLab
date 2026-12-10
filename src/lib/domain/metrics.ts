import type { Decision, PolicyContext } from "./evaluator";

export type ScoredRow = PolicyContext & {
  expectedAction: string;
  riskType: string;
  riskScore: number;
};

export type ScoredDecision = {
  row: ScoredRow;
  decision: Decision;
};

export type Metrics = {
  total: number;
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

export function computeMetrics(results: ScoredDecision[]): Metrics {
  let allow = 0;
  let review = 0;
  let deny = 0;
  let badApprovals = 0;
  let badApprovalAmountCents = 0;
  let falseRejections = 0;
  let unnecessaryReviews = 0;
  let reviewBad = 0;
  let expectedRisk = 0;
  let caughtRisk = 0;
  let approvedAmountCents = 0;
  let totalAmountCents = 0;

  const categories = new Map<string, { total: number; review: number; deny: number }>();
  const reasons = new Map<string, { label: string; count: number }>();

  for (const { row, decision } of results) {
    const category = row.merchantCategory;
    const cat = categories.get(category) ?? { total: 0, review: 0, deny: 0 };
    cat.total += 1;
    totalAmountCents += row.amountCents;

    const labelRisk = row.expectedAction !== "allow";
    if (labelRisk) expectedRisk += 1;

    if (decision.action === "allow") {
      allow += 1;
      approvedAmountCents += row.amountCents;
      if (labelRisk) {
        badApprovals += 1;
        badApprovalAmountCents += row.amountCents;
      }
    } else if (decision.action === "review") {
      review += 1;
      cat.review += 1;
      if (labelRisk) {
        reviewBad += 1;
        caughtRisk += 1;
      } else {
        unnecessaryReviews += 1;
        falseRejections += 1;
      }
    } else {
      deny += 1;
      cat.deny += 1;
      if (labelRisk) caughtRisk += 1;
      else falseRejections += 1;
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
    allow,
    review,
    deny,
    allowRate: rate(allow, total),
    reviewRate: rate(review, total),
    denyRate: rate(deny, total),
    badApprovals,
    badApprovalRate: rate(badApprovals, allow),
    badApprovalAmountCents,
    reviewCostCents: review * 1_200 + deny * 200,
    falseRejections,
    falseRejectionRate: rate(falseRejections, total),
    unnecessaryReviews,
    unnecessaryReviewRate: rate(unnecessaryReviews, total),
    reviewPrecision: rate(reviewBad, review),
    riskCatchRate: rate(caughtRisk, expectedRisk),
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

export function metricsDelta(candidate: Metrics, baseline: Metrics) {
  return {
    reviewRate: candidate.reviewRate - baseline.reviewRate,
    badApprovalRate: candidate.badApprovalRate - baseline.badApprovalRate,
    allowRate: candidate.allowRate - baseline.allowRate,
    reviewCostCents: candidate.reviewCostCents - baseline.reviewCostCents,
    reviewRelative: baseline.reviewRate === 0 ? 0 : candidate.reviewRate / baseline.reviewRate - 1,
    badApprovalRelative:
      baseline.badApprovalRate === 0 ? 0 : candidate.badApprovalRate / baseline.badApprovalRate - 1,
  };
}
