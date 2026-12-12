/**
 * Simulation, evaluation, and optimization HTTP routes on Fastify.
 *
 * | Method | Path | Success | Failure |
 * | --- | --- | --- | --- |
 * | POST | `/api/simulate` | `200 SimulationBody` | `400 INVALID_PAYLOAD \| INVALID_DATE \| INVALID_RANGE`, `404 POLICY_VERSION_NOT_FOUND \| BASELINE_VERSION_NOT_FOUND`, `422 DATASET_NOT_SEEDED`, `500 SIMULATION_FAILED` |
 * | GET | `/api/evaluate` | `200 EvaluationResponse` | `400 INVALID_QUERY`, `404 POLICY_VERSION_NOT_FOUND \| TRANSACTION_NOT_FOUND`, `500 EVALUATION_FAILED` |
 * | POST | `/api/evaluate` | `200 HypotheticalEvaluationResponse` | `400 INVALID_PAYLOAD`, `404 POLICY_VERSION_NOT_FOUND`, `500 EVALUATION_FAILED` |
 * | POST | `/api/optimize` | `200 OptimizationBody` | `400 INVALID_PAYLOAD \| INVALID_DATE \| NO_KNOBS_SELECTED`, `404 POLICY_VERSION_NOT_FOUND`, `422 DATASET_NOT_SEEDED \| INSUFFICIENT_DATA \| INSUFFICIENT_LABELED_DATA`, `500 OPTIMIZATION_FAILED` |
 *
 * `POST /api/evaluate` is the hypothetical path (`simulate-single-transaction`):
 * it takes `{ policyVersionId, context }`, reads the version from `db-control`,
 * and evaluates the context without reading the analytics store or writing
 * anything. The `GET` stays the stored-row path: it resolves the feature row,
 * reads its label, and returns the full check list for that row.
 *
 * Payloads, response bodies, defaults, and sentinel error codes are the pre-split
 * ones. Two things are added by the split:
 *
 * - the version config comes from `db-control` and the rows from ClickHouse
 *   (two stores, one request; no ledger table is read, and every feature read
 *   uses `FINAL`);
 * - the `dataset` block carries the pipeline state the `policy-simulation` and
 *   `policy-optimization` delta specs require — the `IngestState` watermark
 *   (`ingest`) and lag — read after the computation from the analytics store and
 *   the ledger peer, exactly as `GET /api/data/summary` defines them.
 *
 * Simulation and optimization are synchronous: the response is the result. There
 * is no run id, progress field, status URL, or cancel endpoint, and nothing is
 * persisted.
 */

import type { FastifyInstance, FastifyReply } from "fastify";
import { z } from "zod";
import type { AnalyticsStats, IngestWatermark } from "../analytics/stats.js";
import {
  BASELINE_VERSION_NOT_FOUND,
  DATASET_NOT_SEEDED,
  EVALUATION_FAILED,
  INSUFFICIENT_DATA,
  INSUFFICIENT_LABELED_DATA,
  INVALID_DATE,
  INVALID_QUERY,
  INVALID_RANGE,
  OPTIMIZATION_FAILED,
  POLICY_VERSION_NOT_FOUND,
  SIMULATION_FAILED,
  STORE_UNAVAILABLE,
  describeError,
  errorBody,
  validationError,
} from "../http/errors.js";
import type { LedgerClient } from "../ledger/client.js";
import { pipelineState } from "../pipeline/state.js";
import type { PolicyService } from "../policies/service.js";
import { DEFAULT_KNOB_IDS } from "@spendlab/optimizer/knobs";
import {
  BAD_APPROVAL_MEASURES,
  OPTIMIZER_DEFAULTS,
  OPTIMIZER_TARGETS,
  runOptimizer,
  type OptimizerResult,
} from "@spendlab/optimizer/search";
import { parsePolicyConfig } from "@spendlab/domain/policy";
import {
  evaluateHypothetical,
  hypotheticalEvaluationSchema,
  type HypotheticalEvaluationResponse,
} from "./hypothetical.js";
import { loadLabeledRows } from "./labels.js";
import {
  evaluateTransaction,
  simulatePolicy,
  type EvaluationResponse,
  type SimulationDataset,
  type SimulationResponse,
} from "./simulate.js";
import type { AnalyticsReader } from "./types.js";
import { toScoredRow } from "./view.js";

