/**
 * The pipeline panel's view model (task 5.3).
 *
 * The data screen has to answer one question an operator asks during a reset or
 * after a publish: *is analytics caught up with the ledger?* The numbers come
 * from one read model — simopt's `GET /api/data/summary` — which reports the
 * ledger's committed totals, the analytics feature-row count, the consumer's
 * `IngestState` watermark, and the lag between them (see
 * `apps/simopt/src/pipeline/state.ts`):
 *
 *     lag = max(0, ledger transactions − analytics feature rows)
 *
 * This module only *interprets* that body: it never fetches, never throws, and
 * has no React in it, so the status rules are unit-tested without a page, a
 * database, or a service. The component that renders the result is
 * `@/components/pipeline-panel`.
 *
 * ## Why the states are separate
 *
 * - `caught-up` — `lag === 0`: every committed transaction has a feature row.
 *   This is what a completed drain (and every reset, which drains before it
 *   answers) produces.
 * - `pending` — `lag > 0`: committed transactions with no feature row yet.
 *   Analytics is stale, and the panel says by how many.
 * - `ahead` — `lag === 0` but analytics holds *more* rows than the ledger. Lag
 *   clamps to zero by definition, so without this state a surplus would look
 *   identical to a caught-up pipeline; it is what a mid-reset truncation looks
 *   like. The two counts stay visible.
 * - `unmeasured` — the ledger could not be read, so `lag` is `null`. It is
 *   never shown as zero: "we cannot see the ledger" and "there is nothing left
 *   to drain" must not look the same.
 * - `empty` — both counts are zero: nothing has been seeded yet.
 *
 * ## Queue health
 *
 * The summary cannot tell a queued event from a lost one — lag only counts rows
 * that never arrived. Simopt's `GET /health` adds what the summary omits: the
 * `db-queue` probe. When that store is down the consumer cannot fetch, so a
 * pending lag is not "catching up", it is *stalled*, and the panel says so. The
 * health read is optional: without it the state is still honest, just less
 * specific (`stores: null`).
 */

import { number } from "./format";
import type { DataSummaryBody, SimoptHealthBody, StoreHealth } from "./services/types";

/** The pipeline states the panel renders; see the module comment. */
export type PipelineStatus = "caught-up" | "pending" | "ahead" | "unmeasured" | "empty";

/** Banner tone for one status. */
export type PipelineTone = "emerald" | "amber" | "rose" | "slate";

/** The three stores simopt probes on `GET /health`. */
export interface PipelineStores {
  control: StoreHealth;
  analytics: StoreHealth;
  queue: StoreHealth;
}

/** `IngestState`: when the consumer last applied an event and wrote its watermark. */
export interface PipelineWatermark {
  /** ISO 8601 publication time of the newest processed event; `null` before the first batch. */
  lastProcessedEventAt: string | null;
  /** ISO 8601 time of the last watermark write; `null` before the first batch. */
  updatedAt: string | null;
  /** Id of the newest event the consumer applied; `null` before the first batch. */
  lastEventId: string | null;
}

/** Everything the panel renders, already interpreted. */
export interface PipelinePanelView {
  status: PipelineStatus;
  tone: PipelineTone;
  /** Headline for the status banner, e.g. `Ingestion is behind`. */
  title: string;
  /** One sentence naming the numbers behind the status. */
  detail: string;
  /** Committed ledger transactions; `null` when the ledger could not be read. */
  ledgerTransactions: number | null;
  /** Committed ledger spend in cents; `null` when the ledger could not be read. */
  ledgerTotalAmountCents: number | null;
  /** Rows in the analytics feature table (one live row per delivered transaction). */
  featureRows: number;
  /** Events the consumer applied — a counter, not a row count (duplicates count again). */
  processedEvents: number;
  /** Undrained events; `null` when the ledger is unknown. */
  lag: number | null;
  /** Analytics rows beyond the ledger count; `null` when the ledger is unknown. */
  surplus: number | null;
  /** `IngestState`, as the summary reports it. */
  watermark: PipelineWatermark;
  /** True when simopt's health reports `db-queue` down: ingestion cannot drain. */
  queueStalled: boolean;
  /** Simopt's store probes; `null` when `GET /health` was not read or failed. */
  stores: PipelineStores | null;
}

