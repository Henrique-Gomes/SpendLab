import { CalibrationPanel } from "@/components/calibration-panel";
import type { Calibration } from "@spendlab/domain/calibration";
import { getDataSummary, getSimoptHealth, listPolicies } from "@/lib/services";
import { dateOnly, money, number, percent } from "@/lib/format";
import { shortHash } from "@spendlab/domain/hash";
import { pipelinePanel } from "@/lib/pipeline";
import { ManualTransactionBuilder } from "@/components/manual-transaction-builder";
import { PipelinePanel } from "@/components/pipeline-panel";
import { ResetButton } from "@/components/reset-button";
import { MetricCard, PageHeader, cardClass, eyebrowClass, monoClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function DataPage() {
  // Three service reads: the dataset read model (analytics metadata, label
  // coverage, ledger totals, pipeline state), the policy versions the control
  // store holds, and simopt's own health for the queue probe the summary does not
  // expose. The web app has no database of its own after the split.
  //
  // Health is supplementary: the summary already fails when the analytics or
  // control store is unreadable, so a health failure (a transport hiccup, a body
  // an intermediary replaced) degrades the panel's store strip instead of
  // failing the page.
  const [summary, policies, health] = await Promise.all([
    getDataSummary(),
    listPolicies(),
    getSimoptHealth().catch(() => null),
  ]);

  const meta = summary.dataset;
  const labels = summary.labels;
  const ledger = summary.ledger;
  const pipeline = pipelinePanel(summary, health);
  const versionCount = policies.reduce((total, policy) => total + policy.versions.length, 0);
  const partiallyLabeled = labels !== null && labels.coverage < 1;

  /** A ledger total, or an em dash when the ledger is unknown. */
  const ledgerValue = (value: number | null): string => (value === null ? "—" : number(value));

  return (
    <div>
      <PageHeader
        eyebrow="Data"
        title="The sandbox dataset"
        description="One deterministic seed, one live feature table, and versioned policies. There are no dataset snapshots or result files."
      />

      <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
        <MetricCard
          label="Transactions"
          value={ledgerValue(ledger.transactions)}
          detail="Committed in the ledger"
        />
        <MetricCard
          label="Total spend"
          value={ledger.totalAmountCents === null ? "—" : money(ledger.totalAmountCents)}
          detail="Across all categories"
        />
        <MetricCard
          label="Employees"
          value={ledgerValue(ledger.employees)}
          detail={`${ledgerValue(ledger.merchants)} merchants`}
        />
        <MetricCard
          label="Policy versions"
          value={number(versionCount)}
          detail={`${number(policies.length)} policy`}
        />
      </div>

      {/* The anchor the manual transaction builder's "View the pipeline" links to. */}
      <div id="pipeline">
        <PipelinePanel view={pipeline} className="mt-6" />
      </div>

      {/* One real transaction through the ledger's intake (`manual-transaction`):
          the accepted response plus the pipeline numbers the 201 cannot know. */}
      <div className="mt-6">
        <ManualTransactionBuilder />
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
              ["Feature rows", number(summary.featureRows)],
              ["Seed", meta ? String(meta.seed) : "—"],
              ["Last transaction", meta?.lastTransactionAt ? dateOnly(meta.lastTransactionAt) : "—"],
              ["Fingerprint", meta ? shortHash(meta.fingerprint, 16) : "—"],
              ["Seeded at", ledger.seededAt ? dateOnly(ledger.seededAt) : "—"],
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
          Labels are the observed outcomes carried on each live feature row, read as of a label date. A row is{" "}
          <span className="font-medium text-slate-700">unknown</span> while its window is open; unknown rows are excluded
          from bad-approval and false-rejection rates and are never counted as clean.
        </p>
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          {[
            ["Label as of", labels ? dateOnly(labels.labelAsOf) : "—"],
            ["Labeled rows", labels ? number(labels.labeledRows) : "—"],
            ["Unknown rows", labels ? number(labels.unknownRows) : "—"],
            ["Coverage", labels ? percent(labels.coverage) : "—"],
          ].map(([label, value]) => (
            <div key={label} className="rounded-xl bg-slate-50 p-4">
              <p className={eyebrowClass}>{label}</p>
              <p className="mt-2 text-sm font-semibold tabular-nums text-slate-900">{value}</p>
            </div>
          ))}
        </div>
        {partiallyLabeled && labels !== null ? (
          <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
            Partially labeled: {number(labels.unknownRows)} rows are still inside the 90-day window. They are reported as
            unknown and excluded from label-dependent rates — not treated as clean.
          </p>
        ) : null}
      </section>

      <CalibrationPanel
        calibration={(meta?.calibration as unknown as Calibration | null) ?? null}
        riskEngineVersion={meta?.riskEngineVersion ?? null}
        className="mt-6"
      />
    </div>
  );
}
