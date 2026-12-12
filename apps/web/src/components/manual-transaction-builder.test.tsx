import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import {
  ManualPipelineStats,
  ManualTransactionBuilder,
  ManualTransactionResult,
} from "@/components/manual-transaction-builder";
import { LABEL_DEFAULTS_NOTE, type ManualPipelineView } from "@/lib/manual-transaction";

/**
 * The builder's rendered states (`manual-transaction`).
 *
 * The point of these cases is the distinction the spec is strict about: an
 * accepted transaction is *queued*, and the feature row exists only once the
 * consumer has applied the event. The panel therefore shows the ledger's accepted
 * count next to the pipeline numbers and never claims a row the pipeline has not
 * caught up on.
 */

const PENDING: ManualPipelineView = {
  ledgerTransactions: 30_011,
  featureRows: 30_010,
  lag: 1,
  processedEvents: 300_100,
  caughtUp: false,
};

const CAUGHT_UP: ManualPipelineView = {
  ...PENDING,
  featureRows: 30_011,
  processedEvents: 300_101,
  lag: 0,
  caughtUp: true,
};

describe("ManualTransactionResult", () => {
  it("says nothing was sent before the first submission", () => {
    const html = renderToStaticMarkup(
      <ManualTransactionResult result={null} pipeline={null} pipelineError={null} />,
    );
    expect(html).toContain("No transaction sent yet");
    expect(html).not.toContain("Accepted by the ledger");
  });

  it("shows the accepted count and the visible lag without claiming the row exists", () => {
    const html = renderToStaticMarkup(
      <ManualTransactionResult
        result={{
          status: "accepted",
          transactionId: "txn_manual_test",
          response: { accepted: 1, rejected: 0 },
        }}
        pipeline={PENDING}
        pipelineError={null}
        onRefresh={() => {}}
      />,
    );

    expect(html).toContain("Accepted by the ledger");
    expect(html).toContain("accepted 1, rejected 0");
    expect(html).toContain("queued fire-and-forget");
    expect(html).toContain("does not exist yet");
    expect(html).toContain("txn_manual_test");
    // The pipeline numbers, including the undrained row.
    expect(html).toContain("30011");
    expect(html).toContain("30010");
    expect(html).toContain("Lag");
    expect(html).toContain("View the pipeline");
    expect(html).toContain("Refresh pipeline");
    expect(html).toContain('href="#pipeline"');
    expect(html).not.toContain("already applied");
  });

  it("reports the consumed state once the pipeline is caught up", () => {
    const html = renderToStaticMarkup(
      <ManualTransactionResult
        result={{
          status: "accepted",
          transactionId: "txn_manual_test",
          response: { accepted: 1, rejected: 0 },
        }}
        pipeline={CAUGHT_UP}
        pipelineError={null}
      />,
    );

    expect(html).toContain("already applied");
    expect(html).toContain("no undrained events");
  });

  it("shows a ledger validation failure with its issues and claims nothing", () => {
    const html = renderToStaticMarkup(
      <ManualTransactionResult
        result={{
          status: "rejected",
          transactionId: "txn_manual_bad",
          failure: {
            code: "INVALID_BATCH",
            message: "1 validation issue(s) in the batch; nothing was persisted",
            details: ["currency: currency must be a three-letter uppercase ISO 4217 code"],
          },
        }}
        pipeline={null}
        pipelineError={null}
      />,
    );

    expect(html).toContain("Rejected by the ledger");
    expect(html).toContain("INVALID_BATCH");
    expect(html).toContain("currency must be a three-letter uppercase ISO 4217 code");
    expect(html).toContain("No transaction is claimed as created");
    expect(html).toContain("txn_manual_bad");
    expect(html).not.toContain("Accepted by the ledger");
  });

  it("shows a client-side validation problem without calling the ledger", () => {
    const html = renderToStaticMarkup(
      <ManualTransactionResult
        result={{ status: "invalid", message: "Select an employee · Amount must be a dollar amount" }}
        pipeline={null}
        pipelineError={null}
      />,
    );

    expect(html).toContain("Fix the form — nothing was sent");
    expect(html).toContain("Select an employee");
    expect(html).not.toContain("Accepted by the ledger");
  });

  it("says the pipeline could not be read instead of inventing numbers", () => {
    const html = renderToStaticMarkup(
      <ManualTransactionResult
        result={{
          status: "accepted",
          transactionId: "txn_manual_test",
          response: { accepted: 1, rejected: 0 },
        }}
        pipeline={null}
        pipelineError="simopt is unreachable"
      />,
    );

    expect(html).toContain("The pipeline could not be read: simopt is unreachable");
    expect(html).not.toContain("Feature rows");
  });
});

describe("ManualPipelineStats", () => {
  it("renders the four pipeline numbers", () => {
    const html = renderToStaticMarkup(<ManualPipelineStats view={PENDING} />);
    expect(html).toContain("Ledger transactions");
    expect(html).toContain("Feature rows");
    expect(html).toContain("Lag");
    expect(html).toContain("Processed events");
    expect(html).toContain("30011");
    expect(html).toContain("30010");
  });

  it("renders an unmeasurable ledger count and lag as an em dash", () => {
    const html = renderToStaticMarkup(
      <ManualPipelineStats
        view={{ ...PENDING, ledgerTransactions: null, lag: null, caughtUp: false }}
      />,
    );
    expect(html).toContain("—");
  });
});

describe("ManualTransactionBuilder", () => {
  it("renders the intake form, the generated id, and the read-time label note", () => {
    const html = renderToStaticMarkup(<ManualTransactionBuilder />);

    expect(html).toContain("Send one real transaction");
    expect(html).toContain("POST /ledger/transactions");
    expect(html).toContain("Employee");
    expect(html).toContain("Merchant");
    expect(html).toContain("Amount (USD)");
    expect(html).toContain("Currency");
    expect(html).toContain("Occurrence time (UTC)");
    expect(html).toContain("Description");
    expect(html).toContain("Story transaction");
    expect(html).toContain("txn_manual_");
    expect(html).toContain("Send transaction");
    // The label derivation is stated, not fabricated: no stored defaults exist.
    expect(html).toContain("No observation by design.");
    expect(html).toContain("The ledger row carries no label.");
    expect(LABEL_DEFAULTS_NOTE).toContain("derived at read time");
    expect(html).toContain("transaction_outcomes");
    expect(html).toContain("assumed_clean");
    expect(html).not.toContain("riskOutcome");
    expect(html).toContain("No transaction sent yet");
    // Loading state: the selects say the master data is on its way.
    expect(html).toContain("Loading employees…");
    expect(html).toContain("Loading merchants…");
    // Intake only: the builder states that no policy runs and nothing is stored.
    expect(html).toContain("no policy runs");
    expect(html).toContain("nothing is stored in the web app");
  });
});
