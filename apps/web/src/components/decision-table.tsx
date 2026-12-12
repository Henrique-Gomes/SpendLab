"use client";

import { useEffect, useMemo, useState } from "react";
import type { CompactDecisionView, EvaluationDetailView, FeatureDetailView } from "@/lib/ui-types";
import type { Action } from "@spendlab/domain/evaluator";
import { classNames, dateOnly, dateTime, money, number } from "@/lib/format";
import { derivedOutcomeDetail, riskTypeLabel } from "@/lib/outcome-view";
import { DecisionChecks } from "@/components/decision-checks";
import { OutcomeFeedbackForm } from "@/components/outcome-feedback";
import {
  ActionBadge,
  ObservedOutcome,
  buttonGhostClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  inputClass,
} from "@/components/ui";

const PAGE_SIZE = 50;
const actions: ("all" | Action)[] = ["all", "allow", "review", "deny"];

/**
 * The evaluation detail's identity block (`GET /api/evaluate`).
 *
 * Exported for the render test: the drawer fills it from the replayed row, and
 * the fields it shows — the derived outcome (`riskOutcome`, `outcomeSource`,
 * `labelMaturedAt`, `riskType`) and the report-only risk-engine provenance —
 * are the read-time label view, never policy inputs. The evaluator's decision
 * above it is computed without them.
 */
export function EvaluationSnapshot({ row }: { row: FeatureDetailView }) {
  return (
    <section className="rounded-xl border border-slate-200 p-4">
      <p className={eyebrowClass}>Snapshot</p>
      <div className="mt-2 grid gap-1 text-xs text-slate-500">
        <span>
          {row.employeeName} · {row.departmentName} · {row.seniority}
        </span>
        <span>
          {row.merchantName} · {row.merchantCategory} · {row.merchantCountry}
        </span>
        <span>
          Derived outcome: {row.riskOutcome} · {derivedOutcomeDetail(row)} · risk type{" "}
          {riskTypeLabel(row.riskType)}
        </span>
        <span>
          Risk-engine score {row.riskScore}/100 · estimate, not ground truth
          {row.riskEngineVersion ? ` · ${row.riskEngineVersion}` : ""}
          {row.riskScoreAsOf ? ` · as of ${dateOnly(row.riskScoreAsOf)}` : ""}
        </span>
      </div>
    </section>
  );
}

/**
 * The **Record outcome** section of the decision drawer
 * (`transaction-outcomes` phase 4).
 *
 * The same shared form the data screen hosts, prefilled with the selected
 * transaction. It is an observation, not an evaluation: the accepted `201` is the
 * ledger source's, the outcome lag comes from the existing data summary, and the
 * current simulation result is left exactly as it was — the operator re-runs the
 * simulation once the replica catches up to see the derived label and metrics.
 */
export function DrawerOutcomeFeedback({
  transactionId,
  defaultOpen = false,
}: {
  transactionId: string;
  defaultOpen?: boolean;
}) {
  const [open, setOpen] = useState(defaultOpen);

  return (
    <section className="rounded-xl border border-slate-200 p-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Outcome feedback</p>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            Record what happened to{" "}
            <span className="font-mono text-[11px] text-slate-600">{transactionId}</span>. The ledger
            source accepts it; the analytics replica applies it; the label follows the replica.
          </p>
        </div>
        <button
          className={buttonSecondaryClass}
          type="button"
          onClick={() => setOpen((value) => !value)}
          aria-expanded={open}
        >
          {open ? "Hide outcome form" : "Record outcome"}
        </button>
      </div>

      {open ? (
        <div className="mt-3">
          <OutcomeFeedbackForm
            initialTransactionId={transactionId}
            variant="drawer"
            readOnOpen
            key={transactionId}
          />
          <p className="mt-3 rounded-xl bg-slate-50 p-3 text-[11px] leading-5 text-slate-600">
            <span className="font-semibold text-slate-700">The result above is unchanged.</span> This
            action records an observation; it does not re-evaluate a policy or rewrite the decision,
            the metrics, or the label shown here. Re-run the simulation once the outcome replica has
            caught up and the derived label and metrics will include it.
          </p>
        </div>
      ) : null}
    </section>
  );
}

/**
 * The decision drawer: one transaction's decision, checks, features, and the
 * outcome-feedback action.
 *
 * Exported so its render test does not need a click: the component owns only its
 * own presentation state and never writes to the simulation result it was given.
 * Its feedback form is a sibling of the decision text, so recording an outcome
 * cannot mutate the decision, the metrics, or the detail the drawer renders.
 */
