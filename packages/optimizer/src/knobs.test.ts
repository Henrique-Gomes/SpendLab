import { describe, expect, it } from "vitest";
import { defaultPolicyConfig } from "@spendlab/domain/policy";
import { getKnobValue, KNOBS } from "./knobs";

function policyPaths(value: unknown, prefix = ""): string[] {
  if (value === null || typeof value !== "object") return prefix ? [prefix] : [];
  return Object.entries(value as Record<string, unknown>).flatMap(([key, child]) =>
    policyPaths(child, prefix ? `${prefix}.${key}` : key),
  );
}

describe("optimizer knob inventory", () => {
  it("exposes the documented knobs", () => {
    expect(KNOBS).toHaveLength(17);
  });

  it("never exposes the risk score or the risk engine as a knob", () => {
    const ids = KNOBS.map((knob) => knob.id);
    const labels = KNOBS.map((knob) => knob.label);

    expect(ids.filter((id) => /risk/i.test(id))).toEqual([]);
    expect(labels.filter((label) => /risk\s*(score|engine)/i.test(label))).toEqual([]);
    expect(ids.filter((id) => /riskscore|riskengine|riskoutcome|risktype|riskscoreasof/i.test(id))).toEqual(
      [],
    );
  });

  it("targets only real policy fields, none of them score- or risk-related", () => {
    const paths = policyPaths(defaultPolicyConfig);
    expect(paths.filter((path) => /risk/i.test(path))).toEqual([]);

    for (const knob of KNOBS) {
      expect(paths).toContain(knob.id);
      expect(() => getKnobValue(defaultPolicyConfig, knob.id)).not.toThrow();
    }
  });
});
