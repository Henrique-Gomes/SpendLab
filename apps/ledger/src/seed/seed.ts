/**
 * Deterministic ledger seed loader (task 3.5, outcomes in `transaction-outcomes`
 * phase 3).
 *
 * The loader generates the reference dataset, carries the risk-engine fields the
 * `TransactionCreated` v1 contract requires, and then loads the rows through the
 * ledger *ingest path* — the same pure validator and atomic writer
 * `POST /transactions` uses, in process. Each committed transaction is published
 * exactly once as a `TransactionCreated` v1 event (fire-and-forget: a publish
 * failure is reported, never fatal, because the ledger commit stands and the
 * loss is accepted).
 *
 * After the transactions are committed it appends the deterministic outcome
 * observations through the ledger's **feedback path** — the outcome service's
 * append-many, the same writer and publisher
 * `POST /transactions/:id/outcomes` uses — and publishes one `OutcomeObserved` v1
 * event per observation. The observations are the reference generator's, so the
 * read-time label view they produce is the documented 5,400 bad / 24,610 clean
 * distribution; both numbers are verified before anything is written.
 *
 * What it does **not** write, by design:
 *
 * - analytics feature rows, the outcome replica, the analytics watermarks, or
 *   dataset metadata — simopt derives those from the two event streams;
 * - policy versions, the active pointer, or `FeatureMeta` — the control store
 *   belongs to simopt.
 *
 * The only extra write is `LedgerMeta`: the seed identity and the ledger
 * fingerprint, computed from the committed ledger rows and asserted against the
 * documented reference fingerprint.
 */

import type { AppendableOutcome, TransactionOutcomeRecord } from "../outcomes/contract.js";
import type { IngestService } from "../transactions/service.js";
import { parseIngestRequest } from "../transactions/validate.js";
import type { IngestBatch, IngestTransactionRequest } from "../transactions/contract.js";
import {
  DATASET_FEATURE_VERSION,
  DATASET_SEED,
  EXPECTED_BAD_LABELS,
  EXPECTED_CLEAN_LABELS,
  EXPECTED_OUTCOME_OBSERVATIONS,
  REFERENCE_FINGERPRINT,
  datasetFingerprint,
  deriveDatasetLabels,
  generateDataset,
  labelDistribution,
  ledgerFingerprint,
  toIngestRequests,
  toSeedOutcomes,
  type SeedDataset,
  type SeedOutcome,
} from "./dataset.js";

/** Rows per ingest batch. Each batch is one atomic write and one publish call. */
export const SEED_BATCH_SIZE = 2_000;

/** Outcome observations per append batch: one commit and one publish burst each. */
export const SEED_OUTCOME_BATCH_SIZE = 2_000;

/** `LedgerMeta` row written by the seed. The id is always `current`. */
export interface LedgerMetaRecord {
  seed: number;
  featureVersion: string;
  fingerprint: string;
  rowCount: number;
  lastTransactionAt: Date | null;
}

/** What the committed ledger actually holds; the fingerprint is computed from it. */
export interface LedgerSnapshot {
  rowCount: number;
  totalAmountCents: number;
  /** First transaction id in occurred-time order. */
  firstTransactionId: string | null;
  /** Last transaction id in occurred-time order. */
  lastTransactionId: string | null;
  lastTransactionAt: Date | null;
}

/**
 * Ledger-side persistence for the seed: read the committed totals and store the
 * seed metadata. Injected so the loader can be exercised without a database.
 */
export interface LedgerMetaStore {
  snapshot(): Promise<LedgerSnapshot>;
  write(record: LedgerMetaRecord): Promise<void>;
  read(): Promise<LedgerMetaRecord | null>;
  close(): Promise<void>;
}

/**
 * The seed's write path for outcome observations: the ledger outcome service,
 * narrowed to the batch append. A reseed therefore writes exactly what
 * `POST /transactions/:id/outcomes` writes, plus the deterministic ids the
 * generator owns.
 */
