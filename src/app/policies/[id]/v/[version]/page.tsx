import Link from "next/link";
import { notFound } from "next/navigation";
import { getPolicy } from "@/lib/policies";
import { parsePolicyConfig } from "@/lib/domain/policy";
import { PolicyEditor } from "@/components/policy-editor";
import { PageHeader, buttonSecondaryClass } from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PolicyVersionPage({
  params,
}: {
  params: Promise<{ id: string; version: string }>;
}) {
  const { id, version } = await params;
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
        title={policyVersion.status === "active" ? "Edit active policy as a draft" : "Edit draft policy"}
        description="This fixed set of knobs is the demo's policy editor. Saving creates a new immutable version; the active policy is not overwritten."
        actions={
          <Link className={buttonSecondaryClass} href={`/policies/${policy.id}`}>
            Back to policy
          </Link>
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
