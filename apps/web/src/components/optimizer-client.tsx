"use client";

import Link from "next/link";
import { useEffect, useMemo, useState } from "react";
import { useRouter } from "next/navigation";
import { fetchPolicies, postJson } from "@/lib/client";
import type { PolicyVersionView } from "@/lib/ui-types";
import type { OptimizerResult } from "@spendlab/optimizer/search";
import {
  OPTIMIZER_TARGETS,
  OPTIMIZER_TARGET_LABELS,
  targetUnit,
  type BadApprovalMeasure,
  type OptimizerTarget,
} from "@spendlab/optimizer/search";
import { DEFAULT_KNOB_IDS, KNOBS } from "@spendlab/optimizer/knobs";
import { classNames, money, number, percent } from "@/lib/format";
import type { Metrics } from "@spendlab/domain/metrics";
import { VersionDiffTable } from "@/components/version-diff";
import {
  ActionBadge,
  PageHeader,
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  inputClass,
  labelClass,
  sectionTitleClass,
} from "@/components/ui";

type VersionOption = {
  policyId: string;
  policyName: string;
  version: PolicyVersionView;
};

/**
 * The explicit version metadata an accepted optimizer candidate carries.
 *
 * Accepting creates one named draft at the selected policy; the operator can
 * change the label later by saving another version in the fixed-form editor. The
 * stable policy name is never sent or changed by this flow.
 */
export const OPTIMIZER_ACCEPT_VERSION_NAME = "Optimizer candidate";
export const OPTIMIZER_ACCEPT_VERSION_DESCRIPTION = "Accepted optimizer candidate";

function MetricRow({
  label,
  baseline,
  candidate,
  format,
}: {
  label: string;
  baseline: number;
  candidate: number;
  format: (value: number) => string;
}) {
  const delta = candidate - baseline;
  return (
    <tr className="border-b border-slate-100 last:border-0">
      <td className="px-4 py-3 text-sm text-slate-600">{label}</td>
      <td className="px-4 py-3 text-right text-sm tabular-nums text-slate-500">{format(baseline)}</td>
      <td className="px-4 py-3 text-right text-sm font-medium tabular-nums text-slate-900">{format(candidate)}</td>
      <td
        className={classNames(
          "px-4 py-3 text-right text-xs font-semibold tabular-nums",
          delta > 0 ? "text-rose-600" : delta < 0 ? "text-emerald-600" : "text-slate-400",
        )}
      >
        {delta > 0 ? "+" : ""}
        {format(delta)}
      </td>
    </tr>
  );
}

function metricTableRows(result: OptimizerResult) {
  const baseline: Metrics = result.baseline.all;
  const candidate: Metrics = result.candidate.all;
  return [
    { label: "Review rate", baseline: baseline.reviewRate, candidate: candidate.reviewRate, format: (value: number) => percent(value) },
    { label: "Bad approvals", baseline: baseline.badApprovalRate, candidate: candidate.badApprovalRate, format: (value: number) => percent(value) },
    { label: "Bad approval amount", baseline: baseline.badApprovalAmountCents, candidate: candidate.badApprovalAmountCents, format: (value: number) => money(value) },
    { label: "Allow rate", baseline: baseline.allowRate, candidate: candidate.allowRate, format: (value: number) => percent(value) },
    { label: "Deny rate", baseline: baseline.denyRate, candidate: candidate.denyRate, format: (value: number) => percent(value) },
    { label: "False rejections", baseline: baseline.falseRejectionRate, candidate: candidate.falseRejectionRate, format: (value: number) => percent(value) },
    { label: "Review cost", baseline: baseline.reviewCostCents, candidate: candidate.reviewCostCents, format: (value: number) => money(value) },
    { label: "Spend coverage", baseline: baseline.spendCoverage, candidate: candidate.spendCoverage, format: (value: number) => percent(value) },
  ];
}

/** The selected target's label, with its measure when it is bad approvals. */
function targetLabel(result: OptimizerResult): string {
  const label = OPTIMIZER_TARGET_LABELS[result.target];
  return result.target === "bad_approvals" ? `${label} (${result.badApprovalMeasure})` : label;
}

