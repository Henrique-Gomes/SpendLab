/**
 * Prisma-backed atomic writer for transaction intake.
 *
 * One interactive transaction covers the whole batch: duplicate-id lookup,
 * master-data validation, master-data inserts, and the transaction inserts. A
 * validation conflict or any database error rolls the transaction back, so the
 * ledger never contains a partially written batch.
 *
 * Duplicate policy: a transaction id that is already committed is a row-level
 * reject (reported in `rejected`, never published); the first write wins. An id
 * repeated inside one batch is rejected earlier by the pure validator as a
 * malformed batch.
 */

import { Prisma, PrismaClient } from "#prisma";
import type {
  IngestBatch,
  IngestDepartment,
  IngestEmployee,
  IngestMerchant,
  IngestTransaction,
  ValidationIssue,
} from "./contract.js";
import { MasterDataConflictError, StoreUnavailableError } from "./errors.js";
import type { TransactionWriter, TransactionWriteResult } from "./service.js";

/** Interactive transaction budget; the seed posts large batches through this path. */
const TRANSACTION_TIMEOUT_MS = 60_000;
const TRANSACTION_MAX_WAIT_MS = 10_000;

/** Keep parameter lists under the Postgres limit for seed-sized batches. */
const LOOKUP_CHUNK_SIZE = 5_000;
const INSERT_CHUNK_SIZE = 5_000;

function chunks<T>(items: readonly T[], size: number): T[][] {
  const result: T[][] = [];
  for (let index = 0; index < items.length; index += size) {
    result.push(items.slice(index, index + size));
  }
  return result;
}

function transactionRow(transaction: IngestTransaction): Prisma.TransactionCreateManyInput {
  return {
    id: transaction.id,
    employeeId: transaction.employee.id,
    merchantId: transaction.merchant.id,
    amountCents: transaction.amountCents,
    currency: transaction.currency,
    occurredAt: transaction.occurredAt,
    description: transaction.description,
    isStory: transaction.isStory,
    riskOutcome: transaction.riskOutcome,
    riskType: transaction.riskType,
    outcomeSource: transaction.outcomeSource,
    labelMaturedAt: transaction.labelMaturedAt,
    riskScore: transaction.riskScore,
    riskEngineVersion: transaction.riskEngineVersion,
    riskScoreAsOf: transaction.riskScoreAsOf,
  };
}

function departmentRow(department: IngestDepartment): Prisma.DepartmentCreateManyInput {
  return { id: department.id, name: department.name };
}

function employeeRow(employee: IngestEmployee): Prisma.EmployeeCreateManyInput {
  return {
    id: employee.id,
    name: employee.name,
    departmentId: employee.departmentId,
    seniority: employee.seniority,
    country: employee.country,
  };
}

function merchantRow(merchant: IngestMerchant): Prisma.MerchantCreateManyInput {
  return {
    id: merchant.id,
    name: merchant.name,
    category: merchant.category,
    country: merchant.country,
    approvedVendor: merchant.approvedVendor,
  };
}

