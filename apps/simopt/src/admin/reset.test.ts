/**
 * `POST /admin/reset` / `POST /api/data/reset` service contract (task 4.6).
 *
 * The reset spans four stores and both services, so its contract is mostly about
 * order and verification: pause ingestion, purge the queue, truncate analytics,
 * clear control drafts, let the ledger truncate/reseed/republish, drain, resume —
 * and refuse to call the reset successful when the analytics store does not hold
 * exactly the dataset the ledger just republished.
 *
 * These cases assert the step order, the recorded summary, the failure policy
 * (the step is named, the consumer is resumed), and the post-drain verification,
 * all without a database, a queue, or a ledger.
 */

import { describe, expect, it } from "vitest";
import type { LedgerResetSummary } from "../ledger/client.js";
import type { ControlResetSummary } from "./control.js";
import type { DrainSummary } from "./drain.js";
import type { IngestionControl } from "./ingestion.js";
import { createResetService, ResetError } from "./reset.js";

const LEDGER_RESET: LedgerResetSummary = {
  dataset: {
    seed: 1337,
    featureVersion: "features-v1",
    fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
    transactions: 30_010,
    outcomes: 0,
    employees: 107,
    merchants: 207,
    departments: 8,
    totalAmountCents: 464_058_200,
    seededAt: "2026-01-02T03:04:05.000Z",
    lastTransactionAt: "2025-11-30T23:56:00.000Z",
  },
  events: { purged: 0, published: 30_010, failed: 0 },
  durationMs: 12_000,
};

/** What the control-store reset reports: two drafts gone, the baseline restored. */
const CONTROL_RESET: ControlResetSummary = { drafts: 2, versions: 3, baselineRestored: true };

const DRAIN: DrainSummary = {
  ok: true,
  processed: 30_010,
  received: 30_010,
  dropped: 0,
  outcomeProcessed: 0,
  outcomeReceived: 0,
  outcomeDropped: 0,
  batches: 16,
  featureRows: 30_010,
  outcomeRows: 0,
  fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
  lag: 0,
  outcomeLag: 0,
  durationMs: 75_000,
};

interface Harness {
  readonly calls: string[];
  readonly ingestion: IngestionControl;
  readonly deps: Parameters<typeof createResetService>[0];
}

/** Everything a case can make fail, and the values the fakes report. */
interface HarnessOptions {
  running?: boolean;
  failQueue?: Error;
  failAnalytics?: Error;
  failControl?: Error;
  failLedger?: Error;
  failDrain?: Error;
  control?: ControlResetSummary;
  ledger?: LedgerResetSummary;
  drain?: DrainSummary;
  startResult?: { started: false; reason: "disabled" | "failed"; detail: string };
}

/**
 * A reset with every dependency scripted. Each step appends its name to `calls`,
 * so a case can assert the exact order, and can fail on demand.
 */
function harness(options: HarnessOptions = {}): Harness {
  const calls: string[] = [];
  let state: "stopped" | "running" = options.running === true ? "running" : "stopped";

  const ingestion: IngestionControl = {
    get state() {
      return state;
    },
    async start() {
      calls.push("resume");
      state = "running";
      return options.startResult ?? { started: true };
    },
    async stop() {
      calls.push("pause");
      state = "stopped";
    },
  };

  const deps = {
    ingestion,
    queue: {
      async purge(): Promise<{ transactions: number; outcomes: number }> {
        calls.push("queue.purge");
        if (options.failQueue) throw options.failQueue;
        return { transactions: 30_010, outcomes: 0 };
      },
    },
    analytics: {
      async truncate(): Promise<{
        featureRows: number;
        outcomeRows: number;
        processedEvents: number;
        outcomeProcessedEvents: number;
      }> {
        calls.push("analytics.truncate");
        if (options.failAnalytics) throw options.failAnalytics;
        return {
          featureRows: 30_015,
          outcomeRows: 0,
          processedEvents: 30_015,
          outcomeProcessedEvents: 0,
        };
      },
    },
    control: {
      async resetControl(): Promise<ControlResetSummary> {
        calls.push("control.resetControl");
        if (options.failControl) throw options.failControl;
        return options.control ?? CONTROL_RESET;
      },
    },
    ledger: {
      async reset(): Promise<LedgerResetSummary> {
        calls.push("ledger.reset");
        if (options.failLedger) throw options.failLedger;
        return options.ledger ?? LEDGER_RESET;
      },
    },
    drain: {
      async drain(): Promise<DrainSummary> {
        calls.push("drain.drain");
        if (options.failDrain) throw options.failDrain;
        return options.drain ?? DRAIN;
      },
    },
    // A monotonic clock so `durationMs` is deterministic.
    now: (() => {
      let tick = 0;
      return () => {
        tick += 1_000;
        return tick;
      };
    })(),
  } satisfies Parameters<typeof createResetService>[0];

  return { calls, ingestion, deps };
}

