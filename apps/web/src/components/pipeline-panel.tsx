import { cardClass, eyebrowClass } from "@/components/ui";
import { classNames, dateTime, money, number } from "@/lib/format";
import type { PipelineLaneView, PipelinePanelView, PipelineStatus, PipelineTone } from "@/lib/pipeline";

/**
 * The data screen's pipeline panel (task 5.3; outcome lane in
 * `transaction-outcomes` phase 3B).
 *
 * Two event streams, two lanes: the transaction lane (ledger transactions
 * against live feature rows) and the outcome lane (source observations against
 * the ClickHouse `transaction_outcomes` replica). Each lane reports its source
 * and analytics counts, its processed-event counter, its lag, and its ingest
 * watermark, and carries its own status banner — read from simopt's
 * `GET /api/data/summary` (and `GET /health` for the queue probe) and
 * interpreted by `@/lib/pipeline`. A server component: the numbers are live on
 * every render (`force-dynamic` on the page), and nothing here is interactive.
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

const LAG_TEXT: Record<PipelineStatus, string> = {
  "caught-up": "text-slate-700",
  pending: "text-amber-700",
  ahead: "text-amber-700",
  unmeasured: "text-slate-400",
  empty: "text-slate-700",
};

const STATUS_LABEL: Record<PipelineStatus, string> = {
  "caught-up": "Caught up",
  pending: "Behind",
  ahead: "Ahead",
  empty: "Empty",
  unmeasured: "Unmeasured",
};

/** The ledger-side names and the analytics-side names for one stream. */
const LANE_LABELS: Record<
  PipelineLaneView["stream"],
  {
    title: string;
    source: string;
    sourceDetail: string;
    analytics: string;
    analyticsDetail: string;
    lag: string;
    lagDetail: string;
    watermark: string;
    processed: string;
  }
> = {
  transactions: {
    title: "Transactions",
    source: "Ledger transactions",
    sourceDetail: "Committed in the ledger",
    analytics: "Feature rows",
    analyticsDetail: "Live rows in the analytics store",
    lag: "Transaction lag",
    lagDetail: "Committed transactions with no feature row",
    watermark: "Transaction watermark",
    processed: "Processed events",
  },
  outcomes: {
    title: "Outcomes",
    source: "Source outcomes",
    sourceDetail: "Append-only rows in the ledger's transaction_outcomes",
    analytics: "Replica rows",
    analyticsDetail: "Rows in the ClickHouse outcome replica (FINAL)",
    lag: "Outcome lag",
    lagDetail: "Source observations with no replica row",
    watermark: "Outcome watermark",
    processed: "Processed outcomes",
  },
};

function timestamp(value: string | null): string {
  return value === null ? "—" : dateTime(value);
}

/**
 * A lane's lag plus its state word, coloured by the lane's status.
 *
 * Exported because the dashboard's dataset block shows the same two rows and
 * must not fork the status rules or the colour mapping.
 */
export function PipelineLagValue({ lane }: { lane: PipelineLaneView }) {
  return (
    <span className={classNames("tabular-nums font-semibold", LAG_TEXT[lane.status])}>
      {lane.lag === null ? "unmeasured" : number(lane.lag)}
      {lane.status === "unmeasured" ? null : (
        <span className="ml-1.5 text-[10px] font-medium uppercase tracking-wide text-slate-400">
          {STATUS_LABEL[lane.status]}
        </span>
      )}
    </span>
  );
}

/** One stream's status banner and numbers. */
function PipelineLane({ lane }: { lane: PipelineLaneView }) {
  const labels = LANE_LABELS[lane.stream];
  const fields: { label: string; value: string; detail: string }[] = [
    {
      label: labels.source,
      value: lane.sourceRows === null ? "—" : number(lane.sourceRows),
      detail: labels.sourceDetail,
    },
    {
      label: labels.analytics,
      value: number(lane.analyticsRows),
      detail: labels.analyticsDetail,
    },
    {
      label: labels.processed,
      value: number(lane.processedEvents),
      detail: "Events the consumer applied (duplicates count again)",
    },
    {
      label: labels.lag,
      value: lane.lag === null ? "—" : number(lane.lag),
      detail: labels.lagDetail,
    },
    {
      label: labels.watermark,
      value: timestamp(lane.watermark.updatedAt),
      detail: "Last watermark write",
    },
    {
      label: "Last event applied",
      value: timestamp(lane.watermark.lastProcessedEventAt),
      detail: "Newest event the consumer applied",
    },
  ];

  return (
    <section className="rounded-2xl border border-slate-200 bg-white p-5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-sm font-semibold tracking-tight text-slate-950">{labels.title}</h3>
        <span
          className={`inline-flex items-center gap-2 rounded-full border px-3 py-1 text-[10px] font-semibold uppercase tracking-[0.12em] ${BANNER[lane.tone]}`}
        >
          <span className={`h-1.5 w-1.5 rounded-full ${DOT[lane.tone]}`} />
          {STATUS_LABEL[lane.status]}
        </span>
      </div>

      <div className={`mt-3 rounded-xl border p-3 ${BANNER[lane.tone]}`}>
        <p className="text-sm font-semibold">{lane.title}</p>
        <p className="mt-1 text-xs leading-5">{lane.detail}</p>
      </div>

      <div className="mt-4 grid gap-2 sm:grid-cols-2">
        {fields.map((field) => (
          <div key={field.label} className="rounded-xl bg-slate-50 p-3">
            <p className={eyebrowClass}>{field.label}</p>
            <p className="mt-1 text-sm font-semibold tabular-nums text-slate-900">{field.value}</p>
            <p className="mt-1 text-[11px] leading-4 text-slate-500">{field.detail}</p>
          </div>
        ))}
      </div>
    </section>
  );
}

export function PipelinePanel({ view, className }: { view: PipelinePanelView; className?: string }) {
  const ledgerLine =
    view.transactions.sourceRows === null
      ? "Ledger totals unavailable."
      : `${number(view.transactions.sourceRows)} committed transactions` +
        (view.ledgerTotalAmountCents === null ? "" : ` · ${money(view.ledgerTotalAmountCents)}`) +
        (view.outcomes.sourceRows === null ? "" : ` · ${number(view.outcomes.sourceRows)} source outcomes`);

  return (
    <section className={classNames(cardClass, "p-6", className)}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Pipeline</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Live ingestion, not a snapshot</h2>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-slate-500">
            {ledgerLine} · two independent streams — transactions into feature rows and observations into the
            outcome replica that the label view is derived from — read from the live tables on every load.
          </p>
        </div>
      </div>

      <div className="mt-4 grid gap-4 xl:grid-cols-2">
        <PipelineLane lane={view.transactions} />
        <PipelineLane lane={view.outcomes} />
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
                the queue store is down, so both consumers cannot drain events
              </span>
            ) : null}
          </>
        )}
      </div>
    </section>
  );
}
