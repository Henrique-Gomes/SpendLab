-- AlterTable
ALTER TABLE "PolicyFeatureRow" ADD COLUMN     "riskEngineVersion" TEXT,
ADD COLUMN     "riskScoreAsOf" TIMESTAMP(3);
