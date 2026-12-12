import { describe, expect, it } from "vitest";
import type {
  IngestEmployeeRequest,
  IngestMerchantRequest,
  IngestTransactionRequest,
  ValidationIssue,
} from "./contract.js";
import { collectMasterData, createIngestBatch, parseIngestRequest } from "./validate.js";

function employee(overrides: Partial<IngestEmployeeRequest> = {}): IngestEmployeeRequest {
  return {
    id: "emp_001",
    name: "Avery Chen",
    departmentId: "dep_eng",
    departmentName: "Engineering",
    seniority: "IC",
    country: "US",
    ...overrides,
  };
}

function merchant(overrides: Partial<IngestMerchantRequest> = {}): IngestMerchantRequest {
  return {
    id: "mer_001",
    name: "Northwind meals 001",
    category: "meals",
    country: "US",
    approvedVendor: false,
    ...overrides,
  };
}

function row(overrides: Partial<IngestTransactionRequest> = {}): IngestTransactionRequest {
  return {
    id: "txn_000001",
    occurredAt: "2025-01-14T10:32:00.000Z",
    amountCents: 4_200,
    description: "Team lunch",
    employee: employee(),
    merchant: merchant(),
    ...overrides,
  };
}

function expectInvalid(body: unknown): ValidationIssue[] {
  const result = parseIngestRequest(body);
  expect(result.ok).toBe(false);
  if (result.ok) throw new Error("unreachable");
  expect(result.code).toBe("INVALID_BATCH");
  return result.issues;
}

