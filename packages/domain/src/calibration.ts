import type { Action } from "./evaluator";
import type { RiskOutcome } from "./labels";

export type ScoreBand = {
  band: string;
  rows: number;
  allowed: number;
  badApprovals: number;
  badApprovalRate: number;
};

export type CalibrationRow = {
  riskScore: number;
  riskOutcome: RiskOutcome;
  action: Action;
};

export type Calibration = {
  riskEngineVersion: string;
  bands: ScoreBand[];
};

export const SCORE_BANDS = [
  { band: "0-19", min: 0, max: 19 },
  { band: "20-39", min: 20, max: 39 },
  { band: "40-59", min: 40, max: 59 },
  { band: "60-79", min: 60, max: 79 },
  { band: "80-100", min: 80, max: 100 },
] as const;

function bandIndex(score: number): number {
  const bounded = Math.min(100, Math.max(0, Math.round(score)));
  const index = SCORE_BANDS.findIndex((item) => bounded >= item.min && bounded <= item.max);
  return index === -1 ? SCORE_BANDS.length - 1 : index;
}

export function calibrateScores(
  rows: readonly CalibrationRow[],
  riskEngineVersion: string,
): Calibration {
  const bands: ScoreBand[] = SCORE_BANDS.map((item) => ({
    band: item.band,
    rows: 0,
    allowed: 0,
    badApprovals: 0,
    badApprovalRate: 0,
  }));

  for (const row of rows) {
    if (row.riskOutcome === "unknown") continue;
    const band = bands[bandIndex(row.riskScore)];
    band.rows += 1;
    if (row.action !== "allow") continue;
    band.allowed += 1;
    if (row.riskOutcome === "bad") band.badApprovals += 1;
  }

  for (const band of bands) {
    band.badApprovalRate = band.allowed === 0 ? 0 : band.badApprovals / band.allowed;
  }

  return { riskEngineVersion, bands };
}
