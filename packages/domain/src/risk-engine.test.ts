import { describe, expect, it } from "vitest";
import { RISK_ENGINE_VERSION, latentRiskScore, riskEngineScore } from "./risk-engine";

describe("risk engine score", () => {
  it("names the generator version", () => {
    expect(RISK_ENGINE_VERSION).toBe("risk-engine-sim@1");
  });

  it("returns the same score for the same transaction and label score", () => {
    const first = riskEngineScore("txn_000007", 35);
    expect(riskEngineScore("txn_000007", 35)).toBe(first);
    expect(riskEngineScore("txn_000007", 35)).toBe(first);
    expect(latentRiskScore("txn_000007")).toBe(latentRiskScore("txn_000007"));
  });

  it("does not depend on call history", () => {
    const direct = riskEngineScore("txn_000010", 40);
    for (let index = 0; index < 100; index++) riskEngineScore(`txn_unrelated_${index}`, index % 101);
    expect(riskEngineScore("txn_000010", 40)).toBe(direct);
  });

  it("stays an integer between 0 and 100 for every label score", () => {
    for (const id of ["txn_000001", "txn_000002", "txn_story_near", "txn_story_gambling", "txn_missing"]) {
      for (let labelScore = 0; labelScore <= 100; labelScore++) {
        const score = riskEngineScore(id, labelScore);
        expect(Number.isInteger(score)).toBe(true);
        expect(score).toBeGreaterThanOrEqual(0);
        expect(score).toBeLessThanOrEqual(100);
      }
    }
  });

  it("tracks the label score while staying imperfect", () => {
    for (const id of ["txn_000001", "txn_000002", "txn_story_near"]) {
      expect(riskEngineScore(id, 80)).toBeGreaterThan(riskEngineScore(id, 20));
    }
    expect(riskEngineScore("txn_000001", 0)).not.toBe(0);
    expect(riskEngineScore("txn_000001", 100)).not.toBe(100);
    expect(riskEngineScore("txn_story_gambling", 20)).not.toBe(20);
  });

  it("derives a latent component from the transaction id", () => {
    const scores = new Set(
      ["txn_000001", "txn_000002", "txn_000003", "txn_000004"].map((id) => latentRiskScore(id)),
    );
    expect(scores.size).toBeGreaterThan(1);
  });

  it("matches fixed known values", () => {
    expect(latentRiskScore("txn_000001")).toBeCloseTo(90.206333, 6);
    expect(riskEngineScore("txn_000001", 0)).toBe(27);
    expect(riskEngineScore("txn_000001", 20)).toBe(41);
    expect(riskEngineScore("txn_000001", 100)).toBe(97);
    expect(riskEngineScore("txn_story_near", 20)).toBe(40);
    expect(riskEngineScore("txn_story_gambling", 20)).toBe(24);
  });
});
