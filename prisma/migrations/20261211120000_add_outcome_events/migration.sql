-- AlterTable
ALTER TABLE "FeatureMeta" ADD COLUMN     "labelAsOf" TIMESTAMP(3);

-- CreateTable
CREATE TABLE "OutcomeEvent" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "outcome" TEXT NOT NULL,
    "riskType" TEXT NOT NULL,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "amountCents" INTEGER,

    CONSTRAINT "OutcomeEvent_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "OutcomeEvent_transactionId_idx" ON "OutcomeEvent"("transactionId");

-- CreateIndex
CREATE INDEX "OutcomeEvent_observedAt_idx" ON "OutcomeEvent"("observedAt");

