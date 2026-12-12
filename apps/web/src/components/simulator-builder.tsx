"use client";

import Link from "next/link";
import { useEffect, useMemo, useState, type FormEvent } from "react";
import type { Hit } from "@spendlab/domain/evaluator";
import { fetchPolicies, postJson } from "@/lib/client";
import type { HypotheticalEvaluationView, PolicyVersionView } from "@/lib/ui-types";
import {
  DEFAULT_BUILDER_FORM,
  buildEvaluationRequest,
  deriveOccurrence,
  type BuilderForm,
} from "@/lib/simulator-builder";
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
import { DecisionChecks } from "@/components/decision-checks";

type VersionOption = {
  policyId: string;
  policyName: string;
  version: PolicyVersionView;
};

const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];

/** Form keys whose value is free text. */
type TextField = {
  [K in keyof BuilderForm]: BuilderForm[K] extends string ? K : never;
}[keyof BuilderForm];

function Field({
  label,
  hint,
  children,
}: {
  label: string;
  hint?: string;
  children: React.ReactNode;
}) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <div className="mt-1">{children}</div>
      {hint ? <span className="mt-1 block text-[11px] text-slate-400">{hint}</span> : null}
    </label>
  );
}

function CheckField({
  label,
  checked,
  onChange,
}: {
  label: string;
  checked: boolean;
  onChange: (checked: boolean) => void;
}) {
  return (
    <label className="flex items-center gap-2 rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-700">
      <input
        type="checkbox"
        className="h-4 w-4 rounded border-slate-300"
        checked={checked}
        onChange={(event) => onChange(event.target.checked)}
      />
      {label}
    </label>
  );
}

/** One matched or suppressed hit, with its severity and values. */
function HitCard({ hit }: { hit: Hit }) {
  return (
    <li className="rounded-xl border border-slate-200 p-3 text-xs">
      <div className="flex items-center justify-between gap-2">
        <span className="font-semibold text-slate-900">{hit.label}</span>
        <span
          className={
            hit.severity === "deny"
              ? "font-semibold uppercase tracking-wide text-rose-600"
              : "font-semibold uppercase tracking-wide text-amber-600"
          }
        >
          {hit.severity}
        </span>
      </div>
      <p className="mt-1 leading-5 text-slate-500">{hit.message}</p>
      <p className="mt-1 font-mono text-[10px] text-slate-400">
        actual {String(hit.actual)} / threshold {String(hit.threshold)}
      </p>
    </li>
  );
}

/**
 * The hypothetical result: action, reason, matched and suppressed hits, and the
 * full check list, using the same `DecisionChecks` rendering as the simulator
 * drawer. Exported so the render test can mark up a decision without a server.
 */
export function BuilderResult({ result }: { result: HypotheticalEvaluationView }) {
  const { decision, policyVersion } = result;

  return (
    <div className="mt-5 space-y-5">
      <section className={`${cardClass} p-5`}>
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div>
            <p className={eyebrowClass}>Hypothetical result</p>
            <div className="mt-2 flex flex-wrap items-center gap-3">
              <ActionBadge action={decision.action} />
              <p className="text-lg font-semibold tracking-tight text-slate-950">{decision.reason}</p>
            </div>
            <p className="mt-2 flex flex-wrap gap-3 text-xs text-slate-500">
              <span>
                Policy version v{policyVersion.version} ({policyVersion.status})
              </span>
              <span>{decision.matched.length} matched</span>
              <span>{decision.suppressed.length} suppressed</span>
              <span>{decision.evaluations.length} checks</span>
              {decision.reviewTier ? <span>Tier {decision.reviewTier}</span> : null}
            </p>
          </div>
          <div className="rounded-xl bg-slate-50 px-3 py-2 text-right text-xs text-slate-500">
            In memory only
            <span className="mt-0.5 block text-[11px] text-slate-400">
              Reloading the page loses this result
            </span>
          </div>
        </div>
      </section>

      <div className="grid gap-5 lg:grid-cols-2">
        <section className={`${cardClass} p-5`}>
          <p className={eyebrowClass}>Matched hits</p>
          {decision.matched.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">
              No limit or rule fired: the transaction is within policy.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {decision.matched.map((hit) => (
                <HitCard key={hit.id} hit={hit} />
              ))}
            </ul>
          )}
        </section>

        <section className={`${cardClass} p-5`}>
          <p className={eyebrowClass}>Suppressed hits</p>
          {decision.suppressed.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">
              Nothing suppressed. The approved-vendor bypass only suppresses after-hours, weekend,
              foreign-merchant, and new-merchant reviews.
            </p>
          ) : (
            <ul className="mt-3 space-y-2">
              {decision.suppressed.map((hit) => (
                <HitCard key={hit.id} hit={hit} />
              ))}
            </ul>
          )}
        </section>
      </div>

      <section className={`${cardClass} p-5`}>
        <DecisionChecks decision={decision} showSuppressed={false} />
      </section>
    </div>
  );
}

