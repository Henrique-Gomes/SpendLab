/**
 * Policy HTTP routes: the pre-split `/api/policies*` handlers on Fastify.
 *
 * | Method | Path | Success | Failure |
 * | --- | --- | --- | --- |
 * | GET | `/api/policies` | `200 { policies }` | `500 POLICIES_FAILED`, `503 STORE_UNAVAILABLE` |
 * | GET | `/api/policies/:id` | `200 { policy }` | `404 POLICY_NOT_FOUND`, `500 POLICY_READ_FAILED` |
 * | POST | `/api/policies/:id/versions` | `201 { version }` | `400 INVALID_PAYLOAD`, `404 POLICY_NOT_FOUND`, `500 VERSION_CREATE_FAILED` |
 * | POST | `/api/policies/:id/versions/activate` | `201 { version, policy }` | `400 INVALID_PAYLOAD`, `404 POLICY_NOT_FOUND`, `503 STORE_UNAVAILABLE`, `500 VERSION_ACTIVATE_FAILED` |
 * | POST | `/api/policies/:id/activate` | `200 { policy }` | `400 VERSION_NOT_IN_POLICY \| VERSION_NOT_ACTIVATABLE`, `404 POLICY_NOT_FOUND \| POLICY_VERSION_NOT_FOUND`, `500 ACTIVATION_FAILED` |
 * | GET | `/api/policies/:id/compare` | `200 { from, to, diffs }` | `400 INVALID_QUERY`, `404 POLICY_VERSION_NOT_FOUND`, `500 COMPARE_FAILED` |
 *
 * Every payload and response field is the pre-split one, with one deliberate
 * removal: `PATCH /api/policies/:id` no longer exists. `Policy.name` is the stable
 * policy identity, set at creation/seed; version metadata (name/description) is
 * written only by the two version-create routes, so there is no policy-level
 * rename path.
 *
 * `POST /api/policies/:id/versions/activate` is Save and Activate
 * (`save-and-activate-version`): it takes the same body as the draft route and
 * answers `201 { version, policy }`, creating one version already active, archiving
 * the current active, and moving the pointer in one control transaction. The draft
 * route and `POST /api/policies/:id/activate` keep their behavior; the two
 * version-create routes share their validation and error mapping so they cannot
 * drift.
 *
 * The status mapping and the sentinel error codes are copied from the Next route
 * handlers so the web UI keeps one error path. Failures use the shared stable
 * envelope `{ error: { code, message, details? } }` (`src/http/errors.ts`).
 *
 * The compare query is parsed from the raw URL with `URLSearchParams`, exactly as
 * the pre-split handler did, including its edge behavior: a missing `from`/`to`
 * becomes `Number(null) === 0` and therefore an unknown-version 404, while a
 * non-numeric value is the 400 `INVALID_QUERY`.
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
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
  POLICY_VERSION_NOT_FOUND,
  POLICIES_FAILED,
  STORE_UNAVAILABLE,
  VERSION_ACTIVATE_FAILED,
  VERSION_CREATE_FAILED,
  describeError,
  errorBody,
  validationError,
} from "../http/errors.js";
import { CLICKHOUSE_URL_VAR } from "../clickhouse/settings.js";
import {
  INVALID_VERSION_DESCRIPTION,
  INVALID_VERSION_NAME,
  VERSION_DESCRIPTION_MAX_LENGTH,
  VERSION_NAME_MAX_LENGTH,
  versionDescriptionSchema,
  versionNameSchema,
  type PolicyService,
} from "./service.js";
import type { PolicyRecord, PolicyVersionRecord } from "./types.js";

/** List route. */
export const POLICIES_PATH = "/api/policies";
/** Detail route. */
export const POLICY_PATH = "/api/policies/:id";
/** Create-draft route. */
export const POLICY_VERSIONS_PATH = "/api/policies/:id/versions";
/** Save-and-Activate route (`save-and-activate-version`). */
export const POLICY_VERSION_ACTIVATE_PATH = "/api/policies/:id/versions/activate";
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

/** Success body of the Save and Activate route: the new active version and the policy. */
export interface PolicyVersionActivateBody {
  version: PolicyVersionRecord;
  policy: PolicyRecord;
}

/** Success body of the compare route. */
export interface PolicyCompareBody {
  from: {
    id: string;
    version: number;
    name: string;
    description: string | null;
    status: string;
    metrics: unknown;
  };
  to: {
    id: string;
    version: number;
    name: string;
    description: string | null;
    status: string;
    metrics: unknown;
  };
  diffs: ReturnType<typeof diffPolicy>;
}

