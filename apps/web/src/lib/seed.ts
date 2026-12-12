import { Prisma } from "@prisma/client";
import { calibrateScores } from "@spendlab/domain/calibration";
import { evaluatePolicy, type PolicyContext } from "@spendlab/domain/evaluator";
import { DEFAULT_LABEL_AS_OF, deriveLabels } from "@spendlab/domain/labels";
import { computeMetrics, type ScoredRow } from "@spendlab/domain/metrics";
import { generateOutcomeEvents } from "@spendlab/domain/outcomes";
import { BLOCKED_CATEGORIES, defaultPolicyConfig } from "@spendlab/domain/policy";
import { prisma } from "./db";
import { hashConfig, sha256 } from "@spendlab/domain/hash";
import { RISK_ENGINE_VERSION, riskEngineScore } from "@spendlab/domain/risk-engine";

const SEED = 1337;
const FEATURE_VERSION = "features-v1";
const START = Date.UTC(2025, 0, 1);
const DAY = 86_400_000;
const BASE_COUNT = 29_992;

const DEPARTMENTS = [
  { id: "dep_eng", name: "Engineering" },
  { id: "dep_sales", name: "Sales" },
  { id: "dep_mkt", name: "Marketing" },
  { id: "dep_fin", name: "Finance" },
  { id: "dep_hr", name: "People" },
  { id: "dep_ops", name: "Operations" },
  { id: "dep_prod", name: "Product" },
  { id: "dep_legal", name: "Legal" },
];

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

type SeedEmployee = {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
};

type SeedMerchant = {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor: boolean;
};

type SeedTx = {
  id: string;
  employeeId: string;
  merchantId: string;
  amountCents: number;
  occurredAt: Date;
  description: string;
  isStory: boolean;
};

type FeatureRow = {
  transactionId: string;
  featureVersion: string;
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
  /** Seed-internal risk label used only to generate outcome events; not a `PolicyFeatureRow` column. */
  expectedAction: string;
  riskType: string;
  riskScore: number;
  riskEngineVersion: string;
  riskScoreAsOf: Date;
  isStory: boolean;
};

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
  features: {
    isNewMerchant: boolean;
    countryMismatch: boolean;
    employeeTxnCount24h: number;
    employeeTxnCount7d: number;
    duplicateCount48h: number;
    amountZscore: number;
  },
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

function zscore(prior: number[], amount: number): number {
  if (prior.length < 3) return 0;
  const mean = prior.reduce((sum, value) => sum + value, 0) / prior.length;
  const variance = prior.reduce((sum, value) => sum + (value - mean) ** 2, 0) / prior.length;
  const sd = Math.sqrt(variance);
  return sd === 0 ? 0 : Number(((amount - mean) / sd).toFixed(4));
}

