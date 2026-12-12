import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, validationError } from "@/lib/api";
import { activatePolicyVersion } from "@/lib/policies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const schema = z.object({
  versionId: z.string().min(1),
});

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  try {
    const policy = await activatePolicyVersion(id, parsed.data.versionId);
    return NextResponse.json({ policy });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message === "POLICY_NOT_FOUND" || message === "POLICY_VERSION_NOT_FOUND") {
      return errorResponse(404, message, "Policy or version not found");
    }
    if (message === "VERSION_NOT_IN_POLICY" || message === "VERSION_NOT_ACTIVATABLE") {
      return errorResponse(400, message, "Version cannot be activated");
    }
    return errorResponse(500, "ACTIVATION_FAILED", message);
  }
}
