/**
 * Response types for the service endpoints the web UI reads.
 *
 * They are declared here, not imported from the services, for two reasons:
 *
 * 1. `apps/web` must not import service internals (`apps/simopt/src/**`,
 *    `#prisma/*`, generated Prisma clients). These helpers depend on the HTTP
 *    contract only.
 * 2. A web response type is the *wire* shape: timestamps are ISO strings, JSON
 *    columns are typed by the shared contract, and nullable columns are `null`.
 *    The service-side records use `Date` and `unknown` for the same fields.
 *
 * The policy schema (`PolicyConfig`), the computed metrics (`Metrics`), and the
 * structural diff (`PolicyDiff`) are the shared domain contract, so those three
 * are type-only imports from `@spendlab/domain` — the same types the services
 * serialize. Nothing here imports Prisma or a service module.
 */

import type { PolicyDiff } from "@spendlab/domain/diff";
import type { OutcomeSource, RiskOutcome } from "@spendlab/domain/labels";
import type { Metrics } from "@spendlab/domain/metrics";
import type { PolicyConfig } from "@spendlab/domain/policy";
import type { PolicyStatus } from "@spendlab/domain/policy-lifecycle";

/* -------------------------------------------------------------------------- */
/* simopt: policies                                                            */
/* -------------------------------------------------------------------------- */

/** One immutable `PolicyVersion` row as simopt serializes it. */
export interface PolicyVersionResponse {
  id: string;
  policyId: string;
  version: number;
  /** Validated configuration; `parsePolicyConfig` re-checks it where needed. */
  config: PolicyConfig;
  configHash: string;
  /** `draft` | `active` | `archived`. Only activation changes it. */
  status: PolicyStatus;
  /** Full-dataset metrics computed when the version was created. */
  metrics: Metrics | null;
  note: string | null;
  /** ISO 8601 creation time. */
  createdAt: string;
}

/** A policy with its active version and its full version history. */
export interface PolicyResponse {
  id: string;
  name: string;
  description: string | null;
  activeVersionId: string | null;
  activeVersion: PolicyVersionResponse | null;
  /**
   * Every version, newest first — the order the service returns and the order the
   * policy screens render.
   */
  versions: PolicyVersionResponse[];
  /** ISO 8601 creation time. */
  createdAt: string;
}

/** `GET /api/policies`. */
export interface PolicyListBody {
  policies: PolicyResponse[];
}

/** `GET /api/policies/:id`. */
export interface PolicyDetailBody {
  policy: PolicyResponse;
}

/** The metrics-bearing side of a structural comparison. */
export interface PolicyCompareSide {
  id: string;
  version: number;
  status: PolicyStatus;
  metrics: Metrics | null;
}

/** `GET /api/policies/:id/compare?from=&to=`. */
export interface PolicyCompareBody {
  from: PolicyCompareSide;
  to: PolicyCompareSide;
  /** Structural differences, direction relative to `from`. */
  diffs: PolicyDiff[];
}

/* -------------------------------------------------------------------------- */
/* simopt: pipeline state (health and data summary)                            */
/* -------------------------------------------------------------------------- */

/** `FeatureMeta` as the analytics store reports it; `null` until ingested. */
export interface FeatureDatasetMetadata {
  featureVersion: string;
  /** Deterministic dataset fingerprint recomputed over the stored rows. */
  fingerprint: string;
  seed: number;
  /** Distinct feature rows the metadata was computed over. */
  rowCount: number;
  /** ISO 8601 occurrence time of the newest stored row. */
  lastTransactionAt: string | null;
  /** ISO 8601 label as-of date stamped by the pipeline. */
  labelAsOf: string | null;
  riskEngineVersion: string | null;
  /** Control-plane diagnostic payload; `null` in this build. */
  calibration: unknown;
  /** ISO 8601 time of the last metadata refresh. */
  updatedAt: string;
}

/** `IngestState`: the consumer's watermark and counters. */
export interface IngestWatermark {
  /** ISO 8601 publication time of the newest processed event. */
  lastProcessedEventAt: string | null;
  /** Applied events; a duplicate delivery counts again while keeping one row. */
  processedEventCount: number;
  lastEventId: string | null;
  /** ISO 8601 time of the last watermark write. */
  updatedAt: string | null;
}

/** Analytics totals derived from the live feature rows. */
export interface AnalyticsTotals {
  /** Feature rows: one live row per delivered transaction. */
  count: number;
  amountCents: number;
  /** ISO 8601 earliest occurrence time; `null` when empty. */
  firstAt: string | null;
  /** ISO 8601 latest occurrence time; `null` when empty. */
  lastAt: string | null;
  stories: number;
}

/**
 * The ledger block simopt reports inside health and the data summary.
 *
 * One flat shape for both outcomes: `status` says whether the ledger answered,
 * every total is `null` when it did not, and `error` carries the reason. It is
 * deliberately not a thrown error — a ledger outage leaves the sandbox view
 * usable with `lag: null` instead of failing the page.
 */
