/**
 * Prisma-backed append for transaction outcomes.
 *
 * One interactive transaction checks which transactions exist and inserts the
 * observations. The check and the insert commit together, so the endpoint can
 * distinguish "unknown transaction" (404, nothing written) from stored
 * observations without a race, and the deterministic seed can append its 20,472
 * observations a batch at a time instead of one round trip each.
 *
 * The single-row {@link OutcomeWriter.append} is the batch path with one
 * element: there is exactly one write implementation, so the seed and
 * `POST /transactions/:id/outcomes` cannot drift.
 *
 * Nothing is updated: outcomes are append-only, and a source row is never
 * rewritten. An observation whose id is already stored is skipped rather than
 * failing the batch, so re-running the deterministic seed against a seeded
 * ledger converges to the same rows (the seed owns `oe_<transactionId>` ids)
 * instead of tripping the primary key.
 *
 * The Prisma client is created lazily so the service still boots (and `/health`
 * reports the store down) without `LEDGER_DATABASE_URL`, and tests can point it
 * at a disposable database.
 */

import { Prisma, PrismaClient } from "#prisma";
import { StoreUnavailableError } from "../transactions/errors.js";
import type {
  AppendableOutcome,
  NewTransactionOutcome,
  TransactionOutcomeRecord,
} from "./contract.js";

/** What one batch append committed. */
export interface AppendedOutcomes {
  /** The rows this call inserted, in input order; stored ids are skipped. */
  created: TransactionOutcomeRecord[];
  /** Input transaction ids that do not exist; nothing was written for them. */
  missing: string[];
}

/** Persistence seam for the outcome service. */
export interface OutcomeWriter {
  /**
   * Append one observation to an existing transaction.
   *
   * Resolves `null` when the transaction does not exist (nothing is written);
   * resolves the committed row otherwise. Resolves only after the commit.
   */
  append(outcome: NewTransactionOutcome): Promise<TransactionOutcomeRecord | null>;
  /**
   * Append many observations in one transaction.
   *
   * Unknown transaction ids are reported in `missing` and are not written; every
   * other observation is committed atomically. Resolves only after the commit.
   */
  appendMany(outcomes: readonly AppendableOutcome[]): Promise<AppendedOutcomes>;
  close(): Promise<void>;
}

function toRecord(row: {
  id: string;
  transactionId: string;
  source: string;
  outcome: string;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
  createdAt: Date;
}): TransactionOutcomeRecord {
  return {
    id: row.id,
    transactionId: row.transactionId,
    source: row.source as TransactionOutcomeRecord["source"],
    outcome: row.outcome as TransactionOutcomeRecord["outcome"],
    riskType: row.riskType,
    observedAt: row.observedAt,
    amountCents: row.amountCents,
    createdAt: row.createdAt,
  };
}

function isUnavailable(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientInitializationError) {
    return true;
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    // P1001 can't reach the database, P1002 timed out reaching it, P2024 pool timeout.
    return error.code === "P1001" || error.code === "P1002" || error.code === "P2024";
  }
  return false;
}

/** Create the outcome writer. */
export function createPrismaOutcomeWriter(databaseUrl: string | undefined): OutcomeWriter {
  let client: PrismaClient | undefined;

  function getClient(): PrismaClient {
    if (databaseUrl === undefined || databaseUrl.length === 0) {
      throw new StoreUnavailableError("LEDGER_DATABASE_URL is not set");
    }
    if (client === undefined) {
      client = new PrismaClient({ datasourceUrl: databaseUrl });
    }
    return client;
  }

  /**
   * Append observations in one transaction, reporting unknown transactions.
   *
   * Resolves only after the commit; a store failure is reported as
   * `StoreUnavailableError`, exactly like intake.
   */
  async function appendMany(outcomes: readonly AppendableOutcome[]): Promise<AppendedOutcomes> {
    if (outcomes.length === 0) {
      return { created: [], missing: [] };
    }
    const prisma = getClient();

    try {
      return await prisma.$transaction(async (tx) => {
        // One existence check for the whole batch: the seed appends against
        // transactions it just committed, and the endpoint appends against one.
        const ids = [...new Set(outcomes.map((outcome) => outcome.transactionId))];
        const existing = await tx.transaction.findMany({
          where: { id: { in: ids } },
          select: { id: true },
        });
        const known = new Set(existing.map((row) => row.id));

        const missing = ids.filter((id) => !known.has(id));
        const accepted = outcomes.filter((outcome) => known.has(outcome.transactionId));
        if (accepted.length === 0) {
          return { created: [], missing };
        }

        const data: Prisma.TransactionOutcomeCreateManyInput[] = accepted.map((outcome) => ({
          id: outcome.id,
          transactionId: outcome.transactionId,
          source: outcome.source,
          outcome: outcome.outcome,
          riskType: outcome.riskType,
          observedAt: outcome.observedAt,
          amountCents: outcome.amountCents,
        }));
        // `skipDuplicates` makes the deterministic reseed idempotent: the
        // observation ids it reuses are the ones already stored. The endpoint
        // generates a fresh UUID per append, so an observation is never
        // silently dropped there.
        const rows = await tx.transactionOutcome.createManyAndReturn({
          data,
          skipDuplicates: true,
        });

        // `createManyAndReturn` does not promise the input order; the
        // observation ids make it deterministic again.
        const byId = new Map(rows.map((row) => [row.id, toRecord(row)]));
        const created = accepted
          .map((outcome) => byId.get(outcome.id))
          .filter((row): row is TransactionOutcomeRecord => row !== undefined);
        return { created, missing };
      });
    } catch (error) {
      if (error instanceof StoreUnavailableError) {
        throw error;
      }
      if (isUnavailable(error)) {
        throw new StoreUnavailableError(
          `ledger store unavailable: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
      throw error;
    }
  }

  return {
    async append(outcome: NewTransactionOutcome): Promise<TransactionOutcomeRecord | null> {
      const { created } = await appendMany([outcome]);
      return created[0] ?? null;
    },

    appendMany,

    async close(): Promise<void> {
      const active = client;
      client = undefined;
      if (active !== undefined) {
        await active.$disconnect();
      }
    },
  };
}