export interface SeedOutcomeAppender {
  appendMany(
    observations: readonly AppendableOutcome[],
  ): Promise<{
    created: readonly TransactionOutcomeRecord[];
    missing: readonly string[];
    published: { enqueued: number; failed: number; errors: string[] };
  }>;
}

/** Minimal logger seam; the CLI and `app.log` both satisfy it. */
export interface SeedLogger {
  info(context: Record<string, unknown>, message: string): void;
  error(context: Record<string, unknown>, message: string): void;
}

export interface SeedLedgerDeps {
  /** Commit-then-publish ingest service: the only transaction write path the seed uses. */
  ingest: IngestService;
  /** Commit-then-publish outcome service: the only outcome write path the seed uses. */
  outcomes: SeedOutcomeAppender;
  meta: LedgerMetaStore;
  logger?: SeedLogger;
  /** Rows per transaction batch; defaults to {@link SEED_BATCH_SIZE}. */
  batchSize?: number;
  /** Observations per append batch; defaults to {@link SEED_OUTCOME_BATCH_SIZE}. */
  outcomeBatchSize?: number;
}

/** Everything the loader reports; also the CLI's stdout payload. */
export interface SeedLedgerResult {
  seed: number;
  featureVersion: string;
  /** Ledger fingerprint computed from the committed rows. */
  fingerprint: string;
  /** True when the fingerprint equals the documented reference. */
  fingerprintVerified: boolean;
  /** Ledger totals after the load. */
  transactions: number;
  totalAmountCents: number;
  firstTransactionId: string | null;
  lastTransactionId: string | null;
  lastTransactionAt: string | null;
  /** Dataset shape. */
  generatedTransactions: number;
  employees: number;
  merchants: number;
  departments: number;
  categories: number;
  storyTransactions: number;
  supportTransactions: number;
  /** Ingest outcome. */
  batches: number;
  accepted: number;
  rejected: number;
  eventsPublished: number;
  eventsFailed: number;
  /** Outcome observations committed to `transaction_outcomes`. */
  outcomes: number;
  /** Outcome append batches and their event counts. */
  outcomeBatches: number;
  outcomeEventsPublished: number;
  outcomeEventsFailed: number;
  /**
   * Derived-label distribution of the seeded observations at the dataset label
   * date: the reference 5,400 bad / 24,610 clean is asserted by the loader.
   */
  labelDistribution: { bad: number; clean: number; unknown: number };
}

export class SeedVerificationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SeedVerificationError";
  }
}

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

/** Count the story rows and the hand-written support rows of the dataset. */
function datasetShape(dataset: SeedDataset): {
  story: number;
  support: number;
} {
  const isBase = (id: string) => /^txn_\d{6}$/.test(id);
  return {
    story: dataset.rows.filter((row) => row.isStory).length,
    support: dataset.transactions.filter((tx) => !tx.isStory && !isBase(tx.id)).length,
  };
}

/**
 * Validate and commit one batch through the ingest path.
 *
 * The batches are pushed through `parseIngestRequest`, so the seed cannot send
 * the ledger anything the public endpoint would reject: one bad generated row
 * fails the whole seed run instead of committing a partial batch.
 */
async function ingestBatch(
  ingest: IngestService,
  requests: IngestTransactionRequest[],
  batchNumber: number,
): Promise<{ accepted: number; rejected: number; published: number; failed: number }> {
  const parsed = parseIngestRequest({ transactions: requests });
  if (!parsed.ok) {
    const first = parsed.issues[0];
    throw new SeedVerificationError(
      `seed batch ${batchNumber} failed ledger validation (${parsed.code}: ${parsed.message})${
        first === undefined ? "" : `; first issue: ${first.field ?? "row"} ${first.message}`
      }`,
    );
  }

  const batch: IngestBatch = parsed.batch;
  const result = await ingest.ingest(batch);
  return {
    accepted: result.accepted,
    rejected: result.rejected,
    published: result.published.enqueued,
    failed: result.published.failed,
  };
}

