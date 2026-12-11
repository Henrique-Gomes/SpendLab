"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";
import { postJson } from "@/lib/client";
import { buttonPrimaryClass, cardClass, eyebrowClass } from "@/components/ui";

export function ResetButton() {
  const router = useRouter();
  const [state, setState] = useState<"idle" | "resetting" | "done" | "error">("idle");
  const [message, setMessage] = useState<string | null>(null);

  const reset = async () => {
    if (state === "resetting") return;
    setState("resetting");
    setMessage(null);
    try {
      const payload = await postJson<{ transactions: number; reviewRate: number }>("/api/data/reset", {});
      setState("done");
      setMessage(`Reseeded ${payload.transactions.toLocaleString()} transactions.`);
      router.refresh();
    } catch (reason) {
      setState("error");
      setMessage(reason instanceof Error ? reason.message : "Reset failed.");
    }
  };

  return (
    <div className={`${cardClass} border-rose-200 p-6`}>
      <p className={eyebrowClass}>Destructive action</p>
      <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Reset the sandbox</h2>
      <p className="mt-2 text-sm leading-6 text-slate-500">
        Truncates the seeded transactions, feature rows, policies, and versions, then rebuilds the deterministic dataset. Any drafts
        you created will be removed.
      </p>
      {message ? (
        <p
          className={`mt-3 rounded-lg border p-3 text-xs font-medium ${
            state === "error"
              ? "border-rose-200 bg-rose-50 text-rose-700"
              : "border-emerald-200 bg-emerald-50 text-emerald-700"
          }`}
        >
          {message}
        </p>
      ) : null}
      <button className={`${buttonPrimaryClass} mt-4`} type="button" onClick={reset} disabled={state === "resetting"}>
        {state === "resetting" ? "Reseeding…" : "Reset and reseed"}
      </button>
    </div>
  );
}
