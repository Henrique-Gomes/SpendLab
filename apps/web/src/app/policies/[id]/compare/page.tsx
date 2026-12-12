import Link from "next/link";
import { notFound } from "next/navigation";
import { comparePolicyVersions, getPolicy } from "@/lib/services";
import type { Metrics } from "@spendlab/domain/metrics";
import { dateOnly, money, percent } from "@/lib/format";
import { VersionDiffTable } from "@/components/version-diff";
import { MetricsDeltaPanel } from "@/components/metrics-delta-panel";
import {
  PageHeader,
  StatusBadge,
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
} from "@/components/ui";

export const dynamic = "force-dynamic";

function MetricsColumn({
  title,
  version,
  versionName,
  versionDescription,
  metrics,
}: {
  title: string;
  version: number;
  versionName: string;
  versionDescription: string | null;
  metrics: Metrics | null;
}) {
  return (
    <div className={`${cardClass} p-5`}>
      <div className="flex items-center justify-between gap-3">
        <div>
          <p className={eyebrowClass}>{title}</p>
          <p className="mt-1 text-lg font-semibold text-slate-950">
            v{version} · {versionName}
          </p>
          <p className="mt-1 text-xs leading-5 text-slate-500">
            {versionDescription ?? "No version description."}
          </p>
        </div>
        <StatusBadge status={metrics ? "active" : "draft"} />
      </div>
      {metrics ? (
        <div className="mt-4 grid grid-cols-2 gap-3">
          {[
            ["Review", percent(metrics.reviewRate)],
            ["Bad approvals", percent(metrics.badApprovalRate)],
            ["Allow", percent(metrics.allowRate)],
            ["Deny", percent(metrics.denyRate)],
            ["Review cost", money(metrics.reviewCostCents)],
            ["Risk catch", percent(metrics.riskCatchRate)],
          ].map(([label, value]) => (
            <div key={label} className="rounded-lg bg-slate-50 p-3">
              <p className={eyebrowClass}>{label}</p>
              <p className="mt-1.5 text-base font-semibold text-slate-900">{value}</p>
            </div>
          ))}
        </div>
      ) : (
        <p className="mt-4 text-sm text-slate-500">No metrics stored for this version.</p>
      )}
    </div>
  );
}

export default async function ComparePage({
  params,
  searchParams,
}: {
  params: Promise<{ id: string }>;
  searchParams: Promise<{ from?: string; to?: string }>;
}) {
  const { id } = await params;
  const query = await searchParams;
  // `GET /api/policies/:id`: the helper resolves `null` on the service's
  // `404 POLICY_NOT_FOUND`, which is this route's not-found page. The version
  // history it carries is what the `from`/`to` defaults below resolve against.
  const policy = await getPolicy(id);
  if (!policy || policy.versions.length === 0) notFound();

  const activeVersion = policy.activeVersion?.version;
  const latestVersion = policy.versions[0]?.version;
  const fromNumber = Number(query.from ?? activeVersion ?? latestVersion);
  const toNumber = Number(query.to ?? policy.versions.find((version) => version.version !== fromNumber)?.version ?? activeVersion ?? latestVersion);
  const fromVersion = policy.versions.find((version) => version.version === fromNumber) ?? policy.versions.at(-1);
  const toVersion = policy.versions.find((version) => version.version === toNumber) ?? policy.versions[0];
  if (!fromVersion || !toVersion) notFound();

  // `GET /api/policies/:id/compare?from=&to=`: the service computes the same
  // structural `diffPolicy` between the two immutable configs and returns each
  // side's stored metrics, so the page never parses configs to diff them.
  const { from, to, diffs } = await comparePolicyVersions(
    policy.id,
    fromVersion.version,
    toVersion.version,
  );
  const fromMetrics: Metrics | null = from.metrics;
  const toMetrics: Metrics | null = to.metrics;

  return (
    <div>
      <PageHeader
        eyebrow={`${policy.name} · compare`}
        title={`v${fromVersion.version} ${fromVersion.name} → v${toVersion.version} ${toVersion.name}`}
        description="Structural differences between two immutable policy versions. Direction is relative to the left version; version names and descriptions are labels, not configuration."
        actions={
          <>
            <Link className={buttonSecondaryClass} href={`/policies/${policy.id}`}>
              Back to policy
            </Link>
            <Link className={buttonPrimaryClass} href="/simulator">
              Simulate a version
            </Link>
          </>
        }
      />

      <div className="grid gap-4 md:grid-cols-2">
        <MetricsColumn
          title="From"
          version={fromVersion.version}
          versionName={fromVersion.name}
          versionDescription={fromVersion.description}
          metrics={fromMetrics}
        />
        <MetricsColumn
          title="To"
          version={toVersion.version}
          versionName={toVersion.name}
          versionDescription={toVersion.description}
          metrics={toMetrics}
        />
      </div>

      <div className="mt-4">
        <MetricsDeltaPanel
          from={fromMetrics}
          to={toMetrics}
          fromVersion={fromVersion.version}
          toVersion={toVersion.version}
        />
      </div>

      <div className="mt-6">
        <div className="mb-3 flex flex-wrap items-end justify-between gap-3">
          <div>
            <p className={eyebrowClass}>Structural diff</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">
              {diffs.length} changed parameters
            </h2>
          </div>
          <p className="text-xs text-slate-500">
            Created {dateOnly(fromVersion.createdAt)} → {dateOnly(toVersion.createdAt)}
          </p>
        </div>
        <VersionDiffTable diffs={diffs} />
      </div>

      <div className="mt-6 flex flex-wrap gap-2">
        <Link className={buttonSecondaryClass} href={`/policies/${policy.id}/v/${fromVersion.version}`}>
          Open v{fromVersion.version}
        </Link>
        <Link className={buttonSecondaryClass} href={`/policies/${policy.id}/v/${toVersion.version}`}>
          Open v{toVersion.version}
        </Link>
      </div>
    </div>
  );
}
