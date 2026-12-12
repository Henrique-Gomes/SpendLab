import type { Action } from "@spendlab/domain/evaluator";
import type { OutcomeSource, RiskOutcome } from "@spendlab/domain/labels";
import { classNames } from "@/lib/format";
import { derivedOutcomeDetail, hasRiskType, riskTypeLabel } from "@/lib/outcome-view";

export const cardClass = "rounded-2xl border border-slate-200 bg-white shadow-sm";
export const sectionTitleClass = "text-sm font-semibold tracking-tight text-slate-950";
export const eyebrowClass = "text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-400";
export const buttonPrimaryClass =
  "inline-flex items-center justify-center rounded-xl bg-slate-900 px-4 py-2 text-sm font-semibold text-white shadow-sm transition hover:bg-slate-700 disabled:cursor-not-allowed disabled:opacity-50";
export const buttonSecondaryClass =
  "inline-flex items-center justify-center rounded-xl border border-slate-200 bg-white px-4 py-2 text-sm font-semibold text-slate-700 shadow-sm transition hover:border-slate-300 hover:text-slate-950 disabled:cursor-not-allowed disabled:opacity-50";
export const buttonGhostClass =
  "inline-flex items-center justify-center rounded-lg px-2.5 py-1.5 text-xs font-semibold text-slate-500 transition hover:bg-slate-100 hover:text-slate-950";
export const inputClass =
  "w-full rounded-xl border border-slate-200 bg-white px-3 py-2 text-sm text-slate-900 shadow-sm outline-none transition placeholder:text-slate-400 focus:border-slate-400 focus:ring-2 focus:ring-slate-200";
export const labelClass = "text-xs font-semibold text-slate-600";
export const monoClass = "font-mono text-[11px] text-slate-500";

export function PageHeader({
  eyebrow,
  title,
  description,
  actions,
}: {
  eyebrow?: string;
  title: string;
  description?: string;
  actions?: React.ReactNode;
}) {
  return (
    <div className="mb-8 flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between">
      <div>
        {eyebrow ? <p className={eyebrowClass}>{eyebrow}</p> : null}
        <h1 className="mt-2 text-3xl font-semibold tracking-tight text-slate-950 sm:text-4xl">{title}</h1>
        {description ? <p className="mt-3 max-w-3xl text-sm leading-6 text-slate-500">{description}</p> : null}
      </div>
      {actions ? <div className="flex flex-wrap items-center gap-2">{actions}</div> : null}
    </div>
  );
}

export function MetricCard({
  label,
  value,
  detail,
  tone = "slate",
}: {
  label: string;
  value: string;
  detail?: string;
  tone?: "slate" | "amber" | "rose" | "emerald" | "indigo";
}) {
  const tones = {
    slate: "bg-slate-900",
    amber: "bg-amber-500",
    rose: "bg-rose-500",
    emerald: "bg-emerald-500",
    indigo: "bg-indigo-500",
  } as const;

  return (
    <div className={`${cardClass} relative overflow-hidden p-5`}>
      <span className={`absolute inset-x-0 top-0 h-1 ${tones[tone]}`} />
      <p className={eyebrowClass}>{label}</p>
      <p className="mt-3 text-2xl font-semibold tracking-tight text-slate-950">{value}</p>
      {detail ? <p className="mt-1 text-xs leading-5 text-slate-500">{detail}</p> : null}
    </div>
  );
}

export function ActionBadge({ action, size = "md" }: { action: Action | string; size?: "sm" | "md" }) {
  const styles: Record<string, string> = {
    allow: "border-emerald-200 bg-emerald-50 text-emerald-700",
    review: "border-amber-200 bg-amber-50 text-amber-700",
    deny: "border-rose-200 bg-rose-50 text-rose-700",
  };
  return (
    <span
      className={classNames(
        "inline-flex items-center gap-1.5 rounded-full border font-semibold capitalize",
        size === "sm" ? "px-2 py-0.5 text-[10px]" : "px-2.5 py-1 text-xs",
        styles[action] ?? "border-slate-200 bg-slate-50 text-slate-600",
      )}
    >
      <span className="h-1.5 w-1.5 rounded-full bg-current opacity-70" />
      {action}
    </span>
  );
}

