import { describe, expect, it } from "vitest";
import { coverageDetail, derivedOutcomeDetail, hasRiskType, riskTypeLabel } from "./outcome-view";

/**
 * The label view's wording (`transaction-outcomes` phase 3B).
 *
 * The services derive the four label fields at read time; these helpers are the
 * only place the screens turn them into text, so a decided label reads
 * "source · matured <date>", an open window reads "pending · matures <date>",
 * and the `none` risk-type sentinel never leaks as a word.
 */

describe("derivedOutcomeDetail", () => {
  it("names the deciding source and the maturity date of a bad label", () => {
    expect(
      derivedOutcomeDetail({
        riskOutcome: "bad",
        riskType: "near_cap",
        outcomeSource: "chargeback",
        labelMaturedAt: "2026-02-24T14:00:00.000Z",
      }),
    ).toBe("chargeback · matured Feb 24, 2026");
  });

  it("uses the assumed-clean source for a matured row with no observation", () => {
    expect(
      derivedOutcomeDetail({
        riskOutcome: "clean",
        riskType: "none",
        outcomeSource: "assumed_clean",
        labelMaturedAt: "2026-01-30T00:48:00.000Z",
      }),
    ).toBe("assumed clean · matured Jan 30, 2026");
  });

  it("reports an open window as pending and its maturity date, not a decided label", () => {
    expect(
      derivedOutcomeDetail({
        riskOutcome: "unknown",
        riskType: "none",
        outcomeSource: "pending",
        labelMaturedAt: new Date("2026-05-01T00:00:00.000Z"),
      }),
    ).toBe("pending · matures May 1, 2026");
  });
});

describe("riskTypeLabel", () => {
  it("hides the none sentinel behind an em dash", () => {
    expect(riskTypeLabel("none")).toBe("—");
    expect(riskTypeLabel("")).toBe("—");
    expect(riskTypeLabel("  ")).toBe("—");
    expect(hasRiskType("none")).toBe(false);
  });

  it("dashes the vocabulary for display", () => {
    expect(riskTypeLabel("near_cap")).toBe("near cap");
    expect(riskTypeLabel("blocked_category")).toBe("blocked category");
    expect(hasRiskType("high_amount")).toBe(true);
  });
});

describe("coverageDetail", () => {
  it("reports the same three numbers the metrics use", () => {
    expect(coverageDetail({ labeledRows: 30_010, unknownRows: 0, coverage: 1 })).toBe(
      "100.0% coverage · 30,010 labeled · 0 unknown",
    );
  });

  it("shows a partial coverage honestly", () => {
    expect(coverageDetail({ labeledRows: 1_200, unknownRows: 300, coverage: 0.8 })).toBe(
      "80.0% coverage · 1,200 labeled · 300 unknown",
    );
  });
});