/** Synchronous simulation route. */
export const SIMULATE_PATH = "/api/simulate";
/** Single-transaction evaluation route. */
export const EVALUATE_PATH = "/api/evaluate";
/** Synchronous optimization route. */
export const OPTIMIZE_PATH = "/api/optimize";

/** The pipeline state the split adds to the simulation/optimization dataset block. */
export interface PipelineReport {
  /** Transaction `ingest_state` watermark and counters. */
  ingest: IngestWatermark;
  /** Undrained transaction events; `null` when the ledger is unknown. */
  lag: number | null;
  /**
   * Outcome `outcome_ingest_state` watermark and counters: the replica the label
   * view was derived from, reported so a lagging replica is visible on the
   * result itself and not only on health/summary.
   */
  outcomeIngest: IngestWatermark;
  /** Unreplicated outcome observations; `null` when the ledger is unknown. */
  outcomeLag: number | null;
}

/** `POST /api/simulate` response. */
export interface SimulationBody extends Omit<SimulationResponse, "dataset"> {
  dataset: SimulationDataset & PipelineReport;
}

/** `POST /api/optimize` response: the optimizer contract plus the pipeline report. */
export interface OptimizationBody extends OptimizerResult {
  dataset: OptimizerResult["dataset"] & PipelineReport;
}

export interface SimRouteDeps {
  /** Policy versions from `db-control`. */
  policies: Pick<PolicyService, "configured" | "getVersion">;
  /** Feature rows and dataset metadata from ClickHouse (`FINAL` reads). */
  analytics: AnalyticsReader;
  /** Analytics totals + watermark reader for the pipeline report. */
  stats: { read(): Promise<AnalyticsStats> };
  /** Ledger totals client for lag; never throws and never fails the request. */
  ledger: Pick<LedgerClient, "read">;
}

const simulateSchema = z.object({
  policyVersionId: z.string().min(1),
  baselineVersionId: z.string().min(1).optional().nullable(),
  from: z.string().optional().nullable(),
  to: z.string().optional().nullable(),
  asOf: z.string().optional().nullable(),
});

const optimizeSchema = z.object({
  baselineVersionId: z.string().min(1),
  labelAsOf: z.string().optional().nullable(),
  knobIds: z.array(z.string()).min(1).max(20).optional(),
  /** The one objective; manual approvals is the documented default. */
  target: z.enum(OPTIMIZER_TARGETS).default(OPTIMIZER_DEFAULTS.target),
  /** How the bad-approval target and cap are measured. */
  badApprovalMeasure: z.enum(BAD_APPROVAL_MEASURES).default(OPTIMIZER_DEFAULTS.badApprovalMeasure),
  targetReviewReduction: z
    .number()
    .min(0)
    .max(0.9)
    .default(OPTIMIZER_DEFAULTS.targetReviewReduction),
  minReviewReduction: z.number().min(0).max(0.9).default(OPTIMIZER_DEFAULTS.minReviewReduction),
  minObjectiveReduction: z
    .number()
    .min(0)
    .max(0.9)
    .default(OPTIMIZER_DEFAULTS.minObjectiveReduction),
  maxReviewRateRelative: z
    .number()
    .min(0)
    .max(1)
    .default(OPTIMIZER_DEFAULTS.maxReviewRateRelative),
  maxBadApprovalRelative: z
    .number()
    .min(0)
    .max(1)
    .default(OPTIMIZER_DEFAULTS.maxBadApprovalRelative),
  maxFalseRejectionDelta: z
    .number()
    .min(0)
    .max(0.1)
    .default(OPTIMIZER_DEFAULTS.maxFalseRejectionDelta),
  maxDenyRateDelta: z.number().min(0).max(0.1).default(OPTIMIZER_DEFAULTS.maxDenyRateDelta),
  seed: z.number().int().default(OPTIMIZER_DEFAULTS.seed),
  maxEvaluations: z.number().int().min(10).max(600).default(OPTIMIZER_DEFAULTS.maxEvaluations),
  maxWallClockMs: z.number().int().min(1000).max(30000).default(OPTIMIZER_DEFAULTS.maxWallClockMs),
});

