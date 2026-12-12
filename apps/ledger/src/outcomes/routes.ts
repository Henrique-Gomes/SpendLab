/**
 * `POST /transactions/:id/outcomes` route.
 *
 * A thin layer: validate the observation body (pure parser), hand the
 * transaction id and observation to the feedback service, map the result to the
 * wire contract. The service owns the commit-then-publish seam, so a publish
 * failure cannot change this response.
 *
 * Status codes:
 * - 201 the observation is committed (and an `OutcomeObserved` event was
 *   attempted; a publish failure is logged and accepted)
 * - 400 malformed observation, unknown field, or invalid transaction id
 * - 404 the transaction does not exist; nothing was stored
 * - 503 the ledger store is unset or unreachable
 * - 500 unexpected persistence failure (nothing was committed)
 */

import type { FastifyError, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { ErrorEnvelope } from "../transactions/contract.js";
import { StoreUnavailableError } from "../transactions/errors.js";
import { toOutcomeResponse } from "./contract.js";
import type { OutcomeService } from "./service.js";
import { parseOutcomeRequest } from "./validate.js";

export interface OutcomeRouteDeps {
  /** Commit-then-publish feedback service. */
  outcomes: OutcomeService;
}

function errorBody(code: string, message: string): ErrorEnvelope {
  return { error: { code, message } };
}

/** Register the transaction outcome feedback route. */
export function registerOutcomeRoutes(app: FastifyInstance, deps: OutcomeRouteDeps): void {
  void app.register(async (instance) => {
    instance.setErrorHandler((error: FastifyError, request, reply) => {
      if (
        error.code === "FST_ERR_CTP_INVALID_JSON_BODY" ||
        error.code === "FST_ERR_CTP_EMPTY_JSON_BODY"
      ) {
        return reply
          .code(400)
          .send(errorBody("INVALID_OUTCOME", "request body must be a JSON object"));
      }

      request.log.error({ err: error }, "outcome feedback failed");
      const status =
        error.statusCode !== undefined && error.statusCode >= 400 && error.statusCode < 500
          ? error.statusCode
          : 500;
      const code = status === 500 ? "OUTCOME_FAILED" : (error.code ?? "REQUEST_FAILED");
      return reply.code(status).send(errorBody(code, error.message));
    });

    instance.post<{ Params: { id: string } }>(
      "/transactions/:id/outcomes",
      async (request: FastifyRequest<{ Params: { id: string } }>, reply: FastifyReply) => {
        const transactionId = request.params.id?.trim() ?? "";
        if (transactionId.length === 0) {
          return reply
            .code(400)
            .send(errorBody("INVALID_OUTCOME", "transaction id must not be empty"));
        }

        const parsed = parseOutcomeRequest(request.body);
        if (!parsed.ok) {
          return reply
            .code(400)
            .send({
              error: {
                code: parsed.code,
                message: parsed.message,
                details: parsed.issues,
              },
            });
        }

        try {
          const result = await deps.outcomes.append(transactionId, parsed.observation);
          if (result.status === "not_found") {
            return reply
              .code(404)
              .send(
                errorBody(
                  "TRANSACTION_NOT_FOUND",
                  `transaction "${transactionId}" does not exist; no outcome was stored`,
                ),
              );
          }

          return reply.code(201).send(toOutcomeResponse(result.outcome));
        } catch (error) {
          if (error instanceof StoreUnavailableError) {
            return reply.code(503).send(errorBody("STORE_UNAVAILABLE", error.message));
          }
          request.log.error({ err: error }, "outcome feedback failed");
          return reply
            .code(500)
            .send(
              errorBody(
                "OUTCOME_FAILED",
                "the outcome could not be persisted; nothing was stored",
              ),
            );
        }
      },
    );
  });
}
