"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import type { PolicyConfig } from "@spendlab/domain/policy";
import { postJson } from "@/lib/client";
import {
  runVersionAction,
  versionActionState,
  type VersionSaveMode,
  type VersionSaveResponse,
} from "@/lib/policy-editor-action";
import { money, percent, classNames } from "@/lib/format";
import {
  VERSION_DESCRIPTION_MAX_LENGTH,
  VERSION_NAME_MAX_LENGTH,
} from "@/lib/version-metadata";
import {
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  inputClass,
  labelClass,
} from "@/components/ui";

function Toggle({
  checked,
  onChange,
  label,
  detail,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
  detail?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      onClick={() => onChange(!checked)}
      className="flex w-full items-center justify-between gap-4 rounded-xl border border-slate-200 bg-white px-4 py-3 text-left transition hover:border-slate-300"
    >
      <span>
        <span className="block text-sm font-medium text-slate-900">{label}</span>
        {detail ? <span className="mt-0.5 block text-xs leading-5 text-slate-500">{detail}</span> : null}
      </span>
      <span
        className={classNames(
          "relative h-6 w-11 shrink-0 rounded-full transition-colors",
          checked ? "bg-slate-900" : "bg-slate-200",
        )}
      >
        <span
          className={classNames(
            "absolute top-0.5 h-5 w-5 rounded-full bg-white shadow-sm transition-transform",
            checked ? "translate-x-5" : "translate-x-0.5",
          )}
        />
      </span>
    </button>
  );
}

function MoneyField({
  label,
  cents,
  onChange,
  hint,
}: {
  label: string;
  cents: number;
  onChange: (cents: number) => void;
  hint?: string;
}) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <div className="relative mt-1">
        <span className="pointer-events-none absolute left-3 top-1/2 -translate-y-1/2 text-sm text-slate-400">
          $
        </span>
        <input
          className={`${inputClass} pl-7`}
          type="number"
          min={0}
          step={50}
          value={Math.round(cents / 100)}
          onChange={(event) => onChange(Math.max(0, Math.round(Number(event.target.value || 0) * 100)))}
        />
      </div>
      {hint ? <span className="mt-1 block text-[11px] text-slate-400">{hint}</span> : null}
    </label>
  );
}

function NumberField({
  label,
  value,
  onChange,
  step = 1,
  min = 0,
  max,
  suffix,
}: {
  label: string;
  value: number;
  onChange: (value: number) => void;
  step?: number;
  min?: number;
  max?: number;
  suffix?: string;
}) {
  return (
    <label className="block">
      <span className={labelClass}>{label}</span>
      <div className="relative mt-1">
        <input
          className={inputClass}
          type="number"
          step={step}
          min={min}
          max={max}
          value={value}
          onChange={(event) => onChange(Number(event.target.value))}
        />
        {suffix ? (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-slate-400">
            {suffix}
          </span>
        ) : null}
      </div>
    </label>
  );
}

