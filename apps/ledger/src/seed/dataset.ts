/**
 * Deterministic reference dataset for the ledger seed loader (task 3.5).
 *
 * This is the canonical generator behind the documented seed: seed `1337`,
 * feature version `features-v1`, the 2025 window ending 2025-11-30, 30,010
 * transactions (29,992 base plus 10 story and 8 support rows), 107 employees,
 * 207 merchants, 8 departments, 9 merchant categories, and $4,640,582.00 of
 * total spend.
 *
 * Everything here is pure: no Prisma, no queue, no clock, no `Math.random`. The
 * same seed always produces the same rows, so the ledger fingerprint is stable.
 *
 * The reference *feature rows* are built in memory only. The ledger stores
 * transactions and master data; derived analytics columns (time features, spend
 * aggregates, velocity/duplicate counts, z-score, new-merchant and
 * country-mismatch flags) belong to simopt and are never written to db-ledger.
 * The computation of those columns lives in `@spendlab/domain/features`, shared
 * with the simopt feature pipeline so the reference and the derived store are
 * the same algorithm. One thing is lifted out of the feature rows:
 *
 * - the risk-engine score fields (`riskScore`, `riskEngineVersion`,
 *   `riskScoreAsOf`), the decision-time score the `TransactionCreated` v1
 *   contract carries.
 *
 * Outcome labels are *not* transaction fields: observations live in
 * `transaction_outcomes`, and the seed appends them through the feedback path
 * ({@link toSeedOutcomes}). `deriveDatasetLabels` stays here because the same
 * in-memory reference derivation is what the seed verifies the outcome
 * distribution against; labels never enter `PolicyContext` or the evaluator, and
 * nothing about them is sent to the policy store.
 *
 * The generator logic, constants, and draw order are a verbatim port of the
 * pre-split `apps/web/src/lib/seed.ts`; do not reorder a single draw without
 * expecting a different fingerprint.
 */

import type { PolicyContext } from "@spendlab/domain/evaluator";
import {
  DATASET_SEED,
  FEATURE_VERSION,
  REFERENCE_FINGERPRINT,
  computeFeatureRows,
  datasetFingerprint as fingerprintDataset,
  type ComputedFeatures,
  type DatasetFingerprintInput,
} from "@spendlab/domain/features";
import {
  DEFAULT_LABEL_AS_OF,
  deriveLabels,
  type EventSource,
  type OutcomeKind,
  type RowLabel,
} from "@spendlab/domain/labels";
import { generateOutcomeEvents } from "@spendlab/domain/outcomes";
import { BLOCKED_CATEGORIES, defaultPolicyConfig } from "@spendlab/domain/policy";
import { RISK_ENGINE_VERSION, riskEngineScore } from "@spendlab/domain/risk-engine";
import type { IngestTransactionRequest } from "../transactions/contract.js";

/** Fixed RNG seed. Changing it changes every row and the fingerprint. */
export { DATASET_SEED };

/**
 * Feature version the reference rows carry. Analytics rows must match it.
 *
 * Shared with the simopt feature pipeline through `@spendlab/domain/features` so
 * the seed, the analytics rows, and the read cutoff can never disagree.
 */
export const DATASET_FEATURE_VERSION = FEATURE_VERSION;

/**
 * The ledger fingerprint of the documented dataset: SHA-256 over
 * `{ seed, featureVersion, rows, totalAmountCents, first, last }`, where `first`
 * and `last` are the first and last transaction ids in occurred-time order.
 *
 * Re-exported from `@spendlab/domain/features`: the analytics store recomputes
 * the same value from its feature rows and must land on this constant.
 */
export { REFERENCE_FINGERPRINT };

