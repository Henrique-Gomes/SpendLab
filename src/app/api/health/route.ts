import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  try {
    const meta = await prisma.featureMeta.findUnique({ where: { id: "current" } });
    return NextResponse.json({
      ok: true,
      database: "up",
      dataset: meta
        ? {
            featureVersion: meta.featureVersion,
            fingerprint: meta.fingerprint,
            rows: meta.rowCount,
            lastTransactionAt: meta.lastTransactionAt,
          }
        : null,
    });
  } catch (error) {
    return NextResponse.json(
      { ok: false, error: error instanceof Error ? error.message : "UNKNOWN" },
      { status: 503 },
    );
  }
}
