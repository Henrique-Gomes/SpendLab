import { sha256 } from "./hash";

export const RISK_ENGINE_VERSION = "risk-engine-sim@1";

const LABEL_WEIGHT = 0.7;
const LATENT_WEIGHT = 0.3;
const HASH_SCALE = 0xff_ff_ff_ff;

export function latentRiskScore(transactionId: string): number {
  const digest = sha256(`${transactionId}|${RISK_ENGINE_VERSION}`).slice(0, 8);
  return (Number.parseInt(digest, 16) / HASH_SCALE) * 100;
}

export function riskEngineScore(transactionId: string, labelScore: number): number {
  const blended = LABEL_WEIGHT * labelScore + LATENT_WEIGHT * latentRiskScore(transactionId);
  return Math.min(100, Math.max(0, Math.round(blended)));
}
