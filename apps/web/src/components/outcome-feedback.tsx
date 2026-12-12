"use client";

import { useCallback, useEffect, useState, type FormEvent } from "react";
import { getJson, postJson } from "@/lib/client";
import { dateOnly, dateTime, money, number, percent } from "@/lib/format";
import { coverageDetail } from "@/lib/outcome-view";
import {
  OUTCOME_ENDPOINT_PREFIX,
  OUTCOME_FEEDBACK_KINDS,
  OUTCOME_FEEDBACK_SOURCES,
  OUTCOME_RISK_TYPES,
  SUMMARY_PATH,
  defaultOutcomeForm,
  describeAcceptedOutcome,
  outcomeReplicaView,
  replicaApplication,
  replicaApplicationDetail,
  replicaRowMovement,
  submitOutcomeFeedback,
  type OutcomeFeedbackForm as OutcomeFormState,
  type OutcomeReplicaView,
  type OutcomeSubmitResult,
} from "@/lib/outcome-feedback";
import type { DataSummaryBody, OutcomeResponseBody } from "@/lib/services/types";
import {
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  inputClass,
  labelClass,
  monoClass,
} from "@/components/ui";

/**
 * The outcome-feedback surfaces (`transaction-outcomes` phase 4).
 *
 * One shared form serves both demo surfaces — the data screen's panel and the
 * simulator decision drawer — so the payload, the endpoint, and the wording are
 * identical:
 *
 * 1. the form collects a transaction id, source, outcome, risk type, observed
 *    time, and an optional amount;
 * 2. `submitOutcomeFeedback` validates it and posts one observation to
 *    `POST /ledger/transactions/:id/outcomes` through the `/ledger/*` rewrite;
 * 3. the `201` is rendered as **the source accepting the observation** — it is
 *    not the label changing;
 * 4. the panel then re-reads the existing `GET /api/data/summary` (the read
 *    model the data screen already uses) and shows the outcome replica's lag,
 *    row counts, processed events, and the derived label coverage.
 *
 * The distinction the surface is strict about: **source accepted** (the ledger
 * committed a row and published one `OutcomeObserved` event) versus **replica
 * applied** (the analytics consumer appended it, so the read-time label view
 * includes it). Only a zero outcome lag supports "applied"; a positive lag is
 * reported as *source accepted, replica pending*, and an unreadable ledger as
 * *unknown* — never as applied, and never as a label that changed.
 *
 * What it never does: evaluate a policy, write a feature row, invent a label, or
 * mutate a simulation result. There is no polling: the operator refreshes the
 * summary (one read) when they want the replica numbers.
 */

/** Banner tones for the three result states. */
const BANNER = {
  accepted: "border-emerald-200 bg-emerald-50 text-emerald-900",
  rejected: "border-rose-200 bg-rose-50 text-rose-900",
  invalid: "border-amber-200 bg-amber-50 text-amber-900",
} as const;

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

function Stat({ label, value, detail }: { label: string; value: string; detail: string }) {
  return (
    <div className="rounded-xl bg-slate-50 p-3">
      <p className={eyebrowClass}>{label}</p>
      <p className="mt-1 text-sm font-semibold tabular-nums text-slate-900">{value}</p>
      <p className="mt-0.5 text-[11px] leading-4 text-slate-500">{detail}</p>
    </div>
  );
}

/**
 * The replica numbers after an accepted observation.
 *
 * Four numbers and one coverage reading, all from `GET /api/data/summary`:
 * source observations, replica rows, outcome lag, and processed outcome events,
 * next to the derived label coverage. Nothing is computed here.
 */
export function OutcomeReplicaStats({ view }: { view: OutcomeReplicaView }) {
  return (
    <div className="mt-3 grid gap-2 sm:grid-cols-2 lg:grid-cols-5">
      <Stat
        label="Source outcomes"
        value={view.sourceOutcomes === null ? "—" : number(view.sourceOutcomes)}
        detail="Committed in the ledger source"
      />
      <Stat
        label="Replica rows"
        value={number(view.replicaRows)}
        detail="Applied to analytics (FINAL)"
      />
      <Stat
        label="Outcome lag"
        value={view.lag === null ? "unmeasured" : number(view.lag)}
        detail="Source observations with no replica row"
      />
      <Stat
        label="Processed events"
        value={number(view.processedEvents)}
        detail="OutcomeObserved events the consumer applied"
      />
      <Stat
        label="Label coverage"
        value={view.coverage === null ? "—" : percent(view.coverage.coverage)}
        detail={
          view.coverage === null
            ? "No label view yet"
            : coverageDetail(view.coverage)
        }
      />
    </div>
  );
}

