/**
 * The pipeline panel's view model (task 5.3; outcome lane in
 * `transaction-outcomes` phase 3B).
 *
 * The data screen has to answer one question an operator asks during a reset or
 * after a publish: *is analytics caught up with the ledger?* Since the outcome
 * replica landed there are two independent event streams, so the answer is two
 * lanes, not one:
 *
 * - the **transaction lane** — `TransactionCreated` events into live feature
 *   rows, measured as `lag = max(0, ledger transactions − feature rows)`;
 * - the **outcome lane** — `OutcomeObserved` events into the
 *   `transaction_outcomes` replica, measured as
 *   `outcomeLag = max(0, ledger outcomes − replica outcome rows)`.
 *
 * Both numbers come from one read model — simopt's `GET /api/data/summary` —
 * which reports the ledger's committed totals (transactions *and* outcomes), the
 * analytics counts, each stream's `IngestState` watermark, and both lags (see
 * `apps/simopt/src/pipeline/state.ts`).
 *
 * This module only *interprets* that body: it never fetches, never throws, and
 * has no React in it, so the status rules are unit-tested without a page, a
 * database, or a service. The component that renders the result is
 * `@/components/pipeline-panel`.
 *
 * ## Why the states are separate
 *
 * Each lane is interpreted on its own, with the same rules:
 *
 * - `caught-up` — `lag === 0`: every source row has an analytics row. This is
 *   what a completed drain (and every reset, which drains before it answers)
 *   produces.
 * - `pending` — `lag > 0`: source rows with no analytics row yet. Analytics (or
 *   the label view derived from the replica) is stale, and the lane says by how
 *   many.
 * - `ahead` — `lag === 0` but analytics holds *more* rows than the source. Lag
 *   clamps to zero by definition, so without this state a surplus would look
 *   identical to a caught-up pipeline; it is what a mid-reset truncation looks
 *   like. The two counts stay visible.
 * - `unmeasured` — the ledger could not be read, so the lane's `lag` is `null`.
 *   It is never shown as zero: "we cannot see the ledger" and "there is nothing
 *   left to drain" must not look the same.
 * - `empty` — both counts are zero: nothing has been seeded yet.
 *
 * ## Queue health
 *
 * The summary cannot tell a queued event from a lost one — lag only counts rows
 * that never arrived. Simopt's `GET /health` adds what the summary omits: the
 * `db-queue` probe. When that store is down neither consumer can fetch, so a
 * pending lag is not "catching up", it is *stalled*, and the lane says so. The
 * health read is optional: without it the states are still honest, just less
 * specific (`stores: null`).
 */

import { number } from "./format";
import type { DataSummaryBody, SimoptHealthBody, StoreHealth } from "./services/types";

/** The two event streams the pipeline panel reports. */
export type PipelineStream = "transactions" | "outcomes";

/** A lane's status; see the module comment. */
export type PipelineStatus = "caught-up" | "pending" | "ahead" | "unmeasured" | "empty";

/** Banner tone for one status. */
export type PipelineTone = "emerald" | "amber" | "rose" | "slate";

/** The three stores simopt probes on `GET /health`. */
export interface PipelineStores {
  control: StoreHealth;
  analytics: StoreHealth;
  queue: StoreHealth;
}

/** One stream's `IngestState`: when the consumer last applied an event and wrote its watermark. */
export interface PipelineWatermark {
  /** ISO 8601 publication time of the newest processed event; `null` before the first batch. */
  lastProcessedEventAt: string | null;
  /** ISO 8601 time of the last watermark write; `null` before the first batch. */
  updatedAt: string | null;
  /** Id of the newest event the consumer applied; `null` before the first batch. */
  lastEventId: string | null;
}

/**
 * One event stream's pipeline state, already interpreted.
 *
 * The same shape serves the transaction lane and the outcome lane so the panel
 * renders them identically and a test can compare them field by field.
 */
