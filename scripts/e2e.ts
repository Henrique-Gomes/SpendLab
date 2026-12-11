import assert from "node:assert/strict";

const base = process.env.BASE_URL ?? "http://localhost:3000";

type ErrorBody = { error?: { code?: string; message?: string } };

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const payload = (await response.json()) as T & ErrorBody;
  if (!response.ok) {
    throw new Error(`${path} -> ${response.status} ${payload.error?.code ?? ""} ${payload.error?.message ?? ""}`);
  }
  return payload;
}

async function status(path: string, init?: RequestInit): Promise<number> {
  const response = await fetch(`${base}${path}`, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  await response.arrayBuffer();
  return response.status;
}

function log(step: string) {
  console.log(`✓ ${step}`);
}

async function main() {
  const health = await request<{ ok: boolean }>("/api/health");
  assert.equal(health.ok, true);
  log("health");

  const reset = await request<{ transactions: number; reviewRate: number }>("/api/data/reset", {
    method: "POST",
    body: "{}",
  });
  assert.equal(reset.transactions, 30_010);
  log(`reset (${reset.transactions} transactions, ${(reset.reviewRate * 100).toFixed(1)}% review)`);

  const policies = await request<{
    policies: {
      id: string;
      activeVersionId: string | null;
      versions: { id: string; version: number }[];
    }[];
  }>("/api/policies");
  const policy = policies.policies[0];
  const active = policy?.versions.find((version) => version.id === policy.activeVersionId);
  assert.ok(policy);
  assert.ok(active);
  log(`active policy v${active.version}`);

  const baseline = await request<{
    metrics: { reviewRate: number; badApprovalRate: number };
    decisions: unknown[];
  }>("/api/simulate", {
    method: "POST",
    body: JSON.stringify({
      policyVersionId: active.id,
      baselineVersionId: active.id,
      from: "2025-01-01T00:00:00.000Z",
      to: "2025-11-30T23:59:59.999Z",
    }),
  });
  assert.equal(baseline.decisions.length, 30_010);
  assert.ok(baseline.metrics.reviewRate > 0.3);
  log(
    `baseline simulation (${(baseline.metrics.reviewRate * 100).toFixed(1)}% review, ${(
      baseline.metrics.badApprovalRate * 100
    ).toFixed(1)}% bad approvals)`,
  );

  const optimization = await request<{
    feasibility: { feasible: boolean; violations: string[] };
    candidate: { config: unknown; all: { reviewRate: number; denyRate: number } };
    policyDiffs: unknown[];
    budget: { evaluations: number; elapsedMs: number };
  }>("/api/optimize", {
    method: "POST",
    body: JSON.stringify({
      baselineVersionId: active.id,
      knobIds: ["rules.afterHours", "rules.weekend", "rules.newMerchant"],
      targetReviewReduction: 0.3,
      minReviewReduction: 0.2,
      maxBadApprovalRelative: 0.05,
      maxFalseRejectionDelta: 0.01,
      maxDenyRateDelta: 0.01,
      seed: 1337,
      maxEvaluations: 300,
      maxWallClockMs: 20_000,
    }),
  });
  assert.equal(optimization.feasibility.feasible, true);
  assert.ok(optimization.candidate.all.reviewRate < baseline.metrics.reviewRate);
  assert.ok(optimization.candidate.all.denyRate <= 0.08);
  assert.ok(optimization.policyDiffs.length > 0);
  log(
    `optimizer (${optimization.budget.evaluations} evals, ${(
      optimization.candidate.all.reviewRate * 100
    ).toFixed(1)}% review)`,
  );

  const draft = await request<{ version: { id: string; version: number; status: string } }>(
    `/api/policies/${policy.id}/versions`,
    {
      method: "POST",
      body: JSON.stringify({
        config: optimization.candidate.config,
        note: "E2E accepted candidate",
      }),
    },
  );
  assert.equal(draft.version.status, "draft");
  log(`accepted draft v${draft.version.version}`);

  const comparison = await request<{ diffs: unknown[] }>(
    `/api/policies/${policy.id}/compare?from=${active.version}&to=${draft.version.version}`,
  );
  assert.ok(comparison.diffs.length > 0);
  log("version diff");

  const draftRun = await request<{
    metrics: { reviewRate: number };
    decisions: unknown[];
  }>("/api/simulate", {
    method: "POST",
    body: JSON.stringify({
      policyVersionId: draft.version.id,
      baselineVersionId: active.id,
      from: "2025-01-01T00:00:00.000Z",
      to: "2025-11-30T23:59:59.999Z",
    }),
  });
  assert.ok(draftRun.metrics.reviewRate < baseline.metrics.reviewRate);
  assert.equal(draftRun.decisions.length, 30_010);
  log(`draft simulation (${(draftRun.metrics.reviewRate * 100).toFixed(1)}% review)`);

  const activationPath = `/api/policies/${policy.id}/activate`;

  const unknownStatus = await status(activationPath, {
    method: "POST",
    body: JSON.stringify({ versionId: "pv_missing" }),
  });
  assert.equal(unknownStatus, 404);
  log("activation rejects an unknown version");

  const idempotent = await request<{
    policy: { activeVersionId: string; activeVersion: { id: string; status: string } | null };
  }>(activationPath, {
    method: "POST",
    body: JSON.stringify({ versionId: active.id }),
  });
  assert.equal(idempotent.policy.activeVersionId, active.id);
  log("activation is idempotent for the seeded active version");

  const activation = await request<{
    policy: { activeVersionId: string; activeVersion: { id: string; status: string } | null };
  }>(activationPath, {
    method: "POST",
    body: JSON.stringify({ versionId: draft.version.id }),
  });
  assert.equal(activation.policy.activeVersionId, draft.version.id);
  assert.equal(activation.policy.activeVersion?.status, "active");
  log(`activated v${draft.version.version}`);

  const archivedStatus = await status(activationPath, {
    method: "POST",
    body: JSON.stringify({ versionId: active.id }),
  });
  assert.equal(archivedStatus, 400);
  log("activation rejects the archived previous version");

  const activePolicies = await request<{
    policies: {
      id: string;
      activeVersionId: string | null;
      versions: { id: string; version: number; status: string }[];
    }[];
  }>("/api/policies");
  const activePolicy = activePolicies.policies.find((item) => item.id === policy.id);
  assert.equal(activePolicy?.activeVersionId, draft.version.id);
  const activeVersion = activePolicy?.versions.find((item) => item.id === draft.version.id);
  assert.equal(activeVersion?.status, "active");

  const activeRun = await request<{
    metrics: { reviewRate: number };
    decisions: unknown[];
  }>("/api/simulate", {
    method: "POST",
    body: JSON.stringify({
      policyVersionId: draft.version.id,
      baselineVersionId: active.id,
      from: "2025-01-01T00:00:00.000Z",
      to: "2025-11-30T23:59:59.999Z",
    }),
  });
  assert.equal(activeRun.decisions.length, 30_010);
  assert.ok(activeRun.metrics.reviewRate < baseline.metrics.reviewRate);
  log(`active simulation (${(activeRun.metrics.reviewRate * 100).toFixed(1)}% review)`);

  await request("/api/data/reset", { method: "POST", body: "{}" });
  const afterReset = await request<{
    policies: {
      id: string;
      activeVersionId: string | null;
      versions: { id: string; version: number; status: string }[];
    }[];
  }>("/api/policies");
  const resetPolicy = afterReset.policies.find((item) => item.id === policy.id);
  assert.equal(resetPolicy?.activeVersionId, active.id);
  const resetActive = resetPolicy?.versions.find((item) => item.id === active.id);
  assert.equal(resetActive?.status, "active");
  log("reset back to baseline");

  console.log("\nGolden path passed.");
}

main().catch((error) => {
  console.error("\nGolden path failed.");
  console.error(error);
  process.exitCode = 1;
});
