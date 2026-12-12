import { describe, expect, it, vi } from "vitest";
import { ApiError } from "./client";
import {
  OUTCOME_ENDPOINT_PREFIX,
  OUTCOME_FEEDBACK_SOURCES,
  OUTCOME_RISK_TYPES,
  buildOutcomeObservation,
  datetimeLocalValue,
  defaultOutcomeForm,
  describeAcceptedOutcome,
  outcomePath,
  outcomeReplicaView,
  replicaApplication,
  replicaApplicationDetail,
  replicaRowMovement,
  submitOutcomeFeedback,
  type OutcomeFeedbackForm,
  type OutcomeObservationRequest,
  type OutcomePoster,
} from "./outcome-feedback";
import type { DataSummaryBody, OutcomeResponseBody } from "./services/types";

/**
 * The shared outcome-feedback helper (`transaction-outcomes` phase 4).
 *
 * The contract these cases pin: one observation, validated the way the ledger
 * validates it, posted to the one outcome endpoint — and a strict separation
 * between the source accepting it (`201`) and the replica applying it (outcome
 * lag `0`). Nothing here evaluates a policy, and no invalid form reaches the
 * network.
 */

const FORM: OutcomeFeedbackForm = {
  transactionId: "txn_story_outlier",
  source: "chargeback",
  outcome: "bad",
  riskType: "high_amount",
  observedAt: "2025-11-25T14:00",
  amount: "400.00",
};

const RESPONSE: OutcomeResponseBody = {
  id: "oe_5f0c8ee4-6c5e-4a8f-9d2e-0b6bcb0d0e11",
  transactionId: "txn_story_outlier",
  source: "chargeback",
  outcome: "bad",
  riskType: "high_amount",
  observedAt: "2025-11-25T14:00:00.000Z",
  amountCents: 40_000,
  createdAt: "2026-12-12T22:10:00.000Z",
};

function summary(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return {
    dataset: null,
    labels: {
      labelAsOf: "2026-02-28T23:59:59.999Z",
      labeledRows: 30_010,
      unknownRows: 0,
      coverage: 1,
    },
    stories: [],
    policy: null,
    transactions: {
      count: 30_010,
      amountCents: 464_058_200,
      firstAt: "2025-01-01T00:00:00.000Z",
      lastAt: "2025-11-30T23:56:00.000Z",
      stories: 10,
    },
    featureRows: 30_010,
    outcomeRows: 20_472,
    ingest: {
      lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
      processedEventCount: 30_010,
      lastEventId: "evt_1",
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    outcomeIngest: {
      lastProcessedEventAt: "2026-01-01T00:05:00.000Z",
      processedEventCount: 20_472,
      lastEventId: "oe_1",
      updatedAt: "2026-01-01T00:05:00.000Z",
    },
    ledger: {
      status: "up",
      transactions: 30_010,
      outcomes: 20_472,
      employees: 107,
      merchants: 207,
      departments: 8,
      totalAmountCents: 464_058_200,
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
      seed: 1_337,
      featureVersion: "features-v1",
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      rowCount: 30_010,
      seededAt: "2026-01-01T00:00:00.000Z",
    },
    lag: 0,
    outcomeLag: 0,
    ...overrides,
  };
}

describe("defaultOutcomeForm", () => {
  it("opens on a complete observation with the current minute in UTC", () => {
    const form = defaultOutcomeForm("txn_manual_abc", new Date("2026-12-12T22:10:45.000Z"));
    expect(form).toEqual({
      transactionId: "txn_manual_abc",
      source: "chargeback",
      outcome: "bad",
      riskType: "high_amount",
      observedAt: "2026-12-12T22:10",
      amount: "",
    });
  });

  it("is submittable as it stands", () => {
    const built = buildOutcomeObservation(
      defaultOutcomeForm("txn_manual_abc", new Date("2026-12-12T22:10:00.000Z")),
    );
    expect(built.ok).toBe(true);
  });

  it("formats a datetime-local value without a zone", () => {
    expect(datetimeLocalValue(new Date("2025-11-25T14:00:00.000Z"))).toBe("2025-11-25T14:00");
  });
});

describe("buildOutcomeObservation", () => {
  it("builds the one observation the ledger accepts", () => {
    expect(buildOutcomeObservation(FORM)).toEqual({
      ok: true,
      transactionId: "txn_story_outlier",
      observation: {
        source: "chargeback",
        outcome: "bad",
        riskType: "high_amount",
        observedAt: "2025-11-25T14:00:00.000Z",
        amountCents: 40_000,
      },
    });
  });

  it("omits the amount when the field is blank", () => {
    const built = buildOutcomeObservation({ ...FORM, amount: "  " });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.observation).not.toHaveProperty("amountCents");
  });

  it("trims the id and the risk type", () => {
    const built = buildOutcomeObservation({
      ...FORM,
      transactionId: "  txn_manual_abc  ",
      riskType: "  none  ",
    });
    expect(built.ok).toBe(true);
    if (!built.ok) return;
    expect(built.transactionId).toBe("txn_manual_abc");
    expect(built.observation.riskType).toBe("none");
  });

  it("accepts the whole documented vocabulary", () => {
    for (const source of OUTCOME_FEEDBACK_SOURCES) {
      expect(buildOutcomeObservation({ ...FORM, source }).ok).toBe(true);
    }
    expect(buildOutcomeObservation({ ...FORM, outcome: "clean" }).ok).toBe(true);
    for (const riskType of OUTCOME_RISK_TYPES) {
      expect(buildOutcomeObservation({ ...FORM, riskType }).ok).toBe(true);
    }
  });

  it("names every problem instead of sending a partial observation", () => {
    const built = buildOutcomeObservation({
      transactionId: "",
      source: "pending" as OutcomeFeedbackForm["source"],
      outcome: "maybe" as OutcomeFeedbackForm["outcome"],
      riskType: "",
      observedAt: "",
      amount: "forty",
    });

    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Transaction id is required");
    expect(built.message).toContain("Source must be one of chargeback, audit_finding, manager_override");
    expect(built.message).toContain("Outcome must be one of bad, clean");
    expect(built.message).toContain("Risk type is required");
    expect(built.message).toContain("Observed time must be a date and time (UTC)");
    expect(built.message).toContain("Amount must be a dollar amount");
  });

  it("rejects a transaction id outside the ledger's grammar", () => {
    const built = buildOutcomeObservation({ ...FORM, transactionId: "txn with spaces" });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Transaction id must be letters, digits");
  });

  it("rejects a risk type beyond the ledger's bound", () => {
    const built = buildOutcomeObservation({ ...FORM, riskType: "x".repeat(101) });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Risk type must be at most 100 characters");
  });

  it("rejects a zero amount", () => {
    const built = buildOutcomeObservation({ ...FORM, amount: "0" });
    expect(built.ok).toBe(false);
    if (built.ok) return;
    expect(built.message).toContain("Amount must be greater than zero");
  });
});

