import { describe, expect, it } from "vitest";
import { ApiError } from "./client";
import {
  DEFAULT_MANUAL_FORM,
  MAX_AMOUNT_CENTS,
  buildManualTransaction,
  describeAccepted,
  describeIngestFailure,
  generateTransactionId,
  manualPipelineView,
  parseMasterData,
  type ManualPipelineView,
  type ManualTransactionForm,
} from "./manual-transaction";
import type { DataSummaryBody, MasterDataBody } from "./services/types";

/**
 * The manual builder posts **one** complete transaction to the ledger's intake:
 * the employee and merchant come from the ledger's own master-data read, the
 * amount is sent in cents, the zoneless timestamp is pinned to UTC, and every
 * label field is omitted — the ledger row has no label column since
 * `transaction-outcomes` phase 1, so the label is derived at read time from the
 * outcome replica. Invalid input must block the call and name every problem; a
 * failed call must never be reported as a created transaction.
 */

const MASTER: MasterDataBody = {
  departments: [
    { id: "dep_engineering", name: "Engineering" },
    { id: "dep_sales", name: "Sales" },
  ],
  employees: [
    {
      id: "emp_001",
      name: "Jordan Ellis",
      departmentId: "dep_engineering",
      departmentName: "Engineering",
      seniority: "senior",
      country: "US",
    },
    {
      id: "emp_002",
      name: "Avery Chen",
      departmentId: "dep_sales",
      departmentName: "Sales",
      seniority: "IC",
      country: "GB",
    },
  ],
  merchants: [
    {
      id: "mer_001",
      name: "Northwind Software",
      category: "software",
      country: "US",
      approvedVendor: false,
    },
  ],
};

/** The default form with the seeded selection filled in. */
function form(overrides: Partial<ManualTransactionForm> = {}): ManualTransactionForm {
  return { ...DEFAULT_MANUAL_FORM, employeeId: "emp_001", merchantId: "mer_001", ...overrides };
}