export interface LedgerBlock {
  status: "up" | "unknown";
  transactions: number | null;
  employees: number | null;
  merchants: number | null;
  departments: number | null;
  totalAmountCents: number | null;
  lastTransactionAt: string | null;
  seed: number | null;
  featureVersion: string | null;
  fingerprint: string | null;
  rowCount: number | null;
  seededAt: string | null;
  /** Why the ledger could not be read; present only when `status` is `unknown`. */
  error?: string;
}

/** The active-policy block `GET /api/data/summary` reports. */
export interface ActivePolicySummary {
  id: string;
  name: string;
  activeVersion: {
    id: string;
    version: number;
    status: PolicyStatus;
    metrics: Metrics | null;
    configHash: string;
  } | null;
}

/**
 * Label coverage at the dataset label date (task 5.2a).
 *
 * The simopt summary reports what the pre-split `@/lib/dataset`
 * `loadDatasetMetadata` computed: matured rows with a decided stored label out
 * of the dataset's row count. Unknown rows are inside their 90-day window (or
 * matured without a label) and are never presented as clean or bad.
 */
export interface LabelCoverage {
  /** ISO 8601 label date the 90-day maturity gate used. */
  labelAsOf: string;
  labeledRows: number;
  unknownRows: number;
  coverage: number;
}

/**
 * One dashboard "policy case" (task 5.2a).
 *
 * Labels are the service's gated view: a row still inside its maturity window is
 * `unknown`/`pending` and carries the date it matures. `riskScore` is the
 * report-only estimate and is `0` when the payload carried none.
 */
export interface StoryRow {
  transactionId: string;
  /** ISO 8601 occurrence time. */
  occurredAt: string;
  employeeName: string;
  merchantName: string;
  merchantCategory: string;
  amountCents: number;
  riskOutcome: RiskOutcome;
  riskType: string;
  outcomeSource: OutcomeSource;
  /** ISO 8601 maturity date of the reported label. */
  labelMaturedAt: string;
  riskScore: number;
}

/** `GET /api/data/summary` — the dataset read model of both web screens. */
export interface DataSummaryBody {
  /** `FeatureMeta`; `null` when nothing has been ingested. */
  dataset: FeatureDatasetMetadata | null;
  /** Label coverage at the dataset label date; `null` before the first batch. */
  labels: LabelCoverage | null;
  /** Up to seven newest story transactions with their stored label view. */
  stories: StoryRow[];
  /** First policy by `createdAt` with its active version; `null` when none. */
  policy: ActivePolicySummary | null;
  transactions: AnalyticsTotals;
  /** Rows in the analytics feature table; equals `transactions.count`. */
  featureRows: number;
  ingest: IngestWatermark;
  ledger: LedgerBlock;
  /** Undrained events; `null` when the ledger is unknown (never `0`). */
  lag: number | null;
}

/* -------------------------------------------------------------------------- */
/* Health                                                                      */
/* -------------------------------------------------------------------------- */

/** One store probe as both services report it. */
export interface StoreStatus {
  /** Store key in the health body, e.g. `analytics`. */
  name: string;
  /** Environment variable that configures the store URL. */
  envVar: string;
  ok: boolean;
  latencyMs: number;
  error?: string;
}

/** Per-store connectivity at the top of a health body. */
export type StoreHealth = "up" | "down";

/** `GET /api/health`-side view of simopt's own `GET /health` body. */
export interface SimoptHealthBody {
  ok: boolean;
  service: string;
  version: string;
  control: StoreHealth;
  analytics: StoreHealth;
  queue: StoreHealth;
  stores: StoreStatus[];
  /** Present on a 200 (the service and its stores answered). */
  dataset?: FeatureDatasetMetadata | null;
  ingest?: IngestWatermark;
  featureRows?: number;
  ledger?: LedgerBlock;
  lag?: number | null;
  /** Present on a 503: which store failed and why. */
  error?: string;
}

/** The ledger's seeded totals, from its own `GET /health`. */
export interface LedgerDataset {
  transactions: number;
  employees: number;
  merchants: number;
  departments: number;
  totalAmountCents: number;
  /** `LedgerMeta.seed`; `null` when the ledger was never seeded. */
  seed: number | null;
  featureVersion: string | null;
  /** Ledger-side dataset fingerprint; `null` when the ledger was never seeded. */
  fingerprint: string | null;
  rowCount: number | null;
  /** ISO 8601 seed time. */
  seededAt: string | null;
  /** ISO 8601 newest transaction occurrence time. */
  lastTransactionAt: string | null;
}

/** The ledger service's own `GET /health` body. */
export interface LedgerHealthBody {
  ok: boolean;
  service: string;
  version: string;
  database: StoreHealth;
  queue: StoreHealth;
  stores: StoreStatus[];
  /** Seeded totals; present only on a 200. */
  dataset?: LedgerDataset;
  /** Failure summary; present only on a 503. */
  error?: string;
}

/**
 * What a ledger read concluded — the never-throwing form of `GET /health`.
 *
 * Shaped like simopt's `LedgerRead` so the sandbox view and the data summary
 * describe an unreachable ledger the same way. `unknown` is never reported as
 * "zero transactions": the totals are absent, not empty.
 */
export type LedgerStatus =
  | { status: "up"; dataset: LedgerDataset }
  | { status: "unknown"; error: string };
