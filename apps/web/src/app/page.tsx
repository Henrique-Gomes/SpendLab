import Link from "next/link";
import { CalibrationPanel } from "@/components/calibration-panel";
import type { Calibration } from "@spendlab/domain/calibration";
import { getDataSummary, getPolicy } from "@/lib/services";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import { dateOnly, dateTime, money, number, percent } from "@/lib/format";
import { shortHash } from "@spendlab/domain/hash";
import { pipelinePanel } from "@/lib/pipeline";
import { PipelineLagValue } from "@/components/pipeline-panel";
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
  // `GET /api/data/summary` carries the dataset read model (metadata, label
  // coverage, the story sample, analytics and ledger totals); the active
  // policy's configuration and version history come from `GET /api/policies/:id`.
  const summary = await getDataSummary();
  const policy = summary.policy ? await getPolicy(summary.policy.id) : null;
  const meta = summary.dataset;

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

  const activeVersion = policy.activeVersion;
  const metrics = activeVersion.metrics;
  const config = parsePolicyConfig(activeVersion.config);
  const labels = summary.labels;
  const ledger = summary.ledger;
  const stories = summary.stories;
  // The dataset block's pipeline state (task 5.3): two independent lanes since
  // the outcome replica landed — ledger transactions against feature rows, and
  // source observations against the ClickHouse replica the labels are derived
  // from. The data screen renders the full panel.
  const pipeline = pipelinePanel(summary);
  const partiallyLabeled = labels !== null && labels.coverage < 1;
  const outcomeBehind = pipeline.outcomes.status === "pending";

  /** A ledger total, or an em dash when the ledger is unknown. */
  const ledgerValue = (value: number | null): string => (value === null ? "—" : number(value));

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
          Bad approvals and false rejections use the derived outcome labels (read-time join over the
          outcome replica at{" "}
          {labels ? dateOnly(labels.labelAsOf) : "the label date"}) · {number(metrics.labeled)} labeled ·{" "}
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
                <p className="mt-1 text-sm font-medium text-slate-700">
                  Version {activeVersion.version} · {activeVersion.name}
                </p>
                <p className="mt-1 text-sm text-slate-500">
                  {activeVersion.description ?? "No version description."}
                </p>
                <p className="mt-1 text-xs text-slate-500">
                  {activeVersion.status} ·{" "}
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
              {ledgerValue(ledger.transactions)} transactions
            </p>
            <p className="mt-1 text-sm leading-6 text-slate-500">
              {ledgerValue(ledger.employees)} employees · {ledgerValue(ledger.merchants)} merchants · 2025 window
            </p>
            <div className="mt-4 space-y-2 border-t border-slate-100 pt-4 text-xs text-slate-500">
              <div className="flex items-center justify-between gap-3">
                <span>Feature version</span>
                <span className={monoClass}>{meta.featureVersion}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Feature rows</span>
                <span className={monoClass}>{number(summary.featureRows)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Outcome replica rows</span>
                <span className={monoClass}>{number(summary.outcomeRows)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Transaction watermark</span>
                <span className={monoClass}>
                  {pipeline.transactions.watermark.updatedAt
                    ? dateTime(pipeline.transactions.watermark.updatedAt)
                    : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Transaction lag</span>
                {/* The transaction lane: zero after a drain, the undrained count
                    while ingestion is behind, and "unmeasured" when the ledger
                    could not be read (never a false zero). */}
                <PipelineLagValue lane={pipeline.transactions} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Outcome watermark</span>
                <span className={monoClass}>
                  {pipeline.outcomes.watermark.updatedAt
                    ? dateTime(pipeline.outcomes.watermark.updatedAt)
                    : "—"}
                </span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Outcome lag</span>
                {/* The outcome lane: source observations with no replica row, so
                    the label view on this page is the replica's, not the source's. */}
                <PipelineLagValue lane={pipeline.outcomes} />
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Fingerprint</span>
                <span className={monoClass}>{shortHash(meta.fingerprint, 10)}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Labels as of</span>
                <span className={monoClass}>{labels ? dateOnly(labels.labelAsOf) : "—"}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Labeled rows</span>
                <span className="tabular-nums text-slate-600">{labels ? number(labels.labeledRows) : "—"}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Unknown rows</span>
                <span className="tabular-nums text-slate-600">{labels ? number(labels.unknownRows) : "—"}</span>
              </div>
              <div className="flex items-center justify-between gap-3">
                <span>Label coverage</span>
                <span className="tabular-nums font-semibold text-slate-700">
                  {labels ? percent(labels.coverage) : "—"}
                </span>
              </div>
            </div>
            {outcomeBehind ? (
              <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
                The outcome replica is behind the ledger source: the label view on this page is derived from
                the replica and can be stale until the outcome queue drains.
              </p>
            ) : null}
            {partiallyLabeled && labels !== null ? (
              <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
                Partially labeled: {number(labels.unknownRows)} rows are still inside the 90-day window.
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
        calibration={(meta.calibration as unknown as Calibration | null) ?? null}
        riskEngineVersion={meta.riskEngineVersion}
        className="mt-6"
      />

      <section className="mt-6">
        <div className="mb-3 flex items-end justify-between gap-4">
          <div>
            <p className={eyebrowClass}>Policy cases</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Transactions</h2>
            <p className="mt-1 text-xs leading-5 text-slate-500">
              Outcomes are derived at read time from the outcome replica at{" "}
              {labels ? dateOnly(labels.labelAsOf) : "the label date"}; the feature rows carry no labels.
            </p>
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
                  <th className="px-5 py-3 font-semibold">Derived outcome</th>
                  <th className="px-5 py-3 font-semibold">Risk estimate</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {stories.map((row) => (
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
                        outcome={row.riskOutcome}
                        source={row.outcomeSource}
                        maturedAt={row.labelMaturedAt}
                        riskType={row.riskType}
                        size="sm"
                      />
                    </td>
                    <td className="whitespace-nowrap px-5 py-3">
                      <span className="font-medium tabular-nums text-slate-900">{row.riskScore}</span>
                      <span className="block text-[10px] text-slate-400">score / 100 · estimate</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
