import { prisma } from "@/lib/db";
import { dateOnly, money, number } from "@/lib/format";
import { shortHash } from "@/lib/hash";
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
                Runs pin the cutoff and feature version; labels stay out of the evaluator.
              </li>
            </ul>
          </section>
          <ResetButton />
        </div>
      </div>
    </div>
  );
}
