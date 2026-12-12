import { randomUUID } from "node:crypto";
import type { Prisma } from "@prisma/client";
import { prisma } from "./db";
import { parsePolicyConfig, type PolicyConfig } from "@spendlab/domain/policy";
import { evaluatePolicy } from "@spendlab/domain/evaluator";
import { decideActivation, POLICY_STATUS } from "@spendlab/domain/policy-lifecycle";
import { computeMetrics } from "@spendlab/domain/metrics";
import { hashConfig } from "@spendlab/domain/hash";
import { loadLabeledRows, toScoredRow } from "./sim/simulate";

export async function listPolicies() {
  return prisma.policy.findMany({
    include: {
      activeVersion: true,
      versions: { orderBy: { version: "desc" } },
    },
    orderBy: { createdAt: "asc" },
  });
}

export async function getPolicy(id: string) {
  return prisma.policy.findUnique({
    where: { id },
    include: {
      activeVersion: true,
      versions: { orderBy: { version: "desc" } },
    },
  });
}

export async function getPolicyVersion(policyId: string, version: number) {
  return prisma.policyVersion.findUnique({
    where: { policyId_version: { policyId, version } },
    include: { policy: true },
  });
}

export async function createPolicyVersion(params: {
  policyId: string;
  config: PolicyConfig;
  note?: string;
}) {
  const policy = await prisma.policy.findUnique({ where: { id: params.policyId } });
  if (!policy) throw new Error("POLICY_NOT_FOUND");

  const config = parsePolicyConfig(params.config);
  const latest = await prisma.policyVersion.aggregate({
    where: { policyId: params.policyId },
    _max: { version: true },
  });
  const nextVersion = (latest._max.version ?? 0) + 1;
  const { rows, labels } = await loadLabeledRows();
  const metrics = computeMetrics(
    rows.map((row) => ({
      row: toScoredRow(row, labels.get(row.transactionId)),
      decision: evaluatePolicy(row, config),
    })),
  );

  return prisma.policyVersion.create({
    data: {
      id: `pv_${randomUUID()}`,
      policyId: params.policyId,
      version: nextVersion,
      config: config as unknown as Prisma.InputJsonValue,
      configHash: hashConfig(config),
      status: "draft",
      metrics: metrics as unknown as Prisma.InputJsonValue,
      note: params.note ?? "Draft version",
    },
  });
}

export async function activatePolicyVersion(policyId: string, versionId: string) {
  const [policy, version] = await Promise.all([
    prisma.policy.findUnique({
      where: { id: policyId },
      select: { id: true, activeVersionId: true },
    }),
    prisma.policyVersion.findUnique({
      where: { id: versionId },
      select: { id: true, policyId: true, status: true },
    }),
  ]);

  if (!policy) throw new Error("POLICY_NOT_FOUND");

  const decision = decideActivation({
    version,
    policyId,
    activeVersionId: policy.activeVersionId,
  });

  if (decision.kind === "not_found") throw new Error("POLICY_VERSION_NOT_FOUND");
  if (decision.kind === "wrong_policy") throw new Error("VERSION_NOT_IN_POLICY");
  if (decision.kind === "not_draft") throw new Error("VERSION_NOT_ACTIVATABLE");

  if (decision.kind === "already_active") {
    const current = await getPolicy(policyId);
    if (!current) throw new Error("POLICY_NOT_FOUND");
    return current;
  }

  return prisma.$transaction(async (tx) => {
    await tx.policyVersion.updateMany({
      where: { policyId, status: POLICY_STATUS.active },
      data: { status: POLICY_STATUS.archived },
    });
    await tx.policyVersion.update({
      where: { id: versionId },
      data: { status: POLICY_STATUS.active },
    });
    return tx.policy.update({
      where: { id: policyId },
      data: { activeVersionId: versionId },
      include: {
        activeVersion: true,
        versions: { orderBy: { version: "desc" } },
      },
    });
  });
}

export async function comparePolicyVersions(policyId: string, fromVersion: number, toVersion: number) {
  const [from, to] = await Promise.all([
    getPolicyVersion(policyId, fromVersion),
    getPolicyVersion(policyId, toVersion),
  ]);
  if (!from || !to) throw new Error("POLICY_VERSION_NOT_FOUND");
  return { from, to };
}
