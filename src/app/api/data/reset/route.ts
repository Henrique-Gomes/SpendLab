import { NextResponse } from "next/server";
import { seedDatabase } from "@/lib/seed";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

export async function POST() {
  try {
    const summary = await seedDatabase();
    return NextResponse.json({ ok: true, ...summary });
  } catch (error) {
    return NextResponse.json(
      { error: { code: "SEED_FAILED", message: error instanceof Error ? error.message : "Unknown error" } },
      { status: 500 },
    );
  }
}