/** Documented dataset totals, asserted by the loader and the test suite. */
export const EXPECTED_TRANSACTIONS = 30_010;
export const EXPECTED_BASE_TRANSACTIONS = 29_992;
export const EXPECTED_STORY_TRANSACTIONS = 10;
export const EXPECTED_SUPPORT_TRANSACTIONS = 8;
export const EXPECTED_EMPLOYEES = 107;
export const EXPECTED_MERCHANTS = 207;
export const EXPECTED_DEPARTMENTS = 8;
export const EXPECTED_CATEGORIES = 9;
export const EXPECTED_TOTAL_AMOUNT_CENTS = 464_058_200;

/**
 * Documented outcome-observation totals of the seeded dataset.
 *
 * The deterministic outcome generator emits one observation per risky
 * transaction (a chargeback for a review label, an audit finding for a deny
 * label) plus a manager override for every allow-labeled transaction the
 * baseline policy would review or deny. The label view at the dataset label
 * date (`DEFAULT_LABEL_AS_OF`) therefore decides every one of the 30,010 rows:
 * 5,400 bad and 24,610 clean, which is the reference distribution the demo
 * numbers depend on (57.9% review, 11.8% bad approvals).
 */
export const EXPECTED_OUTCOME_OBSERVATIONS = 20_472;
export const EXPECTED_CHARGEBACKS = 3_440;
export const EXPECTED_AUDIT_FINDINGS = 1_960;
export const EXPECTED_MANAGER_OVERRIDES = 15_072;
export const EXPECTED_BAD_LABELS = 5_400;
export const EXPECTED_CLEAN_LABELS = 24_610;

const START = Date.UTC(2025, 0, 1);
const DAY = 86_400_000;
const BASE_COUNT = 29_992;

export const DEPARTMENTS = [
  { id: "dep_eng", name: "Engineering" },
  { id: "dep_sales", name: "Sales" },
  { id: "dep_mkt", name: "Marketing" },
  { id: "dep_fin", name: "Finance" },
  { id: "dep_hr", name: "People" },
  { id: "dep_ops", name: "Operations" },
  { id: "dep_prod", name: "Product" },
  { id: "dep_legal", name: "Legal" },
] as const;

const FIRST = [
  "Avery", "Jordan", "Riley", "Morgan", "Casey", "Taylor", "Jamie", "Drew", "Robin", "Quinn",
  "Alex", "Sam", "Charlie", "Parker", "Reese", "Skyler", "Dakota", "Emerson", "Finley", "Rowan",
];
const LAST = [
  "Chen", "Patel", "Garcia", "Kim", "Nguyen", "Smith", "Johnson", "Brown", "Davis", "Miller",
  "Wilson", "Moore", "Taylor", "Anderson", "Thomas", "Jackson", "White", "Harris", "Martin", "Clark",
];

const CATEGORIES = [
  { category: "meals", weight: 30, min: 2_500, max: 12_000, approved: 0.15 },
  { category: "software", weight: 20, min: 5_000, max: 40_000, approved: 0.35 },
  { category: "office", weight: 15, min: 2_000, max: 30_000, approved: 0.3 },
  { category: "travel", weight: 10, min: 20_000, max: 45_000, approved: 0.2 },
  { category: "ads", weight: 10, min: 20_000, max: 45_000, approved: 0.1 },
  { category: "entertainment", weight: 8, min: 5_000, max: 35_000, approved: 0.1 },
  { category: "alcohol", weight: 3, min: 3_000, max: 20_000, approved: 0 },
  { category: "gambling", weight: 2, min: 5_000, max: 35_000, approved: 0 },
  { category: "crypto", weight: 2, min: 10_000, max: 40_000, approved: 0 },
] as const;

const DESCRIPTION: Record<string, string[]> = {
  meals: ["Team lunch", "Client dinner", "Coffee and snacks", "Working dinner"],
  software: ["SaaS renewal", "Developer tool", "Design software", "Analytics subscription"],
  office: ["Office supplies", "Ergonomic equipment", "Team supplies", "Shipping"],
  travel: ["Hotel", "Flight", "Ground transport", "Conference travel"],
  ads: ["Campaign spend", "Sponsored placement", "Creative production", "Ad platform"],
  entertainment: ["Team event", "Client entertainment", "Studio booking"],
  alcohol: ["Client bar tab", "Event drinks"],
  gambling: ["Gaming charge", "Casino charge"],
  crypto: ["Digital asset purchase", "Crypto platform"],
};

