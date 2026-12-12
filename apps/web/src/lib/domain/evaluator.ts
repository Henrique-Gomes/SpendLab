import type { PolicyConfig } from "./policy";

export type Action = "allow" | "review" | "deny";
export type ReviewTier = "manager" | "finance" | null;

export type PolicyContext = {
  transactionId: string;
  occurredAt: Date;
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
  isStory: boolean;
};

export type Hit = {
  id: string;
  label: string;
  severity: "review" | "deny";
  message: string;
  actual: number | string | boolean;
  threshold: number | string | boolean;
};

export type Evaluation = {
  id: string;
  label: string;
  kind: "limit" | "rule";
  status: "passed" | "failed" | "suppressed";
  actual: number | string | boolean;
  threshold: number | string | boolean;
  message: string;
  severity?: "review" | "deny";
};

export type Decision = {
  action: Action;
  primary: Hit | null;
  matched: Hit[];
  suppressed: Hit[];
  evaluations: Evaluation[];
  approvals: { level: number; role: string }[];
  reviewTier: ReviewTier;
  reason: string;
};

const usd = (cents: number) =>
  new Intl.NumberFormat("en-US", { style: "currency", currency: "USD", maximumFractionDigits: 0 }).format(
    cents / 100,
  );

function limitCheck(
  config: PolicyConfig,
  params: {
    id: string;
    label: string;
    actualCents: number;
    capCents: number;
  },
): { evaluation: Evaluation; hit: Hit | null } {
  const { id, label, actualCents, capCents } = params;
  const nearCap = capCents * (1 - config.limits.nearCapPct);
  const base = {
    id,
    label,
    kind: "limit" as const,
    actual: actualCents,
    threshold: capCents,
  };

  if (actualCents > capCents) {
    const hit: Hit = {
      id,
      label,
      severity: "deny",
      message: `${label} exceeded: ${usd(actualCents)} > ${usd(capCents)}`,
      actual: actualCents,
      threshold: capCents,
    };
    return {
      hit,
      evaluation: { ...base, status: "failed", severity: "deny", message: hit.message },
    };
  }

  if (actualCents >= nearCap) {
    const hit: Hit = {
      id,
      label,
      severity: "review",
      message: `${label} near cap: ${usd(actualCents)} of ${usd(capCents)}`,
      actual: actualCents,
      threshold: capCents,
    };
    return {
      hit,
      evaluation: { ...base, status: "failed", severity: "review", message: hit.message },
    };
  }

  return {
    hit: null,
    evaluation: { ...base, status: "passed", message: `${label} within cap` },
  };
}

function ruleCheck(
  ctx: PolicyContext,
  config: PolicyConfig,
  params: {
    id: string;
    label: string;
    enabled: boolean;
    triggered: boolean;
    message: string;
    actual: number | string | boolean;
    threshold: number | string | boolean;
    severity?: "review" | "deny";
    suppressible?: boolean;
  },
): { evaluation: Evaluation; hit: Hit | null; suppressed: boolean } {
  const { id, label, enabled, triggered, message, actual, threshold } = params;
  const severity = params.severity ?? "review";
  const base = { id, label, kind: "rule" as const, actual, threshold };

  if (!enabled) {
    return {
      evaluation: { ...base, status: "passed", message: "Disabled" },
      hit: null,
      suppressed: false,
    };
  }

  if (!triggered) {
    return {
      evaluation: { ...base, status: "passed", message: "Within threshold" },
      hit: null,
      suppressed: false,
    };
  }

  const hit: Hit = { id, label, severity, message, actual, threshold };
  const suppressedByVendor =
    params.suppressible && config.exceptions.approvedVendorBypass && ctx.approvedVendor;

  if (suppressedByVendor) {
    return {
      evaluation: { ...base, status: "suppressed", severity, message: `${message} (approved vendor)` },
      hit,
      suppressed: true,
    };
  }

  return {
    evaluation: { ...base, status: "failed", severity, message },
    hit,
    suppressed: false,
  };
}