/** The replica state banner: applied, pending, or unmeasurable. */
function ReplicaStateBanner({ view }: { view: OutcomeReplicaView | null }) {
  const application = view === null ? null : replicaApplication(view);
  const tone =
    application === "applied"
      ? "border-emerald-200 bg-emerald-50 text-emerald-900"
      : application === "pending"
        ? "border-amber-200 bg-amber-50 text-amber-900"
        : "border-slate-200 bg-slate-50 text-slate-700";
  const title =
    application === "applied"
      ? "Replica applied — the label view includes it"
      : application === "pending"
        ? "Source accepted, replica pending"
        : application === "unmeasured"
          ? "Replica state unknown"
          : "Replica state not read yet";

  return (
    <div className={`mt-3 rounded-xl border p-3 ${tone}`}>
      <p className="text-xs font-semibold">{title}</p>
      <p className="mt-1 text-[11px] leading-5">{replicaApplicationDetail(view)}</p>
    </div>
  );
}

/**
 * The submit result: accepted (source), rejected, or invalid — plus the replica
 * state and the label coverage that follows it.
 *
 * Exported so a render test can mark up every state without a server or a
 * browser: no hook runs here and the refresh control is optional.
 */
export function OutcomeFeedbackResult({
  result,
  replica,
  replicaError,
  previousReplica = null,
  onRefresh,
  refreshing = false,
}: {
  result: OutcomeSubmitResult | null;
  replica: OutcomeReplicaView | null;
  replicaError: string | null;
  /** The read before this submit, when the surface had one (the data screen does). */
  previousReplica?: OutcomeReplicaView | null;
  onRefresh?: () => void;
  refreshing?: boolean;
}) {
  const refresh =
    onRefresh === undefined ? null : (
      <button
        className={buttonSecondaryClass}
        type="button"
        onClick={onRefresh}
        disabled={refreshing}
      >
        {refreshing ? "Refreshing…" : "Refresh replica state"}
      </button>
    );

  if (result === null) {
    return (
      <div className={`${cardClass} mt-5 p-6`}>
        <p className="text-sm font-semibold text-slate-900">No outcome recorded yet</p>
        <p className="mt-1 text-xs leading-5 text-slate-500">
          One submit appends one observation to the ledger source and publishes one{" "}
          <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">OutcomeObserved</code> event.
          The analytics replica applies it afterwards; the derived label only changes once it has.
        </p>
        {replica === null ? (
          <p className="mt-3 text-[11px] leading-5 text-slate-500">
            {replicaError === null
              ? "Replica state not read yet."
              : `The replica state could not be read: ${replicaError}`}
          </p>
        ) : (
          <OutcomeReplicaStats view={replica} />
        )}
        {refresh === null || replica !== null ? null : (
          <div className="mt-3">{refresh}</div>
        )}
      </div>
    );
  }

  if (result.status === "invalid") {
    return (
      <div className={`mt-5 rounded-xl border p-4 ${BANNER.invalid}`}>
        <p className="text-sm font-semibold">Fix the form — nothing was sent</p>
        <p className="mt-1 text-xs leading-5">{result.message}</p>
      </div>
    );
  }

  if (result.status === "rejected") {
    return (
      <div className={`mt-5 rounded-xl border p-4 ${BANNER.rejected}`}>
        <p className="text-sm font-semibold">
          Rejected by the ledger
          {result.failure.code === null ? "" : ` · ${result.failure.code}`}
        </p>
        <p className="mt-1 text-xs leading-5">{result.failure.message}</p>
        {result.failure.details.length > 0 ? (
          <ul className="mt-2 space-y-1 text-xs leading-5">
            {result.failure.details.map((detail, index) => (
              <li key={`${index}-${detail}`} className="font-mono text-[11px]">
                {detail}
              </li>
            ))}
          </ul>
        ) : null}
        <p className="mt-2 text-[11px] leading-5">
          No outcome is claimed as recorded.{" "}
          <span className={`${monoClass} text-[11px]`}>{result.transactionId}</span> was not changed.
        </p>
      </div>
    );
  }

  const { observation, transactionId } = result;
  const movement = replica === null ? null : replicaRowMovement(previousReplica, replica, number);
  return (
    <div className={`mt-5 rounded-xl border p-4 ${BANNER.accepted}`}>
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div>
          <p className="text-sm font-semibold">Accepted by the outcome source · 201</p>
          <p className="mt-1 text-xs leading-5">
            The ledger committed the observation and published one{" "}
            <code className="rounded bg-white/60 px-1 py-0.5 text-[11px]">OutcomeObserved</code> event.
            It is not the label view yet: the replica applies it asynchronously.
          </p>
          <p className="mt-1 text-[11px] leading-5">
            <span className="font-semibold">{describeAcceptedOutcome(observation)}</span> · observed{" "}
            {dateTime(observation.observedAt)}
            {typeof observation.amountCents === "number"
              ? ` · ${money(observation.amountCents, 2)}`
              : ""}
          </p>
          <p className="mt-1 text-[11px] leading-5">
            Observation <span className={`${monoClass} text-[11px]`}>{observation.id ?? "—"}</span> ·
            transaction <span className={`${monoClass} text-[11px]`}>{transactionId}</span>
          </p>
        </div>
        {refresh}
      </div>

      <ReplicaStateBanner view={replica} />

      {replicaError === null ? null : (
        <p className="mt-2 text-[11px] leading-5">The replica state could not be read: {replicaError}</p>
      )}

      {replica === null ? null : <OutcomeReplicaStats view={replica} />}

      {replica === null || (movement === null && previousReplica === null) ? null : (
        <p className="mt-2 text-[11px] leading-5">
          {movement ?? "Replica row count unchanged since the last read."}
        </p>
      )}

      <p className="mt-3 text-[11px] leading-5">
        The label is a read-time view over the replica. Re-run a simulation after the outcome
        queue drains to see this observation in the derived label and metrics. Nothing here
        evaluates a policy or updates a feature row.
      </p>
    </div>
  );
}

