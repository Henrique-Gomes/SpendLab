import { describe, expect, it } from "vitest";
import type { PublishResult, PublisherLogger } from "../events/publisher.js";
import type {
  NewTransactionOutcome,
  ParsedOutcomeObservation,
  TransactionOutcomeRecord,
} from "./contract.js";
import type { OutcomeWriter } from "./prisma-writer.js";
import { createOutcomeService } from "./service.js";

const observation: ParsedOutcomeObservation = {
  source: "chargeback",
  outcome: "bad",
  riskType: "velocity",
  observedAt: new Date("2025-04-14T10:32:00.000Z"),
  amountCents: 4_200,
};

function committed(overrides: Partial<TransactionOutcomeRecord> = {}): TransactionOutcomeRecord {
  return {
    id: "out_fixed",
    transactionId: "txn_000001",
    source: "chargeback",
    outcome: "bad",
    riskType: "velocity",
    observedAt: new Date("2025-04-14T10:32:00.000Z"),
    amountCents: 4_200,
    createdAt: new Date("2025-04-14T10:33:00.000Z"),
    ...overrides,
  };
}

interface Harness {
  service: ReturnType<typeof createOutcomeService>;
  calls: string[];
  appended: NewTransactionOutcome[];
  published: TransactionOutcomeRecord[][];
}

function harness(
  appendResult: TransactionOutcomeRecord | null,
  publish: (outcomes: readonly TransactionOutcomeRecord[]) => Promise<PublishResult> = async (
    outcomes,
  ) => ({ enqueued: outcomes.length, failed: 0, errors: [] }),
  logger?: PublisherLogger,
): Harness {
  const calls: string[] = [];
  const appended: NewTransactionOutcome[] = [];
  const published: TransactionOutcomeRecord[][] = [];

  const writer: OutcomeWriter = {
    async append(outcome) {
      calls.push("append");
      appended.push(outcome);
      return appendResult;
    },
    async close() {},
  };

  return {
    service: createOutcomeService(
      writer,
      {
        async publishOutcomes(outcomes) {
          calls.push("publish");
          published.push([...outcomes]);
          return publish(outcomes);
        },
      },
      { newOutcomeId: () => "out_fixed", logger },
    ),
    calls,
    appended,
    published,
  };
}

describe("createOutcomeService (commit-then-publish)", () => {
  it("appends the observation, then publishes the committed row", async () => {
    const result = committed();
    const test = harness(result);

    const appended = await test.service.append("txn_000001", observation);

    expect(test.calls).toEqual(["append", "publish"]);
    expect(test.appended).toEqual([
      {
        id: "out_fixed",
        transactionId: "txn_000001",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2025-04-14T10:32:00.000Z"),
        amountCents: 4_200,
      },
    ]);
    expect(test.published).toEqual([[result]]);
    expect(appended).toEqual({
      status: "created",
      outcome: result,
      published: { enqueued: 1, failed: 0, errors: [] },
    });
  });

  it("does not publish when the transaction does not exist", async () => {
    const test = harness(null);

    const result = await test.service.append("txn_missing", observation);

    expect(result).toEqual({ status: "not_found" });
    expect(test.calls).toEqual(["append"]);
    expect(test.published).toEqual([]);
  });

  it("keeps the committed outcome when the publisher reports a failure", async () => {
    const logs: { context: Record<string, unknown>; message: string }[] = [];
    const logger: PublisherLogger = {
      error(context, message) {
        logs.push({ context, message });
      },
    };
    const result = committed();
    const test = harness(result, async () => ({
      enqueued: 0,
      failed: 1,
      errors: ["db-queue is unreachable"],
    }), logger);

    const appended = await test.service.append("txn_000001", observation);

    expect(appended.status).toBe("created");
    if (appended.status !== "created") return;
    expect(appended.outcome).toEqual(result);
    expect(appended.published).toEqual({
      enqueued: 0,
      failed: 1,
      errors: ["db-queue is unreachable"],
    });
    expect(logs).toHaveLength(1);
    expect(logs[0].context).toMatchObject({
      outcomeId: "out_fixed",
      transactionId: "txn_000001",
      enqueued: 0,
      failed: 1,
    });
    expect(logs[0].message).toContain("publish failed");
  });

  it("swallows a publisher that throws despite the interface", async () => {
    const result = committed();
    const test = harness(result, async () => {
      throw new Error("unexpected queue client crash");
    });

    const appended = await test.service.append("txn_000001", observation);

    expect(appended.status).toBe("created");
    if (appended.status !== "created") return;
    expect(appended.published).toEqual({
      enqueued: 0,
      failed: 1,
      errors: ["unexpected queue client crash"],
    });
  });
});
