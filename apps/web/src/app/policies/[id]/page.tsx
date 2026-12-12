import Link from "next/link";
import { notFound } from "next/navigation";
import { getPolicy } from "@/lib/services";
import { POLICY_STATUS } from "@spendlab/domain/policy-lifecycle";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import { dateOnly, money, number, percent } from "@/lib/format";
import { shortHash } from "@spendlab/domain/hash";
import { ActivateButton } from "@/components/activate-button";
import {
  PageHeader,
  StatusBadge,
  buttonPrimaryClass,
  buttonSecondaryClass,
  cardClass,
  eyebrowClass,
  sectionTitleClass,
} from "@/components/ui";

export const dynamic = "force-dynamic";

function RuleRow({ label, enabled, detail }: { label: string; enabled: boolean; detail?: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-slate-100 py-2.5 last:border-0">
      <div>
        <p className="text-sm font-medium text-slate-800">{label}</p>
        {detail ? <p className="mt-0.5 text-xs text-slate-400">{detail}</p> : null}
      </div>
      <span
        className={`rounded-full border px-2 py-0.5 text-[10px] font-semibold ${
          enabled
            ? "border-emerald-200 bg-emerald-50 text-emerald-700"
            : "border-slate-200 bg-slate-50 text-slate-400"
        }`}
      >
        {enabled ? "Enforced" : "Off"}
      </span>
    </div>
  );
}

