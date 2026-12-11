import { describe, expect, it } from "vitest";
import { SCORE_BANDS, calibrateScores, type CalibrationRow } from "./calibration";

function row(overrides: Partial<CalibrationRow> = {}): CalibrationRow {
  return { riskScore: 0, riskOutcome: "clean", action: "allow", ...overrides };
}

describe("score calibration", () => {
  it("defines five score bands", () => {
    expect(SCORE_BANDS.map((band) => band.band)).toEqual(["0-19", "20-39", "40-59", "60-79", "80-100"]);
  });

  it("buckets boundary scores into the right bands", () => {
    const calibration = calibrateScores(
      [row({ riskScore: 0 }), row({ riskScore: 19 }), row({ riskScore: 20 }), row({ riskScore: 100 })],
      "risk-engine-sim@1",
    );
    expect(calibration.bands.map((band) => band.rows)).toEqual([2, 1, 0, 0, 1]);
    expect(calibration.riskEngineVersion).toBe("risk-engine-sim@1");
  });

  it("excludes unknown labels", () => {
    const calibration = calibrateScores([row({ riskScore: 10, riskOutcome: "unknown" })], "engine");
    expect(calibration.bands[0]).toEqual({
      band: "0-19",
      rows: 0,
      allowed: 0,
      badApprovals: 0,
      badApprovalRate: 0,
    });
  });

  it("divides bad approvals by allowed decisions", () => {
    const calibration = calibrateScores(
      [
        row({ riskScore: 5, riskOutcome: "bad", action: "allow" }),
        row({ riskScore: 6, riskOutcome: "clean", action: "allow" }),
        row({ riskScore: 7, riskOutcome: "bad", action: "review" }),
        row({ riskScore: 8, riskOutcome: "bad", action: "deny" }),
      ],
      "engine",
    );
    expect(calibration.bands[0]).toEqual({
      band: "0-19",
      rows: 4,
      allowed: 2,
      badApprovals: 1,
      badApprovalRate: 0.5,
    });
  });

  it("reports a band with no rows and no allows", () => {
    const calibration = calibrateScores([row({ riskScore: 10 })], "engine");
    expect(calibration.bands[4]).toEqual({
      band: "80-100",
      rows: 0,
      allowed: 0,
      badApprovals: 0,
      badApprovalRate: 0,
    });
    expect(calibration.bands[1]).toEqual({
      band: "20-39",
      rows: 0,
      allowed: 0,
      badApprovals: 0,
      badApprovalRate: 0,
    });
  });

  it("keeps bands empty when no rows are calibrated", () => {
    const calibration = calibrateScores([], "engine");
    expect(calibration.bands).toHaveLength(5);
    expect(calibration.bands.every((band) => band.rows === 0 && band.badApprovalRate === 0)).toBe(true);
  });
});
