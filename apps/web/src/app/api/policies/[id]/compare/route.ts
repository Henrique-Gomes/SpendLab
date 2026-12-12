import { NextResponse } from "next/server";
import { errorResponse } from "@/lib/api";
import { comparePolicyVersions } from "@/lib/policies";
import { diffPolicy } from "@spendlab/domain/diff";
import { parsePolicyConfig } from "@spendlab/domain/policy";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const url = new URL(_request.url);
  const from = Number(url.searchParams.get("from"));
  const to = Number(url.searchParams.get("to"));
  if (!Number.isInteger(from) || !Number.isInteger(to)) {
    return errorResponse(400, "INVALID_QUERY", "from and to version numbers are required");
  }

  try {
    const { from: fromVersion, to: toVersion } = await comparePolicyVersions(id, from, to);
    const diffs = diffPolicy(parsePolicyConfig(fromVersion.config), parsePolicyConfig(toVersion.config));
    return NextResponse.json({
      from: {
        id: fromVersion.id,
        version: fromVersion.version,
        status: fromVersion.status,
        metrics: fromVersion.metrics,
      },
      to: {
        id: toVersion.id,
        version: toVersion.version,
        status: toVersion.status,
        metrics: toVersion.metrics,
      },
      diffs,
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message === "POLICY_VERSION_NOT_FOUND") {
      return errorResponse(404, message, "Policy version not found");
    }
    return errorResponse(500, "COMPARE_FAILED", message);
  }
}
