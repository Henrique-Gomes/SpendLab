import type { Calibration } from "@spendlab/domain/calibration";
import { number, percent } from "@/lib/format";
import { cardClass, eyebrowClass } from "@/components/ui";

/**
 * Risk-score calibration by band. Diagnostic only: the score is a decision-time estimate, never a
 * label, and the primary rates are measured on outcome labels.
 */
export function CalibrationPanel({
  calibration,
  riskEngineVersion,
  className,
}: {
  calibration: Calibration | null;
  riskEngineVersion?: string | null;
  className?: string;
}) {
  const version = calibration?.riskEngineVersion ?? riskEngineVersion ?? null;
  const maturedRows = calibration?.bands.reduce((total, band) => total + band.rows, 0) ?? 0;

  return (
    <section className={`${cardClass} p-6${className ? ` ${className}` : ""}`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Risk-score calibration</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
            The score is an estimate, not ground truth
          </h2>
        </div>
        <div className="text-right text-xs text-slate-500">
          <p>
            Engine <span className="font-mono text-[11px]">{version ?? "—"}</span>
          </p>
          <p className="mt-1">{number(maturedRows)} matured rows · diagnostic only</p>
        </div>
      </div>
      <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-500">
        Bands group matured rows by the risk engine&apos;s decision-time score. Bad-approval rates vary
        by band but do not separate bad from clean perfectly, and they never feed the primary metrics —
        review, bad-approval, and false-rejection rates use the outcome labels derived from the
        transaction outcome replica.
      </p>

      {calibration ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[560px] text-left text-sm">
            <thead className="border-b border-slate-100 text-[11px] uppercase tracking-[0.12em] text-slate-400">
              <tr>
                <th className="py-2 pr-4 font-semibold">Score band</th>
                <th className="py-2 pr-4 text-right font-semibold">Matured rows</th>
                <th className="py-2 pr-4 text-right font-semibold">Allowed</th>
                <th className="py-2 pr-4 text-right font-semibold">Bad approvals</th>
                <th className="py-2 text-right font-semibold">Bad-approval rate</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {calibration.bands.map((band) => (
                <tr key={band.band}>
                  <td className="py-2.5 pr-4 font-mono text-xs text-slate-700">{band.band}</td>
                  <td className="py-2.5 pr-4 text-right tabular-nums text-slate-600">{number(band.rows)}</td>
                  <td className="py-2.5 pr-4 text-right tabular-nums text-slate-600">{number(band.allowed)}</td>
                  <td className="py-2.5 pr-4 text-right tabular-nums text-slate-600">
                    {number(band.badApprovals)}
                  </td>
                  <td className="py-2.5 text-right font-medium tabular-nums text-slate-900">
                    {band.allowed === 0 ? "—" : percent(band.badApprovalRate)}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <p className="mt-4 rounded-xl border border-slate-200 bg-slate-50 p-3 text-xs leading-5 text-slate-500">
          Calibration is not recorded for this dataset. Reseed to populate the score bands.
        </p>
      )}
    </section>
  );
}
