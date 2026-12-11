export const POLICY_STATUS = {
  draft: "draft",
  active: "active",
  archived: "archived",
} as const;

export type PolicyStatus = (typeof POLICY_STATUS)[keyof typeof POLICY_STATUS];

export type ActivationDecision =
  | { kind: "activate" }
  | { kind: "already_active" }
  | { kind: "not_found" }
  | { kind: "wrong_policy" }
  | { kind: "not_draft" };

export function decideActivation(input: {
  version: { id: string; policyId: string; status: string } | null;
  policyId: string;
  activeVersionId: string | null;
}): ActivationDecision {
  const { version, policyId, activeVersionId } = input;
  if (!version) return { kind: "not_found" };
  if (version.policyId !== policyId) return { kind: "wrong_policy" };
  if (version.status === POLICY_STATUS.active && activeVersionId === version.id) {
    return { kind: "already_active" };
  }
  if (version.status !== POLICY_STATUS.draft) return { kind: "not_draft" };
  return { kind: "activate" };
}
