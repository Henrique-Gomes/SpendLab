import { describe, expect, it } from "vitest";
import type { IngestBatch } from "./contract.js";
import { StoreUnavailableError } from "./errors.js";
import { createPrismaTransactionWriter } from "./prisma-writer.js";

const emptyBatch: IngestBatch = {
  transactions: [],
  departments: [],
  employees: [],
  merchants: [],
};

describe("createPrismaTransactionWriter", () => {
  it("reports the store as unavailable when LEDGER_DATABASE_URL is unset", async () => {
    const writer = createPrismaTransactionWriter(undefined);

    await expect(writer.write(emptyBatch)).rejects.toBeInstanceOf(StoreUnavailableError);
    await writer.close();
  });

  it("treats an empty URL as unset", async () => {
    const writer = createPrismaTransactionWriter("");

    await expect(writer.write(emptyBatch)).rejects.toBeInstanceOf(StoreUnavailableError);
    await writer.close();
  });
});
