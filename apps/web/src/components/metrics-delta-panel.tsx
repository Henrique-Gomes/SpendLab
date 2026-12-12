import type { Metrics } from "@spendlab/domain/metrics";
import { compareMetricDeltas, type MetricsDeltaComparison } from "@/lib/metrics-delta";
import { cardClass, eyebrowClass } from "@/components/ui";

function missingMessage(
  comparison: MetricsDeltaComparison,
  fromVersion: number,
  toVersion: number,
): string {
  if (comparison.missing.baseline && comparison.missing.target) {
    return `Neither v${fromVersion} nor v${toVersion} has stored metrics, so there is no baseline to compare.`;
  }
  if (comparison.missing.baseline) {
    return `v${fromVersion} has no stored metrics, so there is no baseline for v${toVersion}. Deltas are hidden rather than estimated.`;
  }
  return `v${toVersion} has no stored metrics, so there is no target for v${fromVersion}. Deltas are hidden rather than estimated.`;
}

/**
 * Read-only movement between the stored metrics of two policy versions.
 *
 * The `from` version is the baseline. Rates are shown in percentage points; the
 * review-cost row keeps the absolute and relative delta. Both stored blocks are
 * required — a version without metrics reports the gap instead of a zero.
 */
export function MetricsDeltaPanel({
  from,
  to,
  fromVersion,
  toVersion,
}: {
  from: Metrics | null;
  to: Metrics | null;
  fromVersion: number;
  toVersion: number;
}) {
  const comparison = compareMetricDeltas(from, to);

  return (
    <section className={`${cardClass} p-6`}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <p className={eyebrowClass}>Metric deltas</p>
          <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
            Movement from the baseline
          </h2>
        </div>
        <p className="text-right text-xs text-slate-500">
          Baseline v{fromVersion} → target v{toVersion}
        </p>
      </div>
      <p className="mt-2 max-w-3xl text-sm leading-6 text-slate-500">
        Rates are percentage points against the baseline; review cost shows the absolute and relative
        change. The from version is the baseline, matching the structural diff direction.
      </p>

      {comparison.status === "ready" ? (
        <div className="mt-4 overflow-x-auto">
          <table className="w-full min-w-[680px] text-left text-sm">
            <thead className="border-b border-slate-100 text-[11px] uppercase tracking-[0.12em] text-slate-400">
              <tr>
                <th className="py-2 pr-4 font-semibold">Metric</th>
                <th className="py-2 pr-4 text-right font-semibold">Baseline v{fromVersion}</th>
                <th className="py-2 pr-4 text-right font-semibold">Target v{toVersion}</th>
                <th className="py-2 font-semibold">Delta vs baseline</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-100">
              {comparison.rows.map((row) => (
                <tr key={row.key} data-metric={row.key} data-direction={row.direction}>
                  <td className="py-2.5 pr-4 font-medium text-slate-900">{row.label}</td>
                  <td className="py-2.5 pr-4 text-right tabular-nums text-slate-600">{row.baseline}</td>
                  <td className="py-2.5 pr-4 text-right font-medium tabular-nums text-slate-900">
                    {row.target}
                  </td>
                  <td
                    className={`py-2.5 tabular-nums ${
                      row.direction === "flat" ? "text-slate-500" : "font-medium text-slate-900"
                    }`}
                  >
                    {row.delta}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : (
        <div className="mt-4 rounded-xl border border-dashed border-slate-200 bg-slate-50 p-4">
          <p className="text-sm font-semibold text-slate-900">Metric deltas unavailable</p>
          <p className="mt-1 text-sm leading-6 text-slate-500">
            {missingMessage(comparison, fromVersion, toVersion)}
          </p>
        </div>
      )}
    </section>
  );
}
