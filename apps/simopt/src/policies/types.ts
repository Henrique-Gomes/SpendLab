/**
 * `db-control` policy types.
 *
 * The shapes mirror `prisma/control/schema.prisma` exactly. They are declared
 * here instead of re-exporting the generated Prisma model so the policy routes,
 * the simulation routes, and the seed can be unit-tested with plain objects and
 * no generated client. `config` and `metrics` stay `unknown`: they are JSON
 * columns, and only the policy schema (`@spendlab/domain/policy`) and the metrics
 * consumer (`@spendlab/domain/metrics`) know their shape.
 */

/** One immutable `PolicyVersion` row. */
export interface PolicyVersionRecord {
  id: string;
  policyId: string;
  version: number;
  /** Validated policy configuration (`PolicyConfig`); JSON in the store. */
  config: unknown;
  configHash: string;
  /** `draft` | `active` | `archived`. Only activation changes it. */
  status: string;
  /** Full-dataset metrics computed when the version was created; JSON. */
  metrics: unknown;
  note: string | null;
  createdAt: Date;
}

/** A policy with its active version and full version history, newest first. */
export interface PolicyRecord {
  id: string;
  name: string;
  description: string | null;
  activeVersionId: string | null;
  activeVersion: PolicyVersionRecord | null;
  versions: PolicyVersionRecord[];
  createdAt: Date;
}

/** The minimal policy fields activation needs. */
export interface PolicyRef {
  id: string;
  activeVersionId: string | null;
}

/** The minimal version fields activation needs. */
export interface PolicyVersionRef {
  id: string;
  policyId: string;
  status: string;
}

/** The minimal version fields simulation and evaluation need. */
export interface PolicyVersionRow {
  id: string;
  version: number;
  status: string;
  config: unknown;
}

/**
 * The active-policy block `GET /api/data/summary` reports.
 *
 * It is deliberately narrower than `PolicyRecord`: the data screen needs the
 * policy identity and the active version's stored metrics and hash, not the whole
 * history.
 */
export interface ActivePolicySummary {
  id: string;
  name: string;
  activeVersion: {
    id: string;
    version: number;
    status: string;
    metrics: unknown;
    configHash: string;
  } | null;
}