export interface PolicyRouteDeps {
  policies: PolicyService;
}

/**
 * `POST /api/policies/:id/versions` and `.../versions/activate` body.
 *
 * `name` is the required version label (trimmed, 1–80 characters) and
 * `description` the optional version description (trimmed, at most 500; an empty
 * string, an explicit `null`, and an omitted field all become `null`). They are
 * version metadata, not configuration: they do not enter the config hash, and the
 * stable policy name is never read from here.
 *
 * The two routes take exactly this body: Save and Activate is the same payload
 * with a different control transaction, so the editor can post the same form to
 * either endpoint.
 */
const createVersionSchema = z.object({
  config: z.unknown(),
  name: versionNameSchema,
  description: versionDescriptionSchema.nullish(),
});

const activateSchema = z.object({
  versionId: z.string().min(1),
});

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

  /**
   * Map a failed version create to the stable envelope.
   *
   * Both version-create routes share this: an unknown policy is `404`, a version
   * metadata rejection the service re-applied is the same `400 INVALID_PAYLOAD`
   * validation answer, and anything else is the route's `500` code. The store is
   * checked before the body, so an unconfigured store is the `503` above, exactly
   * like the draft route.
   */
  function versionCreateFailure(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    error: unknown,
    code: string,
  ) {
    const message = describeError(error);
    if (message === "POLICY_NOT_FOUND") {
      return reply.code(404).send(errorBody(POLICY_NOT_FOUND, "Policy not found"));
    }
    // The request schema already answers 400 for these; the service re-validates
    // so its contract is safe on its own. Keep the same envelope if it fires.
    if (message === INVALID_VERSION_NAME || message === INVALID_VERSION_DESCRIPTION) {
      return reply.code(400).send(
        errorBody(INVALID_PAYLOAD, "Request validation failed", [
          message === INVALID_VERSION_NAME
            ? {
                path: ["name"],
                message: `Version name must be 1–${VERSION_NAME_MAX_LENGTH} characters after trimming`,
              }
            : {
                path: ["description"],
                message: `Version description must be at most ${VERSION_DESCRIPTION_MAX_LENGTH} characters after trimming`,
              },
        ]),
      );
    }
    request.log.error({ err: error }, "policy version create failed");
    return failed(reply, code, error);
  }

  /**
   * The shared body of `POST /api/policies/:id/versions` (mode `draft`) and
   * `POST /api/policies/:id/versions/activate` (mode `activate`).
   *
   * Same store guards, same body schema, same `safePolicyConfig` gate, and the same
   * error mapping. The mode only picks the service call and the success body:
   * `201 { version }` for a draft, `201 { version, policy }` for the version that
   * is created already active.
   */
  async function createVersion(
    request: FastifyRequest<{ Params: { id: string } }>,
    reply: FastifyReply,
    mode: "draft" | "activate",
  ) {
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

    const payload = {
      policyId: request.params.id,
      config: config.data,
      name: parsed.data.name,
      description: parsed.data.description,
    };

    try {
      if (mode === "activate") {
        // One control transaction: archive the current active, insert this version
        // already active, and move the pointer. No draft exists at any point.
        const created = await deps.policies.createActiveVersion(payload);
        const body: PolicyVersionActivateBody = {
          version: created.version,
          policy: created.policy,
        };
        return reply.code(201).send(body);
      }
      const version = await deps.policies.createVersion(payload);
      return reply.code(201).send({ version });
    } catch (error) {
      return versionCreateFailure(
        request,
        reply,
        error,
        mode === "activate" ? VERSION_ACTIVATE_FAILED : VERSION_CREATE_FAILED,
      );
    }
  }

  app.post<{ Params: { id: string } }>(POLICY_VERSIONS_PATH, (request, reply) =>
    createVersion(request, reply, "draft"),
  );

  app.post<{ Params: { id: string } }>(POLICY_VERSION_ACTIVATE_PATH, (request, reply) =>
    createVersion(request, reply, "activate"),
  );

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
          name: fromVersion.name,
          description: fromVersion.description,
          status: fromVersion.status,
          metrics: fromVersion.metrics,
        },
        to: {
          id: toVersion.id,
          version: toVersion.version,
          name: toVersion.name,
          description: toVersion.description,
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
