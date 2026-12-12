import type { ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import type { DataSummaryBody, PolicyResponse } from "@/lib/services/types";

/**
 * The dashboard's read surfaces (`transaction-outcomes` phase 3B).
 *
 * The page reads one summary and one policy: this test renders it with a seeded
 * summary and asserts the two things the phase is about — both pipeline lanes
 * (transactions and the outcome replica) are visible, and the story rows show
 * the derived label view with its maturity and risk type. The page has no label
 * fallback: a summary without the outcome fields would already have been
 * rejected by `getDataSummary`.
 */

vi.mock("@/lib/services", () => ({
  getDataSummary: vi.fn(),
  getPolicy: vi.fn(),
}));

vi.mock("next/link", () => ({
  default: ({ href, children }: { href: string; children?: ReactNode }) => (
    <a href={href}>{children}</a>
  ),
}));

import { getDataSummary, getPolicy } from "@/lib/services";
import DashboardPage from "@/app/page";

const POLICY: PolicyResponse = {
  id: "pol_demo",
  name: "Corporate spend",
  activeVersionId: "pv_baseline",
  activeVersion: {
    id: "pv_baseline",
    policyId: "pol_demo",
    version: 1,
    name: "Baseline",
    description: "Seeded baseline policy.",
    config: defaultPolicyConfig,
    configHash: "hash_baseline",
    status: "active",
    metrics: null,
    createdAt: "2026-01-01T00:00:00.000Z",
  },
  versions: [],
  createdAt: "2026-01-01T00:00:00.000Z",
};

function summary(overrides: Partial<DataSummaryBody> = {}): DataSummaryBody {
  return {
    dataset: {
      featureVersion: "features-v1",
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      seed: 1_337,
      rowCount: 30_010,
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
      labelAsOf: "2026-02-28T23:59:59.999Z",
      riskEngineVersion: "risk-engine-sim@1",
      calibration: null,
      updatedAt: "2026-01-01T00:00:00.000Z",
    },
    labels: {
      labelAsOf: "2026-02-28T23:59:59.999Z",
      labeledRows: 30_010,
      unknownRows: 0,
      coverage: 1,
    },
    stories: [
      {
        transactionId: "txn_story_gambling",
        occurredAt: "2025-11-26T14:00:00.000Z",
        employeeName: "Story gambling",
        merchantName: "Story gambling vendor",
        merchantCategory: "gambling",
        amountCents: 20_000,
        riskOutcome: "bad",
        riskType: "blocked_category",
        outcomeSource: "audit_finding",
        labelMaturedAt: "2026-02-24T14:00:00.000Z",
        riskScore: 80,
      },
      {
        transactionId: "txn_story_open",
        occurredAt: "2026-01-15T14:00:00.000Z",
        employeeName: "Ada Lovelace",
        merchantName: "Northwind Software",
        merchantCategory: "software",
        amountCents: 48_000,
        riskOutcome: "unknown",
        riskType: "none",
        outcomeSource: "pending",
        labelMaturedAt: "2026-04-15T14:00:00.000Z",
        riskScore: 22,
      },
    ],
    policy: {
      id: "pol_demo",
      name: "Corporate spend",
      activeVersion: {
        id: "pv_baseline",
        version: 1,
        name: "Baseline",
        description: "Seeded baseline policy.",
        status: "active",
        metrics: null,
        configHash: "hash_baseline",
      },
    },
    transactions: {
      count: 30_010,
      amountCents: 464_058_200,
      firstAt: "2025-01-01T00:00:00.000Z",
      lastAt: "2025-11-30T23:56:00.000Z",
      stories: 10,
    },
    featureRows: 30_010,
    outcomeRows: 20_472,
    ingest: {
      lastProcessedEventAt: "2026-01-01T00:00:00.000Z",
      processedEventCount: 30_010,
      lastEventId: "evt_last",
      updatedAt: "2026-01-01T00:00:01.000Z",
    },
    outcomeIngest: {
      lastProcessedEventAt: "2026-01-01T00:05:00.000Z",
      processedEventCount: 20_472,
      lastEventId: "oe_last",
      updatedAt: "2026-01-01T00:05:01.000Z",
    },
    ledger: {
      status: "up",
      transactions: 30_010,
      outcomes: 20_472,
      employees: 107,
      merchants: 207,
      departments: 8,
      totalAmountCents: 464_058_200,
      lastTransactionAt: "2025-11-30T23:56:00.000Z",
      seed: 1_337,
      featureVersion: "features-v1",
      fingerprint: "63ada325c5ece451bd7576298b8e4352877c8e023420d391db696866c520d7fb",
      rowCount: 30_010,
      seededAt: "2026-01-01T00:00:00.000Z",
    },
    lag: 0,
    outcomeLag: 0,
    ...overrides,
  };
}

describe("dashboard read surfaces", () => {
  it("shows both pipeline lanes and the outcome replica count", async () => {
    vi.mocked(getDataSummary).mockResolvedValue(summary());
    vi.mocked(getPolicy).mockResolvedValue(POLICY);

    const html = renderToStaticMarkup(await DashboardPage());

    expect(html).toContain("Transaction lag");
    expect(html).toContain("Outcome lag");
    expect(html).toContain("Outcome replica rows");
    expect(html).toContain("20,472");
    expect(html).toContain("Transaction watermark");
    expect(html).toContain("Outcome watermark");
    // Both lanes read caught up; the lag helper names the state next to the count.
    expect(html).toContain("Caught up");
    expect(html).not.toContain("The outcome replica is behind");
  });

  it("shows the derived labels on the story rows, with maturity and risk type", async () => {
    vi.mocked(getDataSummary).mockResolvedValue(summary());
    vi.mocked(getPolicy).mockResolvedValue(POLICY);

    const html = renderToStaticMarkup(await DashboardPage());

    expect(html).toContain("Derived outcome");
    expect(html).toContain("Outcomes are derived at read time from the outcome replica");
    expect(html).toContain("Story gambling");
    expect(html).toContain("Bad outcome");
    expect(html).toContain("audit finding · matured Feb 24, 2026");
    expect(html).toContain("risk type blocked category");
    // An open maturity window is unknown, not clean, and names when it matures.
    expect(html).toContain("Unknown");
    expect(html).toContain("pending · matures Apr 15, 2026");
    // The score is report-only and labelled as an estimate.
    expect(html).toContain("score / 100 · estimate");
  });

  it("warns when the outcome replica lags the source", async () => {
    vi.mocked(getDataSummary).mockResolvedValue(
      summary({
        outcomeRows: 20_462,
        outcomeLag: 10,
        outcomeIngest: { ...summary().outcomeIngest, processedEventCount: 20_462 },
      }),
    );
    vi.mocked(getPolicy).mockResolvedValue(POLICY);

    const html = renderToStaticMarkup(await DashboardPage());

    expect(html).toContain("The outcome replica is behind the ledger source");
    expect(html).toContain("can be stale until the outcome queue drains");
    expect(html).toContain("Behind");
    // The transaction lane is independent and still caught up.
    expect(html).toContain("Caught up");
  });

  it("never shows an unreadable ledger as zero lag", async () => {
    vi.mocked(getDataSummary).mockResolvedValue(
      summary({
        ledger: {
          ...summary().ledger,
          status: "unknown",
          transactions: null,
          outcomes: null,
          totalAmountCents: null,
          error: "LEDGER_URL is not set",
        },
        lag: null,
        outcomeLag: null,
      }),
    );
    vi.mocked(getPolicy).mockResolvedValue(POLICY);

    const html = renderToStaticMarkup(await DashboardPage());

    expect(html.match(/unmeasured/g)).toHaveLength(2);
    expect(html).toContain("—");
  });
});
