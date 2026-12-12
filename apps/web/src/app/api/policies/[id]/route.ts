import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api";
import { getPolicy } from "@/lib/policies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const policy = await getPolicy(id);
  if (!policy) return errorResponse(404, "POLICY_NOT_FOUND", "Policy not found");
  return NextResponse.json({ policy });
}
