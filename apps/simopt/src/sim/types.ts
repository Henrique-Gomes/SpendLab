/**
 * Analytics-store read types for simulation, evaluation, and optimization.
 *
 * The service reads `PolicyFeatureRow` from ClickHouse plus the observation rows
 * of the `transaction_outcomes` replica, and nothing else: policies come from
 * `db-control` (`src/policies/`), the ledger is a peer read over HTTP for lag,
 * and no reader here joins a ledger table. That is why these types are
 * self-contained instead of reusing a generated client model in public
 * signatures: the routes and the pure helpers must be testable without a
 * generated Prisma client or a database.
 *
 * `riskScore` and `riskScoreAsOf` are nullable in the ClickHouse table (the
 * `TransactionCreated` v1 payload may omit them), unlike the pre-split feature
 * row. The response builders preserve the pre-split JSON shape by falling back
 * as documented in `src/sim/view.ts`.
 *
 * Outcome labels are **not** on this row. `transaction-outcomes` removed the
 * stored label columns; `src/sim/labels.ts` derives `riskOutcome`, `riskType`,
 * `outcomeSource`, and `labelMaturedAt` at read time from the outcome replica
 * and the row's `occurredAt`.
 */

/** One observation of the `transaction_outcomes` replica (`FINAL`-deduped). */
export interface OutcomeRow {
  outcomeId: string;
  transactionId: string;
  /** Provenance: `chargeback`, `audit_finding`, or `manager_override`. */
  source: string;
  /** Observed classification: `bad` or `clean`. */
  outcome: string;
  riskType: string;
  observedAt: Date;
  amountCents: number | null;
}

/** One live `PolicyFeatureRow` (the analytics store's own copy of a transaction). */
export interface FeatureRow {
  transactionId: string;
  featureVersion: string;
  occurredAt: Date;
  amountCents: number;
  currency: string;
  employeeId: string;
  employeeName: string;
  departmentId: string;
  departmentName: string;
  seniority: string;
  employeeCountry: string;
  merchantId: string;
  merchantName: string;
  merchantCategory: string;
  merchantCountry: string;
  approvedVendor: boolean;
  hourOfDay: number;
  dayOfWeek: number;
  isWeekend: boolean;
  employeeDailySpendCents: number;
  employeeMonthlySpendCents: number;
  departmentMonthlySpendCents: number;
  employeeCategoryMonthlySpendCents: number;
  employeeTxnCount24h: number;
  employeeTxnCount7d: number;
  employeeMerchantTxnCount30d: number;
  duplicateCount48h: number;
  amountZscore: number;
  isNewMerchant: boolean;
  countryMismatch: boolean;
  isStory: boolean;
  riskScore: number | null;
  riskEngineVersion: string | null;
  riskScoreAsOf: Date | null;
  /** Store-managed write time (`created_at`). */
  createdAt: Date;
}

/**
 * The analytics-side dataset identity, derived from the ClickHouse rows.
 *
 * `lastTransactionAt` is the `asOf` default and the upper bound of a simulation;
 * `labelAsOf` is the dataset contract's label date (the seed's
 * `2026-02-28T23:59:59.999Z`), and it is the default label date of simulation and
 * optimization.
 */
export interface FeatureMetaRow {
  featureVersion: string;
  fingerprint: string;
  rowCount: number;
  lastTransactionAt: Date | null;
  labelAsOf: Date | null;
}

/** The dataset metadata plus the rows selected by one read cutoff. */
export interface FeatureRowsResult {
  meta: FeatureMetaRow;
  /** Rows in the feature version inside the requested range, occurrence order. */
  rows: FeatureRow[];
}

/** Range and cutoff of one analytics read (all optional: the dataset decides). */
export interface FeatureRowQuery {
  /** Cutoff; defaults to `FeatureMeta.lastTransactionAt`, then now. */
  asOf?: Date;
  /** Inclusive lower bound on `occurredAt`. */
  from?: Date;
  /** Inclusive upper bound; capped at `asOf` like the pre-split simulator. */
  to?: Date;
}

/**
 * The read seam simulation, evaluation, optimization, and the policy-version
 * metrics use.
 *
 * `getFeatureMeta` and `loadFeatureRows` reject with `DATASET_NOT_SEEDED` when
 * the analytics store holds no feature rows, exactly as the pre-split
 * `lib/sim/simulate.ts` did; the routes map that to `422 DATASET_NOT_SEEDED`.
 * Every implementation reads ClickHouse with `FINAL`.
 *
 * `loadOutcomeRows` and `findOutcomeRows` read the outcome replica (also
 * `FINAL`). They never reject for an empty replica: no observations is a valid
 * state (every matured row is then clean by assumption, and an immature row is
 * unknown), which is what makes the label view a pure function of the two reads.
 */
export interface AnalyticsReader {
  /** False when `CLICKHOUSE_URL` is unset; routes answer 503. */
  readonly configured: boolean;
  /** Environment variable that configures the store (`CLICKHOUSE_URL`). */
  readonly envVar: string;
  /** Dataset metadata; rejects `DATASET_NOT_SEEDED` instead of returning `null`. */
  getFeatureMeta(): Promise<FeatureMetaRow>;
  /** Dataset metadata, or `null` when nothing has been ingested (evaluation). */
  findFeatureMeta(): Promise<FeatureMetaRow | null>;
  /** Dataset metadata plus the rows inside the cutoff, occurrence order. */
  loadFeatureRows(options?: FeatureRowQuery): Promise<FeatureRowsResult>;
  /** One feature row by transaction id (the single-transaction view). */
  findFeatureRow(transactionId: string): Promise<FeatureRow | null>;
  /** Every observation of the `transaction_outcomes` replica, `FINAL`-deduped. */
  loadOutcomeRows(): Promise<OutcomeRow[]>;
  /** The observations of one transaction, `FINAL`-deduped. */
  findOutcomeRows(transactionId: string): Promise<OutcomeRow[]>;
  close(): Promise<void>;
}
