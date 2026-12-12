import type { PolicyConfig } from "@spendlab/domain/policy";

export type Knob = {
  id: string;
  label: string;
  kind: "number" | "boolean";
  min?: number;
  max?: number;
  step?: number;
  defaultSelected?: boolean;
  hint?: string;
};

export const KNOBS: Knob[] = [
  {
    id: "limits.perTransactionCents",
    label: "Per-transaction cap",
    kind: "number",
    min: 10_000,
    max: 250_000,
    step: 25_000,
    hint: "USD cents",
  },
  {
    id: "limits.employeeMonthlyCents",
    label: "Employee monthly cap",
    kind: "number",
    min: 100_000,
    max: 5_000_000,
    step: 250_000,
    hint: "USD cents",
  },
  {
    id: "limits.departmentMonthlyCents",
    label: "Department monthly cap",
    kind: "number",
    min: 10_000_000,
    max: 500_000_000,
    step: 10_000_000,
    hint: "USD cents",
  },
  {
    id: "limits.employeeCategoryMonthlyCents",
    label: "Employee category monthly cap",
    kind: "number",
    min: 50_000,
    max: 1_000_000,
    step: 50_000,
    hint: "USD cents",
  },
  {
    id: "limits.nearCapPct",
    label: "Near-cap review band",
    kind: "number",
    min: 0.01,
    max: 0.3,
    step: 0.01,
    hint: "0.01–0.30",
  },
  {
    id: "rules.afterHours",
    label: "After-hours review",
    kind: "boolean",
    defaultSelected: true,
  },
  {
    id: "rules.weekend",
    label: "Weekend review",
    kind: "boolean",
    defaultSelected: true,
  },
  {
    id: "rules.foreignMerchant",
    label: "Foreign merchant review",
    kind: "boolean",
  },
  {
    id: "rules.newMerchant",
    label: "New merchant review",
    kind: "boolean",
    defaultSelected: true,
  },
  {
    id: "rules.velocity.enabled",
    label: "Velocity review",
    kind: "boolean",
  },
  {
    id: "rules.velocity.max24h",
    label: "Velocity max in 24h",
    kind: "number",
    min: 1,
    max: 12,
    step: 1,
  },
  {
    id: "rules.velocity.max7d",
    label: "Velocity max in 7d",
    kind: "number",
    min: 4,
    max: 30,
    step: 2,
  },
  {
    id: "rules.duplicate.enabled",
    label: "Duplicate review",
    kind: "boolean",
  },
  {
    id: "rules.duplicate.threshold",
    label: "Duplicate threshold",
    kind: "number",
    min: 1,
    max: 5,
    step: 1,
  },
  {
    id: "rules.outlier.enabled",
    label: "Outlier review",
    kind: "boolean",
  },
  {
    id: "rules.outlier.zscore",
    label: "Outlier z-score",
    kind: "number",
    min: 1.5,
    max: 5,
    step: 0.5,
  },
  {
    id: "exceptions.approvedVendorBypass",
    label: "Approved-vendor bypass",
    kind: "boolean",
  },
];

export const DEFAULT_KNOB_IDS = KNOBS.filter((knob) => knob.defaultSelected).map((knob) => knob.id);

export function knobById(id: string): Knob | undefined {
  return KNOBS.find((knob) => knob.id === id);
}

export function getKnobValue(config: PolicyConfig, id: string): number | boolean {
  const segments = id.split(".");
  let current: unknown = config;
  for (const segment of segments) {
    if (current === null || typeof current !== "object") throw new Error(`INVALID_KNOB:${id}`);
    current = (current as Record<string, unknown>)[segment];
  }
  if (typeof current !== "number" && typeof current !== "boolean") throw new Error(`INVALID_KNOB:${id}`);
  return current;
}

export function setKnobValue(config: PolicyConfig, id: string, value: number | boolean): PolicyConfig {
  const next = JSON.parse(JSON.stringify(config)) as PolicyConfig;
  const segments = id.split(".");
  let current: Record<string, unknown> = next as unknown as Record<string, unknown>;
  for (const segment of segments.slice(0, -1)) {
    const child = current[segment];
    if (child === null || typeof child !== "object") throw new Error(`INVALID_KNOB:${id}`);
    current = child as Record<string, unknown>;
  }
  current[segments[segments.length - 1]] = value;
  return next;
}

export function clampKnob(knob: Knob, value: number): number {
  const min = knob.min ?? Number.NEGATIVE_INFINITY;
  const max = knob.max ?? Number.POSITIVE_INFINITY;
  const clamped = Math.min(max, Math.max(min, value));
  if (knob.step && knob.step > 0) {
    const offset = Math.round((clamped - min) / knob.step) * knob.step + min;
    return Math.min(max, Math.max(min, Number(offset.toFixed(6))));
  }
  return clamped;
}
