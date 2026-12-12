import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import type { Calibration } from "@spendlab/domain/calibration";
import { DEFAULT_LABEL_AS_OF, labelSummary, maturityCutoff } from "@spendlab/domain/labels";

export type DatasetMetaSource = {
  featureVersion: string;
  fingerprint: string;
  rowCount: number;
  lastTransactionAt: Date | null;
  labelAsOf: Date | null;
  riskEngineVersion: string | null;
  calibration: Prisma.JsonValue | null;
};

export type DatasetMetadata = {
  featureVersion: string;
  fingerprint: string;
  rows: number;
  lastTransactionAt: Date | null;
  labelAsOf: string;
  labeledRows: number;
  unknownRows: number;
  coverage: number;
  riskEngineVersion: string | null;
  calibration: Calibration | null;
};

export async function loadDatasetMetadata(meta: DatasetMetaSource): Promise<DatasetMetadata> {
  const labelAsOf = meta.labelAsOf ?? DEFAULT_LABEL_AS_OF;
  const labeled = await prisma.policyFeatureRow.count({
    where: {
      featureVersion: meta.featureVersion,
      occurredAt: { lte: maturityCutoff(labelAsOf) },
    },
  });
  const labels = labelSummary(meta.rowCount, labeled);

  return {
    featureVersion: meta.featureVersion,
    fingerprint: meta.fingerprint,
    rows: meta.rowCount,
    lastTransactionAt: meta.lastTransactionAt,
    labelAsOf: labelAsOf.toISOString(),
    labeledRows: labels.labeled,
    unknownRows: labels.unknown,
    coverage: labels.coverage,
    riskEngineVersion: meta.riskEngineVersion,
    calibration: (meta.calibration as unknown as Calibration | null) ?? null,
  };
}
