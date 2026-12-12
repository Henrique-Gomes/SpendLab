-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "PolicyFeatureRow" (
    "transactionId" TEXT NOT NULL,
    "featureVersion" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "employeeId" TEXT NOT NULL,
    "employeeName" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "departmentName" TEXT NOT NULL,
    "seniority" TEXT NOT NULL,
    "employeeCountry" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "merchantName" TEXT NOT NULL,
    "merchantCategory" TEXT NOT NULL,
    "merchantCountry" TEXT NOT NULL,
    "approvedVendor" BOOLEAN NOT NULL,
    "hourOfDay" INTEGER NOT NULL,
    "dayOfWeek" INTEGER NOT NULL,
    "isWeekend" BOOLEAN NOT NULL,
    "employeeDailySpendCents" INTEGER NOT NULL,
    "employeeMonthlySpendCents" INTEGER NOT NULL,
    "departmentMonthlySpendCents" INTEGER NOT NULL,
    "employeeCategoryMonthlySpendCents" INTEGER NOT NULL,
    "employeeTxnCount24h" INTEGER NOT NULL,
    "employeeTxnCount7d" INTEGER NOT NULL,
    "employeeMerchantTxnCount30d" INTEGER NOT NULL,
    "duplicateCount48h" INTEGER NOT NULL,
    "amountZscore" DOUBLE PRECISION NOT NULL,
    "isNewMerchant" BOOLEAN NOT NULL,
    "countryMismatch" BOOLEAN NOT NULL,
    "isStory" BOOLEAN NOT NULL DEFAULT false,
    "riskOutcome" TEXT NOT NULL DEFAULT 'unknown',
    "riskType" TEXT NOT NULL DEFAULT 'none',
    "outcomeSource" TEXT NOT NULL DEFAULT 'pending',
    "labelMaturedAt" TIMESTAMP(3),
    "riskScore" INTEGER,
    "riskEngineVersion" TEXT,
    "riskScoreAsOf" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PolicyFeatureRow_pkey" PRIMARY KEY ("transactionId")
);

-- CreateTable
CREATE TABLE "FeatureMeta" (
    "id" TEXT NOT NULL,
    "featureVersion" TEXT NOT NULL,
    "fingerprint" TEXT NOT NULL,
    "seed" INTEGER NOT NULL,
    "rowCount" INTEGER NOT NULL,
    "lastTransactionAt" TIMESTAMP(3),
    "labelAsOf" TIMESTAMP(3),
    "riskEngineVersion" TEXT,
    "calibration" JSONB,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeatureMeta_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "IngestState" (
    "id" TEXT NOT NULL,
    "lastProcessedEventAt" TIMESTAMP(3),
    "processedEventCount" INTEGER NOT NULL DEFAULT 0,
    "lastEventId" TEXT,
    "updatedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "IngestState_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_featureVersion_occurredAt_idx" ON "PolicyFeatureRow"("featureVersion", "occurredAt");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_occurredAt_idx" ON "PolicyFeatureRow"("occurredAt");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_employeeId_occurredAt_idx" ON "PolicyFeatureRow"("employeeId", "occurredAt");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_merchantId_occurredAt_idx" ON "PolicyFeatureRow"("merchantId", "occurredAt");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_departmentId_idx" ON "PolicyFeatureRow"("departmentId");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_merchantCategory_idx" ON "PolicyFeatureRow"("merchantCategory");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_amountCents_idx" ON "PolicyFeatureRow"("amountCents");