function conflict(field: string, message: string): ValidationIssue {
  return { field, message };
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

/**
 * Create the ledger writer. The Prisma client is created on first write so the
 * service still boots (and `/health` reports the store down) without
 * `LEDGER_DATABASE_URL`, and tests can pass a throwaway database URL.
 */
export function createPrismaTransactionWriter(databaseUrl: string | undefined): TransactionWriter {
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
    async write(batch: IngestBatch): Promise<TransactionWriteResult> {
      const prisma = getClient();

      try {
        return await prisma.$transaction(
          async (tx) => {
            const existingIds = new Set<string>();
            for (const ids of chunks(
              batch.transactions.map((transaction) => transaction.id),
              LOOKUP_CHUNK_SIZE,
            )) {
              const rows = await tx.transaction.findMany({
                where: { id: { in: ids } },
                select: { id: true },
              });
              for (const row of rows) {
                existingIds.add(row.id);
              }
            }

            const accepted = batch.transactions.filter(
              (transaction) => !existingIds.has(transaction.id),
            );
            const rejected = batch.transactions.length - accepted.length;

            if (accepted.length === 0) {
              return { accepted, rejected };
            }

            // Master data is persisted only for accepted rows; rejected
            // duplicates already have theirs from the first write.
            const departments = new Map<string, IngestDepartment>();
            const employees = new Map<string, IngestEmployee>();
            const merchants = new Map<string, IngestMerchant>();
            for (const transaction of accepted) {
              departments.set(transaction.employee.departmentId, {
                id: transaction.employee.departmentId,
                name: transaction.employee.departmentName,
              });
              employees.set(transaction.employee.id, transaction.employee);
              merchants.set(transaction.merchant.id, transaction.merchant);
            }

            const issues: ValidationIssue[] = [];

            const existingDepartments = await tx.department.findMany({
              where: { id: { in: [...departments.keys()] } },
              select: { id: true, name: true },
            });
            const existingDepartmentById = new Map(
              existingDepartments.map((department) => [department.id, department]),
            );
            for (const department of departments.values()) {
              const existing = existingDepartmentById.get(department.id);
              if (existing !== undefined && existing.name !== department.name) {
                issues.push(
                  conflict(
                    "employee.departmentName",
                    `department "${department.id}" is "${existing.name}" in the ledger; received "${department.name}"`,
                  ),
                );
              }
            }

            const existingEmployees = await tx.employee.findMany({
              where: { id: { in: [...employees.keys()] } },
              select: {
                id: true,
                name: true,
                departmentId: true,
                seniority: true,
                country: true,
              },
            });
            const existingEmployeeById = new Map(
              existingEmployees.map((employee) => [employee.id, employee]),
            );
            for (const employee of employees.values()) {
              const existing = existingEmployeeById.get(employee.id);
              if (
                existing !== undefined &&
                (existing.name !== employee.name ||
                  existing.departmentId !== employee.departmentId ||
                  existing.seniority !== employee.seniority ||
                  existing.country !== employee.country)
              ) {
                issues.push(
                  conflict(
                    "employee",
                    `employee "${employee.id}" already exists with different attributes; the ledger is the master-data source of truth`,
                  ),
                );
              }
            }

            const existingMerchants = await tx.merchant.findMany({
              where: { id: { in: [...merchants.keys()] } },
              select: {
                id: true,
                name: true,
                category: true,
                country: true,
                approvedVendor: true,
              },
            });
            const existingMerchantById = new Map(
              existingMerchants.map((merchant) => [merchant.id, merchant]),
            );
            for (const merchant of merchants.values()) {
              const existing = existingMerchantById.get(merchant.id);
              if (
                existing !== undefined &&
                (existing.name !== merchant.name ||
                  existing.category !== merchant.category ||
                  existing.country !== merchant.country ||
                  existing.approvedVendor !== merchant.approvedVendor)
              ) {
                issues.push(
                  conflict(
                    "merchant",
                    `merchant "${merchant.id}" already exists with different attributes; the ledger is the master-data source of truth`,
                  ),
                );
              }
            }

            if (issues.length > 0) {
              throw new MasterDataConflictError(issues);
            }

            const newDepartments = [...departments.values()].filter(
              (department) => !existingDepartmentById.has(department.id),
            );
            if (newDepartments.length > 0) {
              await tx.department.createMany({ data: newDepartments.map(departmentRow) });
            }

            const newEmployees = [...employees.values()].filter(
              (employee) => !existingEmployeeById.has(employee.id),
            );
            if (newEmployees.length > 0) {
              await tx.employee.createMany({ data: newEmployees.map(employeeRow) });
            }

            const newMerchants = [...merchants.values()].filter(
              (merchant) => !existingMerchantById.has(merchant.id),
            );
            if (newMerchants.length > 0) {
              await tx.merchant.createMany({ data: newMerchants.map(merchantRow) });
            }

            for (const rows of chunks(accepted, INSERT_CHUNK_SIZE)) {
              await tx.transaction.createMany({ data: rows.map(transactionRow) });
            }

            return { accepted, rejected };
          },
          { timeout: TRANSACTION_TIMEOUT_MS, maxWait: TRANSACTION_MAX_WAIT_MS },
        );
      } catch (error) {
        if (
          error instanceof StoreUnavailableError ||
          error instanceof MasterDataConflictError
        ) {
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