export function DecisionDrawer({
  decision,
  detail,
  detailLoading,
  detailError,
  onClose,
  defaultRecordOpen = false,
}: {
  decision: CompactDecisionView;
  detail: EvaluationDetailView | null;
  detailLoading: boolean;
  detailError: string | null;
  onClose: () => void;
  /** Opens the outcome form immediately; the drawer's action toggles it otherwise. */
  defaultRecordOpen?: boolean;
}) {
  return (
    <div className="fixed inset-0 z-50 flex justify-end">
      <button
        type="button"
        aria-label="Close explanation"
        className="absolute inset-0 bg-slate-950/30 backdrop-blur-sm"
        onClick={onClose}
      />
      <aside className="scroll-area relative h-full w-full max-w-xl overflow-y-auto bg-white shadow-2xl">
        <div className="sticky top-0 z-10 border-b border-slate-100 bg-white/95 px-5 py-4 backdrop-blur">
          <div className="flex items-start justify-between gap-4">
            <div>
              <p className={eyebrowClass}>Decision explanation</p>
              <p className="mt-1 font-mono text-[11px] text-slate-400">{decision.transactionId}</p>
            </div>
            <button
              type="button"
              className="rounded-lg p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-900"
              onClick={onClose}
              aria-label="Close"
            >
              ✕
            </button>
          </div>
          <div className="mt-4 flex flex-wrap items-center gap-3">
            <ActionBadge action={decision.action} />
            <span className="text-lg font-semibold text-slate-950">{money(decision.amountCents)}</span>
            <span className="text-sm text-slate-500">
              {decision.employeeName} · {decision.merchantName}
            </span>
          </div>
          <p className="mt-2 text-xs text-slate-500">
            {dateTime(decision.occurredAt)} · {decision.merchantCategory}
            {decision.approvedVendor ? " · approved vendor" : ""}
          </p>
        </div>

        <div className="space-y-6 p-5">
          <section className="rounded-xl border border-slate-200 bg-slate-50 p-4">
            <p className={eyebrowClass}>Policy result</p>
            <p className="mt-2 text-sm font-semibold text-slate-900">{decision.reason}</p>
            <div className="mt-3 flex flex-wrap gap-2 text-xs text-slate-500">
              <span className="rounded-full bg-white px-2 py-1">
                Derived outcome:{" "}
                <span className="font-semibold capitalize">{decision.riskOutcome}</span>
                {" · "}
                {derivedOutcomeDetail(decision)}
              </span>
              <span className="rounded-full bg-white px-2 py-1">
                Risk type: <span className="font-semibold capitalize">{riskTypeLabel(decision.riskType)}</span>
              </span>
              <span className="rounded-full bg-white px-2 py-1">
                Risk score: <span className="font-semibold">{decision.riskScore}/100</span> · estimate
              </span>
              {decision.reviewTier ? (
                <span className="rounded-full bg-white px-2 py-1">
                  Tier: <span className="font-semibold capitalize">{decision.reviewTier}</span>
                </span>
              ) : null}
            </div>
            <p className="mt-3 text-[11px] leading-5 text-slate-500">
              The label is a read-time view over the outcome replica, shown here for context only. The
              evaluator never receives it: the decision above is a function of the feature row and the
              policy version.
            </p>
          </section>

          <DrawerOutcomeFeedback transactionId={decision.transactionId} defaultOpen={defaultRecordOpen} />

          {detailLoading ? (
            <div className="rounded-xl border border-slate-200 p-6 text-center text-sm text-slate-500">
              Replaying this transaction…
            </div>
          ) : detailError ? (
            <div className="rounded-xl border border-rose-200 bg-rose-50 p-4 text-sm text-rose-700">
              {detailError}
            </div>
          ) : detail ? (
            <>
              <DecisionChecks decision={detail.decision} />

              <section>
                <p className={eyebrowClass}>Features used</p>
                <div className="mt-3 grid grid-cols-2 gap-2">
                  {[
                    ["Amount", money(detail.row.amountCents)],
                    ["Employee daily", money(detail.row.employeeDailySpendCents)],
                    ["Employee monthly", money(detail.row.employeeMonthlySpendCents)],
                    ["Department monthly", money(detail.row.departmentMonthlySpendCents)],
                    ["Category monthly", money(detail.row.employeeCategoryMonthlySpendCents)],
                    ["Velocity 24h", String(detail.row.employeeTxnCount24h)],
                    ["Velocity 7d", String(detail.row.employeeTxnCount7d)],
                    ["Merchant 30d", String(detail.row.employeeMerchantTxnCount30d)],
                    ["Duplicate 48h", String(detail.row.duplicateCount48h)],
                    ["Z-score", detail.row.amountZscore.toFixed(2)],
                    ["New merchant", detail.row.isNewMerchant ? "Yes" : "No"],
                    ["Country mismatch", detail.row.countryMismatch ? "Yes" : "No"],
                  ].map(([label, value]) => (
                    <div key={label} className="rounded-lg bg-slate-50 p-3">
                      <p className="text-[10px] font-semibold uppercase tracking-[0.12em] text-slate-400">
                        {label}
                      </p>
                      <p className="mt-1 text-sm font-semibold text-slate-900">{value}</p>
                    </div>
                  ))}
                </div>
              </section>

              <EvaluationSnapshot row={detail.row} />
            </>
          ) : null}
        </div>
      </aside>
    </div>
  );
}

