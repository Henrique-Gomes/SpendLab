import { describe, expect, it } from "vitest";
import {
  DEFAULT_LABEL_AS_OF,
  deriveLabels,
  labelMaturedAt,
  labelSummary,
  maturityCutoff,
  summarizeLabels,
  type LabelRowInput,
  type OutcomeEventLike,
} from "./labels";

const DAY = 86_400_000;
const occurredAt = new Date("2025-01-01T12:00:00.000Z");
const maturedAt = labelMaturedAt(occurredAt);
const row: LabelRowInput = { transactionId: "txn_1", occurredAt };

function event(overrides: Partial<OutcomeEventLike> = {}): OutcomeEventLike {
  return {
    transactionId: "txn_1",
    source: "chargeback",
    outcome: "bad",
    riskType: "high_amount",
    observedAt: maturedAt,
    ...overrides,
  };
}

describe("deriveLabels", () => {
  it("labels a row that matures exactly ninety days after it occurred", () => {
    expect(maturedAt.toISOString()).toBe("2025-04-01T12:00:00.000Z");

    const [label] = deriveLabels([row], [], maturedAt);
    expect(label.riskOutcome).toBe("clean");
    expect(label.riskType).toBe("none");
    expect(label.outcomeSource).toBe("assumed_clean");
    expect(label.labelMaturedAt.toISOString()).toBe(maturedAt.toISOString());
  });

  it("keeps a row unknown one millisecond inside the window", () => {
    const [label] = deriveLabels([row], [], new Date(maturedAt.getTime() - 1));
    expect(label.riskOutcome).toBe("unknown");
    expect(label.outcomeSource).toBe("pending");
  });

  it("keeps an override row inside its window unknown", () => {
    const override = event({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: new Date(occurredAt.getTime() + DAY),
    });
    const [label] = deriveLabels([row], [override], new Date(maturedAt.getTime() - DAY));
    expect(label.riskOutcome).toBe("unknown");
    expect(label.outcomeSource).toBe("pending");
  });

  it("labels an early bad outcome before the window closes", () => {
    const early = event({ observedAt: new Date(occurredAt.getTime() + DAY) });
    const [label] = deriveLabels([row], [early], new Date(occurredAt.getTime() + 2 * DAY));
    expect(label.riskOutcome).toBe("bad");
    expect(label.outcomeSource).toBe("chargeback");
  });

  it("labels a bad outcome observed at the label date", () => {
    const [label] = deriveLabels([row], [event()], maturedAt);
    expect(label.riskOutcome).toBe("bad");
    expect(label.riskType).toBe("high_amount");
    expect(label.outcomeSource).toBe("chargeback");

    const [audit] = deriveLabels([row], [event({ source: "audit_finding", riskType: "blocked_category" })], maturedAt);
    expect(audit.riskOutcome).toBe("bad");
    expect(audit.riskType).toBe("blocked_category");
    expect(audit.outcomeSource).toBe("audit_finding");
  });

  it("ignores a bad outcome observed after the label date", () => {
    const late = event({ observedAt: new Date(maturedAt.getTime() + DAY) });
    const [label] = deriveLabels([row], [late], new Date(maturedAt.getTime() + 1));
    expect(label.riskOutcome).toBe("clean");
    expect(label.outcomeSource).toBe("assumed_clean");
  });

  it("prefers a bad outcome over a clean one", () => {
    const override = event({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: new Date(occurredAt.getTime() + DAY),
    });
    const [label] = deriveLabels([row], [override, event()], maturedAt);
    expect(label.riskOutcome).toBe("bad");
    expect(label.outcomeSource).toBe("chargeback");
  });

  it("reports manager override provenance for a matured clean row", () => {
    const override = event({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: new Date(occurredAt.getTime() + DAY),
    });
    const [label] = deriveLabels([row], [override], maturedAt);
    expect(label.riskOutcome).toBe("clean");
    expect(label.outcomeSource).toBe("manager_override");
  });

  it("ignores outcome events for transactions without a feature row", () => {
    const [label] = deriveLabels([row], [event({ transactionId: "txn_missing" })], maturedAt);
    expect(label.riskOutcome).toBe("clean");
    expect(label.outcomeSource).toBe("assumed_clean");
  });

  it("names the latest observation of the deciding severity", () => {
    const earlier = event({
      source: "chargeback",
      riskType: "velocity",
      observedAt: new Date(occurredAt.getTime() + DAY),
    });
    const later = event({
      source: "audit_finding",
      riskType: "high_amount",
      observedAt: new Date(occurredAt.getTime() + 2 * DAY),
    });

    // Latest wins within the same severity, whichever order the rows arrive in.
    for (const events of [[earlier, later], [later, earlier]]) {
      const [label] = deriveLabels([row], events, maturedAt);
      expect(label.riskOutcome).toBe("bad");
      expect(label.outcomeSource).toBe("audit_finding");
      expect(label.riskType).toBe("high_amount");
    }
  });

  it("keeps severity above recency: a later clean observation cannot clear a bad one", () => {
    const bad = event({ source: "chargeback", observedAt: maturedAt });
    const laterClean = event({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: new Date(maturedAt.getTime() + DAY),
    });

    const [label] = deriveLabels([row], [bad, laterClean], new Date(maturedAt.getTime() + 2 * DAY));
    expect(label.riskOutcome).toBe("bad");
    expect(label.outcomeSource).toBe("chargeback");
  });

  it("names the latest clean observation when no bad one exists", () => {
    const earlier = event({
      source: "manager_override",
      outcome: "clean",
      riskType: "none",
      observedAt: new Date(occurredAt.getTime() + DAY),
    });
    const later = event({
      source: "manager_override",
      outcome: "clean",
      riskType: "manager_cleared",
      observedAt: new Date(occurredAt.getTime() + 2 * DAY),
    });

    const [label] = deriveLabels([row], [earlier, later], maturedAt);
    expect(label.riskOutcome).toBe("clean");
    expect(label.outcomeSource).toBe("manager_override");
    expect(label.riskType).toBe("manager_cleared");
  });
});

describe("label summary", () => {
  it("counts labeled and unknown rows with coverage", () => {
    const immature = new Date(maturedAt.getTime() - 30 * DAY);
    const labels = deriveLabels(
      [row, { transactionId: "txn_2", occurredAt }, { transactionId: "txn_3", occurredAt: immature }],
      [event()],
      maturedAt,
    );

    const summary = summarizeLabels(labels);
    expect(summary.total).toBe(3);
    expect(summary.labeled).toBe(2);
    expect(summary.unknown).toBe(1);
    expect(summary.coverage).toBeCloseTo(2 / 3);
  });

  it("computes coverage from counts", () => {
    expect(labelSummary(4, 3)).toEqual({ total: 4, labeled: 3, unknown: 1, coverage: 0.75 });
    expect(labelSummary(0, 0)).toEqual({ total: 0, labeled: 0, unknown: 0, coverage: 0 });
  });

  it("uses a 2026-02-28 label date by default", () => {
    expect(DEFAULT_LABEL_AS_OF.toISOString()).toBe("2026-02-28T23:59:59.999Z");
    expect(maturityCutoff(DEFAULT_LABEL_AS_OF).toISOString()).toBe("2025-11-30T23:59:59.999Z");
  });
});
