import { createHash } from "node:crypto";

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashConfig(config: unknown): string {
  return sha256(JSON.stringify(config));
}

export function shortHash(value: string, length = 8): string {
  return value.slice(0, length);
}