export function PolicyEditor({
  policyId,
  policyName,
  versionNumber,
  status,
  initialConfig,
  initialVersionName,
  initialVersionDescription,
}: {
  policyId: string;
  policyName: string;
  versionNumber: number;
  status: string;
  initialConfig: PolicyConfig;
  /** The opened version's metadata: prefilled for the next draft. */
  initialVersionName: string;
  initialVersionDescription: string | null;
}) {
  const router = useRouter();
  const [config, setConfig] = useState<PolicyConfig>(() => structuredClone(initialConfig));
  const [versionName, setVersionName] = useState(initialVersionName);
  const [versionDescription, setVersionDescription] = useState(initialVersionDescription ?? "");
  const [pending, setPending] = useState<VersionSaveMode | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [nameError, setNameError] = useState<string | null>(null);
  const [descriptionError, setDescriptionError] = useState<string | null>(null);

  const updateLimits = (key: keyof PolicyConfig["limits"], value: number) => {
    setConfig((current) => ({ ...current, limits: { ...current.limits, [key]: value } }));
  };
  const updateRules = <K extends keyof PolicyConfig["rules"]>(
    key: K,
    value: PolicyConfig["rules"][K],
  ) => {
    setConfig((current) => ({ ...current, rules: { ...current.rules, [key]: value } }));
  };

  /**
   * Run one of the two save actions.
   *
   * `runVersionAction` owns the contract: it validates the version metadata,
   * asks for confirmation for Save and Activate only, posts `{ config, name,
   * description }` to the matching endpoint, and redirects on success (the new
   * active version for Save and Activate, the policy detail for the draft). On a
   * failure nothing is redirected and the message is shown here; on a metadata
   * problem the field error is shown next to the input.
   */
  const submit = async (mode: VersionSaveMode) => {
    setError(null);
    setNameError(null);
    setDescriptionError(null);
    setPending(mode);
    try {
      const outcome = await runVersionAction({
        policyId,
        mode,
        config,
        versionName,
        versionDescription,
        confirm: (message) => window.confirm(message),
        post: (path, payload) => postJson<VersionSaveResponse>(path, payload),
        navigate: (path) => {
          router.push(path);
          router.refresh();
        },
      });
      if (outcome.kind === "invalid") {
        if (outcome.field === "name") {
          setNameError(outcome.error);
        } else {
          setDescriptionError(outcome.error);
        }
      } else if (outcome.kind === "failed") {
        setError(outcome.error);
      }
    } finally {
      setPending(null);
    }
  };

  const draftAction = versionActionState("draft", pending);
  const activateAction = versionActionState("activate", pending);

  return (
    <div className="grid gap-6 lg:grid-cols-[1fr_340px]">
      <div className="space-y-5">
        <section className={`${cardClass} p-6`}>
          <p className={eyebrowClass}>Version details</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
            Name this version
          </h2>
          <p className="mt-1 text-sm leading-6 text-slate-500">
            The version name and description travel with the configuration. The stable policy name
            identifies the policy and does not change when you save a version.
          </p>
          <div className="mt-4 rounded-xl border border-slate-200 bg-slate-50 px-4 py-3">
            <p className={labelClass}>Policy</p>
            <p className="mt-1 text-sm font-semibold text-slate-900">{policyName}</p>
            <p className="mt-0.5 text-[11px] text-slate-400">
              Stable policy name · set at creation/seed · read-only
            </p>
          </div>
          <div className="mt-4 grid gap-4">
            <label className="block">
              <span className={labelClass}>Version name</span>
              <input
                className={`${inputClass} mt-1${nameError ? " border-rose-300" : ""}`}
                type="text"
                value={versionName}
                maxLength={VERSION_NAME_MAX_LENGTH}
                aria-label="Version name"
                aria-invalid={nameError !== null}
                onChange={(event) => {
                  setVersionName(event.target.value);
                  setNameError(null);
                }}
              />
              <span className="mt-1 flex justify-between gap-3 text-[11px] text-slate-400">
                <span>Required · 1–{VERSION_NAME_MAX_LENGTH} characters</span>
                <span className="tabular-nums">{versionName.trim().length}</span>
              </span>
              {nameError ? (
                <span role="alert" className="mt-1 block text-[11px] font-medium text-rose-700">
                  {nameError}
                </span>
              ) : null}
            </label>
            <label className="block">
              <span className={labelClass}>Version description</span>
              <textarea
                className={`${inputClass} mt-1 min-h-20${descriptionError ? " border-rose-300" : ""}`}
                value={versionDescription}
                maxLength={VERSION_DESCRIPTION_MAX_LENGTH}
                aria-label="Version description"
                aria-invalid={descriptionError !== null}
                onChange={(event) => {
                  setVersionDescription(event.target.value);
                  setDescriptionError(null);
                }}
              />
              <span className="mt-1 flex justify-between gap-3 text-[11px] text-slate-400">
                <span>Optional · at most {VERSION_DESCRIPTION_MAX_LENGTH} characters</span>
                <span className="tabular-nums">{versionDescription.trim().length}</span>
              </span>
              {descriptionError ? (
                <span role="alert" className="mt-1 block text-[11px] font-medium text-rose-700">
                  {descriptionError}
                </span>
              ) : null}
            </label>
          </div>
        </section>

        <section className={`${cardClass} p-6`}>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div>
              <p className={eyebrowClass}>Limits</p>
              <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Caps and review bands</h2>
            </div>
            <span className="rounded-full bg-slate-100 px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-500">
              {status}
            </span>
          </div>
          <div className="mt-5 grid gap-4 sm:grid-cols-2">
            <MoneyField
              label="Per-transaction cap"
              cents={config.limits.perTransactionCents}
              onChange={(value) => updateLimits("perTransactionCents", value)}
              hint="Hard deny above this amount."
            />
            <MoneyField
              label="Employee monthly cap"
              cents={config.limits.employeeMonthlyCents}
              onChange={(value) => updateLimits("employeeMonthlyCents", value)}
              hint="Inclusive of the current transaction."
            />
            <MoneyField
              label="Department monthly cap"
              cents={config.limits.departmentMonthlyCents}
              onChange={(value) => updateLimits("departmentMonthlyCents", value)}
              hint="Department-level budget guard."
            />
            <MoneyField
              label="Employee category monthly cap"
              cents={config.limits.employeeCategoryMonthlyCents}
              onChange={(value) => updateLimits("employeeCategoryMonthlyCents", value)}
              hint="Per employee, per merchant category."
            />
            <div className="sm:col-span-2">
              <NumberField
                label="Near-cap review band"
                value={Number((config.limits.nearCapPct * 100).toFixed(2))}
                onChange={(value) => updateLimits("nearCapPct", Math.max(0.01, value / 100))}
                step={1}
                min={1}
                max={50}
                suffix="%"
              />
              <p className="mt-1 text-[11px] text-slate-400">
                A transaction at {percent(config.limits.nearCapPct, 0)} below a cap goes to review.
              </p>
            </div>
          </div>
        </section>

        <section className={`${cardClass} p-6`}>
          <p className={eyebrowClass}>Rules</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Review triggers</h2>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            <Toggle
              checked={config.rules.afterHours}
              onChange={(value) => updateRules("afterHours", value)}
              label="After hours"
              detail="Before 07:00 / after 19:59 UTC"
            />
            <Toggle
              checked={config.rules.weekend}
              onChange={(value) => updateRules("weekend", value)}
              label="Weekend"
              detail="Saturday and Sunday"
            />
            <Toggle
              checked={config.rules.foreignMerchant}
              onChange={(value) => updateRules("foreignMerchant", value)}
              label="Foreign merchant"
              detail="Merchant country ≠ employee country"
            />
            <Toggle
              checked={config.rules.newMerchant}
              onChange={(value) => updateRules("newMerchant", value)}
              label="New merchant"
              detail="First purchase at a merchant"
            />
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-3">
              <Toggle
                checked={config.rules.velocity.enabled}
                onChange={(value) =>
                  updateRules("velocity", { ...config.rules.velocity, enabled: value })
                }
                label="Velocity"
                detail="Review frequent purchases for the same employee."
              />
            </div>
            <NumberField
              label="Max in 24h"
              value={config.rules.velocity.max24h}
              onChange={(value) => updateRules("velocity", { ...config.rules.velocity, max24h: value })}
              step={1}
              min={1}
              max={50}
            />
            <NumberField
              label="Max in 7d"
              value={config.rules.velocity.max7d}
              onChange={(value) => updateRules("velocity", { ...config.rules.velocity, max7d: value })}
              step={1}
              min={1}
              max={200}
            />
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-3">
              <Toggle
                checked={config.rules.duplicate.enabled}
                onChange={(value) =>
                  updateRules("duplicate", { ...config.rules.duplicate, enabled: value })
                }
                label="Duplicate charge"
                detail="Same employee, merchant, and amount within 48h."
              />
            </div>
            <NumberField
              label="Prior duplicates"
              value={config.rules.duplicate.threshold}
              onChange={(value) =>
                updateRules("duplicate", { ...config.rules.duplicate, threshold: value })
              }
              step={1}
              min={1}
              max={10}
            />
          </div>

          <div className="mt-5 grid gap-4 sm:grid-cols-3">
            <div className="sm:col-span-3">
              <Toggle
                checked={config.rules.outlier.enabled}
                onChange={(value) => updateRules("outlier", { ...config.rules.outlier, enabled: value })}
                label="Amount outlier"
                detail="Review amounts far from the employee's category history."
              />
            </div>
            <NumberField
              label="Z-score threshold"
              value={config.rules.outlier.zscore}
              onChange={(value) => updateRules("outlier", { ...config.rules.outlier, zscore: value })}
              step={0.5}
              min={1}
              max={5}
            />
          </div>

          <div className="mt-5">
            <Toggle
              checked={config.exceptions.approvedVendorBypass}
              onChange={(value) =>
                setConfig((current) => ({
                  ...current,
                  exceptions: { ...current.exceptions, approvedVendorBypass: value },
                }))
              }
              label="Approved-vendor bypass"
              detail="Suppresses time, country, and new-merchant reviews for approved vendors."
            />
          </div>

          <div className="mt-5 rounded-xl border border-slate-200 bg-slate-50 p-4">
            <p className={labelClass}>Denied categories</p>
            <div className="mt-2 flex flex-wrap gap-2">
              {config.categories.blocked.map((category) => (
                <span
                  key={category}
                  className="rounded-full border border-rose-200 bg-white px-2.5 py-1 text-xs font-semibold capitalize text-rose-700"
                >
                  {category}
                </span>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-5 text-slate-500">
              Category blocks are fixed by the policy schema and are not optimizer knobs.
            </p>
          </div>
        </section>
      </div>

      <aside className="space-y-4">
        <section className={`${cardClass} p-6`}>
          <p className={eyebrowClass}>Save behavior</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
            Draft or live in one step
          </h2>
          <p className="mt-2 text-sm leading-6 text-slate-500">
            Both actions create a new immutable version with the name and description above; no
            existing version is overwritten and the policy name never changes. A draft waits for
            activation; Save and Activate makes this configuration the live policy immediately and
            archives the current active version.
          </p>
          <dl className="mt-4 space-y-2 border-t border-slate-100 pt-4 text-xs">
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Policy</dt>
              <dd className="font-medium text-slate-800">{policyName}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Editing</dt>
              <dd className="font-medium text-slate-800">v{versionNumber}</dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">New version name</dt>
              <dd className="max-w-[10rem] truncate font-medium text-slate-800">
                {versionName.trim() || "—"}
              </dd>
            </div>
            <div className="flex justify-between gap-3">
              <dt className="text-slate-500">Per-transaction</dt>
              <dd className="font-medium text-slate-800">{money(config.limits.perTransactionCents)}</dd>
            </div>
          </dl>
          {error ? (
            <p
              role="alert"
              className="mt-4 rounded-lg border border-rose-200 bg-rose-50 p-3 text-xs font-medium text-rose-700"
            >
              {error}
            </p>
          ) : null}
          <div className="mt-5 flex flex-col gap-2">
            <button
              className={buttonPrimaryClass}
              type="button"
              onClick={() => void submit("draft")}
              disabled={draftAction.disabled}
            >
              {draftAction.label}
            </button>
            <button
              className={buttonSecondaryClass}
              type="button"
              onClick={() => void submit("activate")}
              disabled={activateAction.disabled}
            >
              {activateAction.label}
            </button>
            <p className="text-center text-[11px] leading-4 text-slate-400">
              Save and Activate asks for confirmation: the current active version is archived and
              this configuration goes live.
            </p>
            <button
              className={buttonSecondaryClass}
              type="button"
              onClick={() => {
                setConfig(structuredClone(initialConfig));
                setVersionName(initialVersionName);
                setVersionDescription(initialVersionDescription ?? "");
                setError(null);
                setNameError(null);
                setDescriptionError(null);
              }}
              disabled={pending !== null}
            >
              Reset changes
            </button>
            <Link className="text-center text-xs font-semibold text-slate-500 hover:text-slate-950" href={`/policies/${policyId}`}>
              Cancel
            </Link>
          </div>
        </section>

        <section className={`${cardClass} p-5`}>
          <p className="text-xs leading-5 text-slate-500">
            The optimizer can propose this same config shape. Accepting a candidate creates a draft through{" "}
            <code className="text-[11px] text-slate-600">POST /api/policies/:id/versions</code>; it never
            activates and no `Run` record is created.
          </p>
        </section>
      </aside>
    </div>
  );
}
