import Link from "next/link";
import { listPolicies } from "@/lib/services";
import { dateOnly, number, percent } from "@/lib/format";
import {
  EmptyState,
  PageHeader,
  StatusBadge,
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
} from "@/components/ui";

export const dynamic = "force-dynamic";

export default async function PoliciesPage() {
  // `GET /api/policies`: every policy with its active version and full history.
  const policies = await listPolicies();

  return (
    <div>
      <PageHeader
        eyebrow="Policies"
        title="Versioned spending rules"
        description="Every version is immutable. Simulate it, compare it, or accept an optimizer candidate as a draft."
        actions={
          <Link className={buttonPrimaryClass} href="/simulator">
            Simulate a version
          </Link>
        }
      />

      {policies.length === 0 ? (
        <EmptyState
          title="No policies yet"
          description="Seed the dataset to create the baseline corporate spend policy."
          action={
            <Link className={buttonSecondaryClass} href="/data">
              Seed data
            </Link>
          }
        />
      ) : (
        <div className="space-y-4">
          {policies.map((policy) => {
            const activeVersion = policy.activeVersion;
            const activeMetrics = activeVersion?.metrics ?? null;
            return (
              <section key={policy.id} className={`${cardClass} overflow-hidden`}>
                <div className="flex flex-col gap-4 border-b border-slate-100 p-6 sm:flex-row sm:items-start sm:justify-between">
                  <div>
                    <div className="flex flex-wrap items-center gap-2">
                      <h2 className="text-xl font-semibold tracking-tight text-slate-950">{policy.name}</h2>
                      {activeVersion ? <StatusBadge status="active" /> : null}
                    </div>
                    <p className="mt-1 max-w-2xl text-sm leading-6 text-slate-500">
                      {activeVersion
                        ? `Active version v${activeVersion.version} · ${activeVersion.name}`
                        : "No active version."}
                    </p>
                    {activeVersion?.description ? (
                      <p className="mt-1 max-w-2xl text-sm leading-6 text-slate-500">
                        {activeVersion.description}
                      </p>
                    ) : null}
                  </div>
                  <div className="flex flex-wrap gap-2">
                    <Link className={buttonSecondaryClass} href={`/policies/${policy.id}`}>
                      Open policy
                    </Link>
                    <Link className={buttonSecondaryClass} href={`/policies/${policy.id}/compare`}>
                      Compare versions
                    </Link>
                  </div>
                </div>

                <div className="grid gap-5 p-6 lg:grid-cols-[1fr_1.5fr]">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div className="rounded-xl bg-slate-50 p-4">
                      <p className={eyebrowClass}>Active version</p>
                      <p className="mt-2 text-lg font-semibold text-slate-900">
                        {activeVersion ? `v${activeVersion.version}` : "—"}
                      </p>
                      <p className="mt-1 truncate text-xs font-medium text-slate-500">
                        {activeVersion ? activeVersion.name : "No version"}
                      </p>
                    </div>
                    <div className="rounded-xl bg-slate-50 p-4">
                      <p className={eyebrowClass}>Versions</p>
                      <p className="mt-2 text-lg font-semibold text-slate-900">{policy.versions.length}</p>
                    </div>
                    <div className="rounded-xl bg-slate-50 p-4">
                      <p className={eyebrowClass}>Review rate</p>
                      <p className="mt-2 text-lg font-semibold text-slate-900">
                        {activeMetrics ? percent(activeMetrics.reviewRate) : "—"}
                      </p>
                    </div>
                    <div className="rounded-xl bg-slate-50 p-4">
                      <p className={eyebrowClass}>Bad approvals</p>
                      <p className="mt-2 text-lg font-semibold text-slate-900">
                        {activeMetrics ? percent(activeMetrics.badApprovalRate) : "—"}
                      </p>
                    </div>
                  </div>

                  <div className="overflow-hidden rounded-xl border border-slate-100">
                    <table className="w-full text-left text-sm">
                      <thead className="bg-slate-50/70 text-[11px] uppercase tracking-[0.12em] text-slate-400">
                        <tr>
                          <th className="px-4 py-3 font-semibold">Version</th>
                          <th className="px-4 py-3 font-semibold">Version name</th>
                          <th className="px-4 py-3 font-semibold">Status</th>
                          <th className="px-4 py-3 font-semibold">Review</th>
                          <th className="px-4 py-3 font-semibold">Created</th>
                          <th className="px-4 py-3" />
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100">
                        {policy.versions.map((version) => {
                          const versionMetrics = version.metrics;
                          return (
                            <tr key={version.id}>
                              <td className="px-4 py-3 font-medium text-slate-900">v{version.version}</td>
                              <td className="px-4 py-3">
                                <span className="block font-medium text-slate-900">{version.name}</span>
                                {version.description ? (
                                  <span className="mt-0.5 block max-w-[220px] truncate text-[11px] text-slate-500">
                                    {version.description}
                                  </span>
                                ) : null}
                              </td>
                              <td className="px-4 py-3">
                                <StatusBadge status={version.status} />
                              </td>
                              <td className="px-4 py-3 tabular-nums text-slate-600">
                                {versionMetrics ? percent(versionMetrics.reviewRate) : "—"}
                              </td>
                              <td className="whitespace-nowrap px-4 py-3 text-slate-500">
                                {dateOnly(version.createdAt)}
                              </td>
                              <td className="px-4 py-3 text-right">
                                <Link
                                  className="text-xs font-semibold text-slate-500 hover:text-slate-950"
                                  href={`/policies/${policy.id}/v/${version.version}`}
                                >
                                  Open
                                </Link>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-3 border-t border-slate-100 bg-slate-50/40 px-6 py-4 text-xs text-slate-500">
                  <span>{number(policy.versions.at(-1)?.version ?? 0)} versions in history</span>
                  <span className="text-slate-300">·</span>
                  <span>One active version per policy</span>
                  <span className="text-slate-300">·</span>
                  <span>Drafts are safe to simulate</span>
                </div>
              </section>
            );
          })}
        </div>
      )}
    </div>
  );
}
