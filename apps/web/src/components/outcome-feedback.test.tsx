import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  OutcomeFeedbackForm,
  OutcomeFeedbackPanel,
  OutcomeFeedbackResult,
  OutcomeReplicaStats,
} from "@/components/outcome-feedback";
import type { OutcomeReplicaView, OutcomeSubmitResult } from "@/lib/outcome-feedback";

/**
 * The outcome-feedback surfaces' rendered states (`transaction-outcomes` phase 4).
 *
 * The distinction these cases protect is the one the spec is strict about: a
 * `201` is the **source** accepting an observation, and the label view only
 * follows once the outcome replica applies it. The panel therefore reports the
 * accepted response next to the replica's lag and the derived label coverage, and
 * never claims the label changed while the replica is behind. Nothing on these
 * surfaces evaluates a policy.
 */

const APPLIED: OutcomeReplicaView = {
  sourceOutcomes: 20_473,
  replicaRows: 20_473,
  lag: 0,
  processedEvents: 20_473,
  watermarkUpdatedAt: "2026-12-12T22:10:05.000Z",
  coverage: {
    labelAsOf: "2026-02-28T23:59:59.999Z",
    labeledRows: 30_010,
    unknownRows: 0,
    coverage: 1,
  },
};

const PENDING: OutcomeReplicaView = {
  ...APPLIED,
  replicaRows: 20_472,
  lag: 1,
  processedEvents: 20_472,
};

const ACCEPTED: OutcomeSubmitResult = {
  status: "accepted",
  transactionId: "txn_story_outlier",
  observation: {
    id: "oe_5f0c8ee4",
    transactionId: "txn_story_outlier",
    source: "chargeback",
    outcome: "bad",
    riskType: "high_amount",
    observedAt: "2025-11-25T14:00:00.000Z",
    amountCents: 40_000,
    createdAt: "2026-12-12T22:10:00.000Z",
  },
};

describe("OutcomeFeedbackResult", () => {
  it("says nothing was recorded before the first submit and shows the current replica state", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult result={null} replica={APPLIED} replicaError={null} />,
    );

    expect(html).toContain("No outcome recorded yet");
    expect(html).toContain("One submit appends one observation to the ledger source");
    expect(html).toContain("OutcomeObserved");
    expect(html).toContain("Source outcomes");
    expect(html).toContain("Replica rows");
    expect(html).toContain("Outcome lag");
    expect(html).toContain("Label coverage");
    expect(html).not.toContain("Accepted by the outcome source");
  });

  it("keeps the source's 201 apart from a replica that has not applied it", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={ACCEPTED}
        replica={PENDING}
        replicaError={null}
        onRefresh={() => {}}
      />,
    );

    expect(html).toContain("Accepted by the outcome source · 201");
    expect(html).toContain("chargeback · bad · high_amount");
    expect(html).toContain("oe_5f0c8ee4");
    expect(html).toContain("txn_story_outlier");
    expect(html).toContain("observed Nov 25, 2025");
    expect(html).toContain("$400.00");
    // Source accepted, replica pending: the lag is shown and the label is not claimed.
    expect(html).toContain("Source accepted, replica pending");
    expect(html).toContain("1 source observation has no replica row yet");
    expect(html).toContain("derived label is unchanged");
    expect(html).not.toContain("Replica applied");
    expect(html).toContain("Refresh replica state");
    expect(html).toContain("Re-run a simulation after the outcome queue drains");
  });

  it("reports an applied replica and the label view that includes it", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult result={ACCEPTED} replica={APPLIED} replicaError={null} />,
    );

    expect(html).toContain("Replica applied — the label view includes it");
    expect(html).toContain("already includes this observation");
    expect(html).toContain("20473 replica rows");
    expect(html).toContain("100.0%");
    expect(html).toContain("30,010 labeled");
  });

  it("shows the replica row movement against the surface's previous read", () => {
    const moved = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={ACCEPTED}
        replica={APPLIED}
        replicaError={null}
        previousReplica={PENDING}
      />,
    );
    expect(moved).toContain("20,472 → 20,473 replica rows");

    const still = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={ACCEPTED}
        replica={APPLIED}
        replicaError={null}
        previousReplica={APPLIED}
      />,
    );
    expect(still).toContain("Replica row count unchanged since the last read.");
  });

  it("reports an unreadable ledger as unknown instead of applied", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={ACCEPTED}
        replica={{ ...APPLIED, lag: null, sourceOutcomes: null }}
        replicaError={null}
      />,
    );

    expect(html).toContain("Replica state unknown");
    expect(html).toContain("cannot be measured");
    expect(html).not.toContain("Replica applied");
  });

  it("says the replica state was not read yet instead of inventing numbers", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult result={ACCEPTED} replica={null} replicaError={null} />,
    );
    expect(html).toContain("Replica state not read yet");
    expect(html).not.toContain("Replica rows");
  });

  it("shows a ledger rejection with its issues and claims nothing", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={{
          status: "rejected",
          transactionId: "txn_missing",
          failure: {
            code: "TRANSACTION_NOT_FOUND",
            message: 'transaction "txn_missing" does not exist; no outcome was stored',
            details: [],
          },
        }}
        replica={null}
        replicaError={null}
      />,
    );

    expect(html).toContain("Rejected by the ledger");
    expect(html).toContain("TRANSACTION_NOT_FOUND");
    expect(html).toContain("does not exist; no outcome was stored");
    expect(html).toContain("No outcome is claimed as recorded");
    expect(html).toContain("txn_missing");
    expect(html).not.toContain("Accepted by the outcome source");
  });

  it("shows a per-field validation failure from the ledger", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={{
          status: "rejected",
          transactionId: "txn_story_outlier",
          failure: {
            code: "INVALID_OUTCOME",
            message: "1 validation issue(s); nothing was stored",
            details: ["observedAt: observedAt must be an ISO 8601 timestamp with a timezone"],
          },
        }}
        replica={null}
        replicaError={null}
      />,
    );

    expect(html).toContain("INVALID_OUTCOME");
    expect(html).toContain("observedAt must be an ISO 8601 timestamp with a timezone");
  });

  it("shows a client-side problem without calling the ledger", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackResult
        result={{ status: "invalid", message: "Transaction id is required" }}
        replica={null}
        replicaError={null}
      />,
    );

    expect(html).toContain("Fix the form — nothing was sent");
    expect(html).toContain("Transaction id is required");
    expect(html).not.toContain("Accepted by the outcome source");
  });
});