/** Employee master data referenced by the transactions. */
export type SeedEmployee = {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
};

/** Merchant master data referenced by the transactions. */
export type SeedMerchant = {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor: boolean;
};

/** A generated transaction before any ingestion or feature derivation. */
export type SeedTx = {
  id: string;
  employeeId: string;
  merchantId: string;
  amountCents: number;
  occurredAt: Date;
  description: string;
  isStory: boolean;
};

/**
 * The pre-split reference feature row, computed in memory only.
 *
 * It is structurally a `PolicyContext` plus the seed-internal risk label, so the
 * domain's outcome generator and evaluator can run on it unchanged. simopt
 * recomputes this row from the event stream; the ledger persists none of it
 * except the label and risk-engine fields the event contract carries.
 */
export type SeedFeatureRow = PolicyContext & {
  featureVersion: string;
  /** Seed-internal risk label used only to generate outcome events. */
  expectedAction: string;
  riskType: string;
  riskScore: number;
  riskEngineVersion: string;
  riskScoreAsOf: Date;
};

/** The generated dataset, in generation order plus occurred-time order. */
export type SeedDataset = {
  seed: number;
  featureVersion: string;
  departments: readonly { id: string; name: string }[];
  categories: readonly string[];
  /** Employees in generation order (100 generated + 7 story employees). */
  employees: SeedEmployee[];
  /** Merchants in generation order (200 generated + 7 story merchants). */
  merchants: SeedMerchant[];
  /** 29,992 base rows followed by the 18 hand-written story/support rows. */
  transactions: SeedTx[];
  /** One row per transaction, sorted by `occurredAt` then id. */
  rows: SeedFeatureRow[];
};

/** Inputs of the ledger fingerprint: the exact object the reference hashes. */
export type FingerprintInput = DatasetFingerprintInput;