export interface PipelineLaneView {
  /** Which stream the lane measures. */
  stream: PipelineStream;
  status: PipelineStatus;
  tone: PipelineTone;
  /** Headline for the lane's banner, e.g. `Transaction ingestion is behind`. */
  title: string;
  /** One sentence naming the numbers behind the status. */
  detail: string;
  /** Committed source rows (ledger transactions or source observations); `null` when the ledger is unknown. */
  sourceRows: number | null;
  /** Rows the analytics store holds for the stream (feature rows or replica outcome rows). */
  analyticsRows: number;
  /** Events the consumer applied — a counter, not a row count (duplicates count again). */
  processedEvents: number;
  /** Source rows with no analytics row; `null` when the ledger is unknown. */
  lag: number | null;
  /** Analytics rows beyond the source count; `null` when the ledger is unknown. */
  surplus: number | null;
  /** The stream's `IngestState`, as the summary reports it. */
  watermark: PipelineWatermark;
}

/** Everything the panel renders, already interpreted. */
export interface PipelinePanelView {
  /** Committed ledger spend in cents; `null` when the ledger could not be read. */
  ledgerTotalAmountCents: number | null;
  /** Ledger transactions against live feature rows. */
  transactions: PipelineLaneView;
  /** Source observations against the `transaction_outcomes` replica. */
  outcomes: PipelineLaneView;
  /** True when simopt's health reports `db-queue` down: neither stream can drain. */
  queueStalled: boolean;
  /** Simopt's store probes; `null` when `GET /health` was not read or failed. */
  stores: PipelineStores | null;
}

/** The raw lane inputs the summary supplies, before interpretation. */
interface LaneInput {
  stream: PipelineStream;
  sourceRows: number | null;
  analyticsRows: number;
  processedEvents: number;
  lag: number | null;
  watermark: PipelineWatermark;
  ledgerError: string | undefined;
  queueStalled: boolean;
}

type LaneState = Pick<PipelineLaneView, "status" | "tone" | "title" | "detail">;

function storeHealth(value: StoreHealth | undefined): StoreHealth {
  return value === "up" ? "up" : "down";
}

/** A noun phrase with the right singular/plural verb for a count. */
function rowsPhrase(count: number, singular: string, plural: string, verbSingular = "has", verbPlural = "have"): string {
  return `${number(count)} ${count === 1 ? singular : plural} ${count === 1 ? verbSingular : verbPlural}`;
}

/** The status and copy for one lane; the stream decides the nouns. */
function laneState(input: LaneInput, surplus: number | null): LaneState {
  const transactions = input.stream === "transactions";
  const stalled = input.queueStalled
    ? " The queue store is down, so ingestion cannot make progress until it is back."
    : "";

  // The ledger is the side that decides whether lag is measurable at all.
  if (input.lag === null) {
    const reason = input.ledgerError ? ` (${input.ledgerError})` : "";
    return {
      status: "unmeasured",
      tone: "rose",
      title: transactions ? "Transaction lag unmeasured" : "Outcome lag unmeasured",
      detail:
        `Simopt could not read the ledger${reason}, so the ${
          transactions ? "undrained-transaction" : "unreplicated-observation"
        } count is unknown. It is reported as unknown, never as zero.`,
    };
  }

  // Source rows with no analytics row: the stream is behind and the lane counts it.
  if (input.lag > 0) {
    const neverMoved = input.watermark.updatedAt
      ? ""
      : transactions
        ? " The consumer has not applied an event yet, so nothing is draining the queue."
        : " The outcome consumer has not applied an observation yet, so nothing is draining the outcome stream.";
    const detail = transactions
      ? `${rowsPhrase(input.lag, "committed transaction", "committed transactions")} no feature row yet — analytics is stale until the queue drains.`
      : `${rowsPhrase(input.lag, "source observation", "source observations")} no replica row yet — the label view is stale until the outcome queue drains.`;
    return {
      status: "pending",
      tone: "amber",
      title: transactions ? "Transaction ingestion is behind" : "Outcome replica is behind",
      detail: detail + neverMoved + stalled,
    };
  }

  // Lag is zero but analytics holds rows the source does not: a truncation in flight.
  if (surplus !== null && surplus > 0) {
    return {
      status: "ahead",
      tone: "amber",
      title: transactions ? "Analytics is ahead of the ledger" : "Outcome replica is ahead of the source",
      detail: transactions
        ? `The feature table holds ${number(surplus)} row${surplus === 1 ? "" : "s"} the ledger ` +
          "does not — a reset or a ledger truncation is in progress. Lag reads zero because the ledger is " +
          "the smaller side."
        : `The outcome replica holds ${number(surplus)} row${surplus === 1 ? "" : "s"} the ledger ` +
          "source does not — a reset or a ledger truncation is in progress. Labels are still derived from " +
          "this replica, so a truncated replica can keep resolving outcomes the source no longer holds.",
    };
  }

  if (input.sourceRows === 0 && input.analyticsRows === 0) {
    return {
      status: "empty",
      tone: "slate",
      title: transactions ? "Nothing ingested yet" : "No outcomes replicated yet",
      detail: transactions
        ? "The ledger and the feature table are both empty. Seed the sandbox (or reset it) " +
          "to publish the deterministic event stream."
        : "The ledger source and the outcome replica are both empty. Seed the sandbox (or reset it) " +
          "to publish the outcome stream; without observations a matured row reads clean by assumption.",
    };
  }

  return {
    status: "caught-up",
    tone: "emerald",
    title: transactions ? "Caught up" : "Outcome replica caught up",
    detail: transactions
      ? `Every committed transaction has a feature row (${number(input.analyticsRows)} rows for ` +
        `${number(input.sourceRows ?? 0)} transactions). Lag is zero: nothing is waiting in the queue.`
      : `Every source observation has a replica row (${number(input.analyticsRows)} rows for ` +
        `${number(input.sourceRows ?? 0)} observations). Lag is zero: the label view reads the complete replica.`,
  };
}