describe("outcomePath", () => {
  it("is the ledger endpoint under the /ledger rewrite", () => {
    expect(OUTCOME_ENDPOINT_PREFIX).toBe("/ledger/transactions");
    expect(outcomePath("txn_story_outlier")).toBe(
      "/ledger/transactions/txn_story_outlier/outcomes",
    );
  });

  it("encodes the id and ignores surrounding whitespace", () => {
    expect(outcomePath("  txn/a b ")).toBe("/ledger/transactions/txn%2Fa%20b/outcomes");
  });
});

describe("submitOutcomeFeedback", () => {
  it("posts one observation to the outcome endpoint and reports the source's 201", async () => {
    const calls: { path: string; body: OutcomeObservationRequest }[] = [];
    const post: OutcomePoster = async (path, body) => {
      calls.push({ path, body });
      return RESPONSE;
    };

    const result = await submitOutcomeFeedback(FORM, post);

    expect(result).toEqual({
      status: "accepted",
      transactionId: "txn_story_outlier",
      observation: RESPONSE,
    });
    expect(calls).toEqual([
      {
        path: "/ledger/transactions/txn_story_outlier/outcomes",
        body: {
          source: "chargeback",
          outcome: "bad",
          riskType: "high_amount",
          observedAt: "2025-11-25T14:00:00.000Z",
          amountCents: 40_000,
        },
      },
    ]);
  });

  it("never calls the network for an invalid form", async () => {
    const post = vi.fn<OutcomePoster>();
    const result = await submitOutcomeFeedback({ ...FORM, riskType: "" }, post);

    expect(result.status).toBe("invalid");
    expect(post).not.toHaveBeenCalled();
  });

  it("reports the ledger's error envelope without claiming the observation", async () => {
    const post: OutcomePoster = async () => {
      throw new ApiError(
        'transaction "txn_missing" does not exist; no outcome was stored',
        404,
        "TRANSACTION_NOT_FOUND",
      );
    };

    const result = await submitOutcomeFeedback({ ...FORM, transactionId: "txn_missing" }, post);

    expect(result).toEqual({
      status: "rejected",
      transactionId: "txn_missing",
      failure: {
        code: "TRANSACTION_NOT_FOUND",
        message: 'transaction "txn_missing" does not exist; no outcome was stored',
        details: [],
      },
    });
  });

  it("keeps the per-field validation details the ledger returns", async () => {
    const post: OutcomePoster = async () => {
      throw new ApiError("1 validation issue(s); nothing was stored", 400, "INVALID_OUTCOME", [
        { field: "observedAt", message: "observedAt must be an ISO 8601 timestamp with a timezone" },
      ]);
    };

    const result = await submitOutcomeFeedback(FORM, post);
    expect(result.status).toBe("rejected");
    if (result.status !== "rejected") return;
    expect(result.failure.details).toEqual([
      "observedAt: observedAt must be an ISO 8601 timestamp with a timezone",
    ]);
  });

  it("submits to no other path (no policy evaluation, no run)", async () => {
    const paths: string[] = [];
    const post: OutcomePoster = async (path) => {
      paths.push(path);
      return RESPONSE;
    };

    await submitOutcomeFeedback(FORM, post);

    expect(paths).toHaveLength(1);
    expect(paths[0].startsWith("/ledger/transactions/")).toBe(true);
    for (const forbidden of ["/api/simulate", "/api/evaluate", "/api/optimize", "/api/policies"]) {
      expect(paths.some((path) => path.startsWith(forbidden))).toBe(false);
    }
  });
});

