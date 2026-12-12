/**
 * Presentation helpers for the read-time outcome label view
 * (`transaction-outcomes` phase 3B).
 *
 * A label is never a feature-row column any more: the services derive
 * `riskOutcome` / `riskType` / `outcomeSource` / `labelMaturedAt` from the
 * `transaction_outcomes` replica plus the row's occurrence time and the label
 * date, and every read surface (dashboard story rows, compact decisions, the
 * decision drawer, the evaluation detail, the data summary) carries the same
 * four fields. These helpers are the one place that turns them into the text
 * those surfaces show, so "matured" versus "matures", the `assumed_clean`
 * source, and the `none` risk-type sentinel cannot drift apart between screens.
 *
 * Pure and React-free, so the wording is unit-tested without a page.
 */

import type { OutcomeSource, RiskOutcome } from "@spendlab/domain/labels";
import { dateOnly, number, outcomeSourceLabel, percent } from "./format";

/** The derived label fields every read surface reports. */
export interface DerivedLabelView {
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  /** ISO 8601 maturity date (`occurredAt + 90 days`); a `Date` is accepted for convenience. */
  labelMaturedAt: string | Date;
}

/**
 * The provenance line under the outcome badge.
 *
 * A decided label names its source and the date the 90-day window closed
 * (`chargeback · matured Feb 24, 2026`); an `unknown` label names when it will
 * mature (`pending · matures Feb 24, 2026`). The badge above the line already
 * says `bad`/`clean`/`unknown`, so the line never repeats it.
 */
export function derivedOutcomeDetail(label: DerivedLabelView): string {
  const source = outcomeSourceLabel(label.outcomeSource);
  const matured = dateOnly(label.labelMaturedAt);
  return label.riskOutcome === "unknown" ? `${source} · matures ${matured}` : `${source} · matured ${matured}`;
}

/** The risk type as screen text; the `none` sentinel is an em dash, not the word. */
export function riskTypeLabel(riskType: string): string {
  const trimmed = riskType.trim();
  return trimmed.length === 0 || trimmed === "none" ? "—" : trimmed.replaceAll("_", " ");
}

/** True when a risk type is worth a row of its own (it is not the `none` sentinel). */
export function hasRiskType(riskType: string): boolean {
  return riskTypeLabel(riskType) !== "—";
}

/**
 * The coverage line the simulator result and the data screen show.
 *
 * `100.0% coverage · 30,010 labeled · 0 unknown` — the same three numbers the
 * metrics report, so a run's header and its metrics cannot disagree.
 */
export function coverageDetail(coverage: {
  labeledRows: number;
  unknownRows: number;
  coverage: number;
}): string {
  return `${percent(coverage.coverage)} coverage · ${number(coverage.labeledRows)} labeled · ${number(
    coverage.unknownRows,
  )} unknown`;
}
