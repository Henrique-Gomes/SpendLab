import { NextResponse } from "next/server";
import { listPolicies } from "@/lib/policies";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const policies = await listPolicies();
  return NextResponse.json({ policies });
}
