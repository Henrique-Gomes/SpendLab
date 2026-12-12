"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { fetchPolicies, postJson } from "@/lib/client";
import type { PolicyVersionView, SimulationView } from "@/lib/ui-types";
import { dateOnly, dateTime, money, number, percent } from "@/lib/format";
import { coverageDetail } from "@/lib/outcome-view";
import type { Metrics } from "@spendlab/domain/metrics";
import {
  ActionBadge,
  MetricCard,
  PageHeader,
  RateBar,
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  inputClass,
  labelClass,
  sectionTitleClass,
} from "@/components/ui";
import { DecisionTable } from "@/components/decision-table";

type VersionOption = {
  policyId: string;
  policyName: string;
  version: PolicyVersionView;
};

function deltaDetail(
  candidate: number,
  baseline: number | undefined,
  format: (value: number) => string,
): string | undefined {
  if (baseline === undefined) return undefined;
  const delta = candidate - baseline;
  return `vs baseline ${delta >= 0 ? "+" : ""}${format(delta)}`;
}

export function SimulatorClient() {
  const [versions, setVersions] = useState<VersionOption[]>([]);
  const [versionId, setVersionId] = useState("");
  const [baselineId, setBaselineId] = useState("");
  const [from, setFrom] = useState("2025-01-01");
  const [to, setTo] = useState("2025-11-30");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SimulationView | null>(null);

  useEffect(() => {
    let cancelled = false;
    fetchPolicies()
      .then((policies) => {
        if (cancelled) return;
        const options: VersionOption[] = policies.flatMap((policy) =>
          policy.versions.map((version) => ({
            policyId: policy.id,
            policyName: policy.name,
            version,
          })),
        );
        setVersions(options);
        const active =
          options.find((option) => option.version.id === policies[0]?.activeVersionId)?.version ??
          options[0]?.version;
        if (active) {
          setVersionId(active.id);
          setBaselineId(active.id);
        }
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "Could not load policies.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selected = useMemo(() => versions.find((option) => option.version.id === versionId), [versionId, versions]);
  const selectedBaseline = useMemo(
    () => versions.find((option) => option.version.id === baselineId),
    [baselineId, versions],
  );

  const run = async () => {
    if (!versionId) return;
    setLoading(true);
    setError(null);
    try {
      const payload = await postJson<SimulationView>("/api/simulate", {
        policyVersionId: versionId,
        baselineVersionId: baselineId || null,
        from: `${from}T00:00:00.000Z`,
        to: `${to}T23:59:59.999Z`,
      });
      setResult(payload);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Simulation failed.");
    } finally {
      setLoading(false);
    }
  };

  const baselineMetrics: Metrics | undefined =
    result?.baselineMetrics && result.baselineVersion?.id !== result.policyVersion.id
      ? result.baselineMetrics
      : undefined;

  return (
    <div>
      <PageHeader
        eyebrow="Simulator"
        title="Replay a policy over real history"
        description="Every decision is a pure function of the seeded feature row and the selected policy version. Nothing is written; refreshing loses the result."
        actions={
          <>
            <Link className={buttonSecondaryClass} href="/simulator/one">
              Build one transaction
            </Link>
            <Link className={buttonSecondaryClass} href="/optimizer">
              Optimize instead
            </Link>
            <button className={buttonPrimaryClass} onClick={run} disabled={loading || !versionId} type="button">
              {loading ? "Replaying…" : "Run simulation"}
            </button>
          </>
        }
      />

      <section className={`${cardClass} p-5`}>
        <div className="grid gap-4 lg:grid-cols-[1.4fr_1.4fr_0.8fr_0.8fr_auto] lg:items-end">
          <label className="block">
            <span className={labelClass}>Policy version</span>
            <select
              className={`${inputClass} mt-1`}
              value={versionId}
              onChange={(event) => setVersionId(event.target.value)}
            >
              {versions.map((option) => (
                <option key={option.version.id} value={option.version.id}>
                  {option.policyName} · v{option.version.version} · {option.version.name} ({option.version.status})
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={labelClass}>Baseline for comparison</span>
            <select
              className={`${inputClass} mt-1`}
              value={baselineId}
              onChange={(event) => setBaselineId(event.target.value)}
            >
              <option value="">No baseline</option>
              {versions.map((option) => (
                <option key={option.version.id} value={option.version.id}>
                  {option.policyName} · v{option.version.version} · {option.version.name}
                </option>
              ))}
            </select>
          </label>
          <label className="block">
            <span className={labelClass}>From</span>
            <input className={`${inputClass} mt-1`} type="date" value={from} onChange={(event) => setFrom(event.target.value)} />
          </label>
          <label className="block">
            <span className={labelClass}>To</span>
            <input className={`${inputClass} mt-1`} type="date" value={to} onChange={(event) => setTo(event.target.value)} />
          </label>
          <button className={buttonPrimaryClass} onClick={run} disabled={loading || !versionId} type="button">
            {loading ? "Running…" : "Run"}
          </button>
        </div>

        {error ? (
          <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">{error}</div>
        ) : null}

        {selected && selectedBaseline && selectedBaseline.version.id !== selected.version.id ? (
          <p className="mt-3 text-xs text-slate-500">
            Comparing v{selected.version.version} against v{selectedBaseline.version.version}. Flips are directional.
          </p>
        ) : null}
      </section>

      {loading ? (
        <div className={`${cardClass} mt-5 p-12 text-center`}>
          <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-slate-200 border-t-slate-900" />
          <p className="mt-4 text-sm font-semibold text-slate-900">Evaluating 30,010 transactions</p>
          <p className="mt-1 text-xs text-slate-500">One synchronous request. No run record, no polling.</p>
        </div>
      ) : null}

      {result ? (
        <div className="mt-5 space-y-5">
          <div className="flex flex-wrap items-end justify-between gap-3">
            <div>
              <p className={eyebrowClass}>Run result</p>
              <h2 className="mt-1 text-xl font-semibold tracking-tight text-slate-950">
                v{result.policyVersion.version} · {number(result.dataset.rows)} decisions
              </h2>
              <p className="mt-1 text-xs text-slate-500">
                {result.dataset.featureVersion} · {result.dataset.fingerprint.slice(0, 10)} · as of{" "}
                {dateOnly(result.dataset.asOf)} · labels as of {dateOnly(result.dataset.labelAsOf)}
              </p>
              {/* The response reports both streams and the derived coverage: the
                  labels in the decisions below are the outcome replica's view at
                  the label date, not stored feature-row columns. */}
              <p className="mt-1 text-[11px] leading-5 text-slate-500">
                {coverageDetail(result.dataset)} · derived from the outcome replica · transaction lag{" "}
                {result.dataset.lag === null ? "unmeasured" : number(result.dataset.lag)} · outcome lag{" "}
                {result.dataset.outcomeLag === null ? "unmeasured" : number(result.dataset.outcomeLag)} · outcome
                watermark{" "}
                {result.dataset.outcomeIngest.updatedAt
                  ? dateTime(result.dataset.outcomeIngest.updatedAt)
                  : "—"}
              </p>
            </div>
            <div className="flex flex-wrap gap-2">
              {selected ? (
                <Link className={buttonSecondaryClass} href={`/policies/${selected.policyId}/v/${selected.version.version}`}>
                  Edit v{selected.version.version}
                </Link>
              ) : null}
              <Link className={buttonPrimaryClass} href="/optimizer">
                Optimize this policy
              </Link>
            </div>
          </div>

          <div className="grid gap-4 sm:grid-cols-2 xl:grid-cols-4">
            <MetricCard
              label="Review rate"
              value={percent(result.metrics.reviewRate)}
              detail={
                baselineMetrics
                  ? deltaDetail(result.metrics.reviewRate, baselineMetrics.reviewRate, (value) =>
                      `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`,
                    )
                  : `${number(result.metrics.review)} reviews`
              }
              tone="amber"
            />
            <MetricCard
              label="Auto-approval"
              value={percent(result.metrics.allowRate)}
              detail={
                baselineMetrics
                  ? deltaDetail(result.metrics.allowRate, baselineMetrics.allowRate, (value) =>
                      `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`,
                    )
                  : `${number(result.metrics.allow)} allowed`
              }
              tone="emerald"
            />
            <MetricCard
              label="Bad approvals"
              value={percent(result.metrics.badApprovalRate)}
              detail={
                baselineMetrics
                  ? deltaDetail(result.metrics.badApprovalRate, baselineMetrics.badApprovalRate, (value) =>
                      `${value >= 0 ? "+" : ""}${(value * 100).toFixed(1)} pp`,
                    )
                  : `${number(result.metrics.badApprovals)} allowed bad-outcome txns`
              }
              tone="rose"
            />
            <MetricCard
              label="Review cost"
              value={money(result.metrics.reviewCostCents)}
              detail={`${number(result.metrics.review)} reviews · ${number(result.metrics.deny)} denials`}
              tone="indigo"
            />
          </div>

          <div className="grid gap-4 lg:grid-cols-[1.4fr_0.6fr]">
            <section className={`${cardClass} p-5`}>
              <div className="flex items-center justify-between gap-3">
                <p className={sectionTitleClass}>Decision mix</p>
                <p className="text-xs text-slate-500">
                  {number(result.metrics.total)} total · {percent(result.metrics.reviewPrecision)} review precision
                </p>
              </div>
              <div className="mt-4">
                <RateBar allow={result.metrics.allowRate} review={result.metrics.reviewRate} deny={result.metrics.denyRate} />
              </div>
              <div className="mt-3 flex flex-wrap gap-4 text-xs font-medium text-slate-500">
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-emerald-500" /> Allow {number(result.metrics.allow)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-amber-400" /> Review {number(result.metrics.review)}
                </span>
                <span className="inline-flex items-center gap-1.5">
                  <span className="h-2 w-2 rounded-full bg-rose-500" /> Deny {number(result.metrics.deny)}
                </span>
              </div>
            </section>

            <section className={`${cardClass} p-5`}>
              <p className={eyebrowClass}>Top reasons</p>
              <div className="mt-3 space-y-2">
                {result.metrics.topReasons.slice(0, 5).map((reason) => (
                  <div key={reason.id} className="flex items-center justify-between gap-3 text-xs">
                    <span className="text-slate-600">{reason.label}</span>
                    <span className="font-semibold tabular-nums text-slate-900">{number(reason.count)}</span>
                  </div>
                ))}
              </div>
            </section>
          </div>

          {baselineMetrics ? (
            <section className={`${cardClass} p-5`}>
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <p className={eyebrowClass}>Changes vs baseline</p>
                  <p className="mt-1 text-sm font-semibold text-slate-900">
                    {number(result.flips.total)} decisions changed
                  </p>
                </div>
                <div className="flex flex-wrap gap-3 text-xs">
                  <span className="inline-flex items-center gap-1.5">
                    <ActionBadge action="allow" size="sm" /> {number(result.flips.toAllow)} to allow
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <ActionBadge action="review" size="sm" /> {number(result.flips.toReview)} to review
                  </span>
                  <span className="inline-flex items-center gap-1.5">
                    <ActionBadge action="deny" size="sm" /> {number(result.flips.toDeny)} to deny
                  </span>
                </div>
              </div>
              {result.flips.sample.length > 0 ? (
                <div className="mt-4 grid gap-2 md:grid-cols-2">
                  {result.flips.sample.slice(0, 4).map((flip) => (
                    <div key={flip.transactionId} className="rounded-xl border border-slate-200 p-3 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-medium text-slate-900">{money(flip.amountCents)}</span>
                        <span className="inline-flex items-center gap-1.5">
                          <ActionBadge action={flip.from} size="sm" />
                          <span className="text-slate-400">→</span>
                          <ActionBadge action={flip.to} size="sm" />
                        </span>
                      </div>
                      <p className="mt-1 truncate text-slate-500">
                        {flip.employeeName} · {flip.merchantName}
                      </p>
                      <p className="mt-1 line-clamp-1 text-slate-400">{flip.reason}</p>
                    </div>
                  ))}
                </div>
              ) : null}
            </section>
          ) : null}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <p className={eyebrowClass}>Decision explorer</p>
              <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
                Every transaction, explained
              </h2>
            </div>
            <p className="text-xs text-slate-500">Click a row to replay its full check list.</p>
          </div>
          <DecisionTable decisions={result.decisions} policyVersionId={result.policyVersion.id} />
        </div>
      ) : !loading ? (
        <div className={`${cardClass} mt-5 p-12 text-center`}>
          <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-slate-100 text-slate-400">
            ▶
          </div>
          <p className="mt-4 text-sm font-semibold text-slate-900">Pick a version and run</p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-5 text-slate-500">
            The simulator evaluates the full seeded history. Select a baseline to see flips, or run a draft and compare it.
          </p>
        </div>
      ) : null}
    </div>
  );
}
