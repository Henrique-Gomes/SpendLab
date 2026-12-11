import { evaluateAction, type PolicyContext } from "./evaluator";
import { labelMaturedAt, type EventSource, type OutcomeKind } from "./labels";
import type { PolicyConfig } from "./policy";

const DAY_MS = 86_400_000;

export type GeneratedOutcomeEvent = {
  id: string;
  transactionId: string;
  source: EventSource;
  outcome: OutcomeKind;
  riskType: string;
  observedAt: Date;
  amountCents: number;
};

export type OutcomeSourceRow = PolicyContext & {
  expectedAction: string;
  riskType: string;
};

export function generateOutcomeEvents(
  rows: readonly OutcomeSourceRow[],
  config: PolicyConfig,
): GeneratedOutcomeEvent[] {
  const events: GeneratedOutcomeEvent[] = [];

  for (const row of rows) {
    if (row.expectedAction === "review" || row.expectedAction === "deny") {
      events.push({
        id: `oe_${row.transactionId}`,
        transactionId: row.transactionId,
        source: row.expectedAction === "review" ? "chargeback" : "audit_finding",
        outcome: "bad",
        riskType: row.riskType,
        observedAt: labelMaturedAt(row.occurredAt),
        amountCents: row.amountCents,
      });
      continue;
    }

    if (row.expectedAction !== "allow") continue;
    if (evaluateAction(row, config) === "allow") continue;

    events.push({
      id: `oe_${row.transactionId}`,
      transactionId: row.transactionId,
      source: "manager_override",
      outcome: "clean",
      riskType: row.riskType,
      observedAt: new Date(row.occurredAt.getTime() + DAY_MS),
      amountCents: row.amountCents,
    });
  }

  return events;
}