describe("OutcomeReplicaStats", () => {
  it("renders both streams' numbers and the label coverage", () => {
    const html = renderToStaticMarkup(<OutcomeReplicaStats view={PENDING} />);
    expect(html).toContain("Source outcomes");
    expect(html).toContain("20,473");
    expect(html).toContain("20,472");
    expect(html).toContain("Outcome lag");
    expect(html).toContain("Processed events");
    expect(html).toContain("100.0%");
  });

  it("renders an unmeasured lag and a missing coverage as explicit dashes", () => {
    const html = renderToStaticMarkup(
      <OutcomeReplicaStats view={{ ...PENDING, lag: null, sourceOutcomes: null, coverage: null }} />,
    );
    expect(html).toContain("unmeasured");
    expect(html).toContain("—");
  });
});

describe("OutcomeFeedbackForm", () => {
  it("renders the shared observation form and the endpoint it posts to", () => {
    const html = renderToStaticMarkup(<OutcomeFeedbackForm />);

    expect(html).toContain("Transaction id");
    expect(html).toContain("Source");
    expect(html).toContain("Outcome");
    expect(html).toContain("Risk type");
    expect(html).toContain("Observed at (UTC)");
    expect(html).toContain("Amount (USD, optional)");
    expect(html).toContain("Record outcome");
    expect(html).toContain("POST /ledger/transactions/:id/outcomes");
    // The vocabulary is the ledger's observation vocabulary.
    expect(html).toContain("chargeback");
    expect(html).toContain("audit finding");
    expect(html).toContain("manager override");
    expect(html).toContain("blocked category");
    expect(html).toContain("high amount");
    // The read-time-only states are not offered as observations.
    expect(html).not.toContain("assumed clean");
    expect(html).not.toContain("pending</option>");
  });

  it("prefills the selected transaction id in the drawer variant", () => {
    const html = renderToStaticMarkup(
      <OutcomeFeedbackForm initialTransactionId="txn_001619" variant="drawer" />,
    );
    expect(html).toContain('value="txn_001619"');
    expect(html).toContain("Record outcome");
    expect(html).toContain("No outcome recorded yet");
  });

  it("opens on the replica numbers it was handed and claims no policy evaluation", () => {
    const html = renderToStaticMarkup(<OutcomeFeedbackPanel initial={PENDING} />);

    expect(html).toContain("Outcome feedback");
    expect(html).toContain("Record an observation for a transaction");
    expect(html).toContain("POST /ledger/transactions/:id/outcomes");
    expect(html).toContain("transaction_outcomes");
    expect(html).toContain("OutcomeObserved");
    expect(html).toContain("Source first · replica follows");
    expect(html).toContain("evaluates no policy");
    expect(html).toContain("does not fabricate a label");
    // The server-rendered replica numbers are on screen before any submit.
    expect(html).toContain("20,473");
    expect(html).toContain("100.0%");
    // The label date is named, so an out-of-window observed time is explained.
    expect(html).toContain("Labels are as of Feb 28, 2026.");
    expect(html).toContain("at or before the label date");
    expect(html).not.toContain("Hypothetical result");
    expect(html).not.toContain("Policy result");
  });
});
