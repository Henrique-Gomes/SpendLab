export const MATURITY_WINDOW_DAYS = 90;

export const DEFAULT_LABEL_AS_OF = new Date("2026-02-28T23:59:59.999Z");

const DAY_MS = 86_400_000;

export const OUTCOME_SOURCES = [
  "chargeback",
  "audit_finding",
  "manager_override",
  "assumed_clean",
  "pending",
] as const;

export type OutcomeSource = (typeof OUTCOME_SOURCES)[number];

export type EventSource = Exclude<OutcomeSource, "assumed_clean" | "pending">;

export type OutcomeKind = "bad" | "clean";

export type RiskOutcome = "bad" | "clean" | "unknown";

export type LabelRowInput = {
  transactionId: string;
  occurredAt: Date;
};

export type OutcomeEventLike = {
  transactionId: string;
  source: EventSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: Date;
};

export type RowLabel = {
  transactionId: string;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  labelMaturedAt: Date;
};

export type LabelSummary = {
  total: number;
  labeled: number;
  unknown: number;
  coverage: number;
};

export function labelMaturedAt(occurredAt: Date): Date {
  return new Date(occurredAt.getTime() + MATURITY_WINDOW_DAYS * DAY_MS);
}

export function maturityCutoff(labelAsOf: Date): Date {
  return new Date(labelAsOf.getTime() - MATURITY_WINDOW_DAYS * DAY_MS);
}

/**
 * Derive the as-of label view from outcome observations.
 *
 * The documented precedence, applied in this order:
 *
 * 1. **As-of.** An observation counts only when it was made at or before
 *    `labelAsOf`; a later observation belongs to a later label date and never
 *    rewrites this one.
 * 2. **Most severe.** A `bad` observation decides the row over any `clean` one.
 * 3. **Latest.** Among observations of the deciding severity, the newest one
 *    names the label, so its `outcomeSource`/`riskType` are the provenance the
 *    row reports.
 *
 * Maturity is separate from severity: a row is `unknown` while
 * `occurredAt + 90 days` is after `labelAsOf`, even if an early observation
 * exists (see {@link labelMaturedAt}/{@link maturityCutoff}). A matured row with
 * no deciding observation is `clean` by the documented assumption, with
 * `outcomeSource: "assumed_clean"`.
 */
export function deriveLabels(
  rows: readonly LabelRowInput[],
  events: readonly OutcomeEventLike[],
  labelAsOf: Date,
): RowLabel[] {
  const cutoff = labelAsOf.getTime();
  const observed = new Map<string, { bad?: OutcomeEventLike; clean?: OutcomeEventLike }>();

  for (const event of events) {
    if (event.observedAt.getTime() > cutoff) continue;
    const entry = observed.get(event.transactionId) ?? {};
    const current = event.outcome === "bad" ? entry.bad : entry.clean;
    // Latest of each severity: an equal timestamp keeps the last one seen, so
    // the input order only breaks an exact tie.
    const later = !current || event.observedAt.getTime() >= current.observedAt.getTime();
    if (later) {
      if (event.outcome === "bad") entry.bad = event;
      else entry.clean = event;
    }
    observed.set(event.transactionId, entry);
  }

  return rows.map((row) => {
    const maturedAt = labelMaturedAt(row.occurredAt);
    const outcome = observed.get(row.transactionId);

    if (outcome?.bad) {
      return {
        transactionId: row.transactionId,
        riskOutcome: "bad",
        riskType: outcome.bad.riskType,
        outcomeSource: outcome.bad.source,
        labelMaturedAt: maturedAt,
      };
    }

    if (maturedAt.getTime() > cutoff) {
      return {
        transactionId: row.transactionId,
        riskOutcome: "unknown",
        riskType: "none",
        outcomeSource: "pending",
        labelMaturedAt: maturedAt,
      };
    }

    if (outcome?.clean) {
      return {
        transactionId: row.transactionId,
        riskOutcome: "clean",
        riskType: outcome.clean.riskType,
        outcomeSource: outcome.clean.source,
        labelMaturedAt: maturedAt,
      };
    }

    return {
      transactionId: row.transactionId,
      riskOutcome: "clean",
      riskType: "none",
      outcomeSource: "assumed_clean",
      labelMaturedAt: maturedAt,
    };
  });
}

export function labelSummary(total: number, labeled: number): LabelSummary {
  const bounded = Math.min(Math.max(labeled, 0), Math.max(total, 0));
  return {
    total,
    labeled: bounded,
    unknown: Math.max(total - bounded, 0),
    coverage: total === 0 ? 0 : bounded / total,
  };
}

export function summarizeLabels(labels: readonly Pick<RowLabel, "riskOutcome">[]): LabelSummary {
  return labelSummary(
    labels.length,
    labels.filter((label) => label.riskOutcome !== "unknown").length,
  );
}
