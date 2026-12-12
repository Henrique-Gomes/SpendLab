/**
 * Prisma-backed maintenance access to `db-ledger`.
 *
 * Intake has its own writer (`transactions/prisma-writer.ts`) and the seed its
 * own meta store (`seed/ledger-meta.ts`). Two operations need the ledger as a
 * whole instead of one batch, and they live here:
 *
 * - `totals()` — the seeded totals behind `GET /health`: the row counts, the
 *   total spend, and the `LedgerMeta` identity (seed, feature version,
 *   fingerprint, seeded-at);
 * - `truncate()` — `POST /admin/reset` empties the ledger before reseeding it.
 *
 * The truncate names every ledger table in one statement, children first, so it
 * is foreign-key safe without `CASCADE`: the command can never reach a table the
 * ledger does not own.
 */

import { PrismaClient } from "#prisma";
import { LEDGER_META_ID } from "./seed/ledger-meta.js";
import { StoreUnavailableError } from "./transactions/errors.js";

/**
 * Ledger tables in foreign-key-safe order: children before parents
 * (`transaction_outcomes` → `Transaction` → `Employee`/`Merchant` →
 * `Department`), then the metadata row.
 */
export const LEDGER_TABLES = [
  "transaction_outcomes",
  "Transaction",
  "Employee",
  "Merchant",
  "Department",
  "LedgerMeta",
] as const;

/**
 * One `TRUNCATE` over every ledger table.
 *
 * Postgres requires that a table with foreign-key references is truncated
 * together with everything that references it; naming every ledger table
 * satisfies that, so `CASCADE` — which would silently truncate *any* table that
 * happens to reference these — is never used.
 */
export const TRUNCATE_LEDGER_SQL = `TRUNCATE TABLE ${LEDGER_TABLES.map(
  (table) => `"${table}"`,
).join(", ")}`;

/** What `db-ledger` holds right now, seed metadata included. */
export interface LedgerTotals {
  /** Committed transactions. */
  transactions: number;
  /** Append-only outcome observations. */
  outcomes: number;
  /** Employee master rows. */
  employees: number;
  /** Merchant master rows. */
  merchants: number;
  /** Department master rows. */
  departments: number;
  /** Sum of `Transaction.amountCents`. */
  totalAmountCents: number;
  /** `LedgerMeta.seed`; `null` when the ledger was never seeded. */
  seed: number | null;
  /** `LedgerMeta.featureVersion`; `null` when the ledger was never seeded. */
  featureVersion: string | null;
  /** `LedgerMeta.fingerprint`; ledger-side, `null` until the seed writes it. */
  fingerprint: string | null;
  /** `LedgerMeta.rowCount`; the count the fingerprint was computed over. */
  rowCount: number | null;
  /** When the ledger was last seeded. */
  seededAt: Date | null;
  /** Last transaction occurrence time, as recorded by the seed. */
  lastTransactionAt: Date | null;
}

/** The read/truncate side of `db-ledger`; the writer stays in intake. */
export interface LedgerStore {
  totals(): Promise<LedgerTotals>;
  truncate(): Promise<void>;
  close(): Promise<void>;
}

/**
 * Create the ledger maintenance store.
 *
 * The Prisma client is created lazily so the service still boots (and `/health`
 * reports the store down) without `LEDGER_DATABASE_URL`, and so tests can point
 * it at a disposable database.
 */
export function createLedgerStore(databaseUrl: string | undefined): LedgerStore {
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
    async totals(): Promise<LedgerTotals> {
      const prisma = getClient();

      const [transactions, outcomes, employees, merchants, departments, amounts, meta] =
        await Promise.all([
          prisma.transaction.count(),
          prisma.transactionOutcome.count(),
          prisma.employee.count(),
          prisma.merchant.count(),
          prisma.department.count(),
          prisma.transaction.aggregate({ _sum: { amountCents: true } }),
          prisma.ledgerMeta.findUnique({ where: { id: LEDGER_META_ID } }),
        ]);

      return {
        transactions,
        outcomes,
        employees,
        merchants,
        departments,
        totalAmountCents: amounts._sum.amountCents ?? 0,
        seed: meta?.seed ?? null,
        featureVersion: meta?.featureVersion ?? null,
        fingerprint: meta?.fingerprint ?? null,
        rowCount: meta?.rowCount ?? null,
        seededAt: meta?.seededAt ?? null,
        lastTransactionAt: meta?.lastTransactionAt ?? null,
      };
    },

    async truncate(): Promise<void> {
      await getClient().$executeRawUnsafe(TRUNCATE_LEDGER_SQL);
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
