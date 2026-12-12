import Link from "next/link";
import { notFound } from "next/navigation";
import { getPolicy } from "@/lib/services";
import { POLICY_STATUS } from "@spendlab/domain/policy-lifecycle";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import { ActivateButton } from "@/components/activate-button";
import { PolicyEditor } from "@/components/policy-editor";
import { PageHeader, buttonSecondaryClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PolicyVersionPage({
  params,
}: {
  params: Promise<{ id: string; version: string }>;
}) {
  const { id, version } = await params;
  // `GET /api/policies/:id`: the helper resolves `null` on the service's
  // `404 POLICY_NOT_FOUND`, which is this route's not-found page. The editor and
  // the activation button stay client components calling the proxied `/api/*`.
  const policy = await getPolicy(id);
  if (!policy) notFound();

  const versionNumber = Number(version);
  const policyVersion = policy.versions.find((item) => item.version === versionNumber);
  if (!policyVersion) notFound();

  const config = parsePolicyConfig(policyVersion.config);

  return (
    <div>
      <PageHeader
        eyebrow={`Policy · v${policyVersion.version}`}
        title={
          policyVersion.status === POLICY_STATUS.active
            ? "Edit active policy as a draft"
            : policyVersion.status === POLICY_STATUS.archived
              ? "Edit archived policy as a draft"
              : "Edit draft policy"
        }
        description="This fixed set of knobs is the policy editor. Saving creates a new immutable version; the active policy is not overwritten."
        actions={
          <>
            <Link className={buttonSecondaryClass} href={`/policies/${policy.id}`}>
              Back to policy
            </Link>
            {policyVersion.status === POLICY_STATUS.draft ? (
              <ActivateButton
                policyId={policy.id}
                versionId={policyVersion.id}
                versionNumber={policyVersion.version}
                className={buttonSecondaryClass}
              />
            ) : null}
          </>
        }
      />
      <PolicyEditor
        policyId={policy.id}
        policyName={policy.name}
        versionNumber={policyVersion.version}
        status={policyVersion.status}
        initialConfig={config}
      />
    </div>
  );
}