function buildFeatureRows(
  transactions: SeedTx[],
  employees: SeedEmployee[],
  merchants: SeedMerchant[],
): FeatureRow[] {
  const employeeById = new Map(employees.map((employee) => [employee.id, employee]));
  const merchantById = new Map(merchants.map((merchant) => [merchant.id, merchant]));
  const historyByEmployee = new Map<string, { at: number; merchantId: string; amountCents: number }[]>();
  const dailySpend = new Map<string, number>();
  const monthlySpend = new Map<string, number>();
  const departmentMonthlySpend = new Map<string, number>();
  const categoryMonthlySpend = new Map<string, number>();
  const duplicateHistory = new Map<string, number[]>();
  const categoryAmounts = new Map<string, number[]>();

  const sorted = [...transactions].sort(
    (a, b) => a.occurredAt.getTime() - b.occurredAt.getTime() || a.id.localeCompare(b.id),
  );

  return sorted.map((tx) => {
    const employee = employeeById.get(tx.employeeId);
    const merchant = merchantById.get(tx.merchantId);
    if (!employee || !merchant) throw new Error(`Missing employee/merchant for ${tx.id}`);

    const at = tx.occurredAt.getTime();
    const history = historyByEmployee.get(tx.employeeId) ?? [];
    const employeeTxnCount24h = history.filter((item) => item.at > at - DAY && item.at < at).length;
    const employeeTxnCount7d = history.filter((item) => item.at > at - 7 * DAY && item.at < at).length;
    const employeeMerchantTxnCount30d = history.filter(
      (item) => item.merchantId === tx.merchantId && item.at > at - 30 * DAY && item.at < at,
    ).length;
    const duplicateKey = `${tx.employeeId}|${tx.merchantId}|${tx.amountCents}`;
    const duplicateCount48h = (duplicateHistory.get(duplicateKey) ?? []).filter(
      (timestamp) => timestamp > at - 2 * DAY && timestamp < at,
    ).length;
    const priorCategoryAmounts = categoryAmounts.get(`${tx.employeeId}|${merchant.category}`) ?? [];
    const isNewMerchant = !history.some((item) => item.merchantId === tx.merchantId);
    const countryMismatch = merchant.country !== employee.country;
    const amountZscore = zscore(priorCategoryAmounts, tx.amountCents);

    const date = tx.occurredAt;
    const dayKey = `${tx.employeeId}|${date.toISOString().slice(0, 10)}`;
    const monthKey = `${tx.employeeId}|${date.toISOString().slice(0, 7)}`;
    const departmentKey = `${employee.departmentId}|${date.toISOString().slice(0, 7)}`;
    const categoryKey = `${tx.employeeId}|${merchant.category}|${date.toISOString().slice(0, 7)}`;

    const employeeDailySpendCents = (dailySpend.get(dayKey) ?? 0) + tx.amountCents;
    const employeeMonthlySpendCents = (monthlySpend.get(monthKey) ?? 0) + tx.amountCents;
    const departmentMonthlySpendCents = (departmentMonthlySpend.get(departmentKey) ?? 0) + tx.amountCents;
    const employeeCategoryMonthlySpendCents = (categoryMonthlySpend.get(categoryKey) ?? 0) + tx.amountCents;

    dailySpend.set(dayKey, employeeDailySpendCents);
    monthlySpend.set(monthKey, employeeMonthlySpendCents);
    departmentMonthlySpend.set(departmentKey, departmentMonthlySpendCents);
    categoryMonthlySpend.set(categoryKey, employeeCategoryMonthlySpendCents);

    history.push({ at, merchantId: tx.merchantId, amountCents: tx.amountCents });
    historyByEmployee.set(tx.employeeId, history);
    duplicateHistory.set(duplicateKey, [...(duplicateHistory.get(duplicateKey) ?? []), at]);
    categoryAmounts.set(`${tx.employeeId}|${merchant.category}`, [...priorCategoryAmounts, tx.amountCents]);

    const label = labelFor(tx, merchant, {
      isNewMerchant,
      countryMismatch,
      employeeTxnCount24h,
      employeeTxnCount7d,
      duplicateCount48h,
      amountZscore,
    });

    return {
      transactionId: tx.id,
      featureVersion: FEATURE_VERSION,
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
      hourOfDay: date.getUTCHours(),
      dayOfWeek: date.getUTCDay(),
      isWeekend: date.getUTCDay() === 0 || date.getUTCDay() === 6,
      employeeDailySpendCents,
      employeeMonthlySpendCents,
      departmentMonthlySpendCents,
      employeeCategoryMonthlySpendCents,
      employeeTxnCount24h,
      employeeTxnCount7d,
      employeeMerchantTxnCount30d,
      duplicateCount48h,
      amountZscore,
      isNewMerchant,
      countryMismatch,
      expectedAction: label.expectedAction,
      riskType: label.riskType,
      riskScore: riskEngineScore(tx.id, label.riskScore),
      riskEngineVersion: RISK_ENGINE_VERSION,
      riskScoreAsOf: tx.occurredAt,
      isStory: tx.isStory,
    };
  });
}

function chunks<T>(items: T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) result.push(items.slice(index, index + size));
  return result;
}

export type SeedSummary = {
  featureVersion: string;
  fingerprint: string;
  transactions: number;
  features: number;
  employees: number;
  merchants: number;
  reviewRate: number;
  badApprovalRate: number;
  reviewCostCents: number;
};

