/**
 * Prisma-backed append for transaction outcomes.
 *
 * One interactive transaction checks that the transaction exists and inserts
 * the observation. The check and the insert commit together, so the endpoint
 * can distinguish "unknown transaction" (404, nothing written) from a stored
 * observation without a race. Nothing is updated: outcomes are append-only, and
 * the source row is never rewritten.
 *
 * The Prisma client is created lazily so the service still boots (and `/health`
 * reports the store down) without `LEDGER_DATABASE_URL`, and tests can point it
 * at a disposable database.
 */

import { Prisma, PrismaClient } from "#prisma";
import { StoreUnavailableError } from "../transactions/errors.js";
import type { NewTransactionOutcome, TransactionOutcomeRecord } from "./contract.js";

/** Persistence seam for the outcome service. */
export interface OutcomeWriter {
  /**
   * Append one observation to an existing transaction.
   *
   * Resolves `null` when the transaction does not exist (nothing is written);
   * resolves the committed row otherwise. Resolves only after the commit.
   */
  append(outcome: NewTransactionOutcome): Promise<TransactionOutcomeRecord | null>;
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

  return {
    async append(outcome: NewTransactionOutcome): Promise<TransactionOutcomeRecord | null> {
      const prisma = getClient();

      try {
        return await prisma.$transaction(async (tx) => {
          const transaction = await tx.transaction.findUnique({
            where: { id: outcome.transactionId },
            select: { id: true },
          });
          if (transaction === null) {
            return null;
          }

          const data: Prisma.TransactionOutcomeUncheckedCreateInput = {
            id: outcome.id,
            transactionId: outcome.transactionId,
            source: outcome.source,
            outcome: outcome.outcome,
            riskType: outcome.riskType,
            observedAt: outcome.observedAt,
            amountCents: outcome.amountCents,
          };
          return toRecord(await tx.transactionOutcome.create({ data }));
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
    },

    async close(): Promise<void> {
      const active = client;
      client = undefined;
      if (active !== undefined) {
        await active.$disconnect();
      }
    },
  };
}
