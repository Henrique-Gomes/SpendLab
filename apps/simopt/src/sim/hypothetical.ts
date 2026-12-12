/**
 * Hypothetical single-transaction evaluation (`simulate-single-transaction`).
 *
 * The simulator used to evaluate only stored feature rows. This module adds the
 * ad-hoc path: an operator supplies a **complete** `PolicyContext`, the service
 * loads the policy version's configuration from `db-control`, and the pure
 * `evaluatePolicy` returns the decision and every check. Nothing else happens:
 *
 * - no transaction, feature row, label, or result is written, and no analytics
 *   store is read — the only I/O is the one policy-version read;
 * - outcome labels (`riskOutcome`, `riskType`, `outcomeSource`,
 *   `labelMaturedAt`) and the risk-engine fields (`riskScore`,
 *   `riskEngineVersion`, `riskScoreAsOf`) are **not** part of the schema, so a
 *   payload that carries them is rejected rather than silently ignored; the
 *   evaluator stays label-blind by construction;
 * - `occurredAt` is an ISO date-time string on the wire and a `Date` in memory;
 *   `hourOfDay`, `dayOfWeek`, and `isWeekend` are part of the context and are
 *   derived from it by the caller (`@spendlab/domain/features#timeFeatures`, the
 *   same derivation the ingestion pipeline uses).
 *
 * The schema is deliberately strict: `z.strictObject` rejects unknown keys at
 * both levels, so the accepted payload is exactly `{ policyVersionId, context }`
 * with exactly the evaluator inputs.
 */

import { z } from "zod";
import { evaluatePolicy, type Decision, type PolicyContext } from "@spendlab/domain/evaluator";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import type { PolicyVersionSource } from "./simulate.js";

/** Longest accepted identifier or free-text attribute. */
const ATTRIBUTE_MAX_LENGTH = 200;

/** Money is integer cents; the ceiling only bounds a malformed payload. */
const MAX_CENTS = 1_000_000_000;

/** Counts are non-negative integers; the ceiling only bounds a malformed payload. */
const MAX_COUNT = 1_000_000;

const attribute = z.string().min(1).max(ATTRIBUTE_MAX_LENGTH);
const cents = z.number().int().min(0).max(MAX_CENTS);
const count = z.number().int().min(0).max(MAX_COUNT);

/**
 * The evaluator's inputs, validated field for field against `PolicyContext`.
 *
 * `z.strictObject` is the label guard: a context carrying `riskOutcome`,
 * `riskScore`, or any other field the evaluator does not take is a 400 rather
 * than something the service might pass through.
 */
export const policyContextSchema = z.strictObject({
  /** Transaction identity (the hypothetical id; no row needs to exist). */
  transactionId: attribute,
  /** Occurrence time as an ISO date-time; a `Date` for the evaluator. */
  occurredAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),

  /** Employee and department attributes. */
  employeeId: attribute,
  employeeName: attribute,
  departmentId: attribute,
  departmentName: attribute,
  seniority: attribute,
  employeeCountry: attribute,

  /** Merchant attributes. */
  merchantId: attribute,
  merchantName: attribute,
  merchantCategory: attribute,
  merchantCountry: attribute,
  approvedVendor: z.boolean(),

  /** Amount and currency. */
  amountCents: cents,
  currency: z.string().min(1).max(12),

  /** Time features, derived from `occurredAt` in UTC by the caller. */
  hourOfDay: z.number().int().min(0).max(23),
  dayOfWeek: z.number().int().min(0).max(6),
  isWeekend: z.boolean(),

  /** Spend aggregates (each includes the hypothetical amount where defined). */
  employeeDailySpendCents: cents,
  employeeMonthlySpendCents: cents,
  departmentMonthlySpendCents: cents,
  employeeCategoryMonthlySpendCents: cents,

  /** Velocity and duplicate counts. */
  employeeTxnCount24h: count,
  employeeTxnCount7d: count,
  employeeMerchantTxnCount30d: count,
  duplicateCount48h: count,

  /** Behavior features and flags. */
  amountZscore: z.number(),
  isNewMerchant: z.boolean(),
  countryMismatch: z.boolean(),
  isStory: z.boolean(),
});

/** `POST /api/evaluate` body: one policy version and one complete context. */
export const hypotheticalEvaluationSchema = z.strictObject({
  policyVersionId: z.string().min(1).max(ATTRIBUTE_MAX_LENGTH),
  context: policyContextSchema,
});

/** The validated request, with `occurredAt` already a `Date`. */
export type HypotheticalEvaluationRequest = z.output<typeof hypotheticalEvaluationSchema>;

/** `POST /api/evaluate` success body. */
export interface HypotheticalEvaluationResponse {
  /** The full decision: action, reason, matches, suppressions, and every check. */
  decision: Decision;
  /** The policy version the decision was made under. */
  policyVersion: { id: string; version: number; status: string };
}

/** What the evaluation needs: the control-store version lookup and nothing else. */
export interface HypotheticalEvaluationDeps {
  policies: PolicyVersionSource;
}

/**
 * Evaluate one ad-hoc context under one policy version.
 *
 * Pure with respect to the analytics store: no feature row is read or written.
 * An unknown version is the sentinel `POLICY_VERSION_NOT_FOUND`, which the route
 * maps to 404.
 */
export async function evaluateHypothetical(
  input: { policyVersionId: string; context: PolicyContext },
  deps: HypotheticalEvaluationDeps,
): Promise<HypotheticalEvaluationResponse> {
  const version = await deps.policies.getVersion(input.policyVersionId);
  if (version === null) throw new Error("POLICY_VERSION_NOT_FOUND");

  return {
    decision: evaluatePolicy(input.context, parsePolicyConfig(version.config)),
    policyVersion: { id: version.id, version: version.version, status: version.status },
  };
}
