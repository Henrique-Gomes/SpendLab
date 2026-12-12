/**
 * Copy for the data screen's reset control (task 5.3).
 *
 * The reset is the product path into simopt's orchestrated reset
 * (`POST /api/data/reset`, proxied by the Next rewrite): it purges the queue,
 * truncates the analytics store, restores the seeded baseline policy (deleting
 * every version but `pv_baseline`), reseeds the ledger through the ingest path,
 * republishes one event per transaction, and drains the republished stream —
 * synchronously, in one response that takes roughly two minutes for the
 * 30,010-row seed (measured: 120 s end to end through the Next proxy, of which
 * 14 s is the ledger reseed and 106 s the drain).
 *
 * Two things the operator needs to read are derived here, in pure functions, so
 * they are unit-tested without a browser:
 *
 * - `describeReset`: what the completed reset actually did, from the summary
 *   simopt returned (`ResetSummary` in `apps/simopt/src/admin/reset.ts`);
 * - `resetFailureMessage`: the service's own failure message when it named a
 *   step, plus the recovery step when it did not (a transport failure or a
 *   proxy-level error leaves the stores possibly half-reset — reset is
 *   idempotent, so re-running it is the documented recovery path).
 */

import { ApiError } from "./client";
import { number } from "./format";
import type { ResetSummary } from "./services/types";

/** Whole seconds a duration took; `"<1"` for anything under a second. */
function seconds(durationMs: number): string {
  const value = Math.round(durationMs / 1000);
  return value < 1 ? "<1" : String(value);
}

/**
 * One line describing a successful reset: counts, drain, lag, the baseline, and
 * the versions the reset removed.
 *
 * Lag is `null` only when simopt could not re-read the ledger after the drain;
 * it is reported as unmeasured rather than as zero. The baseline clause is read
 * from `cleared.baselineRestored`: a control store whose baseline seed never ran
 * reports that it restored nothing instead of claiming the sandbox is back at
 * `pv_baseline`.
 */
export function describeReset(summary: ResetSummary): string {
  const drafts =
    summary.cleared.drafts === 0
      ? "no drafts to remove"
      : `${number(summary.cleared.drafts)} draft version${summary.cleared.drafts === 1 ? "" : "s"} removed`;
  const baseline = summary.cleared.baselineRestored
    ? "the seeded baseline restored"
    : "no seeded baseline to restore";

  return (
    `Reset complete in ${seconds(summary.durationMs)}s: ` +
    `${number(summary.ledger.dataset.transactions)} transactions reseeded, ` +
    `${number(summary.drain.featureRows)} feature rows drained, ` +
    `lag ${summary.lag === null ? "unmeasured" : number(summary.lag)}, ` +
    `${baseline}, ${drafts}.`
  );
}

/**
 * The message shown when the reset did not complete.
 *
 * A service `500` carries simopt's own envelope (`RESET_FAILED` plus the step
 * that failed, e.g. "ledger reset failed: ..."), which is the most useful text
 * there is. Anything without a service code — an unreachable simopt, a body an
 * intermediary replaced, a proxy timeout — gets the recovery instruction: the
 * stores may be partially reset, and re-running the reset is the recovery path.
 */
export function resetFailureMessage(error: unknown): string {
  if (error instanceof ApiError) {
    if (error.code) {
      return error.message;
    }
    return `Reset failed: ${error.message}. The reset may have stopped part-way — reload this page to see the pipeline state, then run it again; a reset is idempotent.`;
  }
  if (error instanceof Error) {
    return `Reset failed: ${error.message}. Reload this page to see the pipeline state before trying again.`;
  }
  return "Reset failed. Reload this page to see the pipeline state before trying again.";
}
