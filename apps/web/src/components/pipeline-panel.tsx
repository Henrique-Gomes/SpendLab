import { cardClass, eyebrowClass } from "@/components/ui";
import { classNames, dateTime, money, number } from "@/lib/format";
import type { PipelinePanelView, PipelineStatus, PipelineTone } from "@/lib/pipeline";

/**
 * The data screen's pipeline panel (task 5.3).
 *
 * Ledger totals, the analytics feature-row count, the consumer's processed-event
 * counter, the ingest watermark, and lag — read from simopt's
 * `GET /api/data/summary` (and `GET /health` for the queue probe) and interpreted
 * by `@/lib/pipeline`. A server component: the numbers are live on every render
 * (`force-dynamic` on the page), and nothing here is interactive.
 */

const BANNER: Record<PipelineTone, string> = {
  emerald: "border-emerald-200 bg-emerald-50 text-emerald-900",
  amber: "border-amber-200 bg-amber-50 text-amber-900",
  rose: "border-rose-200 bg-rose-50 text-rose-900",
  slate: "border-slate-200 bg-slate-50 text-slate-700",
};

const DOT: Record<PipelineTone, string> = {
  emerald: "bg-emerald-500",
  amber: "bg-amber-500",
  rose: "bg-rose-500",
  slate: "bg-slate-400",
};

const STATUS_LABEL: Record<PipelineStatus, string> = {
  "caught-up": "Caught up",
  pending: "Behind",
  ahead: "Ahead",
  unmeasured: "Unmeasured",
  empty: "Empty",
};

function timestamp(value: string | null): string {
  return value === null ? "—" : dateTime(value);
}

export function PipelinePanel({ view, className }: { view: PipelinePanelView; className?: string }) {
  const fields: { label: string; value: string; detail: string }[] = [
    {
      label: "Ledger transactions",
      value: view.ledgerTransactions === null ? "—" : number(view.ledgerTransactions),
      detail: "Committed in the ledger",
    },
    {
      label: "Feature rows",
      value: number(view.featureRows),
      detail: "Live rows in the analytics store",
    },
    {
      label: "Processed events",
      value: number(view.processedEvents),
      detail: "Events the consumer applied (duplicates count again)",
    },
    {
      label: "Lag",
      value: view.lag === null ? "—" : number(view.lag),
      detail: "Committed transactions with no feature row",
    },
    {
      label: "Ingest watermark",
      value: timestamp(view.watermark.updatedAt),
      detail: "Last watermark write",
    },
    {
      label: "Last event applied",
      value: timestamp(view.watermark.lastProcessedEventAt),
      detail: "Newest event the consumer applied",
    },
  ];

  const ledgerLine =
    view.ledgerTransactions === null
      ? "Ledger totals unavailable."
      : `${number(view.ledgerTransactions)} committed transactions` +
        (view.ledgerTotalAmountCents === null ? "" : ` · ${money(view.ledgerTotalAmountCents)}`);

  return (
    <section className={classNames(cardClass, "p-6", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Pipeline</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Live ingestion, not a snapshot</h2>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            {ledgerLine} · analytics feature rows and the consumer watermark are read from the live tables on every
            load.
          </p>
        </div>
        <span
          className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[11px] font-semibold uppercase tracking-[0.12em] ${BANNER[view.tone]}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${DOT[view.tone]}`} />
          {STATUS_LABEL[view.status]}
        </span>
      </div>

      <div className={`mt-4 rounded-xl border p-4 ${BANNER[view.tone]}`}>
        <p className="text-sm font-semibold">{view.title}</p>
        <p className="mt-1 text-xs leading-5">{view.detail}</p>
      </div>

      <div className="mt-5 grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {fields.map((field) => (
          <div key={field.label} className="rounded-xl bg-slate-50 p-4">
            <p className={eyebrowClass}>{field.label}</p>
            <p className="mt-2 text-sm font-semibold tabular-nums text-slate-900">{field.value}</p>
            <p className="mt-1 text-[11px] leading-4 text-slate-500">{field.detail}</p>
          </div>
        ))}
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-x-5 gap-y-2 border-t border-slate-100 pt-4 text-[11px] text-slate-500">
        <span className="font-semibold uppercase tracking-[0.14em] text-slate-400">Stores</span>
        {view.stores === null ? (
          <span>simopt health unavailable — store probes not read.</span>
        ) : (
          <>
            {(
              [
                ["control", view.stores.control],
                ["analytics", view.stores.analytics],
                ["queue", view.stores.queue],
              ] as const
            ).map(([name, status]) => (
              <span key={name} className="inline-flex items-center gap-1.5">
                <span
                  className={`h-1.5 w-1.5 rounded-full ${status === "up" ? "bg-emerald-500" : "bg-rose-500"}`}
                />
                {name} {status}
              </span>
            ))}
            {view.queueStalled ? (
              <span className="font-medium text-rose-700">
                the queue store is down, so the consumer cannot drain events
              </span>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
