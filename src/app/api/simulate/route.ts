import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, parseDate, validationError } from "@/lib/api";
import { simulatePolicy } from "@/lib/sim/simulate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const schema = z.object({
  policyVersionId: z.string().min(1),
  baselineVersionId: z.string().min(1).optional().nullable(),
  from: z.string().optional().nullable(),
  to: z.string().optional().nullable(),
  asOf: z.string().optional().nullable(),
});

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  try {
    const from = parseDate(parsed.data.from, "from");
    const to = parseDate(parsed.data.to, "to");
    const asOf = parseDate(parsed.data.asOf, "asOf");
    if (from && to && from.getTime() > to.getTime()) {
      return errorResponse(400, "INVALID_RANGE", "from must be before to");
    }

    const result = await simulatePolicy({
      policyVersionId: parsed.data.policyVersionId,
      baselineVersionId: parsed.data.baselineVersionId,
      from,
      to,
      asOf,
    });
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message === "POLICY_VERSION_NOT_FOUND" || message === "BASELINE_VERSION_NOT_FOUND") {
      return errorResponse(404, message, "Policy version not found");
    }
    if (message === "DATASET_NOT_SEEDED") {
      return errorResponse(422, message, "Seed the dataset first");
    }
    if (message.startsWith("INVALID_DATE")) {
      return errorResponse(400, "INVALID_DATE", message);
    }
    return errorResponse(500, "SIMULATION_FAILED", message);
  }
}
