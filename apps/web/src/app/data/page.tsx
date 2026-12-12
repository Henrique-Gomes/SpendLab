import { CalibrationPanel } from "@/components/calibration-panel";
import { prisma } from "@/lib/db";
import { loadDatasetMetadata } from "@/lib/dataset";
import { dateOnly, money, number, percent } from "@/lib/format";
import { shortHash } from "@spendlab/domain/hash";
import { ResetButton } from "@/components/reset-button";
import { MetricCard, PageHeader, cardClass, eyebrowClass, monoClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function DataPage() {
  const [meta, transactions, employees, merchants, policies, versions, spend] = await Promise.all([
    prisma.featureMeta.findUnique({ where: { id: "current" } }),
    prisma.transaction.count(),
    prisma.employee.count(),
    prisma.merchant.count(),
    prisma.policy.count(),
    prisma.policyVersion.count(),
    prisma.transaction.aggregate({ _sum: { amountCents: true } }),
  ]);
  const dataset = meta ? await loadDatasetMetadata(meta) : null;
  const partiallyLabeled = dataset !== null && dataset.coverage < 1;

  return (
    <div>
      <PageHeader
        eyebrow="Data"
        title="The sandbox dataset"
        description="One deterministic seed, one live feature table, and versioned policies. There are no dataset snapshots or result files."
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard label="Transactions" value={number(transactions)} detail="Seeded 2025 history" />
        <MetricCard label="Total spend" value={money(spend._sum.amountCents ?? 0)} detail="Across all categories" />
        <MetricCard label="Employees" value={number(employees)} detail={`${number(merchants)} merchants`} />
        <MetricCard label="Policy versions" value={number(versions)} detail={`${number(policies)} policy`} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.2fr_0.8fr]">
        <section className={`${cardClass} p-6`}>
          <p className={eyebrowClass}>Feature table</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Live, not a snapshot</h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-500">
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">policyFeatureRow</code> holds one flat row per
            transaction. The simulator and optimizer read rows at{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">occurredAt &lt;= asOf</code> and the current{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">featureVersion</code>; there is no datasetVersion
            column.
          </p>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            {[
              ["Feature version", meta?.featureVersion ?? "—"],
              ["Rows", meta ? number(meta.rowCount) : "—"],
              ["Seed", meta ? String(meta.seed) : "—"],
              ["Last transaction", meta?.lastTransactionAt ? dateOnly(meta.lastTransactionAt) : "—"],
              ["Fingerprint", meta ? shortHash(meta.fingerprint, 16) : "—"],
              ["Seeded at", meta?.seededAt ? dateOnly(meta.seededAt) : "—"],
            ].map(([label, value]) => (
              <div key={label} className="rounded-xl bg-slate-50 p-4">
                <p className={eyebrowClass}>{label}</p>
                <p className={`mt-2 text-sm font-semibold text-slate-900 ${label === "Fingerprint" ? monoClass : ""}`}>
                  {value}
                </p>
              </div>
            ))}
          </div>
        </section>

        <div className="space-y-4">
          <section className={`${cardClass} p-6`}>
            <p className={eyebrowClass}>Data lifecycle</p>
            <ul className="mt-3 space-y-3 text-sm leading-6 text-slate-600">
              <li className="flex gap-3">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-900" />
                Seed once: 30,010 transactions and their feature rows.
              </li>
              <li className="flex gap-3">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-900" />
                New rows append with the same schema; no per-row dataset version.
              </li>
              <li className="flex gap-3">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-900" />
                Runs pin the cutoff, feature version, and label date; labels stay out of the evaluator.
              </li>
            </ul>
          </section>
          <ResetButton />
        </div>
      </div>

      <section className={`${cardClass} mt-6 p-6`}>
        <div className="flex flex-wrap items-start justify-between gap-3">
          <div>
            <p className={eyebrowClass}>Outcome labels</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
              Observed outcomes, not a stored oracle
            </h2>
          </div>
          <p className="text-xs text-slate-500">90-day maturity window · as-of label date</p>
        </div>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-500">
          Labels are derived from append-only <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">OutcomeEvent</code>{" "}
          rows as of a label date. A row is <span className="font-medium text-slate-700">unknown</span> while its window is
          open; unknown rows are excluded from bad-approval and false-rejection rates and are never counted as clean.
        </p>
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Label as of", dataset ? dateOnly(dataset.labelAsOf) : "—"],
            ["Labeled rows", dataset ? number(dataset.labeledRows) : "—"],
            ["Unknown rows", dataset ? number(dataset.unknownRows) : "—"],
            ["Coverage", dataset ? percent(dataset.coverage) : "—"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl bg-slate-50 p-4">
              <p className={eyebrowClass}>{label}</p>
              <p className="mt-2 text-sm font-semibold tabular-nums text-slate-900">{value}</p>
            </div>
          ))}
        </div>
        {partiallyLabeled ? (
          <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
            Partially labeled: {number(dataset.unknownRows)} rows are still inside the 90-day window. They are reported as
            unknown and excluded from label-dependent rates — not treated as clean.
          </p>
        ) : null}
      </section>

      <CalibrationPanel
        calibration={dataset?.calibration ?? null}
        riskEngineVersion={dataset?.riskEngineVersion ?? null}
        className="mt-6"
      />
    </div>
  );
}
