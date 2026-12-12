import type { Metrics } from "@spendlab/domain/metrics";
import { metricsDelta } from "@spendlab/domain/metrics";
import { money, percent } from "@/lib/format";

/**
 * Compare-screen metric deltas.
 *
 * The `from` version is the baseline and the `to` version is the target, matching
 * the structural diff's direction. Rates are reported in percentage points
 * (`+2.1 pp vs baseline (57.9%)`); review cost keeps the absolute and relative
 * movement (`+$1,200 (+0.6%) vs baseline ($212,072)`). A version without stored
 * metrics yields the `missing` state instead of a fabricated zero delta.
 */

export type DeltaDirection = "up" | "down" | "flat";
export type DeltaKind = "rate" | "cost";

export type MetricDeltaKey =
  | "reviewRate"
  | "badApprovalRate"
  | "falseRejectionRate"
  | "denyRate"
  | "reviewCostCents";

/** One row of the compare screen's metric-delta panel. */
export interface MetricDeltaRow {
  key: MetricDeltaKey;
  label: string;
  kind: DeltaKind;
  /** Baseline (`from`) value, formatted for display. */
  baseline: string;
  /** Target (`to`) value, formatted for display. */
  target: string;
  /** Delta label, including the baseline value. */
  delta: string;
  direction: DeltaDirection;
  /** Rate: signed percentage points. Cost: signed cents. `null` when not stored. */
  value: number | null;
}

export interface MetricsDeltaComparison {
  status: "ready" | "missing";
  /** Empty when either version has no stored metrics. */
  rows: MetricDeltaRow[];
  /** Which side has no stored metrics; both `false` when `status` is `ready`. */
  missing: { baseline: boolean; target: boolean };
}

export interface RateDeltaFormat {
  /** Signed percentage points, rounded to one decimal. */
  deltaPp: number;
  direction: DeltaDirection;
  label: string;
}

export interface CostDeltaFormat {
  /** Signed cents. */
  deltaCents: number;
  /** `null` when the baseline is zero: relative growth is undefined. */
  relative: number | null;
  direction: DeltaDirection;
  label: string;
  /** The absolute part, e.g. `+$1,200`. */
  absolute: string;
  /** The relative part, e.g. `+0.6%`; `null` with a zero baseline. */
  relativeLabel: string | null;
}

const RATE_ROWS: { key: MetricDeltaKey; label: string }[] = [
  { key: "reviewRate", label: "Review rate" },
  { key: "badApprovalRate", label: "Bad-approval rate" },
  { key: "falseRejectionRate", label: "False-rejection rate" },
  { key: "denyRate", label: "Deny rate" },
];

/**
 * Format a rate delta. `delta` is the fraction movement (`to - from`), not the
 * target value: callers should format with the baseline `from` rate.
 */
export function formatRateDelta(delta: number, baseline: number): RateDeltaFormat {
  const deltaPp = round(delta * 100, 1);
  return {
    deltaPp,
    direction: directionOf(deltaPp),
    label: `${signedFixed(deltaPp, 1)} pp vs baseline (${percent(baseline, 1)})`,
  };
}

/** Format a review-cost delta in cents against the baseline cost in cents. */
export function formatCostDelta(deltaCents: number, baselineCents: number): CostDeltaFormat {
  const delta = Math.round(deltaCents);
  const relative = baselineCents === 0 ? null : delta / baselineCents;
  const absolute = signedMoney(delta);
  const relativeLabel = relative === null ? null : signedPercent(relative);

  return {
    deltaCents: delta,
    relative,
    direction: directionOf(delta),
    label: `${absolute}${relativeLabel === null ? "" : ` (${relativeLabel})`} vs baseline (${money(baselineCents)})`,
    absolute,
    relativeLabel,
  };
}

/**
 * Build the panel rows from the two stored metric blocks.
 *
 * Either block may be `null` (a version saved without metrics): the result then
 * reports which side is missing and carries no rows. A stored block whose field
 * is absent (older serialized metrics) yields a `Not stored` row for that metric
 * only; no delta is fabricated.
 */
export function compareMetricDeltas(
  from: Metrics | null,
  to: Metrics | null,
): MetricsDeltaComparison {
  const missing = { baseline: from === null, target: to === null };
  if (from === null || to === null) {
    return { status: "missing", rows: [], missing };
  }

  const deltas = metricsDelta(to, from);

  const rows: MetricDeltaRow[] = RATE_ROWS.map(({ key, label }) => {
    const baseline = from[key];
    const target = to[key];
    if (!isStoredNumber(baseline) || !isStoredNumber(target)) {
      return notStoredRow(key, label, "rate", baseline, target);
    }
    const formatted = formatRateDelta(deltas[key], baseline);
    return {
      key,
      label,
      kind: "rate",
      baseline: percent(baseline, 1),
      target: percent(target, 1),
      delta: formatted.label,
      direction: formatted.direction,
      value: formatted.deltaPp,
    };
  });

  if (!isStoredNumber(from.reviewCostCents) || !isStoredNumber(to.reviewCostCents)) {
    rows.push(
      notStoredRow(
        "reviewCostCents",
        "Review cost",
        "cost",
        from.reviewCostCents,
        to.reviewCostCents,
      ),
    );
  } else {
    const formatted = formatCostDelta(deltas.reviewCostCents, from.reviewCostCents);
    rows.push({
      key: "reviewCostCents",
      label: "Review cost",
      kind: "cost",
      baseline: money(from.reviewCostCents),
      target: money(to.reviewCostCents),
      delta: formatted.label,
      direction: formatted.direction,
      value: formatted.deltaCents,
    });
  }

  return { status: "ready", rows, missing };
}

/** True when the value is a finite number the service actually stored. */
function isStoredNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function notStoredRow(
  key: MetricDeltaKey,
  label: string,
  kind: DeltaKind,
  baseline: unknown,
  target: unknown,
): MetricDeltaRow {
  return {
    key,
    label,
    kind,
    baseline: isStoredNumber(baseline) ? formatStored(baseline, kind) : "—",
    target: isStoredNumber(target) ? formatStored(target, kind) : "—",
    delta: "Not stored",
    direction: "flat",
    value: null,
  };
}

function formatStored(value: number, kind: DeltaKind): string {
  return kind === "rate" ? percent(value, 1) : money(value);
}

function directionOf(value: number): DeltaDirection {
  if (value > 0) return "up";
  if (value < 0) return "down";
  return "flat";
}

/** Round and normalize `-0`, so an unchanged metric reads `0.0`, not `-0.0`. */
function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  const rounded = Math.round(value * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function signedFixed(value: number, digits: number): string {
  return `${value > 0 ? "+" : ""}${value.toFixed(digits)}`;
}

function signedPercent(value: number): string {
  const rounded = round(value * 100, 1);
  return `${rounded > 0 ? "+" : ""}${percent(rounded / 100, 1)}`;
}

function signedMoney(cents: number): string {
  if (cents === 0) return money(0);
  const magnitude = Math.abs(cents);
  return `${cents > 0 ? "+" : "-"}${money(magnitude, magnitude % 100 === 0 ? 0 : 2)}`;
}