/** The pre-split date parser: empty is undefined, unparsable is `INVALID_DATE`. */
function parseDate(value: string | undefined | null, label: string): Date | undefined {
  if (!value) return undefined;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) throw new Error(`INVALID_DATE:${label}`);
  return date;
}

function unavailable(reply: FastifyReply, store: "control" | "analytics", envVar: string) {
  return reply
    .code(503)
    .send(errorBody(STORE_UNAVAILABLE, `${store} store unavailable: ${envVar} is not set`));
}

/** The analytics store is ClickHouse after task 2.2; name its URL in the 503. */
function analyticsUnavailable(reply: FastifyReply, analytics: SimRouteDeps["analytics"]) {
  return unavailable(reply, "analytics", analytics.envVar);
}

function failed(reply: FastifyReply, code: string, error: unknown) {
  return reply.code(500).send(errorBody(code, describeError(error)));
}

/** Read both watermarks and lags the response reports. */
async function pipelineReport(deps: SimRouteDeps): Promise<PipelineReport> {
  const [stats, ledger] = await Promise.all([deps.stats.read(), deps.ledger.read()]);
  const state = pipelineState(stats, ledger);
  return {
    ingest: state.ingest,
    lag: state.lag,
    outcomeIngest: state.outcomeIngest,
    outcomeLag: state.outcomeLag,
  };
}