export async function seedDatabase(): Promise<SeedSummary> {
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE "OutcomeEvent", "TransactionDecision", "PolicyFeatureRow", "Transaction", "ApprovalRequest", "Employee", "Merchant", "Department", "PolicyVersion", "Policy", "FeatureMeta" CASCADE',
  );

  const rng = mulberry32(SEED);
  const employees = generateEmployees(rng);
  const merchants = generateMerchants(rng);
  const base = capFrictionAmounts(generateBase(rng, employees, merchants), employees, merchants);
  const stories = storyTransactions(employees, merchants);
  const transactions = [...base, ...stories];
  const rows = buildFeatureRows(transactions, employees, merchants);
  const config = defaultPolicyConfig;

  await prisma.department.createMany({
    data: DEPARTMENTS.map((department) => ({ id: department.id, name: department.name })),
  });
  await prisma.employee.createMany({
    data: employees.map((employee) => ({
      id: employee.id,
      name: employee.name,
      departmentId: employee.departmentId,
      seniority: employee.seniority,
      country: employee.country,
    })),
  });
  await prisma.merchant.createMany({
    data: merchants.map((merchant) => ({
      id: merchant.id,
      name: merchant.name,
      category: merchant.category,
      country: merchant.country,
      approvedVendor: merchant.approvedVendor,
    })),
  });

  for (const chunk of chunks(transactions, 5_000)) {
    await prisma.transaction.createMany({
      data: chunk.map((transaction) => ({
        id: transaction.id,
        employeeId: transaction.employeeId,
        merchantId: transaction.merchantId,
        amountCents: transaction.amountCents,
        currency: "USD",
        occurredAt: transaction.occurredAt,
        description: transaction.description,
        isStory: transaction.isStory,
      })),
    });
  }

  for (const chunk of chunks(rows, 500)) {
    await prisma.policyFeatureRow.createMany({
      // The seed's internal risk label drives outcome generation; it is not a stored column.
      data: chunk.map(({ expectedAction, ...input }) => {
        void expectedAction;
        return input;
      }),
    });
  }

  const outcomeEvents = generateOutcomeEvents(rows, config);
  for (const chunk of chunks(outcomeEvents, 5_000)) {
    await prisma.outcomeEvent.createMany({ data: chunk });
  }

  const labelByTransaction = new Map(
    deriveLabels(rows, outcomeEvents, DEFAULT_LABEL_AS_OF).map((label) => [
      label.transactionId,
      label,
    ]),
  );
  const scored = rows.map((row) => ({
    row: {
      ...(row as unknown as ScoredRow),
      riskOutcome: labelByTransaction.get(row.transactionId)?.riskOutcome ?? "unknown",
    },
    decision: evaluatePolicy(row as unknown as PolicyContext, config),
  }));
  const metrics = computeMetrics(scored);
  const calibration = calibrateScores(
    scored.map(({ row, decision }) => ({
      riskScore: row.riskScore,
      riskOutcome: row.riskOutcome,
      action: decision.action,
    })),
    RISK_ENGINE_VERSION,
  );
  const fingerprint = sha256(
    JSON.stringify({
      seed: SEED,
      featureVersion: FEATURE_VERSION,
      rows: rows.length,
      totalAmountCents: rows.reduce((sum, row) => sum + row.amountCents, 0),
      first: rows[0]?.transactionId,
      last: rows[rows.length - 1]?.transactionId,
    }),
  );
  const configHash = hashConfig(config);

  const policyId = "pol_corp_spend";
  const versionId = "pv_baseline";
  await prisma.policy.create({
    data: {
      id: policyId,
      name: "Corporate spend policy",
      description: "Baseline policy for corporate spend.",
    },
  });
  await prisma.policyVersion.create({
    data: {
      id: versionId,
      policyId,
      version: 1,
      config: config as unknown as Prisma.InputJsonValue,
      configHash,
      status: "active",
      metrics: metrics as unknown as Prisma.InputJsonValue,
      note: "Seeded baseline",
    },
  });
  await prisma.policy.update({
    where: { id: policyId },
    data: { activeVersionId: versionId },
  });
  await prisma.featureMeta.create({
    data: {
      id: "current",
      featureVersion: FEATURE_VERSION,
      fingerprint,
      seed: SEED,
      rowCount: rows.length,
      lastTransactionAt: rows[rows.length - 1]?.occurredAt,
      labelAsOf: DEFAULT_LABEL_AS_OF,
      riskEngineVersion: RISK_ENGINE_VERSION,
      calibration: calibration as unknown as Prisma.InputJsonValue,
    },
  });

  return {
    featureVersion: FEATURE_VERSION,
    fingerprint,
    transactions: transactions.length,
    features: rows.length,
    employees: employees.length,
    merchants: merchants.length,
    reviewRate: metrics.reviewRate,
    badApprovalRate: metrics.badApprovalRate,
    reviewCostCents: metrics.reviewCostCents,
  };
}
