/**
 * Outcome feedback from the browser (`transaction-outcomes` phase 4).
 *
 * Two surfaces record observations — the data screen's panel and the simulator
 * decision drawer — and they must post the *same* payload to the *same* endpoint,
 * so the decisions live here once, React-free and unit-tested:
 *
 * - **The vocabulary.** `source` is an observation provenance
 *   (`chargeback`, `audit_finding`, `manager_override`) and `outcome` is the
 *   observed classification (`bad`, `clean`). The read-time-only states
 *   (`assumed_clean`, `pending`) are not observations and the ledger rejects
 *   them, so they are not offered.
 * - **The payload.** `buildOutcomeObservation` returns the exact body
 *   `POST /transactions/:id/outcomes` accepts — or every problem that blocks it.
 *   It never sends a partial observation, and it carries no label field: the
 *   label is derived at read time from the outcome replica, never written by a
 *   form.
 * - **The submit seam.** `submitOutcomeFeedback` takes a poster, so a test can
 *   prove the only call is the outcome endpoint (no policy evaluation, no
 *   simulate/evaluate request) and that an invalid form never calls at all.
 * - **The replica view.** A `201` is the *source* accepting the observation; the
 *   ClickHouse replica applies it later through the `OutcomeObserved` stream.
 *   `outcomeReplicaView` reads the numbers `GET /api/data/summary` already
 *   reports (source observations, replica rows, outcome lag, processed events,
 *   derived label coverage) and `replicaApplication` keeps the two states apart:
 *   lag `0` means every source observation has a replica row, so the label view
 *   already includes this one; a positive lag means the source has it and the
 *   replica does not yet.
 *
 * What the form never does: evaluate a policy, write a feature row, or claim the
 * label changed before the replica holds the observation. There is no new
 * endpoint, no run record, and no polling contract — the panel re-reads the
 * existing data summary on demand (`SUMMARY_PATH`).
 */

import {
  MAX_AMOUNT_CENTS as MANUAL_MAX_AMOUNT_CENTS,
  SUMMARY_PATH,
  describeIngestFailure,
  type IngestFailure,
} from "./manual-transaction";
import type { DataSummaryBody, LabelCoverage, OutcomeResponseBody } from "./services/types";
import { dollarsToCents, parseOccurrence } from "./simulator-builder";

/* -------------------------------------------------------------------------- */
/* The ledger contract                                                         */
/* -------------------------------------------------------------------------- */

/** Prefix of the feedback path; the ledger serves `POST /transactions/:id/outcomes`. */
export const OUTCOME_ENDPOINT_PREFIX = "/ledger/transactions";

/** The provenance values the feedback endpoint accepts. */
export const OUTCOME_FEEDBACK_SOURCES = [
  "chargeback",
  "audit_finding",
  "manager_override",
] as const;

export type OutcomeFeedbackSource = (typeof OUTCOME_FEEDBACK_SOURCES)[number];

/** The observed classifications the feedback endpoint accepts. */
export const OUTCOME_FEEDBACK_KINDS = ["bad", "clean"] as const;

export type OutcomeFeedbackKind = (typeof OUTCOME_FEEDBACK_KINDS)[number];

/**
 * The risk-type suggestions offered by the form.
 *
 * These are the seeded dataset's own labels (`apps/ledger/src/seed/dataset.ts`),
 * so a recorded observation reads like the 20,472 the seed already wrote. The
 * ledger accepts any 1–100 character string; the select keeps the demo coherent
 * rather than inventing a new vocabulary.
 */
export const OUTCOME_RISK_TYPES = [
  "blocked_category",
  "high_amount",
  "velocity",
  "duplicate",
  "outlier",
  "none",
] as const;

/** `TransactionOutcome.riskType` bound, from the ledger's outcome contract. */
export const MAX_RISK_TYPE_LENGTH = 100;

/** The ledger's transaction-id grammar and bound. */
const TRANSACTION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/;
const MAX_TRANSACTION_ID_LENGTH = 128;

/** Request body accepted by `POST /transactions/:id/outcomes`. */
export interface OutcomeObservationRequest {
  source: OutcomeFeedbackSource;
  outcome: OutcomeFeedbackKind;
  riskType: string;
  /** ISO 8601 with a zone, as the ledger's parser requires. */
  observedAt: string;
  amountCents?: number;
}

/** The form fields, all strings: the same shape as the other client forms. */
export interface OutcomeFeedbackForm {
  transactionId: string;
  source: OutcomeFeedbackSource;
  outcome: OutcomeFeedbackKind;
  riskType: string;
  /** `datetime-local` value (`YYYY-MM-DDTHH:mm`), read as UTC. */
  observedAt: string;
  /** Optional dollar amount, as typed; blank sends nothing. */
  amount: string;
}

/** A `datetime-local` value for a moment, in UTC (the forms read them as UTC). */
export function datetimeLocalValue(date: Date): string {
  const iso = date.toISOString();
  return iso.slice(0, 16);
}

