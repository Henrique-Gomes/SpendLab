/**
 * `POST /transactions` route.
 *
 * The route is a thin layer: parse the body (pure validator), hand the batch to
 * the ingest service, map the result to the wire contract. It never touches
 * Prisma or a queue directly; the service owns the commit-then-publish seam, so
 * a publish failure cannot change this response.
 *
 * Status codes:
 * - 201 accepted (possibly with row-level duplicate rejects), even when the
 *   post-commit publish failed (that failure is logged, the loss is accepted)
 * - 400 empty batch, malformed row, intra-batch duplicate id, master-data conflict
 * - 503 ledger store unset or unreachable
 * - 500 unexpected persistence failure (the database transaction rolled back)
 */

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ErrorEnvelope, IngestResponse, ValidationIssue } from "./contract.js";
import { MasterDataConflictError, StoreUnavailableError } from "./errors.js";
import type { IngestService } from "./service.js";
import { parseIngestRequest } from "./validate.js";

export interface TransactionRouteDeps {
  /** Commit-then-publish service: publishing happens after the commit, inside it. */
  ingest: IngestService;
}

function errorBody(code: string, message: string, details?: ValidationIssue[]): ErrorEnvelope {
  const error: ErrorEnvelope["error"] = { code, message };
  if (details !== undefined && details.length > 0) {
    error.details = details;
  }
  return { error };
}

/**
 * Register the transaction intake route.
 *
 * The routes are encapsulated so the error handler only reshapes failures from
 * this endpoint; `/health` and later admin routes keep Fastify's defaults.
 */
export function registerTransactionRoutes(app: FastifyInstance, deps: TransactionRouteDeps): void {
  void app.register(async (instance) => {
    instance.setErrorHandler((error: FastifyError, request, reply) => {
      // Fastify's content-type parser rejects invalid or empty JSON before the
      // handler runs; give those the same stable envelope as a bad batch.
      if (
        error.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
        error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
      ) {
        return reply
          .code(400)
          .send(errorBody("INVALID_BATCH", "request body must be a JSON object with a transactions array"));
      }

      request.log.error({ err: error }, "transaction intake failed");
      const status =
        error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500
          ? error.statusCode
          : 500;
      const code = status === 500 ? "INGEST_FAILED" : (error.code ?? "REQUEST_FAILED");
      return reply.code(status).send(errorBody(code, error.message));
    });

    instance.post("/transactions", async (request: FastifyRequest, reply: FastifyReply) => {
      const parsed = parseIngestRequest(request.body);
      if (!parsed.ok) {
        return reply.code(400).send(errorBody(parsed.code, parsed.message, parsed.issues));
      }

      try {
        const result = await deps.ingest.ingest(parsed.batch);
        const body: IngestResponse = { accepted: result.accepted, rejected: result.rejected };
        return reply.code(201).send(body);
      } catch (error) {
        if (error instanceof StoreUnavailableError) {
          return reply.code(503).send(errorBody("STORE_UNAVAILABLE", error.message));
        }
        if (error instanceof MasterDataConflictError) {
          return reply
            .code(400)
            .send(errorBody("MASTER_DATA_CONFLICT", error.message, error.issues));
        }
        request.log.error({ err: error }, "transaction intake failed");
        return reply
          .code(500)
          .send(
            errorBody(
              "INGEST_FAILED",
              "transaction batch could not be persisted; nothing was committed",
            ),
          );
      }
    });
  });
}
