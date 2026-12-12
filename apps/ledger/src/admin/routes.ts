/**
 * `POST /admin/reset` route.
 *
 * Internal service endpoint: the golden path and `scripts/e2e.ts` call it
 * directly; there is no auth because the services are internal and every product
 * surface is unauthenticated in the sandbox. It takes no body and returns the
 * reset summary:
 *
 * - `200 { ok: true, dataset, events, durationMs }` when the ledger is back at
 *   the seeded baseline and the queue holds exactly the republished events;
 * - `500 { ok: false, error }` when any step failed. The sandbox may be
 *   partially reset; re-running the endpoint is the recovery path, because the
 *   reset starts by emptying what it rewrites.
 *
 * `POST /transactions` is untouched by this module: reset is a separate admin
 * surface, not a mode of intake.
 */

import type { FastifyInstance } from "fastify";
import type { ResetService } from "./reset.js";

export interface AdminRouteDeps {
  /** Reset orchestration for the ledger and queue stores. */
  reset: ResetService;
}

/** Body returned by a failed `POST /admin/reset`. */
export interface ResetErrorBody {
  ok: false;
  error: string;
}

export function registerAdminRoutes(app: FastifyInstance, deps: AdminRouteDeps): void {
  app.post("/admin/reset", async (request, reply) => {
    try {
      return reply.code(200).send(await deps.reset.reset());
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      request.log.error({ err: error }, "admin reset failed");
      const body: ResetErrorBody = { ok: false, error: message };
      return reply.code(500).send(body);
    }
  });
}
