import { NextResponse } from "next/server";
import { prisma } from "@/lib/db";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export async function GET() {
  const [meta, policy, transactions, stories] = await Promise.all([
    prisma.featureMeta.findUnique({ where: { id: "current" } }),
    prisma.policy.findFirst({
      include: { activeVersion: true },
      orderBy: { createdAt: "asc" },
    }),
    prisma.transaction.aggregate({
      _count: true,
      _sum: { amountCents: true },
      _min: { occurredAt: true },
      _max: { occurredAt: true },
    }),
    prisma.transaction.count({ where: { isStory: true } }),
  ]);

  return NextResponse.json({
    dataset: meta
      ? {
          featureVersion: meta.featureVersion,
          fingerprint: meta.fingerprint,
          rows: meta.rowCount,
          lastTransactionAt: meta.lastTransactionAt,
        }
      : null,
    policy: policy
      ? {
          id: policy.id,
          name: policy.name,
          activeVersion: policy.activeVersion
            ? {
                id: policy.activeVersion.id,
                version: policy.activeVersion.version,
                status: policy.activeVersion.status,
                metrics: policy.activeVersion.metrics,
                configHash: policy.activeVersion.configHash,
              }
            : null,
        }
      : null,
    transactions: {
      count: transactions._count,
      amountCents: transactions._sum.amountCents ?? 0,
      firstAt: transactions._min.occurredAt,
      lastAt: transactions._max.occurredAt,
      stories,
    },
  });
}
