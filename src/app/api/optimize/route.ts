import { NextResponse } from "next/server";
import { z } from "zod";
import { errorResponse, validationError } from "@/lib/api";
import { prisma } from "@/lib/db";
import { parsePolicyConfig } from "@/lib/domain/policy";
import { DEFAULT_KNOB_IDS } from "@/lib/optimizer/knobs";
import { runOptimizer } from "@/lib/optimizer/search";
import { loadFeatureRows, toScoredRow } from "@/lib/sim/simulate";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const schema = z.object({
  baselineVersionId: z.string().min(1),
  knobIds: z.array(z.string()).min(1).max(20).optional(),
  targetReviewReduction: z.number().min(0).max(0.9).default(0.3),
  minReviewReduction: z.number().min(0).max(0.9).default(0.2),
  maxBadApprovalRelative: z.number().min(0).max(1).default(0.05),
  maxFalseRejectionDelta: z.number().min(0).max(0.1).default(0.01),
  maxDenyRateDelta: z.number().min(0).max(0.1).default(0.01),
  seed: z.number().int().default(1337),
  maxEvaluations: z.number().int().min(10).max(600).default(300),
  maxWallClockMs: z.number().int().min(1000).max(30000).default(20000),
});

export async function POST(request: Request) {
  const body = await request.json().catch(() => null);
  const parsed = schema.safeParse(body);
  if (!parsed.success) return validationError(parsed.error);

  const version = await prisma.policyVersion.findUnique({
    where: { id: parsed.data.baselineVersionId },
    select: { id: true, config: true },
  });
  if (!version) return errorResponse(404, "POLICY_VERSION_NOT_FOUND", "Baseline policy version not found");

  try {
    const baseline = parsePolicyConfig(version.config);
    const { meta, rows } = await loadFeatureRows();
    const result = runOptimizer({
      baseline,
      rows: rows.map(toScoredRow),
      selectedKnobIds: parsed.data.knobIds ?? DEFAULT_KNOB_IDS,
      targetReviewReduction: parsed.data.targetReviewReduction,
      minReviewReduction: parsed.data.minReviewReduction,
      maxBadApprovalRelative: parsed.data.maxBadApprovalRelative,
      maxFalseRejectionDelta: parsed.data.maxFalseRejectionDelta,
      maxDenyRateDelta: parsed.data.maxDenyRateDelta,
      seed: parsed.data.seed,
      maxEvaluations: parsed.data.maxEvaluations,
      maxWallClockMs: parsed.data.maxWallClockMs,
      dataset: {
        featureVersion: meta.featureVersion,
        fingerprint: meta.fingerprint,
        rows: rows.length,
        asOf: (meta.lastTransactionAt ?? new Date()).toISOString(),
      },
    });
    return NextResponse.json(result);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Unknown error";
    if (message === "DATASET_NOT_SEEDED" || message === "INSUFFICIENT_DATA") {
      return errorResponse(422, message, "The seeded dataset is not ready");
    }
    if (message === "NO_KNOBS_SELECTED") {
      return errorResponse(400, message, "Select at least one valid knob");
    }
    return errorResponse(500, "OPTIMIZATION_FAILED", message);
  }
}
