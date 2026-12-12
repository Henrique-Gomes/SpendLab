"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { patchJson } from "@/lib/client";
import { checkPolicyName } from "@/lib/policy-name";
import { buttonPrimaryClass, buttonSecondaryClass, inputClass } from "@/components/ui";

/**
 * The policy detail screen's inline rename control (`edit-policy-name`).
 *
 * The name is policy-level metadata, not versioned configuration, so renaming
 * is a `PATCH /api/policies/:id` with `{ name }` — no draft is created and no
 * version is activated. The control is deliberately small and local:
 *
 * - **read** — a secondary "Rename" action; the current name is the page title;
 * - **edit** — a validated input plus Save and Cancel. `checkPolicyName` mirrors
 *   the service rule (trimmed, 1–80 characters), so an empty or overlong name is
 *   reported without a round trip;
 * - **save** — `patchJson` through the same-origin `/api/*` rewrite the rest of
 *   the UI uses; a service rejection (for example a stale policy id → `404
 *   POLICY_NOT_FOUND`) is shown in the control's error line;
 * - **after save** — `router.refresh()` re-renders this force-dynamic page, so
 *   the title, the policy list, and the dashboard all read the stored name on
 *   their next load. Nothing is cached client-side.
 */
export function RenamePolicy({ policyId, name }: { policyId: string; name: string }) {
  const router = useRouter();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function startEditing() {
    setValue(name);
    setError(null);
    setEditing(true);
  }

  function cancel() {
    setValue(name);
    setError(null);
    setEditing(false);
  }

  async function save(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const check = checkPolicyName(value);
    if (!check.ok) {
      setError(check.error);
      return;
    }

    setBusy(true);
    setError(null);
    try {
      const body = await patchJson<{ policy?: { name?: string } }>(
        `/api/policies/${encodeURIComponent(policyId)}`,
        { name: check.name },
      );
      // Show the stored name until the refreshed page arrives. The service
      // trims too, so this is the value the next render reads back.
      setValue(body.policy?.name ?? check.name);
      setEditing(false);
      router.refresh();
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : "The policy could not be renamed.");
    } finally {
      setBusy(false);
    }
  }

  if (!editing) {
    return (
      <button type="button" className={buttonSecondaryClass} onClick={startEditing}>
        Rename
      </button>
    );
  }

  return (
    <form
      className="flex flex-wrap items-center gap-2 rounded-xl border border-slate-200 bg-white p-2 shadow-sm"
      onSubmit={save}
      aria-label="Rename policy"
    >
      <span className="block w-56">
        <input
          className={inputClass}
          type="text"
          value={value}
          aria-label="Policy name"
          aria-invalid={error !== null}
          autoFocus
          disabled={busy}
          onChange={(event) => {
            setValue(event.target.value);
            setError(null);
          }}
          onKeyDown={(event) => {
            // Escape is Cancel: no write, and the input is discarded.
            if (event.key === "Escape") {
              event.preventDefault();
              cancel();
            }
          }}
        />
      </span>
      <button type="submit" className={buttonPrimaryClass} disabled={busy}>
        {busy ? "Saving…" : "Save"}
      </button>
      <button type="button" className={buttonSecondaryClass} onClick={cancel} disabled={busy}>
        Cancel
      </button>
      {error ? (
        <p role="alert" className="w-full text-[11px] font-medium leading-4 text-rose-700">
          {error}
        </p>
      ) : null}
    </form>
  );
}
