-- CreateTable
CREATE TABLE "transaction_outcomes" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "riskType" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "amountCents" INTEGER,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "transaction_outcomes_pkey" PRIMARY KEY ("id")
);

-- AlterTable
-- Outcome labels are observations now, not transaction columns. The
-- report-only risk-engine fields (riskScore, riskEngineVersion, riskScoreAsOf)
-- stay on the transaction.
ALTER TABLE "Transaction"
    DROP COLUMN IF EXISTS "riskOutcome",
    DROP COLUMN IF EXISTS "riskType",
    DROP COLUMN IF EXISTS "outcomeSource",
    DROP COLUMN IF EXISTS "labelMaturedAt";

-- CreateIndex
CREATE INDEX "transaction_outcomes_transactionId_observedAt_idx" ON "transaction_outcomes"("transactionId", "observedAt");

-- CreateIndex
CREATE INDEX "transaction_outcomes_observedAt_idx" ON "transaction_outcomes"("observedAt");

-- AddForeignKey
ALTER TABLE "transaction_outcomes" ADD CONSTRAINT "transaction_outcomes_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