/**
 * The shared feedback form.
 *
 * `initialTransactionId` prefills the id (the decision drawer passes its selected
 * row); `initialReplica` seeds the numbers the data screen already read on the
 * server. Both are defaults only: the form owns its state, so nothing it does can
 * change a parent's simulation result or evaluation detail.
 */
export function OutcomeFeedbackForm({
  initialTransactionId = "",
  initialReplica = null,
  variant = "panel",
  readOnOpen = false,
}: {
  initialTransactionId?: string;
  initialReplica?: OutcomeReplicaView | null;
  variant?: "panel" | "drawer";
  /** Read the summary once when the form opens (the drawer has no server read). */
  readOnOpen?: boolean;
}) {
  const [form, setForm] = useState<OutcomeFormState>(() => defaultOutcomeForm(initialTransactionId));
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<OutcomeSubmitResult | null>(null);
  const [replica, setReplica] = useState<OutcomeReplicaView | null>(initialReplica);
  const [replicaError, setReplicaError] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);

  const update = <K extends keyof OutcomeFormState>(key: K, value: OutcomeFormState[K]) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const refreshReplica = useCallback(async () => {
    setRefreshing(true);
    setReplicaError(null);
    try {
      const summary = await getJson<DataSummaryBody>(SUMMARY_PATH);
      setReplica(outcomeReplicaView(summary));
    } catch (error) {
      setReplicaError(
        error instanceof Error ? error.message : "The replica state could not be read.",
      );
    } finally {
      setRefreshing(false);
    }
  }, []);

  // The drawer opens with no server-rendered replica view, so it reads the data
  // summary once when the form appears. One read per open — there is no polling
  // loop, and the button below re-reads on demand. The read is external, so the
  // effect only starts it and applies the result in the promise callbacks.
  useEffect(() => {
    if (!readOnOpen || replica !== null) return;
    let cancelled = false;
    getJson<DataSummaryBody>(SUMMARY_PATH)
      .then((summary) => {
        if (!cancelled) setReplica(outcomeReplicaView(summary));
      })
      .catch((error: unknown) => {
        if (!cancelled) {
          setReplicaError(
            error instanceof Error ? error.message : "The replica state could not be read.",
          );
        }
      });
    return () => {
      cancelled = true;
    };
  }, [readOnOpen, replica]);

  const submit = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setSubmitting(true);
    setResult(null);
    try {
      const submitted = await submitOutcomeFeedback(form, (path, body) =>
        postJson<OutcomeResponseBody>(path, body),
      );
      setResult(submitted);
      // An accepted observation is a source fact; the replica numbers are the
      // only thing left to read, and they come from the existing summary.
      if (submitted.status === "accepted") {
        await refreshReplica();
      }
    } finally {
      setSubmitting(false);
    }
  };

  const resetForm = () => {
    setForm(defaultOutcomeForm(initialTransactionId));
    setResult(null);
    setReplicaError(null);
  };

  // The as-of date the label view is derived at is part of the replica read, so
  // the form can tell the operator which observed times can move a label at all.
  const labelAsOf = replica?.coverage?.labelAsOf ?? null;

  return (
    <div>
      <form className={variant === "drawer" ? "mt-3 space-y-3" : "mt-5 space-y-4"} onSubmit={submit}>
        <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
          <Field
            label="Transaction id"
            hint="A transaction the ledger already holds (prefilled from the selected decision)."
          >
            <input
              className={`${inputClass} font-mono text-[11px]`}
              value={form.transactionId}
              onChange={(event) => update("transactionId", event.target.value)}
              placeholder="txn_manual_…"
            />
          </Field>
          <Field label="Source" hint="Observation provenance">
            <select
              className={inputClass}
              value={form.source}
              onChange={(event) => update("source", event.target.value as OutcomeFormState["source"])}
            >
              {OUTCOME_FEEDBACK_SOURCES.map((source) => (
                <option key={source} value={source}>
                  {source.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Outcome" hint="Observed classification">
            <select
              className={inputClass}
              value={form.outcome}
              onChange={(event) => update("outcome", event.target.value as OutcomeFormState["outcome"])}
            >
              {OUTCOME_FEEDBACK_KINDS.map((kind) => (
                <option key={kind} value={kind}>
                  {kind}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Risk type" hint="The dataset's risk vocabulary">
            <select
              className={inputClass}
              value={form.riskType}
              onChange={(event) => update("riskType", event.target.value)}
            >
              {OUTCOME_RISK_TYPES.map((riskType) => (
                <option key={riskType} value={riskType}>
                  {riskType.replaceAll("_", " ")}
                </option>
              ))}
            </select>
          </Field>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <Field label="Observed at (UTC)" hint="When the observation was made; ISO 8601 with a zone.">
            <input
              className={inputClass}
              type="datetime-local"
              value={form.observedAt}
              onChange={(event) => update("observedAt", event.target.value)}
            />
          </Field>
          <Field label="Amount (USD, optional)" hint="Defaults to nothing: the observation needs no amount.">
            <input
              className={inputClass}
              inputMode="decimal"
              value={form.amount}
              onChange={(event) => update("amount", event.target.value)}
              placeholder="Optional"
            />
          </Field>
        </div>

        {labelAsOf === null ? null : (
          <p className="rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] leading-5 text-slate-600">
            <span className="font-semibold text-slate-700">Labels are as of {dateOnly(labelAsOf)}.</span>{" "}
            An observation made after that date is stored and replicated, but the current label view
            does not count it — record an observed time inside the dataset window (at or before the
            label date) to see the derived label change.
          </p>
        )}

        <div className="flex flex-wrap items-center gap-3">
          <button className={buttonPrimaryClass} type="submit" disabled={submitting}>
            {submitting ? "Recording…" : "Record outcome"}
          </button>
          <button
            className={buttonSecondaryClass}
            type="button"
            onClick={() => void refreshReplica()}
            disabled={refreshing}
          >
            {refreshing ? "Refreshing…" : "Refresh replica state"}
          </button>
          <button className={buttonSecondaryClass} type="button" onClick={resetForm}>
            Reset form
          </button>
          <span className="text-[11px] text-slate-500">
            One observation per submit ·{" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-[10px]">
              POST {OUTCOME_ENDPOINT_PREFIX}/:id/outcomes
            </code>
          </span>
        </div>
      </form>

      <OutcomeFeedbackResult
        result={result}
        replica={replica}
        replicaError={replicaError}
        previousReplica={initialReplica}
        onRefresh={() => void refreshReplica()}
        refreshing={refreshing}
      />
    </div>
  );
}

/**
 * The data screen's outcome-feedback panel.
 *
 * `initial` is the replica view the page already read on the server
 * (`GET /api/data/summary`), so the panel opens with the current outcome lag and
 * label coverage instead of an empty strip. Nothing is fetched on mount.
 */
export function OutcomeFeedbackPanel({ initial }: { initial?: OutcomeReplicaView | null }) {
  return (
    <section className={`${cardClass} p-6`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Outcome feedback</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
            Record an observation for a transaction
          </h2>
          <p className="mt-1 max-w-3xl text-xs leading-5 text-slate-500">
            The ledger owns the observation:{" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">
              POST /ledger/transactions/:id/outcomes
            </code>{" "}
            appends it to{" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">transaction_outcomes</code>{" "}
            and publishes one{" "}
            <code className="rounded bg-slate-100 px-1 py-0.5 text-[11px]">OutcomeObserved</code>{" "}
            event. The analytics replica applies it afterwards, so the panel keeps the source&apos;s
            acceptance apart from the replica state and the label coverage that follows it.
          </p>
        </div>
        <p className="text-xs text-slate-500">Source first · replica follows</p>
      </div>

      <OutcomeFeedbackForm initialReplica={initial ?? null} />

      <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3 text-[11px] leading-5 text-slate-600">
        <span className="font-semibold text-slate-700">Feedback only.</span> Recording an outcome
        evaluates no policy, writes no feature row, and does not fabricate a label: the label is
        derived at read time, so it changes when — and only when — the replica holds the
        observation. Use a seeded transaction id, or one the manual builder just created.
      </p>
    </section>
  );
}