describe("describeAcceptedOutcome", () => {
  it("names the observation's source, outcome, and risk type", () => {
    expect(describeAcceptedOutcome(RESPONSE)).toBe("chargeback · bad · high_amount");
    expect(describeAcceptedOutcome({ ...RESPONSE, source: "manager_override" })).toBe(
      "manager override · bad · high_amount",
    );
  });
});

describe("outcomeReplicaView", () => {
  it("reads the replica numbers out of the existing data summary", () => {
    expect(outcomeReplicaView(summary())).toEqual({
      sourceOutcomes: 20_472,
      replicaRows: 20_472,
      lag: 0,
      processedEvents: 20_472,
      watermarkUpdatedAt: "2026-01-01T00:05:00.000Z",
      coverage: {
        labelAsOf: "2026-02-28T23:59:59.999Z",
        labeledRows: 30_010,
        unknownRows: 0,
        coverage: 1,
      },
    });
  });

  it("keeps an unknown ledger and a missing label view as nulls, never as zero", () => {
    const view = outcomeReplicaView(
      summary({
        labels: null,
        outcomeLag: null,
        ledger: { ...summary().ledger, status: "unknown", outcomes: null, error: "ledger is down" },
      }),
    );

    expect(view.sourceOutcomes).toBeNull();
    expect(view.lag).toBeNull();
    expect(view.coverage).toBeNull();
  });
});

describe("replicaApplication", () => {
  const base = outcomeReplicaView(summary());

  it("is applied only when the outcome lag is zero", () => {
    expect(replicaApplication(base)).toBe("applied");
    expect(replicaApplication({ ...base, lag: 1 })).toBe("pending");
    expect(replicaApplication({ ...base, lag: null })).toBe("unmeasured");
  });

  it("does not claim the label changed while the replica is behind", () => {
    const pending = replicaApplicationDetail({ ...base, lag: 2, replicaRows: 20_470 });
    expect(pending).toContain("Source accepted, replica pending");
    expect(pending).toContain("2 source observations have no replica row yet");
    expect(pending).toContain("derived label is unchanged");
    expect(pending).not.toContain("already includes");
  });

  it("says the label view includes the observation once the replica caught up", () => {
    expect(replicaApplicationDetail(base)).toContain("Replica applied");
    expect(replicaApplicationDetail(base)).toContain("already includes this observation");
  });

  it("reports an unreadable ledger instead of guessing", () => {
    const detail = replicaApplicationDetail({ ...base, lag: null, sourceOutcomes: null });
    expect(detail).toContain("ledger could not be read");
    expect(detail).toContain("cannot be measured");
  });

  it("says the state was not read before the first refresh", () => {
    expect(replicaApplicationDetail(null)).toContain("Replica state not read yet");
  });
});

describe("replicaRowMovement", () => {
  const after = outcomeReplicaView(summary({ outcomeRows: 20_473 }));

  it("shows the two replica counts when the read moved", () => {
    expect(replicaRowMovement(outcomeReplicaView(summary()), after)).toBe(
      "20472 → 20473 replica rows",
    );
  });

  it("is silent when the count did not move or there is no baseline", () => {
    expect(replicaRowMovement(after, after)).toBeNull();
    expect(replicaRowMovement(null, after)).toBeNull();
  });
});
