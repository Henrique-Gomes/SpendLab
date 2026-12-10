-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateTable
CREATE TABLE "Department" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Department_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Employee" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "departmentId" TEXT NOT NULL,
    "seniority" TEXT NOT NULL,
    "country" TEXT NOT NULL,

    CONSTRAINT "Employee_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Merchant" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "category" TEXT NOT NULL,
    "country" TEXT NOT NULL,
    "approvedVendor" BOOLEAN NOT NULL DEFAULT false,

    CONSTRAINT "Merchant_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Policy" (
    "id" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "description" TEXT,
    "activeVersionId" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Policy_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PolicyVersion" (
    "id" TEXT NOT NULL,
    "policyId" TEXT NOT NULL,
    "version" INTEGER NOT NULL,
    "config" JSONB NOT NULL,
    "configHash" TEXT NOT NULL,
    "status" TEXT NOT NULL,
    "metrics" JSONB,
    "note" TEXT,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "PolicyVersion_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "Transaction" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "merchantId" TEXT NOT NULL,
    "approvalRequestId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL DEFAULT 'USD',
    "occurredAt" TIMESTAMP(3) NOT NULL,
    "description" TEXT NOT NULL,
    "isStory" BOOLEAN NOT NULL DEFAULT false,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "Transaction_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "TransactionDecision" (
    "id" TEXT NOT NULL,
    "transactionId" TEXT NOT NULL,
    "policyVersionId" TEXT NOT NULL,
    "action" TEXT NOT NULL,
    "reviewTier" TEXT,
    "reason" TEXT NOT NULL,
    "matchedRules" JSONB NOT NULL,
    "decidedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "TransactionDecision_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "ApprovalRequest" (
    "id" TEXT NOT NULL,
    "employeeId" TEXT NOT NULL,
    "merchantId" TEXT,
    "amountCents" INTEGER NOT NULL,
    "category" TEXT,
    "status" TEXT NOT NULL,
    "approverId" TEXT,
    "expiresAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ApprovalRequest_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "PolicyFeatureRow" (
    "transactionId" TEXT NOT NULL,
    "featureVersion" TEXT NOT NULL,
    "occurredAt" TIMESTAMP(3) NOT NULL,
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
    "amountCents" INTEGER NOT NULL,
    "currency" TEXT NOT NULL,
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
    "expectedAction" TEXT NOT NULL,
    "riskType" TEXT NOT NULL,
    "riskScore" INTEGER NOT NULL,
    "isStory" BOOLEAN NOT NULL DEFAULT false,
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
    "seededAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "FeatureMeta_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE INDEX "Employee_departmentId_idx" ON "Employee"("departmentId");

-- CreateIndex
CREATE INDEX "Merchant_category_idx" ON "Merchant"("category");

-- CreateIndex
CREATE UNIQUE INDEX "Policy_activeVersionId_key" ON "Policy"("activeVersionId");

-- CreateIndex
CREATE INDEX "PolicyVersion_policyId_status_idx" ON "PolicyVersion"("policyId", "status");

-- CreateIndex
CREATE UNIQUE INDEX "PolicyVersion_policyId_version_key" ON "PolicyVersion"("policyId", "version");

-- CreateIndex
CREATE INDEX "Transaction_occurredAt_idx" ON "Transaction"("occurredAt");

-- CreateIndex
CREATE INDEX "Transaction_employeeId_occurredAt_idx" ON "Transaction"("employeeId", "occurredAt");

-- CreateIndex
CREATE INDEX "Transaction_merchantId_idx" ON "Transaction"("merchantId");

-- CreateIndex
CREATE UNIQUE INDEX "TransactionDecision_transactionId_key" ON "TransactionDecision"("transactionId");

-- CreateIndex
CREATE INDEX "TransactionDecision_policyVersionId_idx" ON "TransactionDecision"("policyVersionId");

-- CreateIndex
CREATE INDEX "TransactionDecision_action_idx" ON "TransactionDecision"("action");

-- CreateIndex
CREATE INDEX "ApprovalRequest_employeeId_status_idx" ON "ApprovalRequest"("employeeId", "status");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_featureVersion_occurredAt_idx" ON "PolicyFeatureRow"("featureVersion", "occurredAt");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_occurredAt_idx" ON "PolicyFeatureRow"("occurredAt");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_departmentId_idx" ON "PolicyFeatureRow"("departmentId");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_merchantCategory_idx" ON "PolicyFeatureRow"("merchantCategory");

-- CreateIndex
CREATE INDEX "PolicyFeatureRow_amountCents_idx" ON "PolicyFeatureRow"("amountCents");

-- AddForeignKey
ALTER TABLE "Employee" ADD CONSTRAINT "Employee_departmentId_fkey" FOREIGN KEY ("departmentId") REFERENCES "Department"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Policy" ADD CONSTRAINT "Policy_activeVersionId_fkey" FOREIGN KEY ("activeVersionId") REFERENCES "PolicyVersion"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolicyVersion" ADD CONSTRAINT "PolicyVersion_policyId_fkey" FOREIGN KEY ("policyId") REFERENCES "Policy"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "Transaction" ADD CONSTRAINT "Transaction_approvalRequestId_fkey" FOREIGN KEY ("approvalRequestId") REFERENCES "ApprovalRequest"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TransactionDecision" ADD CONSTRAINT "TransactionDecision_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "TransactionDecision" ADD CONSTRAINT "TransactionDecision_policyVersionId_fkey" FOREIGN KEY ("policyVersionId") REFERENCES "PolicyVersion"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_employeeId_fkey" FOREIGN KEY ("employeeId") REFERENCES "Employee"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "ApprovalRequest" ADD CONSTRAINT "ApprovalRequest_merchantId_fkey" FOREIGN KEY ("merchantId") REFERENCES "Merchant"("id") ON DELETE SET NULL ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "PolicyFeatureRow" ADD CONSTRAINT "PolicyFeatureRow_transactionId_fkey" FOREIGN KEY ("transactionId") REFERENCES "Transaction"("id") ON DELETE CASCADE ON UPDATE CASCADE;