function mulberry32(seed: number) {
  let value = seed;
  return function random() {
    value |= 0;
    value = (value + 0x6d2b79f5) | 0;
    let t = Math.imul(value ^ (value >>> 15), 1 | value);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pickWeighted<T extends { weight: number }>(items: readonly T[], rng: () => number): T {
  const total = items.reduce((sum, item) => sum + item.weight, 0);
  let target = rng() * total;
  for (const item of items) {
    target -= item.weight;
    if (target <= 0) return item;
  }
  return items[items.length - 1];
}

function amountFor(category: string, rng: () => number): number {
  const config = CATEGORIES.find((item) => item.category === category) ?? CATEGORIES[1];
  const raw = config.min + rng() * (config.max - config.min);
  const boost = rng() < 0.08 ? 1.1 : 1;
  return Math.max(100, Math.round((raw * boost) / 100) * 100);
}

function dateFor(rng: () => number): Date {
  const day = Math.floor(rng() * 334);
  let date = new Date(START + day * DAY);
  const business = rng() < 0.55;
  if (business) {
    const dow = date.getUTCDay();
    if (dow === 0) date = new Date(date.getTime() - 2 * DAY);
    if (dow === 6) date = new Date(date.getTime() - DAY);
  }
  const hour = business ? 8 + Math.floor(rng() * 12) : Math.floor(rng() * 24);
  const minute = Math.floor(rng() * 60);
  date.setUTCHours(hour, minute, 0, 0);
  return date;
}

function generateEmployees(rng: () => number): SeedEmployee[] {
  return Array.from({ length: 100 }, (_, index) => {
    const department = DEPARTMENTS[Math.floor(rng() * DEPARTMENTS.length)];
    const countryRoll = rng();
    const country = countryRoll < 0.9 ? "US" : countryRoll < 0.94 ? "GB" : countryRoll < 0.97 ? "DE" : "BR";
    const seniorityRoll = rng();
    const seniority =
      seniorityRoll < 0.5 ? "IC" : seniorityRoll < 0.8 ? "Senior" : seniorityRoll < 0.92 ? "Manager" : seniorityRoll < 0.98 ? "Director" : "VP";
    const name = `${FIRST[index % FIRST.length]} ${LAST[Math.floor(index / FIRST.length) % LAST.length]}`;
    return {
      id: `emp_${String(index + 1).padStart(3, "0")}`,
      name,
      departmentId: department.id,
      departmentName: department.name,
      seniority,
      country,
    };
  });
}

function generateMerchants(rng: () => number): SeedMerchant[] {
  const prefixes = ["Northwind", "Acme", "Globex", "Initech", "Umbrella", "Soylent", "Hooli", "Vandelay", "Stark", "Wayne"];
  return Array.from({ length: 200 }, (_, index) => {
    const category = pickWeighted(CATEGORIES, rng);
    const countryRoll = rng();
    const foreignChance =
      category.category === "travel" ? 0.4 : ["software", "ads"].includes(category.category) ? 0.15 : 0.06;
    const country = countryRoll < 1 - foreignChance ? "US" : countryRoll < 1 - foreignChance / 2 ? "GB" : "DE";
    return {
      id: `mer_${String(index + 1).padStart(3, "0")}`,
      name: `${prefixes[Math.floor(rng() * prefixes.length)]} ${category.category} ${String(index + 1).padStart(3, "0")}`,
      category: category.category,
      country,
      approvedVendor: rng() < category.approved,
    };
  });
}

function generateBase(
  rng: () => number,
  employees: SeedEmployee[],
  merchants: SeedMerchant[],
): SeedTx[] {
  const transactions: SeedTx[] = [];
  for (let index = 0; index < BASE_COUNT; index++) {
    const employee = employees[Math.floor(rng() * employees.length)];
    const merchant = merchants[Math.floor(rng() * merchants.length)];
    const descriptions = DESCRIPTION[merchant.category] ?? ["Purchase"];
    transactions.push({
      id: `txn_${String(index + 1).padStart(6, "0")}`,
      employeeId: employee.id,
      merchantId: merchant.id,
      amountCents: amountFor(merchant.category, rng),
      occurredAt: dateFor(rng),
      description: descriptions[Math.floor(rng() * descriptions.length)],
      isStory: false,
    });
  }
  return transactions;
}

function capFrictionAmounts(
  transactions: SeedTx[],
  employees: SeedEmployee[],
  merchants: SeedMerchant[],
): SeedTx[] {
  const employeeById = new Map(employees.map((employee) => [employee.id, employee]));
  const merchantById = new Map(merchants.map((merchant) => [merchant.id, merchant]));
  const seen = new Set<string>();

  return [...transactions]
    .sort((a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id))
    .map((transaction) => {
      const employee = employeeById.get(transaction.employeeId);
      const merchant = merchantById.get(transaction.merchantId);
      if (!employee || !merchant) return transaction;
      const hour = transaction.occurredAt.getUTCHours();
      const day = transaction.occurredAt.getUTCDay();
      const offHours = hour < 7 || hour >= 20 || day === 0 || day === 6;
      const key = `${transaction.employeeId}|${transaction.merchantId}`;
      const newMerchant = !seen.has(key);
      const foreign = merchant.country !== employee.country;
      seen.add(key);
      if (!offHours && !newMerchant && !foreign) return transaction;
      return { ...transaction, amountCents: Math.min(transaction.amountCents, 20_000) };
    });
}

function storyEmployee(id: string, departmentId: string): SeedEmployee {
  const department = DEPARTMENTS.find((item) => item.id === departmentId) ?? DEPARTMENTS[0];
  return {
    id,
    name: `Story ${id.replace("emp_story_", "").replaceAll("_", " ")}`,
    departmentId: department.id,
    departmentName: department.name,
    seniority: "IC",
    country: "US",
  };
}

function storyMerchant(
  id: string,
  category: string,
  country: string,
  approvedVendor: boolean,
): SeedMerchant {
  return {
    id,
    name: `Story ${category} vendor`,
    category,
    country,
    approvedVendor,
  };
}

function storyTransactions(employees: SeedEmployee[], merchants: SeedMerchant[]): SeedTx[] {
  const stories: SeedTx[] = [];
  const byCategory = (category: string) =>
    merchants.find((merchant) => merchant.category === category) ?? merchants[0];

  const nearEmployee = storyEmployee("emp_story_near", "dep_eng");
  const foreignEmployee = storyEmployee("emp_story_foreign", "dep_sales");
  const newEmployee = storyEmployee("emp_story_new", "dep_ops");
  const afterEmployee = storyEmployee("emp_story_after", "dep_mkt");
  const weekendEmployee = storyEmployee("emp_story_weekend", "dep_mkt");
  const vendorEmployee = storyEmployee("emp_story_vendor", "dep_eng");
  const gamblingEmployee = storyEmployee("emp_story_gambling", "dep_ops");
  employees.push(nearEmployee, foreignEmployee, newEmployee, afterEmployee, weekendEmployee, vendorEmployee, gamblingEmployee);

  const nearMerchant = storyMerchant("mer_story_software", "software", "US", false);
  const foreignMerchant = storyMerchant("mer_story_foreign", "software", "GB", false);
  const newMerchant = storyMerchant("mer_story_new", "office", "US", false);
  const afterMerchant = storyMerchant("mer_story_after", "meals", "US", false);
  const weekendMerchant = storyMerchant("mer_story_weekend", "ads", "US", false);
  const vendorMerchant = storyMerchant("mer_story_vendor", "software", "GB", true);
  const gamblingMerchant = storyMerchant("mer_story_gambling", "gambling", "US", false);
  merchants.push(nearMerchant, foreignMerchant, newMerchant, afterMerchant, weekendMerchant, vendorMerchant, gamblingMerchant);

  const add = (
    id: string,
    employeeId: string,
    merchantId: string,
    amountCents: number,
    occurredAt: string,
    description: string,
    isStory = true,
  ) => {
    stories.push({
      id,
      employeeId,
      merchantId,
      amountCents,
      occurredAt: new Date(occurredAt),
      description,
      isStory,
    });
  };

  add("txn_story_near", nearEmployee.id, nearMerchant.id, 48_000, "2025-11-18T14:00:00Z", "Near-cap SaaS renewal");
  add("txn_story_foreign", foreignEmployee.id, foreignMerchant.id, 25_000, "2025-11-19T15:00:00Z", "Overseas design tool");
  add("txn_story_new", newEmployee.id, newMerchant.id, 12_000, "2025-11-20T16:00:00Z", "New office supplier");
  add("txn_story_after", afterEmployee.id, afterMerchant.id, 8_000, "2025-11-21T23:00:00Z", "Late team dinner");
  add("txn_story_weekend", weekendEmployee.id, weekendMerchant.id, 15_000, "2025-11-22T14:00:00Z", "Weekend campaign boost");
  add("txn_story_vendor", vendorEmployee.id, vendorMerchant.id, 30_000, "2025-11-24T14:00:00Z", "Pre-approved vendor renewal");
  add("txn_story_gambling", gamblingEmployee.id, gamblingMerchant.id, 20_000, "2025-11-26T14:00:00Z", "Unapproved gaming charge");

  const velocityEmployee = employees[6];
  const velocityMerchant = byCategory("meals");
  for (let index = 0; index < 4; index++) {
    add(
      `txn_velocity_${index + 1}`,
      velocityEmployee.id,
      velocityMerchant.id,
      4_000 + index * 100,
      `2025-11-20T${String(9 + index).padStart(2, "0")}:00:00Z`,
      "Team meal",
      false,
    );
  }
  add("txn_story_velocity", velocityEmployee.id, velocityMerchant.id, 5_000, "2025-11-20T13:00:00Z", "Fourth meal run");

  const duplicateEmployee = employees[7];
  const duplicateMerchant = byCategory("office");
  add("txn_duplicate_1", duplicateEmployee.id, duplicateMerchant.id, 6_000, "2025-11-21T10:00:00Z", "Office supplies", false);
  add("txn_story_duplicate", duplicateEmployee.id, duplicateMerchant.id, 6_000, "2025-11-21T12:00:00Z", "Duplicate office charge");

  const outlierEmployee = employees[10];
  const outlierMerchant = byCategory("software");
  add("txn_outlier_1", outlierEmployee.id, outlierMerchant.id, 20_000, "2025-10-01T10:00:00Z", "Software renewal", false);
  add("txn_outlier_2", outlierEmployee.id, outlierMerchant.id, 22_000, "2025-10-15T10:00:00Z", "Software renewal", false);
  add("txn_outlier_3", outlierEmployee.id, outlierMerchant.id, 18_000, "2025-11-01T10:00:00Z", "Software renewal", false);
  add("txn_story_outlier", outlierEmployee.id, outlierMerchant.id, 40_000, "2025-11-25T14:00:00Z", "Unusual software purchase");

  return stories;
}

function labelFor(
  tx: SeedTx,
  merchant: SeedMerchant,
  features: ComputedFeatures,
): { expectedAction: string; riskType: string; riskScore: number } {
  if (BLOCKED_CATEGORIES.includes(merchant.category as (typeof BLOCKED_CATEGORIES)[number])) {
    return { expectedAction: "deny", riskType: "blocked_category", riskScore: 100 };
  }

  let score = 0;
  let riskType = "none";

  if (!merchant.approvedVendor && tx.amountCents > 25_000) {
    score += 30;
    riskType = "high_amount";
  }
  if (tx.amountCents >= 40_000) {
    score += 20;
    riskType = "high_amount";
  }
  if (features.employeeTxnCount24h >= 4 || features.employeeTxnCount7d >= 12) {
    score += 30;
    if (riskType === "none") riskType = "velocity";
  }
  if (features.duplicateCount48h >= 1) {
    score += 30;
    if (riskType === "none") riskType = "duplicate";
  }
  if (Math.abs(features.amountZscore) >= 3) {
    score += 25;
    if (riskType === "none") riskType = "outlier";
  }

  const expectedAction = score >= 60 ? "deny" : score >= 20 ? "review" : "allow";
  return { expectedAction, riskType, riskScore: Math.min(100, score) };
}

/**
 * Build the in-memory reference rows.
 *
 * The computed features come from `@spendlab/domain/features` — the same
 * function the simopt ingestion pipeline recomputes analytics rows with — so the
 * reference and the derived store cannot drift. What stays here is the
 * seed-only part: the internal risk label that drives outcome generation and the
 * risk-engine score that travels in the event payload.
 */
function buildFeatureRows(
  transactions: SeedTx[],
  employees: SeedEmployee[],
  merchants: SeedMerchant[],
): SeedFeatureRow[] {
  const employeeById = new Map(employees.map((employee) => [employee.id, employee]));
  const merchantById = new Map(merchants.map((merchant) => [merchant.id, merchant]));
  const transactionById = new Map(transactions.map((transaction) => [transaction.id, transaction]));

  const computed = computeFeatureRows(
    transactions.map((tx) => {
      const employee = employeeById.get(tx.employeeId);
      const merchant = merchantById.get(tx.merchantId);
      if (!employee || !merchant) throw new Error(`Missing employee/merchant for ${tx.id}`);
      return {
        transactionId: tx.id,
        occurredAt: tx.occurredAt,
        amountCents: tx.amountCents,
        employeeId: employee.id,
        departmentId: employee.departmentId,
        employeeCountry: employee.country,
        merchantId: merchant.id,
        merchantCategory: merchant.category,
        merchantCountry: merchant.country,
      };
    }),
  );

  return computed.map(({ transactionId, features }) => {
    const tx = transactionById.get(transactionId);
    if (tx === undefined) throw new Error(`Missing transaction for ${transactionId}`);
    const employee = employeeById.get(tx.employeeId);
    const merchant = merchantById.get(tx.merchantId);
    if (!employee || !merchant) throw new Error(`Missing employee/merchant for ${tx.id}`);

    const label = labelFor(tx, merchant, features);

    return {
      transactionId,
      featureVersion: DATASET_FEATURE_VERSION,
      occurredAt: tx.occurredAt,
      employeeId: employee.id,
      employeeName: employee.name,
      departmentId: employee.departmentId,
      departmentName: employee.departmentName,
      seniority: employee.seniority,
      employeeCountry: employee.country,
      merchantId: merchant.id,
      merchantName: merchant.name,
      merchantCategory: merchant.category,
      merchantCountry: merchant.country,
      approvedVendor: merchant.approvedVendor,
      amountCents: tx.amountCents,
      currency: "USD",
      hourOfDay: features.hourOfDay,
      dayOfWeek: features.dayOfWeek,
      isWeekend: features.isWeekend,
      employeeDailySpendCents: features.employeeDailySpendCents,
      employeeMonthlySpendCents: features.employeeMonthlySpendCents,
      departmentMonthlySpendCents: features.departmentMonthlySpendCents,
      employeeCategoryMonthlySpendCents: features.employeeCategoryMonthlySpendCents,
      employeeTxnCount24h: features.employeeTxnCount24h,
      employeeTxnCount7d: features.employeeTxnCount7d,
      employeeMerchantTxnCount30d: features.employeeMerchantTxnCount30d,
      duplicateCount48h: features.duplicateCount48h,
      amountZscore: features.amountZscore,
      isNewMerchant: features.isNewMerchant,
      countryMismatch: features.countryMismatch,
      expectedAction: label.expectedAction,
      riskType: label.riskType,
      riskScore: riskEngineScore(tx.id, label.riskScore),
      riskEngineVersion: RISK_ENGINE_VERSION,
      riskScoreAsOf: tx.occurredAt,
      isStory: tx.isStory,
    };
  });
}

/** Generate the reference dataset. Pure and deterministic. */
export function generateDataset(): SeedDataset {
  const rng = mulberry32(DATASET_SEED);
  const employees = generateEmployees(rng);
  const merchants = generateMerchants(rng);
  const base = capFrictionAmounts(generateBase(rng, employees, merchants), employees, merchants);
  const stories = storyTransactions(employees, merchants);
  const transactions = [...base, ...stories];
  const rows = buildFeatureRows(transactions, employees, merchants);

  return {
    seed: DATASET_SEED,
    featureVersion: DATASET_FEATURE_VERSION,
    departments: DEPARTMENTS.map((department) => ({ id: department.id, name: department.name })),
    categories: CATEGORIES.map((category) => category.category),
    employees,
    merchants,
    transactions,
    rows,
  };
}

/** Total spend of the dataset in cents. */
export function totalAmountCents(rows: readonly Pick<SeedFeatureRow, "amountCents">[]): number {
  return rows.reduce((sum, row) => sum + row.amountCents, 0);
}

/**
 * The ledger fingerprint: SHA-256 over the JSON object the reference seed
 * hashed, with `first`/`last` taken from occurred-time order.
 *
 * Delegates to `@spendlab/domain/features` so the analytics store recomputes the
 * identical value from its feature rows.
 */
export function ledgerFingerprint(input: FingerprintInput): string {
  return fingerprintDataset(input);
}

/** Fingerprint the reference rows exactly as the pre-split seed did. */
export function datasetFingerprint(rows: readonly SeedFeatureRow[]): string {
  return ledgerFingerprint({
    seed: DATASET_SEED,
    featureVersion: DATASET_FEATURE_VERSION,
    rows: rows.length,
    totalAmountCents: totalAmountCents(rows),
    first: rows[0]?.transactionId ?? null,
    last: rows[rows.length - 1]?.transactionId ?? null,
  });
}

/**
 * One deterministic outcome observation the seed appends to the ledger source.
 *
 * The id is the generator's (`oe_<transactionId>`), so a reseed writes exactly
 * the same source rows and publishes the same `OutcomeObserved` payloads. An
 * outcome belongs to a transaction, never to a policy version.
 */
export type SeedOutcome = {
  id: string;
  transactionId: string;
  source: EventSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
};

/**
 * The reference outcome observations of the dataset, in generation order.
 *
 * This is the pre-split seed's own generator (`@spendlab/domain/outcomes`) with
 * the default policy configuration: a chargeback 90 days after a review label, an
 * audit finding 90 days after a deny label, and a manager override one day after
 * an allow-labeled transaction the baseline would review or deny. No wall clock
 * and no random input are involved, so the rows are identical on every run.
 */
export function toSeedOutcomes(dataset: SeedDataset): SeedOutcome[] {
  return generateOutcomeEvents(dataset.rows, defaultPolicyConfig).map((event) => ({
    id: event.id,
    transactionId: event.transactionId,
    source: event.source,
    outcome: event.outcome,
    riskType: event.riskType,
    observedAt: event.observedAt,
    amountCents: event.amountCents,
  }));
}

/**
 * Derive the outcome-label fields the reference dataset reports.
 *
 * Same derivation as the pre-split seed: the synthetic outcome observations
 * generated from the in-memory reference rows and the default policy config, then
 * `deriveLabels` at `DEFAULT_LABEL_AS_OF`. Returns one label per row keyed by
 * transaction id. Nothing here is persisted: labels are a read-time view over the
 * seeded outcomes, and they never enter policy context.
 */
export function deriveDatasetLabels(
  rows: readonly SeedFeatureRow[],
): Map<string, RowLabel> {
  const events = generateOutcomeEvents(rows, defaultPolicyConfig);
  const labels = deriveLabels(rows, events, DEFAULT_LABEL_AS_OF);
  return new Map(labels.map((label) => [label.transactionId, label]));
}

/** How many rows the label view decides as bad/clean/unknown at the label date. */
export function labelDistribution(
  labels: Iterable<RowLabel>,
): { bad: number; clean: number; unknown: number } {
  const distribution = { bad: 0, clean: 0, unknown: 0 };
  for (const label of labels) {
    distribution[label.riskOutcome] += 1;
  }
  return distribution;
}

/**
 * Build the `POST /transactions` rows for the dataset, in occurred-time order.
 *
 * Every row carries the risk-engine fields the `TransactionCreated` v1 contract
 * requires, so a single ingest call publishes exactly one event per committed
 * transaction. Outcome labels are not carried: the observations are appended to
 * `transaction_outcomes` by the later outcome-seed phase.
 */
export function toIngestRequests(dataset: SeedDataset): IngestTransactionRequest[] {
  const descriptionById = new Map(dataset.transactions.map((tx) => [tx.id, tx.description]));

  return dataset.rows.map((row) => {
    const description = descriptionById.get(row.transactionId);
    if (description === undefined) {
      throw new Error(`Missing description for transaction ${row.transactionId}`);
    }

    return {
      id: row.transactionId,
      occurredAt: row.occurredAt.toISOString(),
      amountCents: row.amountCents,
      currency: row.currency,
      description,
      isStory: row.isStory,
      employee: {
        id: row.employeeId,
        name: row.employeeName,
        departmentId: row.departmentId,
        departmentName: row.departmentName,
        seniority: row.seniority,
        country: row.employeeCountry,
      },
      merchant: {
        id: row.merchantId,
        name: row.merchantName,
        category: row.merchantCategory,
        country: row.merchantCountry,
        approvedVendor: row.approvedVendor,
      },
      riskScore: row.riskScore,
      riskEngineVersion: row.riskEngineVersion,
      riskScoreAsOf: row.riskScoreAsOf.toISOString(),
    };
  });
}