export function OutcomeBadge({ outcome, size = "md" }: { outcome: RiskOutcome; size?: "sm" | "md" }) {
  const styles: Record<RiskOutcome, string> = {
    bad: "border-rose-200 bg-rose-50 text-rose-700",
    clean: "border-emerald-200 bg-emerald-50 text-emerald-700",
    unknown: "border-slate-300 bg-white text-slate-500",
  };
  const labels: Record<RiskOutcome, string> = {
    bad: "Bad outcome",
    clean: "Clean outcome",
    unknown: "Unknown",
  };
  return (
    <span
      className={classNames(
        "inline-flex items-center gap-1.5 rounded-full border font-semibold",
        size === "sm" ? "px-2 py-0.5 text-[10px]" : "px-2.5 py-1 text-xs",
        styles[outcome],
      )}
    >
      <span
        className={classNames(
          "h-1.5 w-1.5 rounded-full",
          outcome === "unknown" ? "border border-current bg-transparent" : "bg-current opacity-70",
        )}
      />
      {labels[outcome]}
    </span>
  );
}

/**
 * A derived outcome: the label badge, its provenance/maturity, and optionally
 * the risk type.
 *
 * Every read surface uses this one component — dashboard story rows, compact
 * decisions, the decision drawer — so "matured" versus "matures" and the
 * `assumed_clean` source are worded once (`@/lib/outcome-view`). The fields come
 * from the read-time outcome join; nothing here is a stored row column.
 */
export function ObservedOutcome({
  outcome,
  source,
  maturedAt,
  riskType,
  size = "md",
}: {
  outcome: RiskOutcome;
  source: OutcomeSource;
  maturedAt: string | Date;
  /** Derived risk type; omitted where the surface does not show it. */
  riskType?: string;
  size?: "sm" | "md";
}) {
  return (
    <div className="flex flex-col items-start gap-1">
      <OutcomeBadge outcome={outcome} size={size} />
      <span className="text-[10px] capitalize text-slate-400">
        {derivedOutcomeDetail({ riskOutcome: outcome, outcomeSource: source, riskType: riskType ?? "", labelMaturedAt: maturedAt })}
      </span>
      {riskType !== undefined && hasRiskType(riskType) ? (
        <span className="text-[10px] capitalize text-slate-400">risk type {riskTypeLabel(riskType)}</span>
      ) : null}
    </div>
  );
}

export function StatusBadge({ status }: { status: string }) {
  const styles: Record<string, string> = {
    active: "border-emerald-200 bg-emerald-50 text-emerald-700",
    draft: "border-indigo-200 bg-indigo-50 text-indigo-700",
    archived: "border-slate-200 bg-slate-50 text-slate-500",
  };
  return (
    <span
      className={classNames(
        "inline-flex rounded-full border px-2.5 py-1 text-[10px] font-semibold uppercase tracking-[0.12em]",
        styles[status] ?? "border-slate-200 bg-slate-50 text-slate-500",
      )}
    >
      {status}
    </span>
  );
}

export function RateBar({
  allow,
  review,
  deny,
}: {
  allow: number;
  review: number;
  deny: number;
}) {
  return (
    <div className="flex h-2.5 w-full overflow-hidden rounded-full bg-slate-100">
      <div className="bg-emerald-500" style={{ width: `${allow * 100}%` }} />
      <div className="bg-amber-400" style={{ width: `${review * 100}%` }} />
      <div className="bg-rose-500" style={{ width: `${deny * 100}%` }} />
    </div>
  );
}

export function EmptyState({
  title,
  description,
  action,
}: {
  title: string;
  description: string;
  action?: React.ReactNode;
}) {
  return (
    <div className={`${cardClass} p-10 text-center`}>
      <p className="text-base font-semibold text-slate-900">{title}</p>
      <p className="mx-auto mt-2 max-w-xl text-sm leading-6 text-slate-500">{description}</p>
      {action ? <div className="mt-5 flex justify-center">{action}</div> : null}
    </div>
  );
}