export default async function PolicyDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  // `GET /api/policies/:id`: the helper resolves `null` on the service's
  // `404 POLICY_NOT_FOUND`, which is this route's not-found page. The page title
  // is the stable policy name; the active version supplies the version label and
  // description. There is no policy-level rename control: version metadata is
  // edited in the fixed-form editor, and saving creates a new version.
  const policy = await getPolicy(id);
  if (!policy) notFound();

  const active = policy.activeVersion;
  const config = active ? parsePolicyConfig(active.config) : null;
  const metrics = active?.metrics ?? null;

  return (
    <div>
      <PageHeader
        eyebrow="Policy"
        title={policy.name}
        description={
          active
            ? `Active version v${active.version} · ${active.name}${
                active.description ? ` — ${active.description}` : ""
              }`
            : "This policy has no active version."
        }
        actions={
          <>
            <Link className={buttonSecondaryClass} href="/policies">
              All policies
            </Link>
            {active ? (
              <Link className={buttonSecondaryClass} href={`/policies/${policy.id}/v/${active.version}`}>
                New draft
              </Link>
            ) : null}
            <Link className={buttonPrimaryClass} href="/simulator">
              Simulate
            </Link>
          </>
        }
      />

      <div className="grid gap-6 lg:grid-cols-[1.3fr_0.7fr]">
        <section className={`${cardClass} p-6`}>
          <div className="flex flex-wrap items-start justify-between gap-4">
            <div>
              <p className={eyebrowClass}>Active configuration</p>
              <h2 className="mt-2 text-xl font-semibold tracking-tight text-slate-950">
                {active ? `Version ${active.version} · ${active.name}` : "No active version"}
              </h2>
              {active ? (
                <>
                  <p className="mt-1 text-sm leading-6 text-slate-500">
                    {active.description ?? "No version description."}
                  </p>
                  <p className="mt-1 text-xs text-slate-500">
                    {shortHash(active.configHash, 12)} · created {dateOnly(active.createdAt)}
                  </p>
                </>
              ) : null}
            </div>
            {active ? <StatusBadge status={active.status} /> : null}
          </div>

          {config ? (
            <>
              <div className="mt-6 grid gap-3 sm:grid-cols-2 xl:grid-cols-4">
                {[
                  ["Per transaction", money(config.limits.perTransactionCents)],
                  ["Employee monthly", money(config.limits.employeeMonthlyCents)],
                  ["Department monthly", money(config.limits.departmentMonthlyCents)],
                  ["Category monthly", money(config.limits.employeeCategoryMonthlyCents)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-slate-50 p-4">
                    <p className={eyebrowClass}>{label}</p>
                    <p className="mt-2 text-lg font-semibold text-slate-900">{value}</p>
                  </div>
                ))}
              </div>
              <p className="mt-3 text-xs text-slate-500">
                Near-cap review band: <span className="font-semibold text-slate-700">{percent(config.limits.nearCapPct, 0)}</span>
              </p>

              <div className="mt-7 grid gap-7 md:grid-cols-2">
                <div>
                  <p className={sectionTitleClass}>Rules</p>
                  <div className="mt-2">
                    <RuleRow label="After hours" enabled={config.rules.afterHours} detail="Before 07:00 / after 19:59 UTC" />
                    <RuleRow label="Weekend" enabled={config.rules.weekend} detail="Saturday and Sunday" />
                    <RuleRow label="Foreign merchant" enabled={config.rules.foreignMerchant} detail="Merchant country ≠ employee country" />
                    <RuleRow label="New merchant" enabled={config.rules.newMerchant} detail="First purchase at a merchant" />
                    <RuleRow
                      label="Velocity"
                      enabled={config.rules.velocity.enabled}
                      detail={`${config.rules.velocity.max24h} in 24h · ${config.rules.velocity.max7d} in 7d`}
                    />
                    <RuleRow
                      label="Duplicate charge"
                      enabled={config.rules.duplicate.enabled}
                      detail={`${config.rules.duplicate.threshold} prior within 48h`}
                    />
                    <RuleRow
                      label="Amount outlier"
                      enabled={config.rules.outlier.enabled}
                      detail={`z-score ≥ ${config.rules.outlier.zscore}`}
                    />
                  </div>
                </div>
                <div>
                  <p className={sectionTitleClass}>Exceptions & categories</p>
                  <div className="mt-2">
                    <RuleRow
                      label="Approved-vendor bypass"
                      enabled={config.exceptions.approvedVendorBypass}
                      detail="Suppresses time, country, and new-merchant reviews"
                    />
                  </div>
                  <p className="mt-5 text-[11px] font-semibold uppercase tracking-[0.18em] text-slate-400">
                    Denied categories
                  </p>
                  <div className="mt-2 flex flex-wrap gap-2">
                    {config.categories.blocked.map((category) => (
                      <span
                        key={category}
                        className="rounded-full border border-rose-200 bg-rose-50 px-2.5 py-1 text-xs font-semibold capitalize text-rose-700"
                      >
                        {category}
                      </span>
                    ))}
                  </div>
                  <p className="mt-5 text-xs leading-5 text-slate-500">
                    Labels and ground truth never enter the policy evaluator. The optimizer sees them only through the metrics harness.
                  </p>
                </div>
              </div>
            </>
          ) : (
            <p className="mt-6 text-sm text-slate-500">This policy has no active version.</p>
          )}
        </section>

        <aside className="flex flex-col gap-4">
          <section className={`${cardClass} p-6`}>
            <p className={eyebrowClass}>Active metrics</p>
            {metrics ? (
              <div className="mt-4 grid grid-cols-2 gap-3">
                {[
                  ["Review rate", percent(metrics.reviewRate)],
                  ["Bad approvals", percent(metrics.badApprovalRate)],
                  ["Allow rate", percent(metrics.allowRate)],
                  ["Deny rate", percent(metrics.denyRate)],
                  ["Review cost", money(metrics.reviewCostCents)],
                  ["Risk catch", percent(metrics.riskCatchRate)],
                ].map(([label, value]) => (
                  <div key={label} className="rounded-xl bg-slate-50 p-3">
                    <p className={eyebrowClass}>{label}</p>
                    <p className="mt-1.5 text-lg font-semibold text-slate-900">{value}</p>
                  </div>
                ))}
              </div>
            ) : (
              <p className="mt-3 text-sm text-slate-500">No metrics stored for this version.</p>
            )}
          </section>
          <section className={`${cardClass} p-6`}>
            <p className={eyebrowClass}>Next</p>
            <div className="mt-3 flex flex-col gap-2">
              <Link className={buttonPrimaryClass} href="/simulator">
                Simulate a version
              </Link>
              <Link className={buttonSecondaryClass} href="/optimizer">
                Optimize selected knobs
              </Link>
              {active ? (
                <Link className={buttonSecondaryClass} href={`/policies/${policy.id}/compare`}>
                  Compare versions
                </Link>
              ) : null}
            </div>
          </section>
        </aside>
      </div>

      <section className="mt-6">
        <div className="mb-3 flex items-end justify-between gap-4">
          <div>
            <p className={eyebrowClass}>History</p>
            <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Versions</h2>
          </div>
          <p className="text-xs text-slate-500">{number(policy.versions.length)} immutable versions</p>
        </div>
        <div className={`${cardClass} overflow-hidden`}>
          <div className="overflow-x-auto">
            <table className="w-full min-w-[980px] text-left text-sm">
              <thead className="border-b border-slate-100 bg-slate-50/70 text-[11px] uppercase tracking-[0.12em] text-slate-400">
                <tr>
                  <th className="px-5 py-3 font-semibold">Version</th>
                  <th className="px-5 py-3 font-semibold">Version name</th>
                  <th className="px-5 py-3 font-semibold">Description</th>
                  <th className="px-5 py-3 font-semibold">Status</th>
                  <th className="px-5 py-3 font-semibold">Review</th>
                  <th className="px-5 py-3 font-semibold">Bad approvals</th>
                  <th className="px-5 py-3 font-semibold">Created</th>
                  <th className="px-5 py-3" />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100">
                {policy.versions.map((version) => {
                  const versionMetrics = version.metrics;
                  return (
                    <tr key={version.id}>
                      <td className="px-5 py-3 font-medium text-slate-900">v{version.version}</td>
                      <td className="px-5 py-3 font-medium text-slate-900">{version.name}</td>
                      <td className="max-w-[260px] px-5 py-3 text-slate-500">
                        {version.description ?? "—"}
                      </td>
                      <td className="px-5 py-3">
                        <StatusBadge status={version.status} />
                      </td>
                      <td className="px-5 py-3 tabular-nums text-slate-600">
                        {versionMetrics ? percent(versionMetrics.reviewRate) : "—"}
                      </td>
                      <td className="px-5 py-3 tabular-nums text-slate-600">
                        {versionMetrics ? percent(versionMetrics.badApprovalRate) : "—"}
                      </td>
                      <td className="whitespace-nowrap px-5 py-3 text-slate-500">
                        {dateOnly(version.createdAt)}
                      </td>
                      <td className="px-5 py-3">
                        <div className="flex justify-end gap-3 text-xs font-semibold">
                          {version.status === POLICY_STATUS.draft ? (
                            <ActivateButton
                              policyId={policy.id}
                              versionId={version.id}
                              versionNumber={version.version}
                            />
                          ) : null}
                          <Link className="text-slate-500 hover:text-slate-950" href={`/policies/${policy.id}/v/${version.version}`}>
                            Open
                          </Link>
                          {active && active.version !== version.version ? (
                            <Link
                              className="text-slate-500 hover:text-slate-950"
                              href={`/policies/${policy.id}/compare?from=${active.version}&to=${version.version}`}
                            >
                              Compare
                            </Link>
                          ) : null}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        </div>
      </section>
    </div>
  );
}
