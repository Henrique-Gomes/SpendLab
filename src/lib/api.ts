import { NextResponse } from "next/server";
import type { ZodError } from "zod";

export function errorResponse(status: number, code: string, message: string, details?: unknown) {
  return NextResponse.json({ error: { code, message, details } }, { status });
}

export function validationError(error: ZodError) {
  return errorResponse(400, "INVALID_PAYLOAD", "Request validation failed", error.issues);
}

export function parseDate(value: string | undefined | null, label: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`INVALID_DATE:${label}`);
  return date;
}