/** The selected target renders as a rate or as money. */
function targetFormat(result: OptimizerResult): (value: number) => string {
  return targetUnit(result.target, result.badApprovalMeasure) === "cents"
    ? (value: number) => money(value)
    : (value: number) => percent(value);
}

type OptimizerResultState = "already-optimal" | "feasible" | "best-effort";

function classifyOptimizerResult(result: OptimizerResult): OptimizerResultState {
  const unchangedBaseline =
    result.warnings.includes("BASELINE_RETURNED") &&
    result.flipped.total === 0 &&
    result.policyDiffs.length === 0;
  if (unchangedBaseline) return "already-optimal";
  return result.feasibility.feasible ? "feasible" : "best-effort";
}

export function OptimizerResultCard({
  result,
  accepting,
  onAccept,
}: {
  result: OptimizerResult;
  accepting: boolean;
  onAccept: () => void;
}) {
  const state = classifyOptimizerResult(result);
  const alreadyOptimal = state === "already-optimal";
  const formatTarget = targetFormat(result);
  const target = targetLabel(result);

  const eyebrow = alreadyOptimal ? "Already optimal" : state === "feasible" ? "Feasible candidate" : "Best effort";
  const heading = alreadyOptimal
    ? "Current policy is already optimal"
    : state === "feasible"
      ? "Guardrails hold"
      : "Guardrails not met";
  const tone =
    state === "best-effort" ? "border-amber-200 bg-amber-50" : "border-emerald-200 bg-emerald-50";

  return (
    <div className={classNames("rounded-2xl border p-5 shadow-sm", tone)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>{eyebrow}</p>
          <h2 className="mt-1 text-xl font-semibold tracking-tight text-slate-950">{heading}</h2>
          {alreadyOptimal ? (
            <>
              <p className="mt-1 text-xs text-slate-600">
                Score {result.score.baseline} / 100 · {result.policyDiffs.length} changes ·{" "}
                {number(result.flipped.total)} decisions flipped
              </p>
              <p className="mt-2 max-w-xl text-xs leading-5 text-slate-600">
                The search found no change to the selected knobs that improves{" "}
                {target.toLowerCase()} without breaking the caps, so the current policy is already optimal.
                There is no candidate to accept as a draft.
              </p>
            </>
          ) : (
            <p className="mt-1 text-xs text-slate-600">
              Score {result.score.candidate.toFixed(1)} / 100 · {result.budget.evaluations} evaluations ·{" "}
              {(result.budget.elapsedMs / 1000).toFixed(1)}s
            </p>
          )}
        </div>
        {alreadyOptimal ? null : (
          <button
            className={buttonPrimaryClass}
            type="button"
            onClick={onAccept}
            disabled={state !== "feasible" || accepting}
          >
            {accepting ? "Saving draft…" : "Accept as draft"}
          </button>
        )}
      </div>

      {alreadyOptimal ? (
        <details className="mt-4 rounded-xl border border-emerald-200 bg-white/70 px-4 py-3">
          <summary className="cursor-pointer text-[11px] font-semibold uppercase tracking-[0.12em] text-emerald-800">
            More details
          </summary>
          <dl className="mt-3 grid gap-2 text-[11px] leading-5 text-slate-600">
            <div className="flex gap-2">
              <dt className="w-28 shrink-0 font-semibold text-slate-500">Target</dt>
              <dd className="min-w-0">
                {target} · train {formatTarget(result.targetMetrics.train.baseline)} →{" "}
                {formatTarget(result.targetMetrics.train.candidate)} · validation{" "}
                {formatTarget(result.targetMetrics.validation.baseline)} →{" "}
                {formatTarget(result.targetMetrics.validation.candidate)}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-28 shrink-0 font-semibold text-slate-500">Warnings</dt>
              <dd className="min-w-0">{result.warnings.length > 0 ? result.warnings.join(", ") : "None"}</dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-28 shrink-0 font-semibold text-slate-500">Violations</dt>
              <dd className="min-w-0 text-rose-700">
                {result.feasibility.violations.length > 0 ? result.feasibility.violations.join(", ") : "None"}
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-28 shrink-0 font-semibold text-slate-500">Caps</dt>
              <dd className="min-w-0">
                Manual approvals ≤ +{percent(result.maxReviewRateRelative, 0)} relative · bad approvals ≤ +
                {percent(result.maxBadApprovalRelative, 0)} relative ({result.badApprovalMeasure}) · false
                rejections +{percent(result.maxFalseRejectionDelta, 0)}pp · denials +
                {percent(result.maxDenyRateDelta, 0)}pp
              </dd>
            </div>
            <div className="flex gap-2">
              <dt className="w-28 shrink-0 font-semibold text-slate-500">Budget</dt>
              <dd className="min-w-0">
                {result.budget.evaluations} / {result.budget.maxEvaluations} evaluations ·{" "}
                {(result.budget.elapsedMs / 1000).toFixed(1)}s of{" "}
                {(result.budget.maxWallClockMs / 1000).toFixed(0)}s ·{" "}
                {result.budget.exhausted ? "exhausted" : "not exhausted"}
              </dd>
            </div>
          </dl>
        </details>
      ) : (
        <>
          <div className="mt-4 grid gap-2 text-xs text-slate-600 sm:grid-cols-3">
            <span>
              {target} cut <strong>{percent(result.feasibility.trainTargetReduction)}</strong> train ·{" "}
              <strong>{percent(result.feasibility.validationTargetReduction)}</strong> validation
            </span>
            <span>
              {target}: <strong>{formatTarget(result.targetMetrics.train.baseline)}</strong> →{" "}
              <strong>{formatTarget(result.targetMetrics.train.candidate)}</strong> train
            </span>
            <span>
              Retained review cut <strong>{percent(result.feasibility.trainReviewReduction)}</strong> · changes{" "}
              <strong>{result.policyDiffs.length}</strong>
            </span>
          </div>
          {result.warnings.length > 0 ? (
            <p className="mt-3 text-[11px] text-slate-500">Warnings: {result.warnings.join(", ")}</p>
          ) : null}
          {result.feasibility.violations.length > 0 ? (
            <p className="mt-2 text-[11px] font-medium text-rose-700">
              Violations: {result.feasibility.violations.join(", ")}
            </p>
          ) : null}
        </>
      )}
    </div>
  );
}

export function OptimizerClient() {
  const router = useRouter();
  const [versions, setVersions] = useState<VersionOption[]>([]);
  const [baselineId, setBaselineId] = useState("");
  const [selectedKnobs, setSelectedKnobs] = useState<Set<string>>(() => new Set(DEFAULT_KNOB_IDS));
  const [target, setTarget] = useState<OptimizerTarget>("review_rate");
  const [badApprovalMeasure, setBadApprovalMeasure] = useState<BadApprovalMeasure>("rate");
  const [targetReviewReduction, setTargetReviewReduction] = useState(30);
  const [minimum, setMinimum] = useState(20);
  const [manualCap, setManualCap] = useState(5);
  const [badApproval, setBadApproval] = useState(5);
  const [falseRejection, setFalseRejection] = useState(1);
  const [denyRate, setDenyRate] = useState(1);
  const [seed, setSeed] = useState(1337);
  const [running, setRunning] = useState(false);
  const [accepting, setAccepting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<OptimizerResult | null>(null);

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
        if (active) setBaselineId(active.id);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "Could not load policies.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const selectedVersion = useMemo(
    () => versions.find((option) => option.version.id === baselineId),
    [baselineId, versions],
  );

  const toggleKnob = (id: string) => {
    setSelectedKnobs((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  /** The review target keeps the 20% review minimum; the other targets use 10%. */
  const selectTarget = (next: OptimizerTarget) => {
    setTarget(next);
    setMinimum(next === "review_rate" ? 20 : 10);
  };

  const run = async () => {
    if (!baselineId) return;
    if (selectedKnobs.size === 0) {
      setError("Select at least one knob.");
      return;
    }
    setRunning(true);
    setError(null);
    setResult(null);
    try {
      const reviewMinimum = target === "review_rate" ? minimum / 100 : 0.2;
      const objectiveMinimum = target === "review_rate" ? 0.1 : minimum / 100;
      const payload = await postJson<OptimizerResult>("/api/optimize", {
        baselineVersionId: baselineId,
        knobIds: [...selectedKnobs],
        target,
        badApprovalMeasure,
        targetReviewReduction: targetReviewReduction / 100,
        minReviewReduction: reviewMinimum,
        minObjectiveReduction: objectiveMinimum,
        maxReviewRateRelative: manualCap / 100,
        maxBadApprovalRelative: badApproval / 100,
        maxFalseRejectionDelta: falseRejection / 100,
        maxDenyRateDelta: denyRate / 100,
        seed,
        maxEvaluations: 300,
        maxWallClockMs: 20_000,
      });
      setResult(payload);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Optimization failed.");
    } finally {
      setRunning(false);
    }
  };

  const accept = async () => {
    if (!result || !selectedVersion) return;
    setAccepting(true);
    setError(null);
    try {
      const created = await postJson<{ version: { version: number } }>(
        `/api/policies/${selectedVersion.policyId}/versions`,
        {
          config: result.candidate.config,
          name: OPTIMIZER_ACCEPT_VERSION_NAME,
          description: OPTIMIZER_ACCEPT_VERSION_DESCRIPTION,
        },
      );
      router.push(`/policies/${selectedVersion.policyId}/v/${created.version.version}`);
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Could not save the candidate.");
    } finally {
      setAccepting(false);
    }
  };

  const resultState = result ? classifyOptimizerResult(result) : null;

  return (
    <div>
      <PageHeader
        eyebrow="Optimizer"
        title="Find a better policy, with caps"
        description="Pick one outcome to minimize — manual approvals, bad approvals, denials, or review cost — and hold the others under caps. A deterministic coordinate hill climb searches the training window, validates the finalists, and returns a proposal without changing the active policy."
        actions={
          <>
            <Link className={buttonSecondaryClass} href="/simulator">
              Simulate a version
            </Link>
            <button className={buttonPrimaryClass} onClick={run} disabled={running || !baselineId} type="button">
              {running ? "Searching…" : "Run optimizer"}
            </button>
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[0.9fr_1.1fr]">
        <section className={`${cardClass} p-5`}>
          <p className={eyebrowClass}>Baseline</p>
          <label className="mt-2 block">
            <span className={labelClass}>Policy version</span>
            <select
              className={`${inputClass} mt-1`}
              value={baselineId}
              onChange={(event) => setBaselineId(event.target.value)}
            >
              {versions.map((option) => (
                <option key={option.version.id} value={option.version.id}>
                  {option.policyName} · v{option.version.version} · {option.version.name} ({option.version.status})
                </option>
              ))}
            </select>
          </label>

          <div className="mt-6 flex items-center justify-between gap-3">
            <p className={sectionTitleClass}>Search knobs</p>
            <span className="text-xs text-slate-400">{selectedKnobs.size} selected</span>
          </div>
          <div className="scroll-area mt-3 max-h-[430px] space-y-2 overflow-y-auto pr-1">
            {KNOBS.map((knob) => (
              <label
                key={knob.id}
                className={classNames(
                  "flex cursor-pointer items-start gap-3 rounded-xl border p-3 transition",
                  selectedKnobs.has(knob.id)
                    ? "border-slate-300 bg-slate-50"
                    : "border-slate-200 bg-white hover:border-slate-300",
                )}
              >
                <input
                  type="checkbox"
                  className="mt-0.5 h-4 w-4 rounded border-slate-300"
                  checked={selectedKnobs.has(knob.id)}
                  onChange={() => toggleKnob(knob.id)}
                />
                <span className="min-w-0">
                  <span className="block text-sm font-medium text-slate-900">{knob.label}</span>
                  <span className="mt-0.5 block font-mono text-[10px] text-slate-400">{knob.id}</span>
                </span>
              </label>
            ))}
          </div>

          <div className="mt-6 grid grid-cols-2 gap-3">
            <label className="block">
              <span className={labelClass}>Optimize for</span>
              <select
                className={`${inputClass} mt-1`}
                value={target}
                onChange={(event) => selectTarget(event.target.value as OptimizerTarget)}
              >
                {OPTIMIZER_TARGETS.map((value) => (
                  <option key={value} value={value}>
                    {OPTIMIZER_TARGET_LABELS[value]}
                  </option>
                ))}
              </select>
            </label>
            <label className="block">
              <span className={labelClass}>Bad approvals as</span>
              <select
                className={`${inputClass} mt-1`}
                value={badApprovalMeasure}
                onChange={(event) => setBadApprovalMeasure(event.target.value as BadApprovalMeasure)}
              >
                <option value="rate">Rate</option>
                <option value="amount">Amount</option>
              </select>
            </label>
            <label className="block">
              <span className={labelClass}>Target review cut</span>
              <div className="relative mt-1">
                <input className={inputClass} type="number" min={1} max={90} value={targetReviewReduction} onChange={(event) => setTargetReviewReduction(Number(event.target.value))} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">%</span>
              </div>
            </label>
            <label className="block">
              <span className={labelClass}>
                {target === "review_rate" ? "Minimum review cut" : "Minimum target cut"}
              </span>
              <div className="relative mt-1">
                <input className={inputClass} type="number" min={1} max={90} value={minimum} onChange={(event) => setMinimum(Number(event.target.value))} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">%</span>
              </div>
            </label>
            <label className="block">
              <span className={labelClass}>Manual approvals cap</span>
              <div className="relative mt-1">
                <input className={inputClass} type="number" min={0} max={100} value={manualCap} onChange={(event) => setManualCap(Number(event.target.value))} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">%</span>
              </div>
            </label>
            <label className="block">
              <span className={labelClass}>Bad approvals cap</span>
              <div className="relative mt-1">
                <input className={inputClass} type="number" min={0} max={100} value={badApproval} onChange={(event) => setBadApproval(Number(event.target.value))} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">%</span>
              </div>
            </label>
            <label className="block">
              <span className={labelClass}>False rejection cap</span>
              <div className="relative mt-1">
                <input className={inputClass} type="number" min={0} max={10} value={falseRejection} onChange={(event) => setFalseRejection(Number(event.target.value))} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">pp</span>
              </div>
            </label>
            <label className="block">
              <span className={labelClass}>Deny rate cap</span>
              <div className="relative mt-1">
                <input className={inputClass} type="number" min={0} max={10} value={denyRate} onChange={(event) => setDenyRate(Number(event.target.value))} />
                <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">pp</span>
              </div>
            </label>
            <label className="block">
              <span className={labelClass}>Seed</span>
              <input className={`${inputClass} mt-1`} type="number" value={seed} onChange={(event) => setSeed(Number(event.target.value))} />
            </label>
          </div>
          <p className="mt-3 text-[11px] leading-5 text-slate-400">
            Caps are relative to the baseline: manual approvals +{manualCap}%, bad approvals ({badApprovalMeasure}) +
            {badApproval}%, false rejections +{falseRejection}pp, denials +{denyRate}pp. The target review cut is a
            displayed goal; the minimum decides feasibility. The search never sees the validation window.
          </p>
          <p className="mt-1 text-[11px] leading-5 text-slate-400">
            Review cost assumes $12 per manual review and $2 per automatic denial.
          </p>
          <button className={`${buttonPrimaryClass} mt-4 w-full`} onClick={run} disabled={running || !baselineId} type="button">
            {running ? "Searching…" : "Run optimizer"}
          </button>
          {error ? <p className="mt-3 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs text-rose-700">{error}</p> : null}
        </section>

        <section className="space-y-4">
          {running ? (
            <div className={`${cardClass} p-12 text-center`}>
              <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-slate-200 border-t-slate-900" />
              <p className="mt-4 text-sm font-semibold text-slate-900">Searching the policy space</p>
              <p className="mt-1 text-xs text-slate-500">Train-only hill climb · validation at the end · no background job.</p>
            </div>
          ) : null}

          {!result && !running ? (
            <div className={`${cardClass} p-12 text-center`}>
              <div className="mx-auto grid h-12 w-12 place-items-center rounded-2xl bg-slate-100 text-slate-400">◎</div>
              <p className="mt-4 text-sm font-semibold text-slate-900">A proposal, not an activation</p>
              <p className="mx-auto mt-1 max-w-md text-xs leading-5 text-slate-500">
                The optimizer returns a candidate config, metrics, a structural diff, and flips. Accepting it creates exactly one
                draft version.
              </p>
            </div>
          ) : null}

          {result ? (
            <>
              <OptimizerResultCard result={result} accepting={accepting} onAccept={accept} />

              <div className={`${cardClass} overflow-hidden`}>
                <div className="border-b border-slate-100 px-5 py-4">
                  <p className={eyebrowClass}>Full-data comparison</p>
                  <p className="mt-1 text-sm font-semibold text-slate-900">Baseline vs candidate</p>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full min-w-[560px] text-left">
                    <thead className="border-b border-slate-100 bg-slate-50/70 text-[11px] uppercase tracking-[0.12em] text-slate-400">
                      <tr>
                        <th className="px-4 py-3 font-semibold">Metric</th>
                        <th className="px-4 py-3 text-right font-semibold">Baseline</th>
                        <th className="px-4 py-3 text-right font-semibold">Candidate</th>
                        <th className="px-4 py-3 text-right font-semibold">Delta</th>
                      </tr>
                    </thead>
                    <tbody>
                      {metricTableRows(result).map((row) => (
                        <MetricRow key={row.label} {...row} />
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>

              <div>
                <div className="mb-3 flex items-end justify-between gap-3">
                  <div>
                    <p className={eyebrowClass}>Policy diff</p>
                    <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
                      {result.policyDiffs.length} parameters moved
                    </h2>
                  </div>
                  {selectedVersion ? (
                    <Link className="text-xs font-semibold text-slate-500 hover:text-slate-950" href={`/policies/${selectedVersion.policyId}/v/${selectedVersion.version.version}`}>
                      Open baseline
                    </Link>
                  ) : null}
                </div>
                <VersionDiffTable diffs={result.policyDiffs} />
              </div>

              <div className={`${cardClass} p-5`}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <p className={eyebrowClass}>Flips</p>
                    <p className="mt-1 text-sm font-semibold text-slate-900">
                      {number(result.flipped.total)} decisions changed
                    </p>
                  </div>
                  <div className="flex flex-wrap gap-3 text-xs">
                    <span className="inline-flex items-center gap-1.5">
                      <ActionBadge action="allow" size="sm" /> {number(result.flipped.toAllow)}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <ActionBadge action="review" size="sm" /> {number(result.flipped.toReview)}
                    </span>
                    <span className="inline-flex items-center gap-1.5">
                      <ActionBadge action="deny" size="sm" /> {number(result.flipped.toDeny)}
                    </span>
                  </div>
                </div>
                {result.flipped.sample.length > 0 ? (
                  <div className="mt-4 overflow-x-auto">
                    <table className="w-full min-w-[620px] text-left text-xs">
                      <thead className="border-b border-slate-100 text-[10px] uppercase tracking-[0.12em] text-slate-400">
                        <tr>
                          <th className="py-2 pr-3 font-semibold">Amount</th>
                          <th className="py-2 pr-3 font-semibold">Employee</th>
                          <th className="py-2 pr-3 font-semibold">Merchant</th>
                          <th className="py-2 pr-3 font-semibold">Change</th>
                          <th className="py-2 font-semibold">Reason</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {result.flipped.sample.slice(0, 6).map((flip) => (
                          <tr key={flip.transactionId}>
                            <td className="py-2.5 pr-3 font-medium tabular-nums text-slate-900">{money(flip.amountCents)}</td>
                            <td className="py-2.5 pr-3 text-slate-600">{flip.employeeName}</td>
                            <td className="py-2.5 pr-3 text-slate-600">{flip.merchantName}</td>
                            <td className="py-2.5 pr-3">
                              <span className="inline-flex items-center gap-1.5">
                                <ActionBadge action={flip.from} size="sm" />
                                <span className="text-slate-400">→</span>
                                <ActionBadge action={flip.to} size="sm" />
                              </span>
                            </td>
                            <td className="max-w-[250px] truncate py-2.5 text-slate-500">{flip.reason}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                ) : null}
              </div>

              {resultState === "already-optimal" ? null : (
                <p className="text-[11px] leading-5 text-slate-400">
                  Accept creates one draft version. It does not activate the policy. Re-simulate the draft to verify the full-data
                  result before activation.
                </p>
              )}
            </>
          ) : null}
        </section>
      </div>
    </div>
  );
}
