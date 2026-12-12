import { describe, expect, it } from "vitest";
import { StoreUnavailableError } from "../transactions/errors.js";
import type { NewTransactionOutcome } from "./contract.js";
import { createPrismaOutcomeWriter } from "./prisma-writer.js";

const outcome: NewTransactionOutcome = {
  id: "out_0001",
  transactionId: "txn_000001",
  source: "chargeback",
  outcome: "bad",
  riskType: "velocity",
  observedAt: new Date("2025-04-14T10:32:00.000Z"),
  amountCents: 4_200,
};

describe("createPrismaOutcomeWriter", () => {
  it("reports the store as unavailable when LEDGER_DATABASE_URL is unset", async () => {
    const writer = createPrismaOutcomeWriter(undefined);

    await expect(writer.append(outcome)).rejects.toBeInstanceOf(StoreUnavailableError);
    await writer.close();
  });

  it("treats an empty URL as unset", async () => {
    const writer = createPrismaOutcomeWriter("");

    await expect(writer.append(outcome)).rejects.toBeInstanceOf(StoreUnavailableError);
    await writer.close();
  });
});
