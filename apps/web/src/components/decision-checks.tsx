import type { Decision } from "@spendlab/domain/evaluator";
import { eyebrowClass } from "@/components/ui";

/**
 * The full check list and the exception-suppressed hits, shared by the simulator
 * drawer and the single-transaction builder (`simulate-single-transaction`).
 *
 * The markup is the drawer's existing check rendering: one row per evaluation
 * with its status (pass, review, deny, suppressed), message, and actual/threshold
 * values, followed by the hits the approved-vendor bypass suppressed. Passing
 * checks are listed too — the point of the screen is that every condition is
 * explained.
 */
export function DecisionChecks({
  decision,
  showSuppressed = true,
}: {
  decision: Decision;
  /** The builder renders its own suppressed summary, so it sets this false. */
  showSuppressed?: boolean;
}) {
  return (
    <>
      <section>
        <div className="flex items-end justify-between gap-3">
          <div>
            <p className={eyebrowClass}>Checks</p>
            <h3 className="mt-1 text-sm font-semibold text-slate-950">
              {decision.evaluations.length} evaluated conditions
            </h3>
          </div>
          <span className="text-[11px] text-slate-400">Actual / threshold</span>
        </div>
        <div className="mt-3 divide-y divide-slate-100 rounded-xl border border-slate-200">
          {decision.evaluations.map((evaluation) => {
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

      {showSuppressed && decision.suppressed.length > 0 ? (
        <section>
          <p className={eyebrowClass}>Suppressed by exception</p>
          <div className="mt-2 space-y-2">
            {decision.suppressed.map((hit) => (
              <div key={hit.id} className="rounded-lg border border-slate-200 p-3 text-xs text-slate-500">
                <span className="font-semibold text-slate-700">{hit.label}</span> · {hit.message}
              </div>
            ))}
          </div>
        </section>
      ) : null}
    </>
  );
}