/**
 * The default form.
 *
 * `observedAt` is the current minute: a demo observation is *now*, and the
 * read-time label only uses it when it falls at or before the label date. The
 * default outcome is a chargeback with the dataset's most common risk type, so
 * one submit is a complete, valid observation.
 */
export function defaultOutcomeForm(
  transactionId = "",
  now: Date = new Date(),
): OutcomeFeedbackForm {
  return {
    transactionId,
    source: "chargeback",
    outcome: "bad",
    riskType: "high_amount",
    observedAt: datetimeLocalValue(now),
    amount: "",
  };
}

/** The feedback endpoint for one transaction, under the `/ledger/*` rewrite. */
export function outcomePath(transactionId: string): string {
  return `${OUTCOME_ENDPOINT_PREFIX}/${encodeURIComponent(transactionId.trim())}/outcomes`;
}

/** A built observation, or the problems that block it. */
export type OutcomeObservationBuild =
  | { ok: true; transactionId: string; observation: OutcomeObservationRequest }
  | { ok: false; message: string };

function isSource(value: string): value is OutcomeFeedbackSource {
  return (OUTCOME_FEEDBACK_SOURCES as readonly string[]).includes(value);
}

function isKind(value: string): value is OutcomeFeedbackKind {
  return (OUTCOME_FEEDBACK_KINDS as readonly string[]).includes(value);
}

/**
 * Build the `POST /transactions/:id/outcomes` body from the form.
 *
 * Collects every problem before answering, so one round of edits fixes the form.
 * The observation is complete or the call does not happen. Every rule mirrors
 * the ledger's own parser (`apps/ledger/src/outcomes/validate.ts`): the same
 * vocabulary, a 1–100 character risk type, an ISO 8601 observed time with a
 * zone, and an optional integer amount inside the ledger's range.
 */
export function buildOutcomeObservation(form: OutcomeFeedbackForm): OutcomeObservationBuild {
  const problems: string[] = [];

  const transactionId = form.transactionId.trim();
  if (transactionId.length === 0) {
    problems.push("Transaction id is required");
  } else if (transactionId.length > MAX_TRANSACTION_ID_LENGTH) {
    problems.push(`Transaction id must be at most ${MAX_TRANSACTION_ID_LENGTH} characters`);
  } else if (!TRANSACTION_ID_PATTERN.test(transactionId)) {
    problems.push('Transaction id must be letters, digits, or ".", "_", ":", "-"');
  }

  const source = form.source.trim();
  if (!isSource(source)) {
    problems.push(`Source must be one of ${OUTCOME_FEEDBACK_SOURCES.join(", ")}`);
  }

  const outcome = form.outcome.trim();
  if (!isKind(outcome)) {
    problems.push(`Outcome must be one of ${OUTCOME_FEEDBACK_KINDS.join(", ")}`);
  }

  const riskType = form.riskType.trim();
  if (riskType.length === 0) {
    problems.push("Risk type is required");
  } else if (riskType.length > MAX_RISK_TYPE_LENGTH) {
    problems.push(`Risk type must be at most ${MAX_RISK_TYPE_LENGTH} characters`);
  }

  const observedAt = parseOccurrence(form.observedAt);
  if (observedAt === null) {
    problems.push("Observed time must be a date and time (UTC)");
  }

  const amount = form.amount.trim();
  let amountCents: number | undefined;
  if (amount.length > 0) {
    const parsed = dollarsToCents(amount);
    if (parsed === null) {
      problems.push("Amount must be a dollar amount, e.g. 42.50");
    } else if (parsed < 1) {
      problems.push("Amount must be greater than zero");
    } else if (parsed > MANUAL_MAX_AMOUNT_CENTS) {
      problems.push("Amount is larger than the ledger accepts");
    } else {
      amountCents = parsed;
    }
  }

  if (
    problems.length > 0 ||
    observedAt === null ||
    !isSource(source) ||
    !isKind(outcome)
  ) {
    return { ok: false, message: problems.join(" · ") };
  }

  const observation: OutcomeObservationRequest = {
    source,
    outcome,
    riskType,
    observedAt: observedAt.toISOString(),
  };
  if (amountCents !== undefined) {
    observation.amountCents = amountCents;
  }

  return { ok: true, transactionId, observation };
}

/* -------------------------------------------------------------------------- */
/* Submit                                                                     */
/* -------------------------------------------------------------------------- */

/**
 * What the form shows after a submit.
 *
 * `accepted` is the source's `201`. It is deliberately *not* called "applied":
 * the replica state comes from the summary read that follows, and only a zero
 * outcome lag can say the label view includes the observation.
 */
export type OutcomeSubmitResult =
  | { status: "invalid"; message: string }
  | { status: "accepted"; transactionId: string; observation: OutcomeResponseBody }
  | { status: "rejected"; transactionId: string; failure: IngestFailure };

/** The one HTTP call the form makes; injected so a test can pin it. */
export type OutcomePoster = (
  path: string,
  body: OutcomeObservationRequest,
) => Promise<OutcomeResponseBody>;

/**
 * Validate, then post one observation.
 *
 * The only request made is `POST /ledger/transactions/:id/outcomes` — no
 * simulate, evaluate, optimize, or policy call is involved — and an invalid form
 * makes no request at all. A failed call is reported with the ledger's own
 * `{ error: { code, message, details } }` envelope and never claims the
 * observation was recorded.
 */
