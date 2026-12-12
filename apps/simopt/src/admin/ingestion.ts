/**
 * Pausing the ingestion consumer for an admin operation.
 *
 * `POST /admin/drain` and `POST /admin/reset` both need the poll loop to stand
 * still while they work on the queue and the analytics store:
 *
 * - a drain that competes with the loop cannot report `lag: 0` deterministically
 *   — the loop may hold a batch in flight while the drain's fetch comes back
 *   empty, so the row count the drain reports would lag behind the store;
 * - a reset must not let an event published by the *previous* seed (or by a
 *   concurrent intake request) land in the analytics store between the truncate
 *   and the ledger's republish.
 *
 * Pausing is therefore part of the operation, not a separate endpoint: there is
 * no pause route, no run id, and no progress. `pauseIngestion` reports whether
 * the loop was running, and the caller resumes it in a `finally` so a failed
 * drain or reset never leaves ingestion switched off.
 *
 * Only the loop is stopped — `stop()` closes the queue client too, and the next
 * `pollOnce()` reconnects, so the pause costs one pg-boss reconnect per
 * operation and keeps the consumer's state machine unchanged.
 */

import type { ConsumerStartResult, IngestionConsumerState } from "../ingest/consumer.js";

/** The slice of the consumer the admin operations drive. */
export interface IngestionControl {
  readonly state: IngestionConsumerState;
  start(): Promise<ConsumerStartResult>;
  stop(): Promise<void>;
}

/** Minimal logger seam; `app.log` satisfies it. */
export interface IngestionControlLogger {
  info(context: Record<string, unknown>, message: string): void;
  warn(context: Record<string, unknown>, message: string): void;
}

/**
 * Stop the poll loop if it is running.
 *
 * Returns `true` when this call stopped it — the caller then owns resuming — and
 * `false` when it was already stopped (a reset that paused first, a service
 * whose queue is unconfigured, or a `pollOnce`-driven test), in which case the
 * caller must leave it alone.
 */
export async function pauseIngestion(control: IngestionControl): Promise<boolean> {
  if (control.state !== "running") {
    return false;
  }
  await control.stop();
  return true;
}

/**
 * Restart the poll loop the caller paused.
 *
 * `start()` resolves with `{ started: false }` instead of throwing when the
 * queue is unrepresentable, so this never masks the operation's own result; a
 * disabled or failed restart is logged and the admin response still reports what
 * it accomplished.
 */
export async function resumeIngestion(
  control: IngestionControl,
  paused: boolean,
  logger?: IngestionControlLogger,
): Promise<void> {
  if (!paused) {
    return;
  }
  const result = await control.start();
  if (!result.started) {
    logger?.warn(
      { reason: result.reason, detail: result.detail },
      "ingestion consumer did not resume after the admin operation",
    );
    return;
  }
  logger?.info({}, "ingestion consumer resumed");
}
