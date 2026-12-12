/**
 * Policy HTTP routes: the pre-split `/api/policies*` handlers on Fastify.
 *
 * | Method | Path | Success | Failure |
 * | --- | --- | --- | --- |
 * | GET | `/api/policies` | `200 { policies }` | `500 POLICIES_FAILED`, `503 STORE_UNAVAILABLE` |
 * | GET | `/api/policies/:id` | `200 { policy }` | `404 POLICY_NOT_FOUND`, `500 POLICY_READ_FAILED` |
 * | PATCH | `/api/policies/:id` | `200 { policy }` | `400 INVALID_PAYLOAD`, `404 POLICY_NOT_FOUND`, `500 POLICY_UPDATE_FAILED` |
 * | POST | `/api/policies/:id/versions` | `201 { version }` | `400 INVALID_PAYLOAD`, `404 POLICY_NOT_FOUND`, `500 VERSION_CREATE_FAILED` |
 * | POST | `/api/policies/:id/activate` | `200 { policy }` | `400 VERSION_NOT_IN_POLICY \| VERSION_NOT_ACTIVATABLE`, `404 POLICY_NOT_FOUND \| POLICY_VERSION_NOT_FOUND`, `500 ACTIVATION_FAILED` |
 * | GET | `/api/policies/:id/compare` | `200 { from, to, diffs }` | `400 INVALID_QUERY`, `404 POLICY_VERSION_NOT_FOUND`, `500 COMPARE_FAILED` |
 *
 * Every payload and response field is the pre-split one; the status mapping and
 * the sentinel error codes are copied from the Next route handlers so the web UI
 * keeps one error path. Failures use the shared stable envelope
 * `{ error: { code, message, details? } }` (`src/http/errors.ts`).
 *
 * The compare query is parsed from the raw URL with `URLSearchParams`, exactly as
 * the pre-split handler did, including its edge behavior: a missing `from`/`to`
 * becomes `Number(null) === 0` and therefore an unknown-version 404, while a
 * non-numeric value is the 400 `INVALID_QUERY`.
 *
 * `PATCH /api/policies/:id` (`edit-policy-name`) is the one route that does not
 * exist pre-split: body `{ name }`, validated by `policyNameSchema` (trimmed,
 * 1–80 characters) and written to `Policy.name` only. The name is policy-level
 * metadata, so a rename answers `200 { policy }` and creates no version,
 * activates nothing, and leaves the active pointer, the version history, the
 * configuration hashes, and the stored metrics untouched.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import { diffPolicy } from "@spendlab/domain/diff";
import { parsePolicyConfig, safePolicyConfig } from "@spendlab/domain/policy";
import {
  ACTIVATION_FAILED,
  COMPARE_FAILED,
  INVALID_PAYLOAD,
  INVALID_QUERY,
  POLICY_NOT_FOUND,
  POLICY_READ_FAILED,
  POLICY_UPDATE_FAILED,
  POLICY_VERSION_NOT_FOUND,
  POLICIES_FAILED,
  STORE_UNAVAILABLE,
  VERSION_CREATE_FAILED,
  describeError,
  errorBody,
  validationError,
} from "../http/errors.js";
import { CLICKHOUSE_URL_VAR } from "../clickhouse/settings.js";
import {
  INVALID_POLICY_NAME,
  POLICY_NAME_MAX_LENGTH,
  policyNameSchema,
  type PolicyService,
} from "./service.js";

/** List route. */
export const POLICIES_PATH = "/api/policies";
/** Detail route; `GET` reads it and `PATCH` renames the policy. */
export const POLICY_PATH = "/api/policies/:id";
/** Create-draft route. */
export const POLICY_VERSIONS_PATH = "/api/policies/:id/versions";
/** Activation route. */
export const POLICY_ACTIVATE_PATH = "/api/policies/:id/activate";
/** Structural compare route. */
export const POLICY_COMPARE_PATH = "/api/policies/:id/compare";

/** Success body of the list route. */
export interface PolicyListBody {
  policies: Awaited<ReturnType<PolicyService["list"]>>;
}

/** Success body of the create-draft route. */
export interface PolicyVersionBody {
  version: Awaited<ReturnType<PolicyService["createVersion"]>>;
}

/** Success body of the compare route. */
export interface PolicyCompareBody {
  from: { id: string; version: number; status: string; metrics: unknown };
  to: { id: string; version: number; status: string; metrics: unknown };
  diffs: ReturnType<typeof diffPolicy>;
}

export interface PolicyRouteDeps {
  policies: PolicyService;
}

const createVersionSchema = z.object({
  config: z.unknown(),
  note: z.string().max(200).optional(),
});

const activateSchema = z.object({
  versionId: z.string().min(1),
});

/**
 * `PATCH /api/policies/:id` body.
 *
 * `policyNameSchema` trims the value and enforces 1–80 characters, so
 * `{ "name": "  Spend policy  " }` stores `"Spend policy"` and an empty,
 * whitespace-only, or overlong name is the standard 400 validation answer.
 */
const renamePolicySchema = z.object({ name: policyNameSchema });

function unavailable(reply: FastifyReply, store: "control" | "analytics", envVar: string) {
  return reply
    .code(503)
    .send(errorBody(STORE_UNAVAILABLE, `${store} store unavailable: ${envVar} is not set`));
}

function failed(reply: FastifyReply, code: string, error: unknown) {
  return reply.code(500).send(errorBody(code, describeError(error)));
}