export function evaluatePolicy(ctx: PolicyContext, config: PolicyConfig): Decision {
  const matched: Hit[] = [];
  const suppressed: Hit[] = [];
  const evaluations: Evaluation[] = [];

  const limits: { id: string; label: string; actual: number; cap: number }[] = [
    {
      id: "limit.per_transaction",
      label: "Per-transaction cap",
      actual: ctx.amountCents,
      cap: config.limits.perTransactionCents,
    },
    {
      id: "limit.employee_monthly",
      label: "Employee monthly cap",
      actual: ctx.employeeMonthlySpendCents,
      cap: config.limits.employeeMonthlyCents,
    },
    {
      id: "limit.department_monthly",
      label: "Department monthly cap",
      actual: ctx.departmentMonthlySpendCents,
      cap: config.limits.departmentMonthlyCents,
    },
    {
      id: "limit.employee_category_monthly",
      label: "Employee category monthly cap",
      actual: ctx.employeeCategoryMonthlySpendCents,
      cap: config.limits.employeeCategoryMonthlyCents,
    },
  ];

  for (const limit of limits) {
    const { evaluation, hit } = limitCheck(config, {
      id: limit.id,
      label: limit.label,
      actualCents: limit.actual,
      capCents: limit.cap,
    });
    evaluations.push(evaluation);
    if (hit) matched.push(hit);
  }

  const blocked = config.categories.blocked
    .map((category) => category.toLowerCase())
    .includes(ctx.merchantCategory.toLowerCase());
  const blockedCheck = ruleCheck(ctx, config, {
    id: "rule.blocked_category",
    label: "Blocked category",
    enabled: true,
    triggered: blocked,
    message: `Blocked category: ${ctx.merchantCategory}`,
    actual: ctx.merchantCategory,
    threshold: config.categories.blocked.join(", "),
    severity: "deny",
  });
  evaluations.push(blockedCheck.evaluation);
  if (blockedCheck.hit) matched.push(blockedCheck.hit);

  const afterHours = ctx.hourOfDay < 7 || ctx.hourOfDay >= 20;
  const ruleChecks = [
    ruleCheck(ctx, config, {
      id: "rule.after_hours",
      label: "After hours",
      enabled: config.rules.afterHours,
      triggered: afterHours,
      message: `After-hours purchase: ${String(ctx.hourOfDay).padStart(2, "0")}:00 UTC`,
      actual: ctx.hourOfDay,
      threshold: "07:00–19:59",
      suppressible: true,
    }),
    ruleCheck(ctx, config, {
      id: "rule.weekend",
      label: "Weekend",
      enabled: config.rules.weekend,
      triggered: ctx.isWeekend,
      message: "Weekend purchase",
      actual: ctx.isWeekend,
      threshold: false,
      suppressible: true,
    }),
    ruleCheck(ctx, config, {
      id: "rule.foreign_merchant",
      label: "Foreign merchant",
      enabled: config.rules.foreignMerchant,
      triggered: ctx.countryMismatch,
      message: `Foreign merchant: ${ctx.merchantCountry} vs ${ctx.employeeCountry}`,
      actual: ctx.merchantCountry,
      threshold: ctx.employeeCountry,
      suppressible: true,
    }),
    ruleCheck(ctx, config, {
      id: "rule.new_merchant",
      label: "New merchant",
      enabled: config.rules.newMerchant,
      triggered: ctx.isNewMerchant,
      message: "First purchase at this merchant",
      actual: ctx.isNewMerchant,
      threshold: false,
      suppressible: true,
    }),
    ruleCheck(ctx, config, {
      id: "rule.velocity",
      label: "Velocity",
      enabled: config.rules.velocity.enabled,
      triggered:
        ctx.employeeTxnCount24h >= config.rules.velocity.max24h ||
        ctx.employeeTxnCount7d >= config.rules.velocity.max7d,
      message: `Velocity: ${ctx.employeeTxnCount24h} in 24h, ${ctx.employeeTxnCount7d} in 7d`,
      actual: ctx.employeeTxnCount24h,
      threshold: config.rules.velocity.max24h,
    }),
    ruleCheck(ctx, config, {
      id: "rule.duplicate",
      label: "Duplicate",
      enabled: config.rules.duplicate.enabled,
      triggered: ctx.duplicateCount48h >= config.rules.duplicate.threshold,
      message: `Duplicate charge: ${ctx.duplicateCount48h} within 48h`,
      actual: ctx.duplicateCount48h,
      threshold: config.rules.duplicate.threshold,
    }),
    ruleCheck(ctx, config, {
      id: "rule.outlier",
      label: "Amount outlier",
      enabled: config.rules.outlier.enabled,
      triggered: Math.abs(ctx.amountZscore) >= config.rules.outlier.zscore,
      message: `Amount outlier: z=${ctx.amountZscore.toFixed(2)}`,
      actual: Number(ctx.amountZscore.toFixed(2)),
      threshold: config.rules.outlier.zscore,
    }),
  ];

  for (const check of ruleChecks) {
    evaluations.push(check.evaluation);
    if (check.hit && check.suppressed) suppressed.push(check.hit);
    else if (check.hit) matched.push(check.hit);
  }

  const action: Action = matched.some((hit) => hit.severity === "deny")
    ? "deny"
    : matched.some((hit) => hit.severity === "review")
      ? "review"
      : "allow";

  const primary =
    [...matched].sort((a, b) => {
      if (a.severity !== b.severity) return a.severity === "deny" ? -1 : 1;
      return 0;
    })[0] ?? null;

  const reviewTier: ReviewTier =
    action !== "review"
      ? null
      : primary?.id.startsWith("limit.")
        ? "manager"
        : primary && ["rule.foreign_merchant", "rule.velocity", "rule.duplicate", "rule.outlier"].includes(primary.id)
          ? "finance"
          : "manager";

  return {
    action,
    primary,
    matched,
    suppressed,
    evaluations,
    approvals: reviewTier ? [{ level: 1, role: reviewTier }] : [],
    reviewTier,
    reason: primary?.message ?? "Within policy",
  };
}

