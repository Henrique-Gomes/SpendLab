"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { postJson } from "@/lib/client";

export function ActivateButton({
  policyId,
  versionId,
  versionNumber,
  className = "text-xs font-semibold text-emerald-700 transition hover:text-emerald-900 disabled:opacity-50",
}: {
  policyId: string;
  versionId: string;
  versionNumber: number;
  className?: string;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const activate = async () => {
    if (!window.confirm(`Activate version ${versionNumber}? The current active version will be archived.`)) {
      return;
    }
    setBusy(true);
    setError(null);
    try {
      await postJson(`/api/policies/${encodeURIComponent(policyId)}/activate`, { versionId });
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "Activation failed.");
    } finally {
      setBusy(false);
    }
  };

  return (
    <span className="inline-flex flex-col items-end gap-1">
      <button type="button" className={className} onClick={activate} disabled={busy}>
        {busy ? "Activating…" : "Activate"}
      </button>
      {error ? (
        <span className="max-w-[220px] text-right text-[11px] leading-4 text-rose-700">{error}</span>
      ) : null}
    </span>
  );
}