/** Register simulation, evaluation, and optimization. */
export function registerSimRoutes(app: FastifyInstance, deps: SimRouteDeps): void {
  app.post(SIMULATE_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }
    if (!deps.analytics.configured) {
      return analyticsUnavailable(reply, deps.analytics);
    }

    const parsed = simulateSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);

    try {
      const from = parseDate(parsed.data.from, "from");
      const to = parseDate(parsed.data.to, "to");
      const asOf = parseDate(parsed.data.asOf, "asOf");
      if (from && to && from.getTime() > to.getTime()) {
        return reply.code(400).send(errorBody(INVALID_RANGE, "from must be before to"));
      }

      const result = await simulatePolicy(
        {
          policyVersionId: parsed.data.policyVersionId,
          baselineVersionId: parsed.data.baselineVersionId,
          from,
          to,
          asOf,
        },
        { policies: deps.policies, analytics: deps.analytics },
      );
      const pipeline = await pipelineReport(deps);

      const body: SimulationBody = {
        ...result,
        dataset: { ...result.dataset, ...pipeline },
      };
      return reply.code(200).send(body);
    } catch (error) {
      const message = describeError(error);
      if (message === POLICY_VERSION_NOT_FOUND || message === BASELINE_VERSION_NOT_FOUND) {
        return reply.code(404).send(errorBody(message, "Policy version not found"));
      }
      if (message === DATASET_NOT_SEEDED) {
        return reply.code(422).send(errorBody(DATASET_NOT_SEEDED, "Seed the dataset first"));
      }
      if (message.startsWith("INVALID_DATE")) {
        return reply.code(400).send(errorBody(INVALID_DATE, message));
      }
      request.log.error({ err: error }, "simulation failed");
      return failed(reply, SIMULATION_FAILED, error);
    }
  });

  app.get(EVALUATE_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }
    if (!deps.analytics.configured) {
      return analyticsUnavailable(reply, deps.analytics);
    }

    const url = new URL(request.url, "http://simopt.local");
    const policyVersionId = url.searchParams.get("policyVersionId");
    const transactionId = url.searchParams.get("transactionId");
    if (!policyVersionId || !transactionId) {
      return reply
        .code(400)
        .send(errorBody(INVALID_QUERY, "policyVersionId and transactionId are required"));
    }

    try {
      const result: EvaluationResponse = await evaluateTransaction(
        { policyVersionId, transactionId },
        { policies: deps.policies, analytics: deps.analytics },
      );
      return reply.code(200).send(result);
    } catch (error) {
      const message = describeError(error);
      if (message === POLICY_VERSION_NOT_FOUND || message === "TRANSACTION_NOT_FOUND") {
        return reply.code(404).send(errorBody(message, "Not found"));
      }
      request.log.error({ err: error }, "evaluation failed");
      return failed(reply, EVALUATION_FAILED, error);
    }
  });

  app.post(EVALUATE_PATH, async (request, reply) => {
    // The hypothetical path reads only `db-control`; the analytics store is not a
    // dependency, so a ClickHouse outage does not block a what-if decision.
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }

    const parsed = hypotheticalEvaluationSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);

    try {
      const result: HypotheticalEvaluationResponse = await evaluateHypothetical(parsed.data, {
        policies: deps.policies,
      });
      return reply.code(200).send(result);
    } catch (error) {
      const message = describeError(error);
      if (message === POLICY_VERSION_NOT_FOUND) {
        return reply.code(404).send(errorBody(message, "Policy version not found"));
      }
      request.log.error({ err: error }, "hypothetical evaluation failed");
      return failed(reply, EVALUATION_FAILED, error);
    }
  });

  app.post(OPTIMIZE_PATH, async (request, reply) => {
    if (!deps.policies.configured) {
      return unavailable(reply, "control", "CONTROL_DATABASE_URL");
    }
    if (!deps.analytics.configured) {
      return analyticsUnavailable(reply, deps.analytics);
    }

    const parsed = optimizeSchema.safeParse(request.body);
    if (!parsed.success) return validationError(reply, parsed.error);

    try {
      const version = await deps.policies.getVersion(parsed.data.baselineVersionId);
      if (version === null) {
        return reply
          .code(404)
          .send(errorBody(POLICY_VERSION_NOT_FOUND, "Baseline policy version not found"));
      }

      const labelAsOf = parseDate(parsed.data.labelAsOf, "labelAsOf");
      const baseline = parsePolicyConfig(version.config);
      const labeled = await loadLabeledRows(deps.analytics, { labelAsOf });
      const { meta, rows, labels, labelSummary } = labeled;
      const result = runOptimizer({
        baseline,
        rows: rows.map((row) => toScoredRow(row, labels.get(row.transactionId))),
        selectedKnobIds: parsed.data.knobIds ?? DEFAULT_KNOB_IDS,
        target: parsed.data.target,
        badApprovalMeasure: parsed.data.badApprovalMeasure,
        targetReviewReduction: parsed.data.targetReviewReduction,
        minReviewReduction: parsed.data.minReviewReduction,
        minObjectiveReduction: parsed.data.minObjectiveReduction,
        maxReviewRateRelative: parsed.data.maxReviewRateRelative,
        maxBadApprovalRelative: parsed.data.maxBadApprovalRelative,
        maxFalseRejectionDelta: parsed.data.maxFalseRejectionDelta,
        maxDenyRateDelta: parsed.data.maxDenyRateDelta,
        seed: parsed.data.seed,
        maxEvaluations: parsed.data.maxEvaluations,
        maxWallClockMs: parsed.data.maxWallClockMs,
        dataset: {
          featureVersion: meta.featureVersion,
          fingerprint: meta.fingerprint,
          rows: rows.length,
          asOf: (meta.lastTransactionAt ?? new Date()).toISOString(),
          labelAsOf: labeled.labelAsOf.toISOString(),
          labeledRows: labelSummary.labeled,
          unknownRows: labelSummary.unknown,
          coverage: labelSummary.coverage,
        },
      });

      const pipeline = await pipelineReport(deps);
      const body: OptimizationBody = {
        ...result,
        dataset: { ...result.dataset, ...pipeline },
      };
      return reply.code(200).send(body);
    } catch (error) {
      const message = describeError(error);
      if (message === DATASET_NOT_SEEDED || message === INSUFFICIENT_DATA) {
        return reply
          .code(422)
          .send(errorBody(message, "The seeded dataset is not ready"));
      }
      if (message === INSUFFICIENT_LABELED_DATA) {
        return reply
          .code(422)
          .send(
            errorBody(
              INSUFFICIENT_LABELED_DATA,
              "Too few matured labeled rows at this label date; use a later label date or a larger dataset",
            ),
          );
      }
      if (message.startsWith("INVALID_DATE")) {
        return reply.code(400).send(errorBody(INVALID_DATE, message));
      }
      if (message === "NO_KNOBS_SELECTED") {
        return reply.code(400).send(errorBody("NO_KNOBS_SELECTED", "Select at least one valid knob"));
      }
      request.log.error({ err: error }, "optimization failed");
      return failed(reply, OPTIMIZATION_FAILED, error);
    }
  });
}