export function DecisionTable({
  decisions,
  policyVersionId,
}: {
  decisions: CompactDecisionView[];
  policyVersionId: string;
}) {
  const [action, setAction] = useState<"all" | Action>("all");
  const [category, setCategory] = useState("all");
  const [query, setQuery] = useState("");
  const [changedOnly, setChangedOnly] = useState(false);
  const [page, setPage] = useState(1);
  const [selected, setSelected] = useState<CompactDecisionView | null>(null);
  const [detail, setDetail] = useState<EvaluationDetailView | null>(null);
  const [detailLoading, setDetailLoading] = useState(false);
  const [detailError, setDetailError] = useState<string | null>(null);

  const categories = useMemo(
    () => [...new Set(decisions.map((decision) => decision.merchantCategory))].sort(),
    [decisions],
  );

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return decisions.filter((decision) => {
      if (action !== "all" && decision.action !== action) return false;
      if (category !== "all" && decision.merchantCategory !== category) return false;
      if (changedOnly && !decision.changed) return false;
      if (!needle) return true;
      return (
        decision.employeeName.toLowerCase().includes(needle) ||
        decision.merchantName.toLowerCase().includes(needle) ||
        decision.transactionId.toLowerCase().includes(needle) ||
        decision.merchantCategory.toLowerCase().includes(needle)
      );
    });
  }, [action, category, changedOnly, decisions, query]);

  const pageCount = Math.max(1, Math.ceil(filtered.length / PAGE_SIZE));
  const currentPage = Math.min(page, pageCount);
  const rows = filtered.slice((currentPage - 1) * PAGE_SIZE, currentPage * PAGE_SIZE);

  useEffect(() => {
    if (!selected) return;
    let cancelled = false;
    fetch(
      `/api/evaluate?policyVersionId=${encodeURIComponent(policyVersionId)}&transactionId=${encodeURIComponent(
        selected.transactionId,
      )}`,
      { cache: "no-store" },
    )
      .then(async (response) => {
        const payload = (await response.json()) as EvaluationDetailView & {
          error?: { message?: string };
        };
        if (!response.ok) throw new Error(payload.error?.message ?? "Could not load the explanation.");
        return payload;
      })
      .then((payload) => {
        if (!cancelled) setDetail(payload);
      })
      .catch((error: unknown) => {
        if (!cancelled) setDetailError(error instanceof Error ? error.message : "Unknown error");
      })
      .finally(() => {
        if (!cancelled) setDetailLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [policyVersionId, selected]);

  useEffect(() => {
    if (!selected) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") setSelected(null);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [selected]);

  return (
    <>
      <div className={`${cardClass} overflow-hidden`}>
        <div className="flex flex-col gap-3 border-b border-slate-100 p-4 lg:flex-row lg:items-center lg:justify-between">
          <div className="flex flex-wrap items-center gap-2">
            {actions.map((item) => (
              <button
                key={item}
                type="button"
                onClick={() => setAction(item)}
                className={classNames(
                  "rounded-lg px-3 py-1.5 text-xs font-semibold capitalize transition",
                  action === item
                    ? "bg-slate-900 text-white"
                    : "bg-slate-100 text-slate-500 hover:text-slate-900",
                )}
              >
                {item}
              </button>
            ))}
            <span className="mx-1 h-5 w-px bg-slate-200" />
            <button
              type="button"
              onClick={() => setChangedOnly((value) => !value)}
              className={classNames(
                "rounded-lg px-3 py-1.5 text-xs font-semibold transition",
                changedOnly ? "bg-indigo-50 text-indigo-700" : "bg-slate-100 text-slate-500 hover:text-slate-900",
              )}
            >
              Changed only
            </button>
          </div>
          <div className="flex flex-col gap-2 sm:flex-row">
            <select
              className={`${inputClass} w-full py-1.5 sm:w-44`}
              value={category}
              onChange={(event) => setCategory(event.target.value)}
            >
              <option value="all">All categories</option>
              {categories.map((item) => (
                <option key={item} value={item}>
                  {item}
                </option>
              ))}
            </select>
            <input
              className={`${inputClass} w-full py-1.5 sm:w-64`}
              placeholder="Search employee, merchant, id…"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
          </div>
        </div>

        <div className="scroll-area max-h-[620px] overflow-auto">
          <table className="w-full min-w-[1080px] text-left text-sm">
            <thead className="sticky top-0 z-10 border-b border-slate-100 bg-slate-50 text-[11px] uppercase tracking-[0.12em] text-slate-400">
              <tr>
                <th className="px-4 py-3 font-semibold">Date</th>
                <th className="px-4 py-3 font-semibold">Employee</th>
                <th className="px-4 py-3 font-semibold">Merchant</th>
                <th className="px-4 py-3 font-semibold">Amount</th>
                <th className="px-4 py-3 font-semibold">Decision</th>
                <th className="px-4 py-3 font-semibold">Derived outcome</th>
                <th className="px-4 py-3 font-semibold">Primary reason</th>
                <th className="px-4 py-3 font-semibold">Baseline</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {rows.map((decision) => (
                <tr
                  key={decision.transactionId}
                  className={classNames(
                    "cursor-pointer transition-colors hover:bg-slate-50",
                    selected?.transactionId === decision.transactionId && "bg-indigo-50/60",
                  )}
                  onClick={() => {
                    setSelected(decision);
                    setDetail(null);
                    setDetailError(null);
                    setDetailLoading(true);
                  }}
                >
                  <td className="whitespace-nowrap px-4 py-3 text-xs text-slate-500">
                    {dateTime(decision.occurredAt)}
                  </td>
                  <td className="px-4 py-3">
                    <span className="font-medium text-slate-900">{decision.employeeName}</span>
                    <span className="mt-0.5 block text-[11px] text-slate-400">{decision.departmentName}</span>
                  </td>
                  <td className="px-4 py-3">
                    <span className="font-medium text-slate-900">{decision.merchantName}</span>
                    <span className="mt-0.5 block text-[11px] capitalize text-slate-400">
                      {decision.merchantCategory}
                      {decision.approvedVendor ? " · approved vendor" : ""}
                    </span>
                  </td>
                  <td className="whitespace-nowrap px-4 py-3 font-medium tabular-nums text-slate-900">
                    {money(decision.amountCents)}
                  </td>
                  <td className="px-4 py-3">
                    <div className="flex items-center gap-2">
                      <ActionBadge action={decision.action} size="sm" />
                      {decision.isStory ? (
                        <span className="rounded-full bg-indigo-50 px-2 py-0.5 text-[10px] font-semibold uppercase tracking-wide text-indigo-600">
                          Story
                        </span>
                      ) : null}
                    </div>
                  </td>
                  <td className="px-4 py-3">
                    <ObservedOutcome
                      outcome={decision.riskOutcome}
                      source={decision.outcomeSource}
                      maturedAt={decision.labelMaturedAt}
                      riskType={decision.riskType}
                      size="sm"
                    />
                    <span className="mt-1 block text-[10px] text-slate-400">
                      score {decision.riskScore} · estimate
                    </span>
                  </td>
                  <td className="max-w-[300px] px-4 py-3 text-xs text-slate-500">
                    <span className="line-clamp-2">{decision.reason}</span>
                  </td>
                  <td className="px-4 py-3">
                    {decision.baselineAction && decision.changed ? (
                      <span className="inline-flex items-center gap-1.5 text-xs text-slate-500">
                        <ActionBadge action={decision.baselineAction} size="sm" />
                        <span>→</span>
                        <ActionBadge action={decision.action} size="sm" />
                      </span>
                    ) : (
                      <span className="text-xs text-slate-300">same</span>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {rows.length === 0 ? (
            <div className="p-12 text-center text-sm text-slate-500">No decisions match these filters.</div>
          ) : null}
        </div>

        <div className="flex flex-col gap-3 border-t border-slate-100 px-4 py-3 text-xs text-slate-500 sm:flex-row sm:items-center sm:justify-between">
          <span>
            Showing {filtered.length === 0 ? 0 : (currentPage - 1) * PAGE_SIZE + 1}–
            {Math.min(currentPage * PAGE_SIZE, filtered.length)} of {number(filtered.length)}
            {filtered.length !== decisions.length ? ` (of ${number(decisions.length)})` : ""}
          </span>
          <div className="flex items-center gap-2">
            <button
              className={buttonGhostClass}
              type="button"
              disabled={currentPage <= 1}
              onClick={() => setPage((value) => Math.max(1, value - 1))}
            >
              Previous
            </button>
            <span className="tabular-nums">
              {currentPage} / {pageCount}
            </span>
            <button
              className={buttonGhostClass}
              type="button"
              disabled={currentPage >= pageCount}
              onClick={() => setPage((value) => Math.min(pageCount, value + 1))}
            >
              Next
            </button>
          </div>
        </div>
      </div>

      {selected ? (
        <DecisionDrawer
          decision={selected}
          detail={detail}
          detailLoading={detailLoading}
          detailError={detailError}
          onClose={() => setSelected(null)}
        />
      ) : null}
    </>
  );
}
