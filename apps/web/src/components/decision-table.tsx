"use client";

import { useEffect, useMemo, useState } from "react";
import type { CompactDecisionView, EvaluationDetailView } from "@/lib/ui-types";
import type { Action } from "@spendlab/domain/evaluator";
import { classNames, dateOnly, dateTime, money, number, outcomeSourceLabel } from "@/lib/format";
import {
  ActionBadge,
  ObservedOutcome,
  buttonGhostClass,
  cardClass,
  eyebrowClass,
  inputClass,
} from "@/components/ui";

const PAGE_SIZE = 50;
const actions: ("all" | Action)[] = ["all", "allow", "review", "deny"];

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
                <th className="px-4 py-3 font-semibold">Observed outcome</th>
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
        <div className="fixed inset-0 z-50 flex justify-end">
          <button
            type="button"
            aria-label="Close explanation"
            className="absolute inset-0 bg-slate-950/30 backdrop-blur-sm"
            onClick={() => setSelected(null)}
          />
          <aside className="scroll-area relative h-full w-full max-w-xl overflow-y-auto bg-white shadow-2xl">
            <div className="sticky top-0 z-10 border-b border-slate-100 bg-white/95 px-5 py-4 backdrop-blur">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className={eyebrowClass}>Decision explanation</p>
                  <p className="mt-1 font-mono text-[11px] text-slate-400">{selected.transactionId}</p>
                </div>
                <button
                  type="button"
                  className="rounded-lg p-2 text-slate-400 transition hover:bg-slate-100 hover:text-slate-900"
                  onClick={() => setSelected(null)}
                  aria-label="Close"
                >
                  ✕
                </button>
              </div>
              <div className="mt-4 flex flex-wrap items-center gap-3">
                <ActionBadge action={selected.action} />
                <span className="text-lg font-semibold text-slate-950">{money(selected.amountCents)}</span>
                <span className="text-sm text-slate-500">
                  {selected.employeeName} · {selected.merchantName}
                </span>
              </div>
              <p className="mt-2 text-xs text-slate-500">
                {dateTime(selected.occurredAt)} · {selected.merchantCategory}
                {selected.approvedVendor ? " · approved vendor" : ""}
              </p>
            </div>

            <div className="space-y-6 p-5">
              <section className="rounded-xl border border-slate-200 bg-slate-50 p-4">
                <p className={eyebrowClass}>Policy result</p>
                <p className="mt-2 text-sm font-semibold text-slate-900">{selected.reason}</p>
                <div className="mt-3 flex flex-wrap gap-2 text-xs text-slate-500">
                  <span className="rounded-full bg-white px-2 py-1">
                    Observed outcome:{" "}
                    <span className="font-semibold capitalize">{selected.riskOutcome}</span>
                    {selected.riskOutcome === "unknown"
                      ? ` · matures on ${dateOnly(selected.labelMaturedAt)}`
                      : ` · ${outcomeSourceLabel(selected.outcomeSource)}`}
                  </span>
                  <span className="rounded-full bg-white px-2 py-1">
                    Risk type: <span className="font-semibold capitalize">{selected.riskType.replaceAll("_", " ")}</span>
                  </span>
                  <span className="rounded-full bg-white px-2 py-1">
                    Risk score: <span className="font-semibold">{selected.riskScore}/100</span> · estimate
                  </span>
                  {selected.reviewTier ? (
                    <span className="rounded-full bg-white px-2 py-1">
                      Tier: <span className="font-semibold capitalize">{selected.reviewTier}</span>
                    </span>
                  ) : null}
                </div>
              </section>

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
                  <section>
                    <div className="flex items-end justify-between gap-3">
                      <div>
                        <p className={eyebrowClass}>Checks</p>
                        <h3 className="mt-1 text-sm font-semibold text-slate-950">
                          {detail.decision.evaluations.length} evaluated conditions
                        </h3>
                      </div>
                      <span className="text-[11px] text-slate-400">Actual / threshold</span>
                    </div>
                    <div className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
                      {detail.decision.evaluations.map((evaluation) => {
                        const statusStyles =
                          evaluation.status === "failed"
                            ? evaluation.severity === "deny"
                              ? "bg-rose-500"
                              : "bg-amber-400"
                            : evaluation.status === "suppressed"
                              ? "bg-slate-300"
                              : "bg-emerald-400";
                        const statusText =
                          evaluation.status === "failed"
                            ? evaluation.severity === "deny"
                              ? "Deny"
                              : "Review"
                            : evaluation.status === "suppressed"
                              ? "Suppressed"
                              : "Pass";
                        return (
                          <div key={evaluation.id} className="flex gap-3 px-4 py-3">
                            <span className={`mt-1.5 h-2 w-2 shrink-0 rounded-full ${statusStyles}`} />
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <p className="text-sm font-medium text-slate-900">{evaluation.label}</p>
                                <span className="text-[10px] font-semibold uppercase tracking-wide text-slate-400">
                                  {statusText}
                                </span>
                              </div>
                              <p className="mt-1 text-xs leading-5 text-slate-500">{evaluation.message}</p>
                              <p className="mt-1 font-mono text-[10px] text-slate-400">
                                actual {String(evaluation.actual)} / expected {String(evaluation.threshold)}
                              </p>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  </section>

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

                  {detail.decision.suppressed.length > 0 ? (
                    <section>
                      <p className={eyebrowClass}>Suppressed by exception</p>
                      <div className="mt-2 space-y-2">
                        {detail.decision.suppressed.map((hit) => (
                          <div key={hit.id} className="rounded-lg border border-slate-200 p-3 text-xs text-slate-500">
                            <span className="font-semibold text-slate-700">{hit.label}</span> · {hit.message}
                          </div>
                        ))}
                      </div>
                    </section>
                  ) : null}

                  <section className="rounded-xl border border-slate-200 p-4">
                    <p className={eyebrowClass}>Snapshot</p>
                    <div className="mt-2 grid gap-1 text-xs text-slate-500">
                      <span>
                        {detail.row.employeeName} · {detail.row.departmentName} · {detail.row.seniority}
                      </span>
                      <span>
                        {detail.row.merchantName} · {detail.row.merchantCategory} · {detail.row.merchantCountry}
                      </span>
                      <span>
                        Observed outcome: {detail.row.riskOutcome}
                        {detail.row.riskOutcome === "unknown"
                          ? ` (matures on ${dateOnly(detail.row.labelMaturedAt)})`
                          : ` · ${outcomeSourceLabel(detail.row.outcomeSource)}`}
                      </span>
                      <span>
                        Risk-engine score {detail.row.riskScore}/100 · estimate, not ground truth
                        {detail.row.riskEngineVersion ? ` · ${detail.row.riskEngineVersion}` : ""}
                        {detail.row.riskScoreAsOf ? ` · as of ${dateOnly(detail.row.riskScoreAsOf)}` : ""}
                      </span>
                    </div>
                  </section>
                </>
              ) : null}
            </div>
          </aside>
        </div>
      ) : null}
    </>
  );
}
