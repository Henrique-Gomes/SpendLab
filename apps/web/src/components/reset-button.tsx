"use client";

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { postJson } from "@/lib/client";
import { describeReset, resetFailureMessage } from "@/lib/reset";
import type { ResetSummary } from "@/lib/services/types";
import { buttonPrimaryClass, cardClass, eyebrowClass } from "@/components/ui";

/**
 * The data screen's reset action (task 5.3).
 *
 * It posts to the product path `/api/data/reset`, which the Next rewrite of task
 * 5.1 proxies to simopt, and simopt runs the whole two-service orchestration:
 * pause ingestion, purge the queue, truncate the analytics store, delete every
 * non-baseline policy version and restore `pv_baseline`, truncate/reseed/republish
 * the ledger, drain the new stream, resume ingestion — then answer with one
 * summary (`ResetSummary`).
 *
 * **It is synchronous and slow.** The drain is part of the request so the
 * response describes a clean sandbox, which costs roughly 90 seconds for the
 * 30,010-row seed. So there is deliberately **no client timeout**: no
 * `AbortSignal.timeout`, no `Promise.race`. The only bound is the web proxy's
 * (`experimental.proxyTimeout` in `apps/web/next.config.ts`, raised to four
 * minutes for this route family), and it is longer than a reset takes. A
 * shorter bound would abort a request that is still reseeding and leave the
 * operator staring at a spurious failure.
 *
 * Because there is no progress endpoint by contract (no run id, no status URL,
 * no cancel), the in-progress state is honest about what it can show: elapsed
 * seconds plus what the service is doing. Recovery from a failed call is to read
 * the pipeline panel the page just re-rendered and run the reset again; it is
 * idempotent.
 */

type Phase = "idle" | "running" | "done" | "error";

function elapsedSeconds(ms: number): number {
  return Math.floor(ms / 1000);
}

export function ResetButton() {
  const router = useRouter();
  const [phase, setPhase] = useState<Phase>("idle");
  const [startedAt, setStartedAt] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [message, setMessage] = useState<string | null>(null);

  // Elapsed-time ticker for the in-progress state. Only mounted while a reset is
  // running, and it reads the clock inside the interval — never during render.
  useEffect(() => {
    if (startedAt === null) return;
    const id = setInterval(() => setElapsedMs(Date.now() - startedAt), 1_000);
    return () => clearInterval(id);
  }, [startedAt]);

  const reset = async () => {
    if (phase === "running") return;
    setPhase("running");
    setMessage(null);
    setStartedAt(Date.now());
    setElapsedMs(0);
    try {
      const summary = await postJson<ResetSummary>("/api/data/reset", {});
      setPhase("done");
      setMessage(describeReset(summary));
      // Re-render the server component so the counts, feature metadata, and
      // pipeline panel describe the sandbox the reset just produced.
      router.refresh();
    } catch (reason) {
      setPhase("error");
      setMessage(resetFailureMessage(reason));
    } finally {
      setStartedAt(null);
    }
  };

  return (
    <div className={`${cardClass} border-rose-200 p-6`}>
      <p className={eyebrowClass}>Destructive action</p>
      <h2 className="mt-1 text-lg font-semibold tracking-tight text-slate-950">Reset the sandbox</h2>
      <p className="mt-2 text-sm leading-6 text-slate-500">
        Purges queued events, truncates the live feature table, restores the seeded baseline policy (deleting every
        version except it), then truncates, reseeds, and republishes the ledger and drains the new event stream. The
        baseline policy and version stay.{" "}
        <span className="font-medium text-slate-700">
          Any drafts you created and any activation you made will be undone.
        </span>
      </p>
      <p className="mt-2 text-xs leading-5 text-slate-500">
        Runs across both services in one request; the drain of the republished event stream is part of it, so a reset
        typically takes one to two minutes and cannot be cancelled once started.
      </p>

      {phase === "running" ? (
        <p
          role="status"
          className="mt-3 rounded-lg border border-slate-200 bg-slate-50 p-3 text-xs font-medium text-slate-700"
        >
          Resetting: truncating, reseeding the ledger, republishing events, and draining ingestion…{" "}
          <span className="tabular-nums">{elapsedSeconds(elapsedMs)}s elapsed</span> of roughly 90–120s. Keep this page
          open.
        </p>
      ) : null}

      {message !== null ? (
        <p
          role="status"
          aria-live="polite"
          className={`mt-3 rounded-lg border p-3 text-xs font-medium ${
            phase === "error"
              ? "border-rose-200 bg-rose-50 text-rose-700"
              : "border-emerald-200 bg-emerald-50 text-emerald-700"
          }`}
        >
          {message}
        </p>
      ) : null}

      <button className={`${buttonPrimaryClass} mt-4`} type="button" onClick={reset} disabled={phase === "running"}>
        {phase === "running" ? "Resetting…" : "Reset and reseed"}
      </button>
    </div>
  );
}
