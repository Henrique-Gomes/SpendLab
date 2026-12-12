import { describe, expect, it } from "vitest";
import { ApiError } from "./client";
import { describeReset, resetFailureMessage } from "./reset";
import type { ResetSummary } from "./services/types";

/**
 * The reset summary simopt returns (`apps/simopt/src/admin/reset.ts`), narrowed
 * to what the data screen reads. The counts are the seed's own numbers.
 */
function resetSummary(overrides: Partial<ResetSummary> = {}): ResetSummary {
  return {
    ok: true,
    cleared: {
      purgedEvents: 30_010,
      featureRows: 30_010,
      processedEvents: 30_010,
      drafts: 2,
      versions: 3,
      baselineRestored: true,
    },
    ledger: {
      dataset: {
        seed: 1337,
        featureVersion: "features-v1",
        fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
        transactions: 30_010,
        employees: 107,
        merchants: 207,
        departments: 8,
        totalAmountCents: 464_058_200,
        seededAt: "2026-02-01T10:00:00.000Z",
        lastTransactionAt: "2025-11-30T00:00:00.000Z",
      },
      events: { purged: 0, published: 30_010, failed: 0 },
      durationMs: 60_000,
    },
    drain: {
      ok: true,
      processed: 30_010,
      received: 30_010,
      dropped: 0,
      batches: 16,
      featureRows: 30_010,
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      lag: 0,
      durationMs: 30_000,
    },
    lag: 0,
    durationMs: 92_400,
    ...overrides,
  };
}

describe("describeReset", () => {
  it("reports the restored baseline and zero lag", () => {
    expect(describeReset(resetSummary())).toBe(
      "Reset complete in 92s: 30,010 transactions reseeded, 30,010 feature rows drained, lag 0, the seeded baseline restored, 2 draft versions removed.",
    );
  });

  it("never presents an unmeasured lag as zero", () => {
    const message = describeReset(resetSummary({ lag: null }));
    expect(message).toContain("lag unmeasured");
    expect(message).not.toContain("lag 0");
  });

  it("reports a control store that had no seeded baseline", () => {
    const message = describeReset(
      resetSummary({
        cleared: {
          purgedEvents: 0,
          featureRows: 0,
          processedEvents: 0,
          drafts: 0,
          versions: 0,
          baselineRestored: false,
        },
      }),
    );
    expect(message).toContain("no seeded baseline to restore");
    expect(message).not.toContain("the seeded baseline restored");
  });

  it("says so when there were no drafts", () => {
    const message = describeReset(
      resetSummary({
        cleared: {
          purgedEvents: 0,
          featureRows: 0,
          processedEvents: 0,
          drafts: 0,
          versions: 0,
          baselineRestored: true,
        },
      }),
    );
    expect(message).toContain("no drafts to remove");
  });

  it("singularizes one draft", () => {
    const message = describeReset(
      resetSummary({
        cleared: {
          purgedEvents: 0,
          featureRows: 0,
          processedEvents: 0,
          drafts: 1,
          versions: 1,
          baselineRestored: true,
        },
      }),
    );
    expect(message).toContain("1 draft version removed");
  });
});

describe("resetFailureMessage", () => {
  it("keeps the service's own step-naming message", () => {
    const error = new ApiError("ledger reset failed: connection refused", 500, "RESET_FAILED");
    expect(resetFailureMessage(error)).toBe("ledger reset failed: connection refused");
  });

  it("adds the recovery path to an error without a service code", () => {
    const message = resetFailureMessage(new ApiError("Request failed with status 500", 500));
    expect(message).toContain("Reset failed: Request failed with status 500");
    expect(message).toContain("idempotent");
  });

  it("handles a plain transport error and an unknown value", () => {
    expect(resetFailureMessage(new Error("Failed to fetch"))).toContain("Reset failed: Failed to fetch");
    expect(resetFailureMessage("boom")).toContain("Reset failed");
  });
});
