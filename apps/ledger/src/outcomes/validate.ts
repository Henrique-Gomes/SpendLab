/**
 * Pure validation for `POST /transactions/:id/outcomes`.
 *
 * One observation is validated as a whole before anything reaches the
 * database: an unknown field, a missing source/outcome/risk type, a malformed
 * observed time, or an optional amount outside the ledger's integer range fails
 * the request with 400 and stores nothing. The transaction id is not validated
 * here; the writer decides whether it exists, so an unknown id is a 404, not a
 * payload error.
 */

import type { ValidationIssue } from "../transactions/contract.js";
import {
  ISO_TIMESTAMP_PATTERN,
  MAX_AMOUNT_CENTS,
  MAX_RISK_TYPE_LENGTH,
  OUTCOME_KINDS,
  OUTCOME_OBSERVATION_SOURCES,
  type OutcomeKind,
  type OutcomeObservationSource,
  type ParseOutcomeResult,
} from "./contract.js";

const BODY_KEYS = new Set(["source", "outcome", "riskType", "observedAt", "amountCents"]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isOutcomeKind(value: string): value is OutcomeKind {
  return (OUTCOME_KINDS as readonly string[]).includes(value);
}

function isObservationSource(value: string): value is OutcomeObservationSource {
  return (OUTCOME_OBSERVATION_SOURCES as readonly string[]).includes(value);
}

class OutcomeParser {
  private readonly issues: ValidationIssue[] = [];

  parse(body: unknown): ParseOutcomeResult {
    if (!isRecord(body)) {
      return this.invalid("request body must be a JSON object");
    }

    for (const key of Object.keys(body)) {
      if (!BODY_KEYS.has(key)) {
        this.issue(key, `unknown field "${key}"; outcome observations carry source, outcome, riskType, observedAt, and optional amountCents`);
      }
    }

    const source = this.readSource(body.source);
    const outcome = this.readOutcome(body.outcome);
    const riskType = this.readRiskType(body.riskType);
    const observedAt = this.readObservedAt(body.observedAt);
    const amountCents = this.readAmount(body.amountCents);

    if (this.issues.length > 0) {
      return {
        ok: false,
        code: "INVALID_OUTCOME",
        message: `${this.issues.length} validation issue(s); nothing was stored`,
        issues: this.issues,
      };
    }

    return {
      ok: true,
      observation: {
        source: source as OutcomeObservationSource,
        outcome: outcome as OutcomeKind,
        riskType: riskType as string,
        observedAt: observedAt as Date,
        amountCents,
      },
    };
  }

  private invalid(message: string): ParseOutcomeResult {
    return { ok: false, code: "INVALID_OUTCOME", message, issues: [{ message }] };
  }

  private issue(field: string, message: string): void {
    this.issues.push({ field, message });
  }

  private readSource(value: unknown): OutcomeObservationSource | undefined {
    if (typeof value !== "string") {
      this.issue("source", "source must be a string");
      return undefined;
    }
    const source = value.trim();
    if (!isObservationSource(source)) {
      this.issue(
        "source",
        `source must be one of ${OUTCOME_OBSERVATION_SOURCES.join(", ")}`,
      );
      return undefined;
    }
    return source;
  }

  private readOutcome(value: unknown): OutcomeKind | undefined {
    if (typeof value !== "string") {
      this.issue("outcome", "outcome must be a string");
      return undefined;
    }
    const outcome = value.trim();
    if (!isOutcomeKind(outcome)) {
      this.issue("outcome", `outcome must be one of ${OUTCOME_KINDS.join(", ")}`);
      return undefined;
    }
    return outcome;
  }

  private readRiskType(value: unknown): string | undefined {
    if (typeof value !== "string") {
      this.issue("riskType", "riskType must be a string");
      return undefined;
    }
    const riskType = value.trim();
    if (riskType.length === 0) {
      this.issue("riskType", "riskType must not be empty");
      return undefined;
    }
    if (riskType.length > MAX_RISK_TYPE_LENGTH) {
      this.issue("riskType", `riskType must be at most ${MAX_RISK_TYPE_LENGTH} characters`);
      return undefined;
    }
    return riskType;
  }

  private readObservedAt(value: unknown): Date | undefined {
    if (typeof value !== "string" || !ISO_TIMESTAMP_PATTERN.test(value)) {
      this.issue(
        "observedAt",
        'observedAt must be an ISO 8601 timestamp with a timezone, e.g. "2025-01-14T10:32:00.000Z"',
      );
      return undefined;
    }
    const parsed = new Date(value);
    if (Number.isNaN(parsed.getTime())) {
      this.issue("observedAt", "observedAt is not a valid date");
      return undefined;
    }
    return parsed;
  }

  private readAmount(value: unknown): number | null {
    if (value === undefined || value === null) {
      return null;
    }
    if (typeof value !== "number" || !Number.isInteger(value)) {
      this.issue("amountCents", "amountCents must be an integer");
      return null;
    }
    if (value < 1 || value > MAX_AMOUNT_CENTS) {
      this.issue("amountCents", `amountCents must be between 1 and ${MAX_AMOUNT_CENTS}`);
      return null;
    }
    return value;
  }
}

/** Validate one outcome observation body. Pure: no I/O. */
export function parseOutcomeRequest(body: unknown): ParseOutcomeResult {
  return new OutcomeParser().parse(body);
}