/** Register the policy routes. */
export function registerPolicyRoutes(app: FastifyInstance, deps: PolicyRouteDeps): void {
  app.get(POLICIES_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }
    try {
      const policies = await deps.policies.list();
      return reply.code(200).send({ policies });
    } catch (error) {
      request.log.error({ err: error }, "policy list failed");
      return failed(reply, POLICIES_FAILED, error);
    }
  });

  app.get<{ Params: { id: string } }>(POLICY_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }
    try {
      const policy = await deps.policies.get(request.params.id);
      if (policy === null) {
        return reply.code(404).send(errorBody(POLICY_NOT_FOUND, "Policy not found"));
      }
      return reply.code(200).send({ policy });
    } catch (error) {
      request.log.error({ err: error }, "policy read failed");
      return failed(reply, POLICY_READ_FAILED, error);
    }
  });

  app.patch<{ Params: { id: string } }>(POLICY_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }

    const parsed = renamePolicySchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);

    try {
      // The service re-validates and writes `Policy.name` only: no version is
      // created, activated, or modified, and the pointer, history, hashes, and
      // stored metrics are untouched.
      const policy = await deps.policies.updatePolicyName(request.params.id, parsed.data.name);
      return reply.code(200).send({ policy });
    } catch (error) {
      const message = describeError(error);
      if (message === POLICY_NOT_FOUND) {
        return reply.code(404).send(errorBody(POLICY_NOT_FOUND, "Policy not found"));
      }
      if (message === INVALID_POLICY_NAME) {
        // Unreachable through this route (the schema already answered 400); kept
        // so the envelope is the same if the service contract is reused.
        return reply.code(400).send(
          errorBody(INVALID_PAYLOAD, "Request validation failed", [
            {
              path: ["name"],
              message: `Policy name must be 1–${POLICY_NAME_MAX_LENGTH} characters after trimming`,
            },
          ]),
        );
      }
      request.log.error({ err: error }, "policy rename failed");
      return failed(reply, POLICY_UPDATE_FAILED, error);
    }
  });

  app.post<{ Params: { id: string } }>(POLICY_VERSIONS_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }
    if (!deps.policies.analyticsConfigured) {
      return unavailable(reply, "analytics", CLICKHOUSE_URL_VAR);
    }

    const parsed = createVersionSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);

    const config = safePolicyConfig(parsed.data.config);
    if (!config.success) return validationError(reply, config.error);

    try {
      const version = await deps.policies.createVersion({
        policyId: request.params.id,
        config: config.data,
        note: parsed.data.note,
      });
      return reply.code(201).send({ version });
    } catch (error) {
      const message = describeError(error);
      if (message === "POLICY_NOT_FOUND") {
        return reply.code(404).send(errorBody(POLICY_NOT_FOUND, "Policy not found"));
      }
      request.log.error({ err: error }, "policy version create failed");
      return failed(reply, VERSION_CREATE_FAILED, error);
    }
  });

  app.post<{ Params: { id: string } }>(POLICY_ACTIVATE_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }

    const parsed = activateSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);

    try {
      const policy = await deps.policies.activate(request.params.id, parsed.data.versionId);
      return reply.code(200).send({ policy });
    } catch (error) {
      const message = describeError(error);
      if (message === "POLICY_NOT_FOUND" || message === "POLICY_VERSION_NOT_FOUND") {
        return reply.code(404).send(errorBody(message, "Policy or version not found"));
      }
      if (message === "VERSION_NOT_IN_POLICY" || message === "VERSION_NOT_ACTIVATABLE") {
        return reply.code(400).send(errorBody(message, "Version cannot be activated"));
      }
      request.log.error({ err: error }, "policy activation failed");
      return failed(reply, ACTIVATION_FAILED, error);
    }
  });

  app.get<{ Params: { id: string } }>(POLICY_COMPARE_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }

    // Parsed from the raw URL, like the pre-split handler: a missing value is
    // `Number(null) === 0` (an unknown version, 404), not a validation error.
    const url = new URL(request.url, "http://simopt.local");
    const from = Number(url.searchParams.get("from"));
    const to = Number(url.searchParams.get("to"));
    if (!Number.isInteger(from) || !Number.isInteger(to)) {
      return reply
        .code(400)
        .send(errorBody(INVALID_QUERY, "from and to version numbers are required"));
    }

    try {
      const { from: fromVersion, to: toVersion } = await deps.policies.compare(
        request.params.id,
        from,
        to,
      );
      const diffs = diffPolicy(
        parsePolicyConfig(fromVersion.config),
        parsePolicyConfig(toVersion.config),
      );
      const body: PolicyCompareBody = {
        from: {
          id: fromVersion.id,
          version: fromVersion.version,
          status: fromVersion.status,
          metrics: fromVersion.metrics,
        },
        to: {
          id: toVersion.id,
          version: toVersion.version,
          status: toVersion.status,
          metrics: toVersion.metrics,
        },
        diffs,
      };
      return reply.code(200).send(body);
    } catch (error) {
      const message = describeError(error);
      if (message === POLICY_VERSION_NOT_FOUND) {
        return reply.code(404).send(errorBody(POLICY_VERSION_NOT_FOUND, "Policy version not found"));
      }
      request.log.error({ err: error }, "policy compare failed");
      return failed(reply, COMPARE_FAILED, error);
    }
  });
}