function summary(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return {
    dataset: null,
    labels: null,
    stories: [],
    policy: null,
    transactions: {
      count: 30_011,
      amountCents: 464_062_450,
      firstAt: "2025-01-01T00:00:00.000Z",
      lastAt: "2025-11-15T12:00:00.000Z",
      stories: 10,
    },
    featureRows: 30_010,
    outcomeRows: 20_472,
    ingest: {
      lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
      processedEventCount: 300_100,
      lastEventId: "evt_1",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    outcomeIngest: {
      lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
      processedEventCount: 20_472,
      lastEventId: "oe_1",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    ledger: {
      status: "up",
      transactions: 30_011,
      outcomes: 20_472,
      employees: 107,
      merchants: 207,
      departments: 8,
      totalAmountCents: 464_062_450,
      lastTransactionAt: "2025-11-15T12:00:00.000Z",
      seed: 1_337,
      featureVersion: "features-v1",
      fingerprint: null,
      rowCount: 30_010,
      seededAt: "2026-01-01T00:00:00.000Z",
    },
    lag: 1,
    outcomeLag: 0,
    ...overrides,
  };
}

describe("parseMasterData", () => {
  it("narrows the ledger's listing", () => {
    expect(parseMasterData(MASTER)).toEqual(MASTER);
  });

  it("rejects a body that is not an object or misses a list", () => {
    expect(() => parseMasterData(null)).toThrow(/JSON object/);
    expect(() => parseMasterData({ departments: [], employees: [] })).toThrow(/merchants array/);
  });

  it("rejects an employee without the department name the payload needs", () => {
    expect(() =>
      parseMasterData({
        ...MASTER,
        employees: [{ id: "emp_x", name: "Broken" }],
      }),
    ).toThrow(/malformed employees row at index 0/);
  });

  it("rejects a merchant whose approved-vendor flag is missing", () => {
    expect(() =>
      parseMasterData({
        ...MASTER,
        merchants: [{ id: "mer_x", name: "No flag", category: "meals", country: "US" }],
      }),
    ).toThrow(/malformed merchants row/);
  });
});

describe("generateTransactionId", () => {
  it("mints an id inside the ledger's id grammar", () => {
    expect(generateTransactionId()).toMatch(/^txn_manual_[a-z0-9]+_[a-z0-9]{6}$/);
  });

  it("is injectable, so a test can pin the id", () => {
    // 1_700_000_000_000 in base 36, then a zero random suffix.
    expect(generateTransactionId(1_700_000_000_000, () => 0)).toBe(
      "txn_manual_loyw3v28_000000",
    );
  });

  it("mints different ids for successive submissions", () => {
    const ids = new Set([
      generateTransactionId(1_700_000_000_000, () => 0.1),
      generateTransactionId(1_700_000_000_001, () => 0.2),
      generateTransactionId(1_700_000_000_002, () => 0.3),
    ]);
    expect(ids.size).toBe(3);
  });
});

describe("buildManualTransaction", () => {
  it("builds exactly one transaction from the ledger's master data", () => {
    const built = buildManualTransaction(form(), MASTER, "txn_manual_test");

    expect(built).toEqual({
      ok: true,
      request: {
        transactions: [
          {
            id: "txn_manual_test",
            occurredAt: "2025-11-15T12:00:00.000Z",
            amountCents: 4_250,
            currency: "USD",
            description: "Manual test transaction",
            isStory: false,
            employee: {
              id: "emp_001",
              name: "Jordan Ellis",
              departmentId: "dep_engineering",
              departmentName: "Engineering",
              seniority: "senior",
              country: "US",
            },
            merchant: {
              id: "mer_001",
              name: "Northwind Software",
              category: "software",
              country: "US",
              approvedVendor: false,
            },
          },
        ],
      },
    });
  });

  it("sends no label or risk-engine field: the ledger row has no label column", () => {
    const built = buildManualTransaction(form(), MASTER, "txn_manual_labels");
    expect(built.ok).toBe(true);
    if (!built.ok) return;

    const row = built.request.transactions[0] as unknown as Record<string, unknown>;
    for (const field of [
      "riskOutcome",
      "riskType",
      "outcomeSource",
      "labelMaturedAt",
      "riskScore",
      "riskEngineVersion",
      "riskScoreAsOf",
    ]) {
      expect(row, field).not.toHaveProperty(field);
    }
    expect(built.request.transactions).toHaveLength(1);
  });

  it("parses dollars into integer cents and upper-cases the currency", () => {
    const built = buildManualTransaction(
      form({ amount: "$1,234.50", currency: "eur", isStory: true }),
      MASTER,
      "txn_manual_cents",
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.transactions[0].amountCents).toBe(123_450);
    expect(built.request.transactions[0].currency).toBe("EUR");
    expect(built.request.transactions[0].isStory).toBe(true);
  });

  it("pins a zoneless occurrence time to UTC", () => {
    const built = buildManualTransaction(
      form({ occurredAt: "2025-03-01T23:30" }),
      MASTER,
      "txn_manual_utc",
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.transactions[0].occurredAt).toBe("2025-03-01T23:30:00.000Z");
  });

  it("keeps a zoned occurrence time as sent", () => {
    const built = buildManualTransaction(
      form({ occurredAt: "2025-03-01T23:30:00+02:00" }),
      MASTER,
      "txn_manual_zoned",
    );
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.request.transactions[0].occurredAt).toBe("2025-03-01T21:30:00.000Z");
  });

  it("blocks an incomplete form and names every problem", () => {
    const built = buildManualTransaction(
      {
        ...DEFAULT_MANUAL_FORM,
        amount: "",
        currency: "US",
        occurredAt: "",
        description: "   ",
      },
      MASTER,
      "",
    );

    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Select an employee");
    expect(built.message).toContain("Select a merchant");
    expect(built.message).toContain("Transaction id is required");
    expect(built.message).toContain("Amount must be a dollar amount");
    expect(built.message).toContain("Currency must be a three-letter ISO 4217 code");
    expect(built.message).toContain("Occurrence time must be a date and time (UTC)");
    expect(built.message).toContain("Description is required");
  });

  it("rejects a selection the ledger's master data does not hold", () => {
    const built = buildManualTransaction(
      form({ employeeId: "emp_missing" }),
      MASTER,
      "txn_manual_missing",
    );
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("not in the ledger's master data");
  });

  it("rejects a zero amount, an oversized amount, and an invalid id", () => {
    for (const [label, overrides, id, expected] of [
      ["zero", { amount: "0.00" }, "txn_ok", "Amount must be greater than zero"],
      [
        "too large",
        { amount: `${(MAX_AMOUNT_CENTS / 100 + 1).toFixed(2)}` },
        "txn_ok",
        "Amount is larger than the ledger accepts",
      ],
      ["bad id", {}, "txn bad id", "Transaction id must be letters"],
    ] as const) {
      const built = buildManualTransaction(form(overrides), MASTER, id);
      expect(built.ok, label).toBe(false);
      if (built.ok) continue;
      expect(built.message, label).toContain(expected);
    }
  });

  it("rejects a description over the ledger's 500-character bound", () => {
    const built = buildManualTransaction(
      form({ description: "d".repeat(501) }),
      MASTER,
      "txn_manual_long",
    );
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Description must be at most 500 characters");
  });
});

describe("describeIngestFailure", () => {
  it("keeps the ledger's code, message, and per-field validation issues", () => {
    const failure = describeIngestFailure(
      new ApiError(
        "1 validation issue(s) in the batch; nothing was persisted",
        400,
        "INVALID_BATCH",
        [
          { index: 0, field: "currency", message: "currency must be a three-letter uppercase ISO 4217 code" },
          { message: "batch must not be empty" },
        ],
      ),
    );

    expect(failure).toEqual({
      code: "INVALID_BATCH",
      message: "1 validation issue(s) in the batch; nothing was persisted",
      details: [
        "currency: currency must be a three-letter uppercase ISO 4217 code",
        "batch must not be empty",
      ],
    });
  });

  it("reports a master-data conflict as its own code", () => {
    const failure = describeIngestFailure(
      new ApiError("1 referenced master-data row(s) conflict", 400, "MASTER_DATA_CONFLICT", [
        { field: "employee", message: 'employee "emp_001" already exists with different attributes' },
      ]),
    );
    expect(failure.code).toBe("MASTER_DATA_CONFLICT");
    expect(failure.details[0]).toContain("employee:");
  });

  it("has no code for a transport failure", () => {
    expect(describeIngestFailure(new TypeError("fetch failed"))).toEqual({
      code: null,
      message: "fetch failed",
      details: [],
    });
  });

  it("survives a details payload that is not issue-shaped", () => {
    const failure = describeIngestFailure(
      new ApiError("ledger store unavailable: connect ECONNREFUSED", 503, "STORE_UNAVAILABLE", "nope"),
    );
    expect(failure).toEqual({
      code: "STORE_UNAVAILABLE",
      message: "ledger store unavailable: connect ECONNREFUSED",
      details: [],
    });
  });
});

describe("manualPipelineView", () => {
  it("reads the ledger count, feature rows, lag, and processed events", () => {
    expect(manualPipelineView(summary())).toEqual({
      ledgerTransactions: 30_011,
      featureRows: 30_010,
      lag: 1,
      processedEvents: 300_100,
      caughtUp: false,
    });
  });

  it("marks a caught-up pipeline", () => {
    const view = manualPipelineView(summary({ featureRows: 30_011, lag: 0 }));
    expect(view.caughtUp).toBe(true);
    expect(view.lag).toBe(0);
  });

  it("never reports an unmeasurable lag as zero", () => {
    const view = manualPipelineView(
      summary({
        lag: null,
        ledger: { ...summary().ledger, status: "unknown", transactions: null },
      }),
    );
    expect(view.ledgerTransactions).toBeNull();
    expect(view.lag).toBeNull();
    expect(view.caughtUp).toBe(false);
  });
});

describe("describeAccepted", () => {
  const pending: ManualPipelineView = {
    ledgerTransactions: 30_011,
    featureRows: 30_010,
    lag: 1,
    processedEvents: 300_100,
    caughtUp: false,
  };

  it("says an accepted row is queued while lag is visible", () => {
    const text = describeAccepted({ accepted: 1, rejected: 0 }, pending);
    expect(text).toContain("queued fire-and-forget");
    expect(text).toContain("does not exist yet");
  });

  it("says the row exists once the pipeline is caught up", () => {
    const text = describeAccepted({ accepted: 1, rejected: 0 }, { ...pending, featureRows: 30_011, lag: 0, caughtUp: true });
    expect(text).toContain("already applied");
  });

  it("does not claim an applied row when the pipeline was not read", () => {
    expect(describeAccepted({ accepted: 1, rejected: 0 }, null)).toContain("Refresh the pipeline");
  });

  it("reports a duplicate reject as no new row", () => {
    const text = describeAccepted({ accepted: 0, rejected: 1 }, pending);
    expect(text).toContain("already-committed duplicate");
  });
});
