/**
 * `GET /master-data` — the read-only master-data listing for the transaction
 * builder (`manual-transaction`).
 *
 * The data screen's builder selects a seeded employee and merchant and posts one
 * transaction to `POST /transactions`. It reads this endpoint (through the web's
 * `/ledger/*` rewrite) so the payload references rows the ledger already holds,
 * and the intake's own conflict checks stay the single authority.
 *
 * The route is a thin layer over `MasterDataStore`:
 *
 * - 200 `{ departments, employees, merchants }`, ordered by name;
 * - 503 `{ error: { code: "STORE_UNAVAILABLE", message } }` when the ledger
 *   store is unset or unreadable — a master-data projection that cannot be read
 *   must not be reported as an empty dataset;
 * - no other method is registered, and the handler performs no write.
 *
 * Only GET is registered on the path, so `POST`/`PUT`/`DELETE` fall through to
 * Fastify's 404: there is no master-data write API in this build.
 */

import type { FastifyInstance } from "fastify";
import type { ErrorEnvelope } from "../transactions/contract.js";
import { LEDGER_STORE_NAME } from "../health/routes.js";
import type { MasterData, MasterDataStore } from "./store.js";

/** The path the web's `/ledger/:path*` rewrite forwards unchanged. */
export const MASTER_DATA_PATH = "/master-data";

/** Stable error code for an unreadable ledger store. */
export const STORE_UNAVAILABLE = "STORE_UNAVAILABLE";

export interface MasterDataRouteDeps {
  /** Read-only projection of `db-ledger`'s departments, employees, and merchants. */
  store: Pick<MasterDataStore, "read">;
}

function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function errorBody(code: string, message: string): ErrorEnvelope {
  return { error: { code, message } };
}

/** Register `GET /master-data`. */
export function registerMasterDataRoutes(
  app: FastifyInstance,
  deps: MasterDataRouteDeps,
): void {
  app.get(MASTER_DATA_PATH, async (request, reply) => {
    let masterData: MasterData;
    try {
      masterData = await deps.store.read();
    } catch (error) {
      // A missing URL and an unreachable database are the same answer: the
      // ledger cannot project its master data, so the builder cannot build.
      request.log.error({ err: error }, "master data could not be read");
      return reply
        .code(503)
        .send(
          errorBody(
            STORE_UNAVAILABLE,
            `${LEDGER_STORE_NAME} store unavailable: ${describeError(error)}`,
          ),
        );
    }

    // Live master data: a read must not be served from a cache that predates the
    // latest ingest.
    return reply
      .code(200)
      .header("cache-control", "no-store")
      .send(masterData);
  });
}
