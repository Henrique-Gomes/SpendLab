import { z } from "zod";

export const POLICY_SCHEMA_VERSION = 1;

export const policyConfigSchema = z.object({
  schemaVersion: z.literal(POLICY_SCHEMA_VERSION),
  currency: z.literal("USD"),
  timezone: z.literal("UTC"),
  limits: z.object({
    perTransactionCents: z.number().int().min(10_000).max(500_000),
    employeeMonthlyCents: z.number().int().min(100_000).max(20_000_000),
    departmentMonthlyCents: z.number().int().min(500_000).max(500_000_000),
    employeeCategoryMonthlyCents: z.number().int().min(50_000).max(5_000_000),
    nearCapPct: z.number().min(0.01).max(0.5),
  }),
  rules: z.object({
    afterHours: z.boolean(),
    weekend: z.boolean(),
    foreignMerchant: z.boolean(),
    newMerchant: z.boolean(),
    velocity: z.object({
      enabled: z.boolean(),
      max24h: z.number().int().min(1).max(50),
      max7d: z.number().int().min(1).max(200),
    }),
    duplicate: z.object({
      enabled: z.boolean(),
      threshold: z.number().int().min(1).max(10),
    }),
    outlier: z.object({
      enabled: z.boolean(),
      zscore: z.number().min(1).max(5),
    }),
  }),
  categories: z.object({
    blocked: z.array(z.string().min(1)).max(12),
  }),
  exceptions: z.object({
    approvedVendorBypass: z.boolean(),
  }),
});

export type PolicyConfig = z.infer<typeof policyConfigSchema>;

export const BLOCKED_CATEGORIES = ["gambling", "crypto", "alcohol"] as const;

export const defaultPolicyConfig: PolicyConfig = {
  schemaVersion: POLICY_SCHEMA_VERSION,
  currency: "USD",
  timezone: "UTC",
  limits: {
    perTransactionCents: 50_000,
    employeeMonthlyCents: 1_000_000,
    departmentMonthlyCents: 200_000_000,
    employeeCategoryMonthlyCents: 200_000,
    nearCapPct: 0.1,
  },
  rules: {
    afterHours: true,
    weekend: true,
    foreignMerchant: true,
    newMerchant: true,
    velocity: { enabled: true, max24h: 4, max7d: 12 },
    duplicate: { enabled: true, threshold: 1 },
    outlier: { enabled: true, zscore: 2.5 },
  },
  categories: { blocked: [...BLOCKED_CATEGORIES] },
  exceptions: { approvedVendorBypass: true },
};

export function parsePolicyConfig(input: unknown): PolicyConfig {
  return policyConfigSchema.parse(input);
}

export function safePolicyConfig(input: unknown) {
  return policyConfigSchema.safeParse(input);
}

export function policyConfigEqual(a: PolicyConfig, b: PolicyConfig): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
