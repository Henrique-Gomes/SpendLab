/**
 * Admin routes: `POST /admin/drain` and the reset pair (task 4.6).
 *
 * | Path | Audience | Purpose |
 * | --- | --- | --- |
 * | `POST /admin/drain` | internal — the golden path and `scripts/e2e.ts` | process everything queued, synchronously, and report the resulting lag |
 * | `POST /admin/reset` | internal — the same callers | the full two-service reset, drained to a clean analytics state |
 * | `POST /api/data/reset` | product — the data screen, through the Next rewrites | the same reset at the path the UI calls |
 *
 * Neither is a job lifecycle: no body, no run id, no progress, no status URL, no
 * cancel. The response is the outcome, and both paths return the same summary.
 * There is no auth because the services are internal and every product surface is
 * unauthenticated in the sandbox.
 *
 * Status contract (the stable envelope the rest of simopt uses):
 *
 * - `200` with `DrainSummary` / `ResetSummary`;
 * - `500 { error: { code: "DRAIN_FAILED" | "RESET_FAILED", message } }` when a
 *   step failed. The message names the step, the sandbox may be partially reset,
 *   and re-running is the recovery path.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DRAIN_FAILED, RESET_FAILED, describeError, errorBody } from "../http/errors.js";
import type { DrainService, DrainSummary } from "./drain.js";
import type { ResetService, ResetSummary } from "./reset.js";

/** Internal: process the queue now. */
export const ADMIN_DRAIN_PATH = "/admin/drain";

/** Internal: the full reset. */
export const ADMIN_RESET_PATH = "/admin/reset";

/** Product path: the same reset, for the data screen through the Next rewrites. */
export const DATA_RESET_PATH = "/api/data/reset";

export interface AdminRouteDeps {
  /** Synchronous queue processing. */
  drain: Pick<DrainService, "drain">;
  /** Two-service reset. */
  reset: Pick<ResetService, "reset">;
}

/** Register the admin routes. */
export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  app.post(ADMIN_DRAIN_PATH, async (request, reply) => {
    try {
      const summary: DrainSummary = await deps.drain.drain();
      return reply.code(200).send(summary);
    } catch (error) {
      request.log.error({ err: error }, "admin drain failed");
      return reply.code(500).send(errorBody(DRAIN_FAILED, describeError(error)));
    }
  });

  const reset = async (request: FastifyRequest, reply: FastifyReply): Promise<unknown> => {
    try {
      const summary: ResetSummary = await deps.reset.reset();
      return reply.code(200).send(summary);
    } catch (error) {
      request.log.error({ err: error }, "admin reset failed");
      return reply.code(500).send(errorBody(RESET_FAILED, describeError(error)));
    }
  };

  // One implementation, two paths: the internal admin surface and the product
  // path the data screen calls. Returning the same body keeps the golden path and
  // the UI reading one contract.
  app.post(ADMIN_RESET_PATH, reset);
  app.post(DATA_RESET_PATH, reset);
}