export async function submitOutcomeFeedback(
  form: OutcomeFeedbackForm,
  post: OutcomePoster,
): Promise<OutcomeSubmitResult> {
  const built = buildOutcomeObservation(form);
  if (!built.ok) {
    return { status: "invalid", message: built.message };
  }

  try {
    const observation = await post(outcomePath(built.transactionId), built.observation);
    return { status: "accepted", transactionId: built.transactionId, observation };
  } catch (error) {
    return {
      status: "rejected",
      transactionId: built.transactionId,
      failure: describeIngestFailure(error),
    };
  }
}

/** The accepted response's status line, e.g. `201 · chargeback · bad · high_amount`. */
export function describeAcceptedOutcome(observation: OutcomeResponseBody): string {
  return [
    observation.source?.replaceAll("_", " ") ?? "—",
    observation.outcome ?? "—",
    observation.riskType ?? "—",
  ].join(" · ");
}

/* -------------------------------------------------------------------------- */
/* Replica state                                                              */
/* -------------------------------------------------------------------------- */

/**
 * The two streams' numbers, as the data summary reports them.
 *
 * `sourceOutcomes` is `db-ledger.transaction_outcomes` (the authoritative
 * append-only table); `replicaRows` is the ClickHouse replica after `FINAL`.
 * `lag = max(0, source − replica)` is the unreplicated-observation count, and
 * `null` when the ledger could not be read — never shown as zero.
 */
export interface OutcomeReplicaView {
  sourceOutcomes: number | null;
  replicaRows: number;
  lag: number | null;
  processedEvents: number;
  /** ISO 8601 time of the last outcome watermark write; `null` before the first batch. */
  watermarkUpdatedAt: string | null;
  /** Derived label coverage at the dataset label date; `null` before the first batch. */
  coverage: LabelCoverage | null;
}

/** Read the replica numbers out of the existing data summary (no new endpoint). */
export function outcomeReplicaView(summary: DataSummaryBody): OutcomeReplicaView {
  return {
    sourceOutcomes: summary.ledger.outcomes,
    replicaRows: summary.outcomeRows,
    lag: summary.outcomeLag,
    processedEvents: summary.outcomeIngest.processedEventCount,
    watermarkUpdatedAt: summary.outcomeIngest.updatedAt,
    coverage: summary.labels,
  };
}

/**
 * Whether the replica holds an observation the source has accepted.
 *
 * - `applied` — outcome lag is `0`: every source observation has a replica row,
 *   so the derived label view includes this one. The next read (a re-run, a
 *   refresh) shows the new label and metrics.
 * - `pending` — outcome lag is positive: the source committed the observation
 *   and the `OutcomeObserved` event has not been consumed yet, so the derived
 *   label is unchanged and must not be presented as updated.
 * - `unmeasured` — the ledger could not be read, so lag is `null`. The form says
 *   it does not know rather than guessing.
 */
export type ReplicaApplication = "applied" | "pending" | "unmeasured";

/** Classify the replica state from the summary's lag. */
export function replicaApplication(view: OutcomeReplicaView): ReplicaApplication {
  if (view.lag === null) return "unmeasured";
  return view.lag === 0 ? "applied" : "pending";
}

/**
 * The sentence under an accepted observation: what the source did, and what the
 * replica has (or has not) done with it.
 */
export function replicaApplicationDetail(view: OutcomeReplicaView | null): string {
  if (view === null) {
    return "Replica state not read yet. Refresh to see whether the outcome consumer has applied this observation.";
  }

  const application = replicaApplication(view);
  if (application === "unmeasured") {
    return "The ledger could not be read, so the replica state is unknown. The observation is in the source; whether the label view already includes it cannot be measured.";
  }
  if (application === "pending") {
    const count = view.lag ?? 0;
    return `Source accepted, replica pending: ${count} source observation${
      count === 1 ? " has" : "s have"
    } no replica row yet, so the derived label is unchanged until the outcome queue drains.`;
  }
  return `Replica applied: every source observation has a replica row, so the derived label view already includes this observation (${view.replicaRows} replica rows).`;
}

/**
 * The replica row delta between two reads, e.g. `20,472 → 20,473`.
 *
 * Supplementary only: a growing replica is consistent with the new observation
 * arriving, but the deciding signal is the lag (`replicaApplication`), because
 * another operator's observation can grow the same counter. The panel passes its
 * server-rendered read as `before`; the drawer has none until its first read.
 */
export function replicaRowMovement(
  before: OutcomeReplicaView | null,
  after: OutcomeReplicaView,
  format: (value: number) => string = String,
): string | null {
  if (before === null || before.replicaRows === after.replicaRows) return null;
  return `${format(before.replicaRows)} → ${format(after.replicaRows)} replica rows`;
}

/** Re-exported so a form can name the summary path without importing the builder. */
export { SUMMARY_PATH };

/** Re-exported for the components' error rendering. */
export type { IngestFailure };
