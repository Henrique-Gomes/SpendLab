import Link from "next/link";
import { CalibrationPanel } from "@/components/calibration-panel";
import { prisma } from "@/lib/db";
import { loadDatasetMetadata } from "@/lib/dataset";
import { DEFAULT_LABEL_AS_OF, deriveLabels, labelMaturedAt } from "@spendlab/domain/labels";
import type { Metrics } from "@spendlab/domain/metrics";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import { dateOnly, money, number, percent } from "@/lib/format";
import { shortHash } from "@spendlab/domain/hash";
import { toOutcomeEventLikes } from "@/lib/sim/simulate";
import {
  EmptyState,
  MetricCard,
  ObservedOutcome,
  PageHeader,
  RateBar,
  buttonGhostClass,
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  monoClass,
  sectionTitleClass,
} from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function DashboardPage() {
  const [meta, policy, transactionCount, employeeCount, merchantCount, stories] = await Promise.all([
    prisma.featureMeta.findUnique({ where: { id: "current" } }),
    prisma.policy.findFirst({
      include: { activeVersion: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.transaction.count(),
    prisma.employee.count(),
    prisma.merchant.count(),
    prisma.policyFeatureRow.findMany({
      where: { isStory: true },
      orderBy: { occurredAt: "desc" },
      take: 7,
    }),
  ]);

  if (!meta || !policy?.activeVersion) {
    return (
      <div>
        <PageHeader
          eyebrow="SpendLab"
          title="Policy sandbox"
          description="Simulate and optimize corporate spending policies against a deterministic transaction history."
        />
        <EmptyState
          title="The dataset isn't seeded yet"
          description="Run the one-shot seed to load 30k transactions, the live feature table, and the baseline policy."
          action={
            <Link className={buttonPrimaryClass} href="/data">
              Open data setup
            </Link>
          }
        />
      </div>
    );
  }

  const metrics = policy.activeVersion.metrics as unknown as Metrics | null;
  const config = parsePolicyConfig(policy.activeVersion.config);
  const activeVersion = policy.activeVersion;

  const dataset = await loadDatasetMetadata(meta);
  const labelAsOf = meta.labelAsOf ?? DEFAULT_LABEL_AS_OF;
  const storyEvents = stories.length
    ? await prisma.outcomeEvent.findMany({
        where: { transactionId: { in: stories.map((row) => row.transactionId) } },
        select: { transactionId: true, source: true, outcome: true, riskType: true, observedAt: true },
      })
    : [];
  const storyLabels = new Map(
    deriveLabels(stories, toOutcomeEventLikes(storyEvents), labelAsOf).map((label) => [
      label.transactionId,
      label,
    ]),
  );
  const partiallyLabeled = dataset.coverage < 1;

  return (
    <div>
      <PageHeader
        eyebrow="Dashboard"
        title="Corporate spend, under control"
        description="Replay a year of spend, see exactly why each transaction is allowed or reviewed, then let the optimizer find a tighter policy without hiding risk."
        actions={
          <>
            <Link className={buttonSecondaryClass} href="/policies">
              Browse policies
            </Link>
            <Link className={buttonPrimaryClass} href="/simulator">
              Run a simulation
            </Link>
          </>
        }
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Baseline review rate"
          value={metrics ? percent(metrics.reviewRate) : "—"}
          detail={metrics ? `${number(metrics.review)} reviews · ${number(metrics.deny)} denials` : undefined}
          tone="amber"
        />
        <MetricCard
          label="Bad approvals"
          value={metrics ? percent(metrics.badApprovalRate) : "—"}
          detail={metrics ? `${number(metrics.badApprovals)} allowed bad-outcome transactions` : undefined}
          tone="rose"
        />
        <MetricCard
          label="Review cost"
          value={metrics ? money(metrics.reviewCostCents) : "—"}
          detail="$12 per review · $2 per denial"
          tone="indigo"
        />
        <MetricCard
          label="Spend coverage"
          value={metrics ? percent(metrics.spendCoverage) : "—"}
          detail={metrics ? `${money(metrics.approvedAmountCents)} auto-approved` : undefined}
          tone="emerald"
        />
      </div>
      {metrics ? (
        <p className="mt-3 text-xs leading-5 text-slate-500">
          Bad approvals and false rejections use matured outcome labels · {number(metrics.labeled)} labeled ·{" "}
          {number(metrics.unknown)} unknown of {number(metrics.total)} rows ({percent(metrics.coverage)} coverage)
        </p>
      ) : null}

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.35fr_0.65fr]">
        <section className={`${cardClass} overflow-hidden`}>
          <div className="border-b border-slate-100 p-6">
            <div className="flex flex-wrap items-start justify-between gap-4">
              <div>
                <p className={eyebrowClass}>Active policy</p>
                <h2 className="mt-2 text-xl font-semibold tracking-tight text-slate-950">{policy.name}</h2>
                <p className="mt-1 text-sm text-slate-500">
                  Version {activeVersion.version} · {activeVersion.status} ·{" "}
                  <span className={monoClass}>{shortHash(activeVersion.configHash, 10)}</span>
                </p>
              </div>
              <Link className={buttonSecondaryClass} href={`/policies/${policy.id}`}>
                Open policy
              </Link>
            </div>
          </div>
          <div className="grid gap-4 p-6 sm:grid-cols-2">
            <div className="rounded-xl bg-slate-50 p-4">
              <p className={eyebrowClass}>Per transaction</p>
              <p className="mt-2 text-lg font-semibold text-slate-900">
                {money(config.limits.perTransactionCents)}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <p className={eyebrowClass}>Employee monthly</p>
              <p className="mt-2 text-lg font-semibold text-slate-900">
                {money(config.limits.employeeMonthlyCents)}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <p className={eyebrowClass}>Department monthly</p>
              <p className="mt-2 text-lg font-semibold text-slate-900">
                {money(config.limits.departmentMonthlyCents)}
              </p>
            </div>
            <div className="rounded-xl bg-slate-50 p-4">
              <p className={eyebrowClass}>Near-cap review band</p>
              <p className="mt-2 text-lg font-semibold text-slate-900">
                {percent(config.limits.nearCapPct, 0)}
              </p>
            </div>
          </div>
          {metrics ? (
            <div className="border-t border-slate-100 p-6">
              <div className="flex items-center justify-between gap-4">
                <p className={sectionTitleClass}>Decision mix</p>
                <p className="text-xs text-slate-500">
                  {number(metrics.total)} transactions · {percent(metrics.allowRate)} allowed
                </p>
              </div>
              <div className="mt-4">
                <RateBar allow={metrics.allowRate} review={metrics.reviewRate} deny={metrics.denyRate} />
              </div>
              <div className="mt-3 flex flex-wrap gap-4 text-xs font-medium text-slate-500">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" /> Allow {number(metrics.allow)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-amber-400" /> Review {number(metrics.review)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-rose-500" /> Deny {number(metrics.deny)}
                </span>
              </div>
            </div>
          ) : null}
        </section>

        <aside className="flex flex-col gap-4">
          <section className={`${cardClass} p-6`}>
            <p className={eyebrowClass}>Dataset</p>
            <p className="mt-2 text-lg font-semibold tracking-tight text-slate-950">
              {number(transactionCount)} transactions
            </p>
            <p className="mt-1 text-sm leading-6 text-slate-500">
              {number(employeeCount)} employees · {number(merchantCount)} merchants · 2025 window
            </p>
            <div className="mt-4 space-y-2 border-t border-slate-100 pt-4 text-xs text-slate-500">
              <div className="flex items-center justify-between gap-3">
                <span>Feature version</span>
                <span className={monoClass}>{meta.featureVersion}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Rows</span>
                <span className={monoClass}>{number(meta.rowCount)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Fingerprint</span>
                <span className={monoClass}>{shortHash(meta.fingerprint, 10)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Labels as of</span>
                <span className={monoClass}>{dateOnly(dataset.labelAsOf)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Labeled rows</span>
                <span className="tabular-nums text-slate-600">{number(dataset.labeledRows)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Unknown rows</span>
                <span className="tabular-nums text-slate-600">{number(dataset.unknownRows)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Label coverage</span>
                <span className="tabular-nums font-semibold text-slate-700">{percent(dataset.coverage)}</span>
              </div>
            </div>
            {partiallyLabeled ? (
              <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
                Partially labeled: {number(dataset.unknownRows)} rows are still inside the 90-day window.
                They are reported as unknown and excluded from label-dependent rates — not treated as clean.
              </p>
            ) : null}
          </section>

          <section className={`${cardClass} p-6`}>
            <p className={eyebrowClass}>How it works</p>
            <ol className="mt-4 space-y-4">
              {[
                ["01", "Simulate", "Replay every transaction against a versioned policy."],
                ["02", "Inspect", "Open any decision to see the exact check and values."],
                ["03", "Optimize", "Search selected knobs; accept the feasible candidate as a draft."],
              ].map(([step, title, detail]) => (
                <li key={step} className="flex gap-3">
                  <span className="mt-0.5 grid h-6 w-6 shrink-0 place-items-center rounded-full bg-slate-900 text-[10px] font-bold text-white">
                    {step}
                  </span>
                  <div>
                    <p className="text-sm font-semibold text-slate-900">{title}</p>
                    <p className="mt-0.5 text-xs leading-5 text-slate-500">{detail}</p>
                  </div>
                </li>
              ))}
            </ol>
          </section>
        </aside>
      </div>

      <CalibrationPanel
        calibration={dataset.calibration}
        riskEngineVersion={dataset.riskEngineVersion}
        className="mt-6"
      />

      <section className="mt-6">
        <div className="mb-3 flex items-end justify-between gap-4">
          <div>
            <p className={eyebrowClass}>Policy cases</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Transactions</h2>
          </div>
          <Link className={buttonGhostClass} href="/simulator">
            Open simulator →
          </Link>
        </div>
        <div className={`${cardClass} overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[840px] text-left text-sm">
              <thead className="border-b border-slate-100 bg-slate-50/70 text-[11px] uppercase tracking-[0.12em] text-slate-400">
                <tr>
                  <th className="px-5 py-3 font-semibold">When</th>
                  <th className="px-5 py-3 font-semibold">Employee</th>
                  <th className="px-5 py-3 font-semibold">Merchant</th>
                  <th className="px-5 py-3 font-semibold">Amount</th>
                  <th className="px-5 py-3 font-semibold">Observed outcome</th>
                  <th className="px-5 py-3 font-semibold">Risk estimate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {stories.map((row) => {
                  const label = storyLabels.get(row.transactionId);
                  return (
                    <tr key={row.transactionId} className="transition-colors hover:bg-slate-50/60">
                      <td className="whitespace-nowrap px-5 py-3 text-slate-500">{dateOnly(row.occurredAt)}</td>
                      <td className="px-5 py-3 font-medium text-slate-900">{row.employeeName}</td>
                      <td className="px-5 py-3">
                        <span className="font-medium text-slate-900">{row.merchantName}</span>
                        <span className="ml-2 rounded-full bg-slate-100 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-slate-500">
                          {row.merchantCategory}
                        </span>
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 font-medium tabular-nums text-slate-900">
                        {money(row.amountCents)}
                      </td>
                      <td className="px-5 py-3">
                        <ObservedOutcome
                          outcome={label?.riskOutcome ?? "unknown"}
                          source={label?.outcomeSource ?? "pending"}
                          maturedAt={label?.labelMaturedAt ?? labelMaturedAt(row.occurredAt)}
                          size="sm"
                        />
                      </td>
                      <td className="whitespace-nowrap px-5 py-3">
                        <span className="font-medium tabular-nums text-slate-900">{row.riskScore}</span>
                        <span className="block text-[10px] text-slate-400">score / 100 · estimate</span>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
