import { describe, expect, it } from "vitest";
import type { PublishResult, PublisherLogger } from "../events/publisher.js";
import type {
  AppendableOutcome,
  NewTransactionOutcome,
  ParsedOutcomeObservation,
  TransactionOutcomeRecord,
} from "./contract.js";
import type { AppendedOutcomes, OutcomeWriter } from "./prisma-writer.js";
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

  const appendMany = async (
    outcomes: readonly AppendableOutcome[],
  ): Promise<AppendedOutcomes> => {
    calls.push("appendMany");
    appended.push(...outcomes);
    const known = outcomes.filter(() => appendResult !== null);
    const missing = outcomes
      .filter(() => appendResult === null)
      .map((outcome) => outcome.transactionId);
    return {
      created: known.map((outcome) => ({
        ...outcome,
        createdAt: new Date("2025-04-14T10:33:00.000Z"),
      })),
      missing,
    };
  };

  const writer: OutcomeWriter = {
    async append(outcome) {
      const { created } = await appendMany([outcome]);
      return created[0] ?? null;
    },
    appendMany,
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

    expect(test.calls).toEqual(["appendMany", "publish"]);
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

  it("uses a caller-supplied deterministic id (the seed's path)", async () => {
    const test = harness(committed({ id: "oe_txn_000001" }));

    await test.service.append("txn_000001", observation, { id: "oe_txn_000001" });

    expect(test.appended[0]?.id).toBe("oe_txn_000001");
  });

  it("does not publish when the transaction does not exist", async () => {
    const test = harness(null);

    const result = await test.service.append("txn_missing", observation);

    expect(result).toEqual({ status: "not_found" });
    expect(test.calls).toEqual(["appendMany"]);
    expect(test.published).toEqual([]);
  });

  it("appends and publishes a batch in one commit-then-publish step", async () => {
    const first = committed();
    const second = committed({ id: "out_second", transactionId: "txn_000002" });
    const calls: string[] = [];
    const published: TransactionOutcomeRecord[][] = [];
    const appendedBatches: AppendableOutcome[][] = [];

    const service = createOutcomeService(
      {
        async append() {
          throw new Error("the batch path must not append one row at a time");
        },
        async appendMany(outcomes) {
          calls.push("appendMany");
          appendedBatches.push([...outcomes]);
          return { created: [first, second], missing: [] };
        },
        async close() {},
      },
      {
        async publishOutcomes(outcomes) {
          calls.push("publish");
          published.push([...outcomes]);
          return { enqueued: outcomes.length, failed: 0, errors: [] };
        },
      },
    );

    const result = await service.appendMany([first, second]);

    expect(calls).toEqual(["appendMany", "publish"]);
    expect(appendedBatches).toHaveLength(1);
    expect(result.created).toEqual([first, second]);
    expect(result.missing).toEqual([]);
    expect(result.published).toEqual({ enqueued: 2, failed: 0, errors: [] });
    expect(published).toEqual([[first, second]]);
  });

  it("does not publish a batch that committed nothing", async () => {
    const test = harness(null);

    const result = await test.service.appendMany([
      {
        id: "oe_txn_missing",
        transactionId: "txn_missing",
        source: "chargeback",
        outcome: "bad",
        riskType: "velocity",
        observedAt: new Date("2025-04-14T10:32:00.000Z"),
        amountCents: 4_200,
      },
    ]);

    expect(result.created).toEqual([]);
    expect(result.missing).toEqual(["txn_missing"]);
    expect(result.published).toEqual({ enqueued: 0, failed: 0, errors: [] });
    expect(test.calls).toEqual(["appendMany"]);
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
      firstOutcomeId: "out_fixed",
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
