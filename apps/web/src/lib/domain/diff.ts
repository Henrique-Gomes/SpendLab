import type { PolicyConfig } from "./policy";

export type PolicyDiff = {
  path: string;
  before: number | boolean | string;
  after: number | boolean | string;
  direction: "tighter" | "looser" | "neutral";
  label: string;
};

type Leaf = number | boolean | string;

function flatten(value: unknown, prefix = "", out = new Map<string, Leaf>()): Map<string, Leaf> {
  if (value === null || value === undefined) return out;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    out.set(prefix, value);
    return out;
  }
  if (Array.isArray(value)) {
    out.set(prefix, JSON.stringify(value));
    return out;
  }
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value)) {
      flatten(child, prefix ? `${prefix}.${key}` : key, out);
    }
  }
  return out;
}

function labelFor(path: string): string {
  return path
    .split(".")
    .map((part) => part.replace(/([A-Z])/g, " $1").replace(/^./, (char) => char.toUpperCase()))
    .join(" · ");
}

function directionFor(path: string, before: Leaf, after: Leaf): PolicyDiff["direction"] {
  if (before === after) return "neutral";
  const key = path.toLowerCase();

  if (typeof before === "boolean" && typeof after === "boolean") {
    if (key.includes("bypass")) return after ? "looser" : "tighter";
    return after ? "tighter" : "looser";
  }

  if (typeof before === "number" && typeof after === "number") {
    const lowerIsTighter =
      key.includes("cents") ||
      key.includes("max24h") ||
      key.includes("max7d") ||
      key.includes("threshold") ||
      key.includes("zscore");
    const higherIsTighter = key.includes("nearcappct");
    if (lowerIsTighter) return after < before ? "tighter" : "looser";
    if (higherIsTighter) return after > before ? "tighter" : "looser";
    return "neutral";
  }

  return "neutral";
}

export function diffPolicy(before: PolicyConfig, after: PolicyConfig): PolicyDiff[] {
  const a = flatten(before);
  const b = flatten(after);
  const paths = new Set([...a.keys(), ...b.keys()]);
  const diffs: PolicyDiff[] = [];

  for (const path of [...paths].sort()) {
    const left = a.get(path);
    const right = b.get(path);
    if (left === undefined || right === undefined || left === right) continue;
    diffs.push({
      path,
      before: left,
      after: right,
      direction: directionFor(path, left, right),
      label: labelFor(path),
    });
  }

  return diffs;
}
