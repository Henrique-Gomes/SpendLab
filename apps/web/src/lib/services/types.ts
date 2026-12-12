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
  /** Version label (1–80 characters); metadata, not configuration. */
  name: string;
  /** Optional version description (at most 500 characters). */
  description: string | null;
  /** Validated configuration; `parsePolicyConfig` re-checks it where needed. */
  config: PolicyConfig;
  configHash: string;
  /** `draft` | `active` | `archived`. Only activation changes it. */
  status: PolicyStatus;
  /** Full-dataset metrics computed when the version was created. */
  metrics: Metrics | null;
  /** ISO 8601 creation time. */
  createdAt: string;
}

/** A policy with its active version and its full version history. */
export interface PolicyResponse {
  id: string;
  /** Stable policy identity; set at creation/seed, never versioned. */
  name: string;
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

/** The metrics- and metadata-bearing side of a structural comparison. */
export interface PolicyCompareSide {
  id: string;
  version: number;
  name: string;
  description: string | null;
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

/**
 * `IngestState`: one consumer stream's watermark and counters.
 *
 * There are two independent streams since `transaction-outcomes` phase 2 — the
 * transaction stream (`ingest`) and the outcome stream (`outcomeIngest`) — so a
 * body that reports pipeline state reports two of these. Neither can mask the
 * other: the outcome replica consumes `OutcomeObserved`, not
 * `TransactionCreated`.
 */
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
  /** Append-only source observations in `db-ledger.transaction_outcomes`; `null` when unknown. */
  outcomes: number | null;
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
  /** Stable policy name. */
  name: string;
  activeVersion: {
    id: string;
    version: number;
    /** Active version label. */
    name: string;
    /** Active version description. */
    description: string | null;
    status: PolicyStatus;
    metrics: Metrics | null;
    configHash: string;
  } | null;
}

/**
 * Label coverage at the dataset label date (task 5.2a, derived label view).
 *
 * The simopt summary reports what the pre-split web `loadDatasetMetadata`
 * helper computed — matured rows with a decided label out of the dataset's row
 * count — but the label is now derived at read time: the feature row carries no
 * label columns, so the number is the label view of every row at `labelAsOf`
 * over the `transaction_outcomes` replica. Unknown rows are still inside their
 * 90-day window and are never presented as clean or bad.
 */
export interface LabelCoverage {
  /** ISO 8601 label date the 90-day maturity gate used. */
  labelAsOf: string;
  labeledRows: number;
  unknownRows: number;
  coverage: number;
}

/**
 * One dashboard "policy case" (task 5.2a, derived label view).
 *
 * Labels are derived at read time from the row's own observations in the
 * `transaction_outcomes` replica plus its occurrence time and the label date: a
 * row still inside its maturity window is `unknown`/`pending` and carries the
 * date it matures. `riskScore` is the report-only estimate and is `0` when the
 * payload carried none; no label field is stored on the feature row.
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
  /** ISO 8601 maturity date of the derived label. */
  labelMaturedAt: string;
  riskScore: number;
}

/** `GET /api/data/summary` — the dataset read model of both web screens. */
export interface DataSummaryBody {
  /** `FeatureMeta`; `null` when nothing has been ingested. */
  dataset: FeatureDatasetMetadata | null;
  /** Label coverage at the dataset label date; `null` before the first batch. */
  labels: LabelCoverage | null;
  /** Up to seven newest story transactions with their derived label view. */
  stories: StoryRow[];
  /** First policy by `createdAt` with its active version; `null` when none. */
  policy: ActivePolicySummary | null;
  transactions: AnalyticsTotals;
  /** Rows in the analytics feature table; equals `transactions.count`. */
  featureRows: number;
  /** Rows in the `transaction_outcomes` replica after `FINAL`. */
  outcomeRows: number;
  /** Transaction `IngestState`: watermark, processed event count, last event id. */
  ingest: IngestWatermark;
  /** Outcome `IngestState`, independent of `ingest`. */
  outcomeIngest: IngestWatermark;
  ledger: LedgerBlock;
  /** Undrained transaction events; `null` when the ledger is unknown (never `0`). */
  lag: number | null;
  /** Unreplicated outcome observations; `null` when the ledger is unknown (never `0`). */
  outcomeLag: number | null;
}

/* -------------------------------------------------------------------------- */
/* simopt: sandbox reset                                                       */
/* -------------------------------------------------------------------------- */

/** The ledger's dataset identity after its own reset. */
export interface LedgerResetDataset {
  seed: number | null;
  featureVersion: string | null;
  /** Deterministic fingerprint of the committed rows (the seed contract). */
  fingerprint: string;
  transactions: number;
  employees: number;
  merchants: number;
  departments: number;
  totalAmountCents: number;
  /** ISO 8601 seed time. */
  seededAt: string | null;
  /** ISO 8601 newest transaction occurrence time. */
  lastTransactionAt: string | null;
}

