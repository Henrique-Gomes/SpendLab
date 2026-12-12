import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api";
import { evaluateTransaction } from "@/lib/sim/simulate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(request: Request) {
  const url = new URL(request.url);
  const policyVersionId = url.searchParams.get("policyVersionId");
  const transactionId = url.searchParams.get("transactionId");
  if (!policyVersionId || !transactionId) {
    return errorResponse(400, "INVALID_QUERY", "policyVersionId and transactionId are required");
  }

  try {
    const result = await evaluateTransaction({ policyVersionId, transactionId });
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message === "POLICY_VERSION_NOT_FOUND" || message === "TRANSACTION_NOT_FOUND") {
      return errorResponse(404, message, "Not found");
    }
    return errorResponse(500, "EVALUATION_FAILED", message);
  }
}