/**
 * The single-transaction builder (`simulate-single-transaction`).
 *
 * It loads the policy versions the simulator uses, fills every `PolicyContext`
 * input, derives hour/day/weekend from the chosen occurrence time in UTC, and
 * posts one `POST /api/evaluate`. The response — action, reason, matched and
 * suppressed hits, and every check — lives only in this component's state: there
 * is no storage, no route write, and a reload starts from the defaults.
 */
export function SimulatorBuilder() {
  const [versions, setVersions] = useState<VersionOption[]>([]);
  const [versionId, setVersionId] = useState("");
  const [form, setForm] = useState<BuilderForm>(DEFAULT_BUILDER_FORM);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<HypotheticalEvaluationView | null>(null);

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
        if (active) setVersionId(active.id);
      })
      .catch((reason: unknown) => {
        if (!cancelled) setError(reason instanceof Error ? reason.message : "Could not load policies.");
      });
    return () => {
      cancelled = true;
    };
  }, []);

  const update = <K extends keyof BuilderForm>(key: K, value: BuilderForm[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const derived = useMemo(() => deriveOccurrence(form.occurredAt), [form.occurredAt]);

  const evaluate = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const built = buildEvaluationRequest(form, versionId);
    if (!built.ok) {
      setError(built.message);
      setResult(null);
      return;
    }

    setLoading(true);
    setError(null);
    try {
      const payload = await postJson<HypotheticalEvaluationView>("/api/evaluate", built.request);
      setResult(payload);
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Evaluation failed.");
      setResult(null);
    } finally {
      setLoading(false);
    }
  };

  const reset = () => {
    setForm(DEFAULT_BUILDER_FORM);
    setResult(null);
    setError(null);
  };

  const money = (key: TextField, label: string) => (
    <Field label={label}>
      <input
        className={inputClass}
        inputMode="decimal"
        value={form[key]}
        onChange={(event) => update(key, event.target.value)}
      />
    </Field>
  );

  return (
    <div>
      <PageHeader
        eyebrow="Simulator"
        title="Build one hypothetical transaction"
        description="Fill every policy input, derive the time fields from the occurrence timestamp, and evaluate one what-if transaction. Nothing is written: the result is held in this page and is lost on reload."
        actions={
          <Link className={buttonSecondaryClass} href="/simulator">
            Back to the replay
          </Link>
        }
      />

      <form className="space-y-5" onSubmit={evaluate}>
        <section className={`${cardClass} p-5`}>
          <p className={sectionTitleClass}>Policy and occurrence</p>
          <div className="mt-4 grid gap-4 lg:grid-cols-3">
            <Field label="Policy version">
              <select
                className={inputClass}
                value={versionId}
                onChange={(event) => setVersionId(event.target.value)}
              >
                {versions.length === 0 ? <option value="">Loading versions…</option> : null}
                {versions.map((option) => (
                  <option key={option.version.id} value={option.version.id}>
                    {option.policyName} · v{option.version.version} · {option.version.name} ({option.version.status})
                  </option>
                ))}
              </select>
            </Field>
            <Field label="Occurrence time (UTC)" hint="Hour, day of week, and weekend are derived.">
              <input
                className={inputClass}
                type="datetime-local"
                value={form.occurredAt}
                onChange={(event) => update("occurredAt", event.target.value)}
              />
            </Field>
            <Field label="Transaction id" hint="A hypothetical id; no row needs to exist.">
              <input
                className={inputClass}
                value={form.transactionId}
                onChange={(event) => update("transactionId", event.target.value)}
              />
            </Field>
          </div>
          <p className="mt-3 text-xs text-slate-500">
            {derived
              ? `Derived in UTC: ${String(derived.hourOfDay).padStart(2, "0")}:00 · ${
                  DAY_NAMES[derived.dayOfWeek]
                } · ${derived.isWeekend ? "weekend" : "weekday"}`
              : "Enter a valid occurrence time to derive the hour, day of week, and weekend flag."}
          </p>
        </section>

        <section className={`${cardClass} p-5`}>
          <p className={sectionTitleClass}>Amount and employee</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {money("amount", "Amount (USD)")}
            <Field label="Currency">
              <input
                className={inputClass}
                value={form.currency}
                onChange={(event) => update("currency", event.target.value)}
              />
            </Field>
            <Field label="Employee id">
              <input
                className={inputClass}
                value={form.employeeId}
                onChange={(event) => update("employeeId", event.target.value)}
              />
            </Field>
            <Field label="Employee name">
              <input
                className={inputClass}
                value={form.employeeName}
                onChange={(event) => update("employeeName", event.target.value)}
              />
            </Field>
            <Field label="Department id">
              <input
                className={inputClass}
                value={form.departmentId}
                onChange={(event) => update("departmentId", event.target.value)}
              />
            </Field>
            <Field label="Department name">
              <input
                className={inputClass}
                value={form.departmentName}
                onChange={(event) => update("departmentName", event.target.value)}
              />
            </Field>
            <Field label="Seniority">
              <input
                className={inputClass}
                value={form.seniority}
                onChange={(event) => update("seniority", event.target.value)}
              />
            </Field>
            <Field label="Employee country">
              <input
                className={inputClass}
                value={form.employeeCountry}
                onChange={(event) => update("employeeCountry", event.target.value)}
              />
            </Field>
          </div>
        </section>

        <section className={`${cardClass} p-5`}>
          <p className={sectionTitleClass}>Merchant</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            <Field label="Merchant id">
              <input
                className={inputClass}
                value={form.merchantId}
                onChange={(event) => update("merchantId", event.target.value)}
              />
            </Field>
            <Field label="Merchant name">
              <input
                className={inputClass}
                value={form.merchantName}
                onChange={(event) => update("merchantName", event.target.value)}
              />
            </Field>
            <Field label="Merchant category">
              <input
                className={inputClass}
                value={form.merchantCategory}
                onChange={(event) => update("merchantCategory", event.target.value)}
              />
            </Field>
            <Field label="Merchant country">
              <input
                className={inputClass}
                value={form.merchantCountry}
                onChange={(event) => update("merchantCountry", event.target.value)}
              />
            </Field>
          </div>
          <div className="mt-4 grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
            <CheckField
              label="Approved vendor"
              checked={form.approvedVendor}
              onChange={(checked) => update("approvedVendor", checked)}
            />
            <CheckField
              label="New merchant"
              checked={form.isNewMerchant}
              onChange={(checked) => update("isNewMerchant", checked)}
            />
            <CheckField
              label="Country mismatch"
              checked={form.countryMismatch}
              onChange={(checked) => update("countryMismatch", checked)}
            />
            <CheckField
              label="Story transaction"
              checked={form.isStory}
              onChange={(checked) => update("isStory", checked)}
            />
          </div>
        </section>

        <section className={`${cardClass} p-5`}>
          <p className={sectionTitleClass}>Spend aggregates</p>
          <p className="mt-1 text-xs text-slate-500">
            Monthly and category aggregates include the current amount, exactly as the stored feature
            row defines them.
          </p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-4">
            {money("employeeDailySpend", "Employee daily (USD)")}
            {money("employeeMonthlySpend", "Employee monthly (USD)")}
            {money("departmentMonthlySpend", "Department monthly (USD)")}
            {money("employeeCategoryMonthlySpend", "Category monthly (USD)")}
          </div>
        </section>

        <section className={`${cardClass} p-5`}>
          <p className={sectionTitleClass}>Velocity, duplicates, and behavior</p>
          <div className="mt-4 grid gap-4 sm:grid-cols-2 lg:grid-cols-5">
            <Field label="Transactions in 24h">
              <input
                className={inputClass}
                inputMode="numeric"
                value={form.employeeTxnCount24h}
                onChange={(event) => update("employeeTxnCount24h", event.target.value)}
              />
            </Field>
            <Field label="Transactions in 7d">
              <input
                className={inputClass}
                inputMode="numeric"
                value={form.employeeTxnCount7d}
                onChange={(event) => update("employeeTxnCount7d", event.target.value)}
              />
            </Field>
            <Field label="Merchant txns in 30d">
              <input
                className={inputClass}
                inputMode="numeric"
                value={form.employeeMerchantTxnCount30d}
                onChange={(event) => update("employeeMerchantTxnCount30d", event.target.value)}
              />
            </Field>
            <Field label="Duplicates in 48h">
              <input
                className={inputClass}
                inputMode="numeric"
                value={form.duplicateCount48h}
                onChange={(event) => update("duplicateCount48h", event.target.value)}
              />
            </Field>
            <Field label="Amount z-score">
              <input
                className={inputClass}
                inputMode="decimal"
                value={form.amountZscore}
                onChange={(event) => update("amountZscore", event.target.value)}
              />
            </Field>
          </div>
        </section>

        <div className="flex flex-wrap items-center gap-3">
          <button className={buttonPrimaryClass} type="submit" disabled={loading || !versionId}>
            {loading ? "Evaluating…" : "Evaluate transaction"}
          </button>
          <button className={buttonSecondaryClass} type="button" onClick={reset} disabled={loading}>
            Reset form
          </button>
          <span className="text-xs text-slate-500">
            One synchronous request. No transaction, feature row, or result is stored.
          </span>
        </div>
      </form>

      {error ? (
        <div className="mt-4 rounded-xl border border-rose-200 bg-rose-50 p-3 text-sm text-rose-700">
          {error}
        </div>
      ) : null}

      {loading ? (
        <div className={`${cardClass} mt-5 p-8 text-center`}>
          <div className="mx-auto h-7 w-7 animate-spin rounded-full border-2 border-slate-200 border-t-slate-900" />
          <p className="mt-4 text-sm font-semibold text-slate-900">Evaluating the hypothetical transaction</p>
          <p className="mt-1 text-xs text-slate-500">Pure evaluation of one policy context.</p>
        </div>
      ) : result ? (
        <BuilderResult result={result} />
      ) : (
        <div className={`${cardClass} mt-5 p-8 text-center`}>
          <p className="text-sm font-semibold text-slate-900">No result yet</p>
          <p className="mx-auto mt-1 max-w-md text-xs leading-5 text-slate-500">
            Fill the inputs above and evaluate to see the action, reason, matched and suppressed hits,
            and every check.
          </p>
        </div>
      )}
    </div>
  );
}