/** What the ledger's reset purged and republished. */
export interface LedgerResetEvents {
  /** Events the queue held before the ledger purged it. */
  purged: number;
  /** Events the reseed published; one per accepted transaction. */
  published: number;
  /** Events the reseed could not publish; the ledger fails its own reset above 0. */
  failed: number;
}

/** The synchronous drain of the republished event stream (`POST /admin/drain`). */
export interface ResetDrainSummary {
  ok: true;
  /** Events applied to the analytics store by this drain. */
  processed: number;
  /** Jobs fetched from the queue (processed + dropped). */
  received: number;
  /** Events dropped as unknown-version or invalid; each leaves a gap. */
  dropped: number;
  /** Non-empty micro-batches fetched. */
  batches: number;
  /** Rows in the analytics feature table after the drain. */
  featureRows: number;
  /** Analytics fingerprint after the drain; `null` for an empty store. */
  fingerprint: string | null;
  /** Undrained events after the drain: `0` when caught up, `null` when the ledger is unknown. */
  lag: number | null;
  durationMs: number;
}

/**
 * `POST /api/data/reset` — simopt's orchestrated reset (task 5.3).
 *
 * The browser posts this through the Next rewrite, so it is the product action
 * on the data screen. It is synchronous by contract: the response *is* the
 * outcome, there is no run id, progress, status URL, or cancel, and the call
 * takes roughly 90 seconds (seed plus a full drain).
 */
export interface ResetSummary {
  ok: true;
  /** What the reset removed before the ledger reseeded. */
  cleared: {
    /** Jobs the queue purge removed. */
    purgedEvents: number;
    /** `PolicyFeatureRow` rows removed from the analytics store. */
    featureRows: number;
    /** `processedEventCount` the truncated watermark had counted. */
    processedEvents: number;
    /** Draft `PolicyVersion` rows removed. */
    drafts: number;
    /** Versions removed from the baseline policy: every version except `pv_baseline`. */
    versions: number;
    /** True when the seeded baseline (`pv_baseline` + the policy pointer) is active again. */
    baselineRestored: boolean;
  };
  /** The ledger's own reset: seed identity, counts, and events republished. */
  ledger: {
    dataset: LedgerResetDataset;
    events: LedgerResetEvents;
    durationMs: number;
  };
  /** The drain of the republished stream. */
  drain: ResetDrainSummary;
  /** Pipeline lag after the drain: `0` when the reset restored the baseline. */
  lag: number | null;
  /** Wall-clock time the whole reset took. */
  durationMs: number;
}

/* -------------------------------------------------------------------------- */
/* ledger: master data (manual transaction builder)                            */
/* -------------------------------------------------------------------------- */

/** One department in the ledger's `GET /master-data` listing. */
export interface MasterDataDepartment {
  id: string;
  name: string;
}

/** One employee with its department, as the transaction payload needs it. */
export interface MasterDataEmployee {
  id: string;
  name: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  country: string;
}

/** One merchant, as the transaction payload needs it. */
export interface MasterDataMerchant {
  id: string;
  name: string;
  category: string;
  country: string;
  approvedVendor: boolean;
}

/**
 * `GET /master-data` — the ledger's read-only master-data projection.
 *
 * It is the list the transaction builder selects from: posting a payload that
 * describes one of these rows differently is a `MASTER_DATA_CONFLICT`, so the
 * selection is what keeps a manual transaction valid.
 */
export interface MasterDataBody {
  departments: MasterDataDepartment[];
  employees: MasterDataEmployee[];
  merchants: MasterDataMerchant[];
}

/**
 * `POST /transactions` 201 body: rows committed and rows rejected as
 * already-committed duplicates.
 */
export interface IngestResponseBody {
  accepted: number;
  rejected: number;
}

/**
 * `POST /transactions/:id/outcomes` 201 body: the committed observation.
 *
 * It is the *source* accepting the observation (`db-ledger.transaction_outcomes`),
 * not the analytics replica applying it — the replica follows through the
 * `OutcomeObserved` stream and is observed as outcome lag on the data summary.
 * The vocabulary is the feedback endpoint's: `assumed_clean` and `pending` are
 * read-time label states and never appear here.
 */
export interface OutcomeResponseBody {
  id: string;
  transactionId: string;
  source: "chargeback" | "audit_finding" | "manager_override";
  outcome: "bad" | "clean";
  riskType: string;
  /** ISO 8601 observation time. */
  observedAt: string;
  amountCents: number | null;
  /** ISO 8601 commit time. */
  createdAt: string;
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
  /** Transaction ingest watermark and counters. */
  ingest?: IngestWatermark;
  /** Outcome ingest watermark and counters, independent of `ingest`. */
  outcomeIngest?: IngestWatermark;
  featureRows?: number;
  /** Rows in the `transaction_outcomes` replica after `FINAL`. */
  outcomeRows?: number;
  ledger?: LedgerBlock;
  lag?: number | null;
  /** Unreplicated outcome observations; `null` when the ledger is unknown. */
  outcomeLag?: number | null;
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