describe("parseIngestRequest", () => {
  it("accepts a valid batch and applies documented defaults", () => {
    const result = parseIngestRequest({ transactions: [row(), row({ id: "txn_000002" })] });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.batch.transactions).toHaveLength(2);
    const [first] = result.batch.transactions;
    expect(first.id).toBe("txn_000001");
    expect(first.occurredAt).toEqual(new Date("2025-01-14T10:32:00.000Z"));
    expect(first.amountCents).toBe(4_200);
    expect(first.currency).toBe("USD");
    expect(first.description).toBe("Team lunch");
    expect(first.isStory).toBe(false);
    expect(first.riskOutcome).toBe("unknown");
    expect(first.riskType).toBe("none");
    expect(first.outcomeSource).toBe("pending");
    expect(first.labelMaturedAt).toBeNull();
    expect(first.riskScore).toBeNull();
    expect(first.riskEngineVersion).toBeNull();
    expect(first.riskScoreAsOf).toBeNull();
    expect(first.merchant.approvedVendor).toBe(false);
  });

  it("deduplicates master data referenced by several rows", () => {
    const result = parseIngestRequest({
      transactions: [
        row(),
        row({
          id: "txn_000002",
          employee: employee({ id: "emp_002", name: "Jordan Patel", departmentId: "dep_eng" }),
          merchant: merchant({ id: "mer_002", name: "Acme software 002", category: "software" }),
        }),
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.batch.departments).toEqual([{ id: "dep_eng", name: "Engineering" }]);
    expect(result.batch.employees.map((entry) => entry.id)).toEqual(["emp_001", "emp_002"]);
    expect(result.batch.merchants.map((entry) => entry.id)).toEqual(["mer_001", "mer_002"]);
  });

  it("normalizes label and risk-engine fields", () => {
    const result = parseIngestRequest({
      transactions: [
        row({
          riskOutcome: "bad",
          riskType: "duplicate",
          outcomeSource: "chargeback",
          labelMaturedAt: "2026-02-28T23:59:59.999Z",
          riskScore: 64,
          riskEngineVersion: "risk-engine-sim@1",
          riskScoreAsOf: "2025-01-14T10:32:00.000Z",
        }),
      ],
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;

    expect(result.batch.transactions[0].riskOutcome).toBe("bad");
    expect(result.batch.transactions[0].riskType).toBe("duplicate");
    expect(result.batch.transactions[0].outcomeSource).toBe("chargeback");
    expect(result.batch.transactions[0].labelMaturedAt).toEqual(
      new Date("2026-02-28T23:59:59.999Z"),
    );
    expect(result.batch.transactions[0].riskScore).toBe(64);
    expect(result.batch.transactions[0].riskEngineVersion).toBe("risk-engine-sim@1");
    expect(result.batch.transactions[0].riskScoreAsOf).toEqual(
      new Date("2025-01-14T10:32:00.000Z"),
    );
  });

  it("rejects an empty batch", () => {
    const result = parseIngestRequest({ transactions: [] });
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("EMPTY_BATCH");
    expect(result.issues).toEqual([]);
  });

  it.each([
    ["null body", null],
    ["array body", []],
    ["string body", "transactions"],
    ["missing transactions", {}],
    ["non-array transactions", { transactions: "txn_000001" }],
  ])("rejects a malformed batch body: %s", (_label, body) => {
    const result = parseIngestRequest(body);
    expect(result.ok).toBe(false);
    if (result.ok) return;
    expect(result.code).toBe("INVALID_BATCH");
    expect(result.issues.length).toBeGreaterThan(0);
  });

  it("rejects a batch with one malformed row and points at it", () => {
    const issues = expectInvalid({
      transactions: [row(), row({ id: "txn_000002", amountCents: 0 })],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].index).toBe(1);
    expect(issues[0].transactionId).toBe("txn_000002");
    expect(issues[0].field).toBe("amountCents");
    expect(issues[0].message).toContain("between 1");
  });

  it.each([
    ["missing id", row({ id: "" }), "id"],
    ["bad occurredAt", row({ occurredAt: "2025-01-14 10:32" }), "occurredAt"],
    ["fractional amount", row({ amountCents: 10.5 }), "amountCents"],
    ["negative amount", row({ amountCents: -100 }), "amountCents"],
    ["amount above int32", row({ amountCents: 3_000_000_000 }), "amountCents"],
    ["amount as string", row({ amountCents: "4200" as unknown as number }), "amountCents"],
    ["empty description", row({ description: "   " }), "description"],
    ["bad currency", row({ currency: "usd" }), "currency"],
    ["bad isStory", row({ isStory: "no" as unknown as boolean }), "isStory"],
    ["missing employee", row({ employee: undefined as unknown as IngestEmployeeRequest }), "employee"],
    ["bad employee country", row({ employee: employee({ country: "USA" }) }), "employee.country"],
    ["missing department", row({ employee: employee({ departmentId: "" }) }), "employee.departmentId"],
    ["missing merchant", row({ merchant: undefined as unknown as IngestMerchantRequest }), "merchant"],
    ["bad merchant category", row({ merchant: merchant({ category: "" }) }), "merchant.category"],
  ])("rejects an invalid field: %s", (_label, transaction, field) => {
    const issues = expectInvalid({ transactions: [transaction] });
    expect(issues[0].index).toBe(0);
    expect(issues[0].field).toBe(field);
  });

  it("rejects ids that repeat inside one batch", () => {
    const issues = expectInvalid({ transactions: [row(), row()] });

    expect(issues).toHaveLength(1);
    expect(issues[0].index).toBe(1);
    expect(issues[0].field).toBe("id");
    expect(issues[0].message).toContain("duplicates the transaction on row 1");
  });

  it("rejects inconsistent employee master data inside one batch", () => {
    const issues = expectInvalid({
      transactions: [row(), row({ id: "txn_000002", employee: employee({ name: "Avery C." }) })],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].field).toBe("employee");
    expect(issues[0].message).toContain('employee "emp_001" conflicts');
  });

  it("rejects inconsistent department master data inside one batch", () => {
    const issues = expectInvalid({
      transactions: [
        row(),
        row({ id: "txn_000002", employee: employee({ departmentName: "Eng" }) }),
      ],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].field).toBe("employee.departmentName");
    expect(issues[0].message).toContain('department "dep_eng"');
  });

  it("rejects inconsistent merchant master data inside one batch", () => {
    const issues = expectInvalid({
      transactions: [
        row(),
        row({ id: "txn_000002", merchant: merchant({ approvedVendor: true }) }),
      ],
    });

    expect(issues).toHaveLength(1);
    expect(issues[0].field).toBe("merchant");
    expect(issues[0].message).toContain('merchant "mer_001" conflicts');
  });

  it("rejects analytics-only feature fields as unknown row fields", () => {
    const issues = expectInvalid({
      transactions: [{ ...row(), amountZscore: 2.5, hourOfDay: 10 }],
    });

    expect(issues.map((issue) => issue.field)).toEqual(["amountZscore", "hourOfDay"]);
    expect(issues[0].message).toContain("analytics-only");
  });

  it("rejects unknown top-level, employee, and merchant fields", () => {
    const issues = expectInvalid({
      transactions: [
        {
          ...row(),
          employee: { ...employee(), departmentCode: "ENG" },
          merchant: { ...merchant(), mccCode: "5812" },
        },
      ],
      featureVersion: "features-v1",
    });

    expect(issues.map((issue) => issue.field)).toEqual([
      "featureVersion",
      "employee.departmentCode",
      "merchant.mccCode",
    ]);
  });

  it("rejects a matured label without a source or label date", () => {
    const badPending = expectInvalid({
      transactions: [row({ riskOutcome: "bad", outcomeSource: "pending", labelMaturedAt: "2025-04-14T10:32:00.000Z" })],
    });
    expect(badPending.map((issue) => issue.field)).toEqual(["outcomeSource"]);

    const badWithoutDate = expectInvalid({
      transactions: [row({ riskOutcome: "bad", outcomeSource: "chargeback" })],
    });
    expect(badWithoutDate.map((issue) => issue.field)).toEqual(["labelMaturedAt"]);

    const cleanWrongSource = expectInvalid({
      transactions: [
        row({
          riskOutcome: "clean",
          outcomeSource: "chargeback",
          labelMaturedAt: "2025-04-14T10:32:00.000Z",
        }),
      ],
    });
    expect(cleanWrongSource.map((issue) => issue.field)).toEqual(["outcomeSource"]);
  });

  it("rejects an unknown label that carries a matured outcome source", () => {
    const issues = expectInvalid({ transactions: [row({ outcomeSource: "chargeback" })] });

    expect(issues[0].field).toBe("outcomeSource");
    expect(issues[0].message).toContain('"pending"');
  });

  it("rejects a partial risk-score trio and an out-of-range score", () => {
    const partial = expectInvalid({ transactions: [row({ riskScore: 42 })] });
    expect(partial[0].field).toBe("riskScore");
    expect(partial[0].message).toContain("provided together");

    const outOfRange = expectInvalid({
      transactions: [
        row({
          riskScore: 101,
          riskEngineVersion: "risk-engine-sim@1",
          riskScoreAsOf: "2025-01-14T10:32:00.000Z",
        }),
      ],
    });
    expect(outOfRange[0].field).toBe("riskScore");
    expect(outOfRange[0].message).toContain("between 0 and 100");
  });

  it("accepts explicit null label and risk fields", () => {
    const result = parseIngestRequest({
      transactions: [
        row({
          riskOutcome: "unknown",
          outcomeSource: "pending",
          labelMaturedAt: null,
          riskScore: null,
          riskEngineVersion: null,
          riskScoreAsOf: null,
        }),
      ],
    });

    expect(result.ok).toBe(true);
  });

  it("reports every invalid row in one response", () => {
    const issues = expectInvalid({
      transactions: [row({ id: "" }), row({ id: "txn_000002", occurredAt: "yesterday" })],
    });

    expect(issues.map((issue) => issue.field)).toEqual(["id", "occurredAt"]);
  });
});

describe("collectMasterData and createIngestBatch", () => {
  it("collects the unique master rows referenced by parsed transactions", () => {
    const parsed = parseIngestRequest({
      transactions: [
        row(),
        row({ id: "txn_000002" }),
        row({
          id: "txn_000003",
          employee: employee({ id: "emp_002" }),
          merchant: merchant({ id: "mer_002" }),
        }),
      ],
    });
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const master = collectMasterData(parsed.batch.transactions);
    expect(master.departments).toHaveLength(1);
    expect(master.employees).toHaveLength(2);
    expect(master.merchants).toHaveLength(2);

    const batch = createIngestBatch(parsed.batch.transactions);
    expect(batch.transactions).toBe(parsed.batch.transactions);
    expect(batch.departments).toEqual(master.departments);
    expect(batch.employees).toEqual(master.employees);
    expect(batch.merchants).toEqual(master.merchants);
  });
});
