import type { PolicyDiff } from "@spendlab/domain/diff";
import { money, percent } from "@/lib/format";
import { cardClass, eyebrowClass } from "@/components/ui";

function formatValue(path: string, value: number | boolean | string): string {
  if (typeof value === "boolean") return value ? "Enforced" : "Off";
  if (typeof value === "number") {
    if (path.toLowerCase().includes("cents")) return money(value);
    if (path.toLowerCase().includes("nearcappct")) return percent(value, 0);
    return String(value);
  }
  return value;
}

function DirectionBadge({ direction }: { direction: PolicyDiff["direction"] }) {
  const styles = {
    tighter: "border-emerald-200 bg-emerald-50 text-emerald-700",
    looser: "border-amber-200 bg-amber-50 text-amber-700",
    neutral: "border-slate-200 bg-slate-50 text-slate-500",
  } as const;
  return (
    <span className={`inline-flex rounded-full border px-2 py-0.5 text-[10px] font-semibold capitalize ${styles[direction]}`}>
      {direction}
    </span>
  );
}

export function VersionDiffTable({ diffs }: { diffs: PolicyDiff[] }) {
  if (diffs.length === 0) {
    return (
      <div className={`${cardClass} p-8 text-center text-sm text-slate-500`}>
        These versions are structurally identical.
      </div>
    );
  }

  return (
    <div className={`${cardClass} overflow-hidden`}>
      <div className="border-b border-slate-100 px-5 py-4">
        <p className={eyebrowClass}>{diffs.length} changed parameters</p>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[720px] text-left text-sm">
          <thead className="border-b border-slate-100 bg-slate-50/70 text-[11px] uppercase tracking-[0.12em] text-slate-400">
            <tr>
              <th className="px-5 py-3 font-semibold">Parameter</th>
              <th className="px-5 py-3 font-semibold">Before</th>
              <th className="px-5 py-3 font-semibold">After</th>
              <th className="px-5 py-3 font-semibold">Direction</th>
            </tr>
          </thead>
          <tbody className="divide-y divide-slate-100">
            {diffs.map((diff) => (
              <tr key={diff.path}>
                <td className="px-5 py-3">
                  <p className="font-medium text-slate-900">{diff.label}</p>
                  <p className="mt-0.5 font-mono text-[10px] text-slate-400">{diff.path}</p>
                </td>
                <td className="whitespace-nowrap px-5 py-3 text-slate-500">
                  {formatValue(diff.path, diff.before)}
                </td>
                <td className="whitespace-nowrap px-5 py-3 font-medium text-slate-900">
                  {formatValue(diff.path, diff.after)}
                </td>
                <td className="px-5 py-3">
                  <DirectionBadge direction={diff.direction} />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  );
}