/** The observation shape the feedback service appends. */
function toAppendable(outcome: SeedOutcome): AppendableOutcome {
  return {
    id: outcome.id,
    transactionId: outcome.transactionId,
    source: outcome.source,
    outcome: outcome.outcome,
    riskType: outcome.riskType,
    observedAt: outcome.observedAt,
    amountCents: outcome.amountCents,
  };
}

/**
 * Load the deterministic dataset into an empty (or partially seeded) ledger.
 *
 * Re-running against an already-seeded ledger is safe: committed transaction
 * ids come back as row-level `rejected` duplicates, and the deterministic
 * observation ids (`oe_<transactionId>`) are skipped by the store because they
 * are already present. Nothing is republished, and the ledger fingerprint is
 * unchanged. A run that failed after writing some observations therefore
 * recovers by appending only the missing ones; `POST /admin/reset` remains the
 * way back to exactly one seeded set, because it truncates the ledger —
 * outcomes included — before reseeding.
 */
export async function seedLedger(deps: SeedLedgerDeps): Promise<SeedLedgerResult> {
  const { ingest, outcomes, meta, logger } = deps;
  const batchSize = deps.batchSize ?? SEED_BATCH_SIZE;
  const outcomeBatchSize = deps.outcomeBatchSize ?? SEED_OUTCOME_BATCH_SIZE;
  if (!Number.isInteger(batchSize) || batchSize < 1) {
    throw new Error(`batchSize must be a positive integer, received ${batchSize}`);
  }
  if (!Number.isInteger(outcomeBatchSize) || outcomeBatchSize < 1) {
    throw new Error(`outcomeBatchSize must be a positive integer, received ${outcomeBatchSize}`);
  }

  const dataset = generateDataset();
  const expectedFingerprint = datasetFingerprint(dataset.rows);
  if (expectedFingerprint !== REFERENCE_FINGERPRINT) {
    throw new SeedVerificationError(
      `generated dataset fingerprint ${expectedFingerprint} does not match the reference ${REFERENCE_FINGERPRINT}`,
    );
  }

  // The outcome observations are the pre-split generator's; their derived-label
  // distribution is what the documented demo numbers depend on, so it is checked
  // before a single row is written.
  const seedOutcomes = toSeedOutcomes(dataset);
  const distribution = labelDistribution(deriveDatasetLabels(dataset.rows).values());
  if (
    seedOutcomes.length !== EXPECTED_OUTCOME_OBSERVATIONS ||
    distribution.bad !== EXPECTED_BAD_LABELS ||
    distribution.clean !== EXPECTED_CLEAN_LABELS ||
    distribution.unknown !== 0
  ) {
    throw new SeedVerificationError(
      `generated outcomes do not match the reference distribution: ` +
        `${seedOutcomes.length} observations (expected ${EXPECTED_OUTCOME_OBSERVATIONS}), ` +
        `labels bad=${distribution.bad} clean=${distribution.clean} unknown=${distribution.unknown} ` +
        `(expected ${EXPECTED_BAD_LABELS}/${EXPECTED_CLEAN_LABELS}/0)`,
    );
  }

  // Feature rows are derived in memory only: no feature row or analytics
  // metadata is ever persisted here. Outcomes are appended to the ledger source
  // below, through the feedback path.
  const requests = toIngestRequests(dataset);
  const shape = datasetShape(dataset);

  logger?.info(
    {
      seed: DATASET_SEED,
      featureVersion: DATASET_FEATURE_VERSION,
      transactions: requests.length,
      outcomes: seedOutcomes.length,
      employees: dataset.employees.length,
      merchants: dataset.merchants.length,
      batches: Math.ceil(requests.length / batchSize),
      outcomeBatches: Math.ceil(seedOutcomes.length / outcomeBatchSize),
    },
    "seeding the ledger from the deterministic dataset",
  );

  let accepted = 0;
  let rejected = 0;
  let eventsPublished = 0;
  let eventsFailed = 0;
  let batches = 0;

  for (const [index, rows] of chunks(requests, batchSize).entries()) {
    const result = await ingestBatch(ingest, rows, index + 1);
    accepted += result.accepted;
    rejected += result.rejected;
    eventsPublished += result.published;
    eventsFailed += result.failed;
    batches += 1;

    if (result.failed > 0) {
      logger?.error(
        {
          batch: index + 1,
          committed: result.accepted,
          enqueued: result.published,
          failed: result.failed,
        },
        "seed batch committed, but its events could not all be published; the loss is accepted",
      );
    }
  }

  let appendedOutcomes = 0;
  let outcomeBatches = 0;
  let outcomeEventsPublished = 0;
  let outcomeEventsFailed = 0;

  for (const [index, batch] of chunks(seedOutcomes, outcomeBatchSize).entries()) {
    const result = await outcomes.appendMany(batch.map(toAppendable));
    appendedOutcomes += result.created.length;
    outcomeEventsPublished += result.published.enqueued;
    outcomeEventsFailed += result.published.failed;
    outcomeBatches += 1;

    if (result.missing.length > 0) {
      throw new SeedVerificationError(
        `seed outcome batch ${index + 1} named ${result.missing.length} transaction(s) the ledger ` +
          `does not hold; the transactions must be committed before their outcomes`,
      );
    }
    if (result.published.failed > 0) {
      logger?.error(
        {
          batch: index + 1,
          committed: result.created.length,
          enqueued: result.published.enqueued,
          failed: result.published.failed,
        },
        "seed outcome batch committed, but its events could not all be published; the loss is accepted",
      );
    }
  }

  // The fingerprint is computed from the committed ledger, not from the
  // generator, so a silent write difference (order, amount, dropped row) shows
  // up here instead of in simopt's analytics parity test.
  const snapshot = await meta.snapshot();
  const fingerprint = ledgerFingerprint({
    seed: DATASET_SEED,
    featureVersion: DATASET_FEATURE_VERSION,
    rows: snapshot.rowCount,
    totalAmountCents: snapshot.totalAmountCents,
    first: snapshot.firstTransactionId,
    last: snapshot.lastTransactionId,
  });

  if (fingerprint !== REFERENCE_FINGERPRINT) {
    throw new SeedVerificationError(
      `ledger fingerprint ${fingerprint} does not match the reference ${REFERENCE_FINGERPRINT}: ` +
        `rows=${snapshot.rowCount} totalAmountCents=${snapshot.totalAmountCents} ` +
        `first=${snapshot.firstTransactionId ?? "null"} last=${snapshot.lastTransactionId ?? "null"}`,
    );
  }

  await meta.write({
    seed: DATASET_SEED,
    featureVersion: DATASET_FEATURE_VERSION,
    fingerprint,
    rowCount: snapshot.rowCount,
    lastTransactionAt: snapshot.lastTransactionAt,
  });

  return {
    seed: DATASET_SEED,
    featureVersion: DATASET_FEATURE_VERSION,
    fingerprint,
    fingerprintVerified: true,
    transactions: snapshot.rowCount,
    totalAmountCents: snapshot.totalAmountCents,
    firstTransactionId: snapshot.firstTransactionId,
    lastTransactionId: snapshot.lastTransactionId,
    lastTransactionAt: snapshot.lastTransactionAt?.toISOString() ?? null,
    generatedTransactions: requests.length,
    employees: dataset.employees.length,
    merchants: dataset.merchants.length,
    departments: dataset.departments.length,
    categories: dataset.categories.length,
    storyTransactions: shape.story,
    supportTransactions: shape.support,
    batches,
    accepted,
    rejected,
    eventsPublished,
    eventsFailed,
    outcomes: appendedOutcomes,
    outcomeBatches,
    outcomeEventsPublished,
    outcomeEventsFailed,
    labelDistribution: distribution,
  };
}
