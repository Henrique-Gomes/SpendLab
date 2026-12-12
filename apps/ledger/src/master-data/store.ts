/**
 * Read-only master data for the data-screen transaction builder
 * (`manual-transaction`).
 *
 * The builder has to reference a *seeded* employee and merchant, and the ledger
 * is the master-data source of truth: its intake rejects a payload whose
 * employee, department, or merchant disagrees with the row already committed
 * (`MASTER_DATA_CONFLICT`). Reading the same rows the intake validates against is
 * what makes a manual transaction buildable without hard-coding the seed in the
 * web app.
 *
 * This module is a projection only. It runs three `findMany` reads with explicit
 * `select`s — the columns a transaction payload needs, and nothing else (no
 * `createdAt`, no credential, no transaction row) — and exposes no write path: a
 * read cannot create, update, or delete a department, employee, or merchant.
 *
 * `departmentName` is flattened onto each employee because that is exactly how
 * the intake payload describes the department (`employee.departmentId` +
 * `employee.departmentName`); the standalone department list is returned for the
 * form's grouping and for a caller that wants the master list itself.
 *
 * Rows are ordered by name, then id, so the form's selects are stable and usable
 * without the client sorting them.
 */

import { PrismaClient } from "#prisma";
import { StoreUnavailableError } from "../transactions/errors.js";

/** A department as the transaction builder reads it. */
export interface MasterDataDepartment {
  id: string;
  name: string;
}

/** An employee with its department, ready to become the payload's `employee`. */
export interface MasterDataEmployee {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
}

/** A merchant, ready to become the payload's `merchant`. */
export interface MasterDataMerchant {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor: boolean;
}

/** The `GET /master-data` body: the seeded master data the builder needs. */
export interface MasterData {
  departments: MasterDataDepartment[];
  employees: MasterDataEmployee[];
  merchants: MasterDataMerchant[];
}

/** The read side of `db-ledger`; there is deliberately no write method. */
export interface MasterDataStore {
  read(): Promise<MasterData>;
  close(): Promise<void>;
}

/**
 * Create the master-data reader.
 *
 * The Prisma client is created lazily so the service still boots without
 * `LEDGER_DATABASE_URL` (health reports the store down, intake answers 503) and
 * tests can point the store at a disposable database.
 */
export function createPrismaMasterDataStore(
  databaseUrl: string | undefined,
): MasterDataStore {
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
    async read(): Promise<MasterData> {
      const prisma = getClient();

      const [departments, employees, merchants] = await Promise.all([
        prisma.department.findMany({
          select: { id: true, name: true },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        }),
        prisma.employee.findMany({
          select: {
            id: true,
            name: true,
            seniority: true,
            country: true,
            department: { select: { id: true, name: true } },
          },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        }),
        prisma.merchant.findMany({
          select: {
            id: true,
            name: true,
            category: true,
            country: true,
            approvedVendor: true,
          },
          orderBy: [{ name: "asc" }, { id: "asc" }],
        }),
      ]);

      return {
        departments,
        employees: employees.map((employee) => ({
          id: employee.id,
          name: employee.name,
          departmentId: employee.department.id,
          departmentName: employee.department.name,
          seniority: employee.seniority,
          country: employee.country,
        })),
        merchants,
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