/** Interpret one stream from its raw counts. */
function lane(input: LaneInput): PipelineLaneView {
  const surplus =
    input.sourceRows === null ? null : Math.max(0, input.analyticsRows - input.sourceRows);
  return {
    stream: input.stream,
    sourceRows: input.sourceRows,
    analyticsRows: input.analyticsRows,
    processedEvents: input.processedEvents,
    lag: input.lag,
    surplus,
    watermark: input.watermark,
    ...laneState(input, surplus),
  };
}

/**
 * Build the panel view from the data summary and, when available, simopt health.
 *
 * `health` is optional on purpose: `GET /api/data/summary` already answers 503
 * when the analytics or control store is unreadable, so health only adds the
 * queue probe. Passing `null` keeps both lanes' numbers intact and blanks the
 * store strip.
 */
export function pipelinePanel(
  summary: DataSummaryBody,
  health: SimoptHealthBody | null = null,
): PipelinePanelView {
  const stores: PipelineStores | null =
    health === null
      ? null
      : {
          control: storeHealth(health.control),
          analytics: storeHealth(health.analytics),
          queue: storeHealth(health.queue),
        };
  const queueStalled = stores !== null && stores.queue === "down";
  const ledgerError = summary.ledger.error;

  return {
    ledgerTotalAmountCents: summary.ledger.totalAmountCents,
    transactions: lane({
      stream: "transactions",
      sourceRows: summary.ledger.transactions,
      analyticsRows: summary.featureRows,
      processedEvents: summary.ingest.processedEventCount,
      lag: summary.lag,
      watermark: {
        lastProcessedEventAt: summary.ingest.lastProcessedEventAt,
        updatedAt: summary.ingest.updatedAt,
        lastEventId: summary.ingest.lastEventId,
      },
      ledgerError,
      queueStalled,
    }),
    outcomes: lane({
      stream: "outcomes",
      sourceRows: summary.ledger.outcomes,
      analyticsRows: summary.outcomeRows,
      processedEvents: summary.outcomeIngest.processedEventCount,
      lag: summary.outcomeLag,
      watermark: {
        lastProcessedEventAt: summary.outcomeIngest.lastProcessedEventAt,
        updatedAt: summary.outcomeIngest.updatedAt,
        lastEventId: summary.outcomeIngest.lastEventId,
      },
      ledgerError,
      queueStalled,
    }),
    queueStalled,
    stores,
  };
}