function storeHealth(value: StoreHealth | undefined): StoreHealth {
  return value === "up" ? "up" : "down";
}

/**
 * Build the panel view from the data summary and, when available, simopt health.
 *
 * `health` is optional on purpose: `GET /api/data/summary` already answers 503
 * when the analytics or control store is unreadable, so health only adds the
 * queue probe. Passing `null` keeps the panel's numbers intact and blanks the
 * store strip.
 */
export function pipelinePanel(
  summary: DataSummaryBody,
  health: SimoptHealthBody | null = null,
): PipelinePanelView {
  const ledgerTransactions = summary.ledger.transactions;
  const featureRows = summary.featureRows;
  const lag = summary.lag;
  const processedEvents = summary.ingest.processedEventCount;
  const surplus =
    ledgerTransactions === null ? null : Math.max(0, featureRows - ledgerTransactions);
  const stores: PipelineStores | null =
    health === null
      ? null
      : {
          control: storeHealth(health.control),
          analytics: storeHealth(health.analytics),
          queue: storeHealth(health.queue),
        };

  const base = {
    ledgerTransactions,
    ledgerTotalAmountCents: summary.ledger.totalAmountCents,
    featureRows,
    processedEvents,
    lag,
    surplus,
    watermark: {
      lastProcessedEventAt: summary.ingest.lastProcessedEventAt,
      updatedAt: summary.ingest.updatedAt,
      lastEventId: summary.ingest.lastEventId,
    },
    queueStalled: stores !== null && stores.queue === "down",
    stores,
  } satisfies Omit<PipelinePanelView, "status" | "tone" | "title" | "detail">;

  // The ledger is the side that decides whether lag is measurable at all.
  if (lag === null) {
    const reason = summary.ledger.error ? ` (${summary.ledger.error})` : "";
    return {
      ...base,
      status: "unmeasured",
      tone: "rose",
      title: "Lag unmeasured",
      detail:
        `Simopt could not read the ledger${reason}, so the undrained-event count is unknown. ` +
        "It is reported as unknown, never as zero.",
    };
  }

  // Committed rows with no feature row: analytics is stale and the panel counts it.
  if (lag > 0) {
    const watermark = summary.ingest.updatedAt
      ? ""
      : " The consumer has not applied an event yet, so nothing is draining the queue.";
    const stalled = base.queueStalled
      ? " The queue store is down, so ingestion cannot make progress until it is back."
      : "";
    return {
      ...base,
      status: "pending",
      tone: "amber",
      title: "Ingestion is behind",
      detail:
        `${number(lag)} committed transaction${lag === 1 ? "" : "s"} ` +
        `${lag === 1 ? "has" : "have"} no feature row yet — analytics is stale until the queue drains.` +
        watermark +
        stalled,
    };
  }

  // Lag is zero but analytics holds rows the ledger does not: a truncation in flight.
  if (base.surplus !== null && base.surplus > 0) {
    return {
      ...base,
      status: "ahead",
      tone: "amber",
      title: "Analytics is ahead of the ledger",
      detail:
        `The feature table holds ${number(base.surplus)} row${base.surplus === 1 ? "" : "s"} the ledger ` +
        "does not — a reset or a ledger truncation is in progress. Lag reads zero because the ledger is " +
        "the smaller side.",
    };
  }

  if (ledgerTransactions === 0 && featureRows === 0) {
    return {
      ...base,
      status: "empty",
      tone: "slate",
      title: "Nothing ingested yet",
      detail:
        "The ledger and the feature table are both empty. Seed the sandbox (or reset it) " +
        "to publish the deterministic event stream.",
    };
  }

  return {
    ...base,
    status: "caught-up",
    tone: "emerald",
    title: "Caught up",
    detail:
      `Every committed transaction has a feature row (${number(featureRows)} rows for ` +
      `${number(ledgerTransactions ?? 0)} transactions). Lag is zero: nothing is waiting in the queue.`,
  };
}