export function evaluateAction(ctx: PolicyContext, config: PolicyConfig): Action {
  const limits = [
    [ctx.amountCents, config.limits.perTransactionCents],
    [ctx.employeeMonthlySpendCents, config.limits.employeeMonthlyCents],
    [ctx.departmentMonthlySpendCents, config.limits.departmentMonthlyCents],
    [ctx.employeeCategoryMonthlySpendCents, config.limits.employeeCategoryMonthlyCents],
  ] as const;

  let review = false;
  for (const [actual, cap] of limits) {
    if (actual > cap) return "deny";
    if (actual >= cap * (1 - config.limits.nearCapPct)) review = true;
  }

  if (
    config.categories.blocked.some(
      (category) => category.toLowerCase() === ctx.merchantCategory.toLowerCase(),
    )
  ) {
    return "deny";
  }

  const vendorBypass = config.exceptions.approvedVendorBypass && ctx.approvedVendor;
  const check = (enabled: boolean, triggered: boolean, suppressible = false) => {
    if (enabled && triggered && !(suppressible && vendorBypass)) review = true;
  };

  check(config.rules.afterHours, ctx.hourOfDay < 7 || ctx.hourOfDay >= 20, true);
  check(config.rules.weekend, ctx.isWeekend, true);
  check(config.rules.foreignMerchant, ctx.countryMismatch, true);
  check(config.rules.newMerchant, ctx.isNewMerchant, true);
  check(
    config.rules.velocity.enabled,
    ctx.employeeTxnCount24h >= config.rules.velocity.max24h ||
      ctx.employeeTxnCount7d >= config.rules.velocity.max7d,
  );
  check(
    config.rules.duplicate.enabled,
    ctx.duplicateCount48h >= config.rules.duplicate.threshold,
  );
  check(config.rules.outlier.enabled, Math.abs(ctx.amountZscore) >= config.rules.outlier.zscore);

  return review ? "review" : "allow";
}

export function actionRank(action: Action): number {
  return action === "deny" ? 2 : action === "review" ? 1 : 0;
}