describe("createResetService", () => {
  it("runs the steps in the documented order and reports what it cleared", async () => {
    const { calls, ingestion, deps } = harness({ running: true });

    const summary = await createResetService(deps).reset();

    expect(calls).toEqual([
      "pause",
      "queue.purge",
      "analytics.truncate",
      "control.resetControl",
      "ledger.reset",
      "drain.drain",
      "resume",
    ]);
    expect(summary).toMatchObject({
      ok: true,
      cleared: {
        purgedEvents: 30_010,
        purgedOutcomeEvents: 0,
        featureRows: 30_015,
        outcomeRows: 0,
        processedEvents: 30_015,
        outcomeProcessedEvents: 0,
        drafts: 2,
        versions: 3,
        baselineRestored: true,
      },
      ledger: LEDGER_RESET,
      drain: DRAIN,
      lag: 0,
      outcomeLag: 0,
    });
    expect(summary.durationMs).toBeGreaterThan(0);
    expect(ingestion.state).toBe("running");
  });

  it("leaves a consumer that was already stopped alone", async () => {
    const { calls, ingestion, deps } = harness();

    await createResetService(deps).reset();

    expect(calls).toEqual([
      "queue.purge",
      "analytics.truncate",
      "control.resetControl",
      "ledger.reset",
      "drain.drain",
    ]);
    expect(ingestion.state).toBe("stopped");
  });

  it("reports a control store without the seeded baseline instead of failing", async () => {
    // A reset cannot restore a baseline that was never seeded; the summary says
    // so, and the rest of the reset still runs.
    const { deps } = harness({ control: { drafts: 0, versions: 0, baselineRestored: false } });

    const summary = await createResetService(deps).reset();

    expect(summary.ok).toBe(true);
    expect(summary.cleared.baselineRestored).toBe(false);
  });

  it("reports the restored baseline in the summary", async () => {
    const { deps } = harness();

    const summary = await createResetService(deps).reset();

    expect(summary.cleared).toMatchObject({
      drafts: 2,
      versions: 3,
      baselineRestored: true,
    });
  });

  it("reports a null lag when the ledger peer could not be re-read", async () => {
    const { deps } = harness({ drain: { ...DRAIN, lag: null } });

    // The two counts already prove the state; an unreadable ledger does not.
    expect((await createResetService(deps).reset()).lag).toBeNull();
  });

  it.each([
    ["failQueue", "queue purge failed", "queue"],
    ["failAnalytics", "analytics truncate failed", "analytics"],
    ["failControl", "control reset failed", "control"],
    ["failLedger", "ledger reset failed", "ledger"],
    ["failDrain", "drain failed", "drain"],
  ] as const)("names the failing step and resumes ingestion (%s)", async (key, label, step) => {
    const options: HarnessOptions = { running: true };
    options[key] = new Error(`${step} is down`);
    const { calls, deps } = harness(options);

    const reset = createResetService(deps);
    await expect(reset.reset()).rejects.toThrow(ResetError);
    await expect(reset.reset()).rejects.toThrow(`${label}: ${step} is down`);

    // The resume happens exactly once per attempt, whatever failed.
    expect(calls.filter((call) => call === "resume")).toHaveLength(2);
  });

  it("stops at the first failing step", async () => {
    const { calls, deps } = harness({ running: true, failAnalytics: new Error("analytics is down") });

    await expect(createResetService(deps).reset()).rejects.toThrow("analytics is down");

    expect(calls).toEqual(["pause", "queue.purge", "analytics.truncate", "resume"]);
  });

  it("accepts a drain that did not apply every event itself when the store is restored", async () => {
    // Another consumer sharing the queue can apply part of the stream; the reset
    // is judged on the state it produced, not on who applied the events.
    const { deps } = harness({ drain: { ...DRAIN, processed: 15_510, received: 15_510, batches: 8 } });

    expect((await createResetService(deps).reset()).drain.processed).toBe(15_510);
  });

  it("fails when analytics holds a different row count than the ledger", async () => {
    const { deps } = harness({ drain: { ...DRAIN, featureRows: 30_009, processed: 30_010 } });

    await expect(createResetService(deps).reset()).rejects.toThrow(
      "the analytics store holds 30009 feature rows for the ledger's 30010 transactions",
    );
  });

  it("fails when the analytics fingerprint does not match the ledger's", async () => {
    const { deps } = harness({ drain: { ...DRAIN, fingerprint: "f".repeat(64) } });

    await expect(createResetService(deps).reset()).rejects.toThrow(
      "the analytics fingerprint ffff",
    );
  });

  it("fails when the outcome replica holds a different count than the source", async () => {
    const { deps } = harness({ drain: { ...DRAIN, outcomeRows: 2 } });

    await expect(createResetService(deps).reset()).rejects.toThrow(
      "the analytics replica holds 2 outcome rows for the ledger's 0 source outcomes",
    );
  });

  it("fails when the outcome replica still reports undrained events", async () => {
    const { deps } = harness({ drain: { ...DRAIN, outcomeLag: 1 } });

    await expect(createResetService(deps).reset()).rejects.toThrow(
      "the outcome replica still reports 1 undrained event(s) after the drain",
    );
  });

  it("fails when the pipeline still reports undrained events", async () => {
    const { deps } = harness({ drain: { ...DRAIN, lag: 2 } });

    await expect(createResetService(deps).reset()).rejects.toThrow(
      "the pipeline still reports 2 undrained event(s) after the drain",
    );
  });

  it("resumes ingestion even when a restart reports failure", async () => {
    const { deps } = harness({
      running: true,
      startResult: { started: false, reason: "failed", detail: "QUEUE_DATABASE_URL is not set" },
    });

    const summary = await createResetService(deps).reset();

    // The reset's own result is not masked by a consumer that could not resume.
    expect(summary.ok).toBe(true);
  });

  it("is idempotent: a second reset reports the same baseline", async () => {
    const { deps } = harness({ running: true });
    const reset = createResetService(deps);

    const first = await reset.reset();
    const second = await reset.reset();

    expect(second).toEqual(first);
  });
});
