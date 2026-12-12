/**
 * Prisma-backed ledger-side store for the deterministic seed loader.
 *
 * Owns the only two ledger operations the seed needs beyond ingest:
 *
 * - `snapshot()` reads the committed totals (row count, total amount, and the
 *   first/last transaction in occurred-time order) so the fingerprint is
 *   computed from what the ledger actually holds;
 * - `write()` upserts the single `LedgerMeta` row (id `current`) with the seed
 *   identity and that fingerprint.
 *
 * It never touches analytics, control, or feature tables: those stores belong to
 * simopt, and `prisma/ledger/schema.prisma` does not model them.
 */

import { PrismaClient } from "#prisma";
import type { LedgerMetaRecord, LedgerMetaStore, LedgerSnapshot } from "./seed.js";

/** The seed metadata row is a singleton keyed by this id. */
export const LEDGER_META_ID = "current";

/**
 * Create the ledger meta store. The Prisma client is created lazily so the CLI
 * can report a missing `LEDGER_DATABASE_URL` itself, and so tests can point it at
 * a disposable database.
 */
export function createPrismaLedgerMetaStore(databaseUrl: string | undefined): LedgerMetaStore {
  let client: PrismaClient | undefined;

  function getClient(): PrismaClient {
    if (databaseUrl === undefined || databaseUrl.length === 0) {
      throw new Error("LEDGER_DATABASE_URL is not set");
    }
    if (client === undefined) {
      client = new PrismaClient({ datasourceUrl: databaseUrl });
    }
    return client;
  }

  return {
    async snapshot(): Promise<LedgerSnapshot> {
      const prisma = getClient();

      const [rowCount, aggregate, first, last] = await Promise.all([
        prisma.transaction.count(),
        prisma.transaction.aggregate({ _sum: { amountCents: true } }),
        prisma.transaction.findFirst({
          orderBy: [{ occurredAt: "asc" }, { id: "asc" }],
          select: { id: true },
        }),
        prisma.transaction.findFirst({
          orderBy: [{ occurredAt: "desc" }, { id: "desc" }],
          select: { id: true, occurredAt: true },
        }),
      ]);

      return {
        rowCount,
        totalAmountCents: aggregate._sum.amountCents ?? 0,
        firstTransactionId: first?.id ?? null,
        lastTransactionId: last?.id ?? null,
        lastTransactionAt: last?.occurredAt ?? null,
      };
    },

    async write(record: LedgerMetaRecord): Promise<void> {
      const prisma = getClient();
      const data = {
        seed: record.seed,
        featureVersion: record.featureVersion,
        fingerprint: record.fingerprint,
        rowCount: record.rowCount,
        lastTransactionAt: record.lastTransactionAt,
        seededAt: new Date(),
      };

      await prisma.ledgerMeta.upsert({
        where: { id: LEDGER_META_ID },
        create: { id: LEDGER_META_ID, ...data },
        update: data,
      });
    },

    async read(): Promise<LedgerMetaRecord | null> {
      const prisma = getClient();
      const row = await prisma.ledgerMeta.findUnique({ where: { id: LEDGER_META_ID } });
      if (row === null) {
        return null;
      }
      return {
        seed: row.seed,
        featureVersion: row.featureVersion,
        fingerprint: row.fingerprint,
        rowCount: row.rowCount,
        lastTransactionAt: row.lastTransactionAt,
      };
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
