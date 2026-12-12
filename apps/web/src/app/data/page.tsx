import { CalibrationPanel } from "@/components/calibration-panel";
import type { Calibration } from "@spendlab/domain/calibration";
import { getDataSummary, getSimoptHealth, listPolicies } from "@/lib/services";
import { dateOnly, money, number, percent } from "@/lib/format";
import { shortHash } from "@spendlab/domain/hash";
import { outcomeReplicaView } from "@/lib/outcome-feedback";
import { pipelinePanel } from "@/lib/pipeline";
import { ManualTransactionBuilder } from "@/components/manual-transaction-builder";
import { OutcomeFeedbackPanel } from "@/components/outcome-feedback";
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

      {/* The outcome half of the demo (`transaction-outcomes` phase 4): record an
          observation for a transaction, then watch the outcome replica's lag and
          the derived label coverage. The numbers above are the server-rendered
          read; the panel re-reads them on demand and never polls. */}
      <div className="mt-6">
        <OutcomeFeedbackPanel initial={outcomeReplicaView(summary)} />
      </div>

      <div className="mt-6 grid gap-6 lg:grid-cols-[1.2fr_0.8fr]">
        <section className={`${cardClass} p-6`}>
          <p className={eyebrowClass}>Feature table</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Live, not a snapshot</h2>
          <p className="mt-2 max-w-2xl text-sm leading-6 text-slate-500">
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">policyFeatureRow</code> holds one flat row per
            transaction — policy inputs and the report-only risk-engine fields, no label columns. The simulator and
            optimizer read rows at{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">occurredAt &lt;= asOf</code> and the current{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">featureVersion</code>, then join the
            append-only outcomes in{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">transaction_outcomes</code> to derive the
            labels. There is no datasetVersion column.
          </p>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            {[
              ["Feature version", meta?.featureVersion ?? "—"],
              ["Feature rows", number(summary.featureRows)],
              ["Outcome replica rows", number(summary.outcomeRows)],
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
                Seed once: 30,010 transactions and their feature rows, plus the outcome observations in the ledger
                source and their replica rows.
              </li>
              <li className="flex gap-3">
                <span className="mt-2 h-1.5 w-1.5 shrink-0 rounded-full bg-slate-900" />
                New rows append with the same schema; no per-row dataset version. Outcomes append; no feature-row
                rewrite.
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
              Derived at read time, not a stored oracle
            </h2>
          </div>
          <p className="text-xs text-slate-500">90-day maturity window · as-of label date</p>
        </div>
        <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-500">
          A label is a read-time view over the row&apos;s own observations in the{" "}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">transaction_outcomes</code> replica plus its
          occurrence time: <span className="font-medium text-slate-700">bad</span> when a bad observation was made at
          or before the label date, <span className="font-medium text-slate-700">clean</span> once the 90-day window
          elapses with no bad observation (an observation-free row is{" "}
          <code className="rounded bg-slate-100 px-1.5 py-0.5 text-xs">assumed_clean</code>), and{" "}
          <span className="font-medium text-slate-700">unknown</span> while the window is open. Unknown rows are
          excluded from bad-approval and false-rejection rates and are never counted as clean.
        </p>
        <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
          {[
            ["Label as of", labels ? dateOnly(labels.labelAsOf) : "—"],
            ["Labeled rows", labels ? number(labels.labeledRows) : "—"],
            ["Unknown rows", labels ? number(labels.unknownRows) : "—"],
            ["Coverage", labels ? percent(labels.coverage) : "—"],
            ["Outcome replica rows", number(summary.outcomeRows)],
            [
              "Outcome lag",
              pipeline.outcomes.lag === null ? "unmeasured" : number(pipeline.outcomes.lag),
            ],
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
        {pipeline.outcomes.status === "pending" ? (
          <p className="mt-4 rounded-xl border border-amber-200 bg-amber-50 p-3 text-xs leading-5 text-amber-800">
            Outcome replica behind:{" "}
            {pipeline.outcomes.lag === null ? "the lag is unmeasured" : `${number(pipeline.outcomes.lag)} source observations have no replica row`}
            . The labels above are the replica&apos;s view and can be stale until the outcome queue drains.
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
