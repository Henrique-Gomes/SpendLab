import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, validationError } from "@/lib/api";
import { createPolicyVersion } from "@/lib/policies";
import { safePolicyConfig } from "@spendlab/domain/policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const schema = z.object({
  config: z.unknown(),
  note: z.string().max(200).optional(),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  const config = safePolicyConfig(parsed.data.config);
  if (!config.success) return validationError(config.error);

  try {
    const version = await createPolicyVersion({
      policyId: id,
      config: config.data,
      note: parsed.data.note,
    });
    return NextResponse.json({ version }, { status: 201 });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message === "POLICY_NOT_FOUND") {
      return errorResponse(404, "POLICY_NOT_FOUND", "Policy not found");
    }
    return errorResponse(500, "VERSION_CREATE_FAILED", message);
  }
}
