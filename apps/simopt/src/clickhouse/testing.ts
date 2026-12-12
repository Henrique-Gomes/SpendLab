/**
 * In-memory ClickHouse double for the analytics unit tests.
 *
 * It is deliberately not a SQL engine: it recognises the handful of statements
 * the stores, the reader, the stats reader, and the resetter issue and answers
 * them from maps, emulating the properties that matter —
 * `ReplacingMergeTree` + `FINAL` (one logical row per `(feature_version,
 * transaction_id)` for the feature table, per `(transaction_id, outcome_id)` for
 * the outcome replica, newest append wins) and the two singleton ingest-state
 * rows. A statement it does not understand throws, so a new query cannot silently
 * pass a test that never exercised it.
 *
 * Not imported by any service module; it exists so these paths are unit-tested
 * without a server (the live path is covered by the integration suites).
 */

import type { ClickHouseQueryExecutor } from "./executor.js";
import { parseClickHouseDateTime } from "./mapper.js";

/** One stored feature row, snake_case, with its write time. */
export type FakeFeatureRow = Record<string, unknown> & {
  transaction_id: string;
  feature_version: string;
  occurred_at: string;
  created_at?: string;
};

/** One stored outcome replica row. */
export type FakeOutcomeRow = Record<string, unknown> & {
  outcome_id: string;
  transaction_id: string;
  observed_at: string;
  received_at?: string;
};

/** One stored ingest-state row. */
export type FakeIngestStateRow = {
  last_processed_event_at: string;
  processed_event_count: number;
  last_event_id: string;
  updated_at: string;
};

export interface FakeClickHouse {
  executor: ClickHouseQueryExecutor;
  /** Logical feature rows after `FINAL`, keyed by `feature_version|transaction_id`. */
  featureRows: Map<string, FakeFeatureRow>;
  /** Logical outcome rows after `FINAL`, keyed by `transaction_id|outcome_id`. */
  outcomeRows: Map<string, FakeOutcomeRow>;
  /** The singleton transaction watermark, or `undefined` before the first batch. */
  ingestState: FakeIngestStateRow | undefined;
  /** The singleton outcome watermark, independent of `ingestState`. */
  outcomeIngestState: FakeIngestStateRow | undefined;
  /** Every statement the code issued, in order. */
  commands: string[];
  /** Every insert: the table and the rows of one call. */
  inserts: { table: string; rows: Record<string, unknown>[] }[];
}

function featureKey(featureVersion: string, transactionId: string): string {
  return `${featureVersion}|${transactionId}`;
}

function outcomeKey(transactionId: string, outcomeId: string): string {
  return `${transactionId}|${outcomeId}`;
}

function at(value: string): number {
  return parseClickHouseDateTime(value).getTime();
}

function compareRows(left: FakeFeatureRow, right: FakeFeatureRow): number {
  return at(left.occurred_at) - at(right.occurred_at) || left.transaction_id.localeCompare(right.transaction_id);
}

/** Order a tuple edge the way `(occurred_at, transaction_id)` does. */
function edge(rows: FakeFeatureRow[], direction: "first" | "last"): [string, string] | null {
  const ordered = [...rows].sort(compareRows);
  const row = direction === "first" ? ordered[0] : ordered[ordered.length - 1];
  return row === undefined ? null : [row.occurred_at, row.transaction_id];
}

/** Create a fake that implements the statements the analytics modules issue. */
export function createFakeClickHouse(): FakeClickHouse {
  const featureRows = new Map<string, FakeFeatureRow>();
  const outcomeRows = new Map<string, FakeOutcomeRow>();
  let ingestState: FakeIngestStateRow | undefined;
  let outcomeIngestState: FakeIngestStateRow | undefined;
  let clock = 0;

  const fake: FakeClickHouse = {
    featureRows,
    outcomeRows,
    get ingestState(): FakeIngestStateRow | undefined {
      return ingestState;
    },
    set ingestState(value: FakeIngestStateRow | undefined) {
      ingestState = value;
    },
    get outcomeIngestState(): FakeIngestStateRow | undefined {
      return outcomeIngestState;
    },
    set outcomeIngestState(value: FakeIngestStateRow | undefined) {
      outcomeIngestState = value;
    },
    commands: [],
    inserts: [],
    executor: {
      async command(statement: string): Promise<void> {
        fake.commands.push(statement);
        // `outcome_ingest_state` contains `ingest_state`, so it is checked first.
        if (statement.includes("outcome_ingest_state")) {
          outcomeIngestState = undefined;
        }
        if (statement.includes("ingest_state") && !statement.includes("outcome_ingest_state")) {
          ingestState = undefined;
        }
        if (statement.includes("policy_feature_rows")) {
          featureRows.clear();
        }
        if (statement.includes("transaction_outcomes")) {
          outcomeRows.clear();
        }
      },

      async insert(table: string, rows: readonly Record<string, unknown>[]): Promise<void> {
        fake.inserts.push({ table, rows: rows.map((row) => ({ ...row })) });
        if (table.endsWith("policy_feature_rows")) {
          clock += 1;
          const created = `2026-01-01 00:00:00.${String(clock).padStart(3, "0")}`;
          for (const row of rows as FakeFeatureRow[]) {
            featureRows.set(featureKey(row.feature_version, row.transaction_id), {
              ...row,
              created_at: created,
            });
          }
          return;
        }
        if (table.endsWith("transaction_outcomes")) {
          clock += 1;
          const received = `2026-01-01 00:00:00.${String(clock).padStart(3, "0")}`;
          for (const row of rows as FakeOutcomeRow[]) {
            outcomeRows.set(outcomeKey(row.transaction_id, row.outcome_id), {
              ...row,
              received_at: received,
            });
          }
          return;
        }
        if (table.endsWith("outcome_ingest_state")) {
          outcomeIngestState = { ...(rows[0] as unknown as FakeIngestStateRow) };
          return;
        }
        if (table.endsWith("ingest_state")) {
          ingestState = { ...(rows[0] as unknown as FakeIngestStateRow) };
          return;
        }
        throw new Error(`unexpected insert into ${table}`);
      },

      async query<Row>(statement: string, params?: Record<string, unknown>): Promise<Row[]> {
        const all = [...featureRows.values()];

        // 1. The dataset aggregate (`readDatasetAggregate`).
        if (statement.includes("GROUP BY feature_version")) {
          const groups = new Map<string, FakeFeatureRow[]>();
          for (const row of all) {
            const group = groups.get(row.feature_version) ?? [];
            group.push(row);
            groups.set(row.feature_version, group);
          }
          if (groups.size === 0) {
            return [] as Row[];
          }
          // The dataset is the version holding the newest row; ties break on the
          // version string, like the real `ORDER BY max(occurred_at) DESC, version`.
          const ranked = [...groups.entries()]
            .map((entry) => ({
              entry,
              last: edge(entry[1], "last")?.[0] ?? "",
            }))
            .sort((left, right) => {
              const byTime = at(right.last) - at(left.last);
              return byTime !== 0 ? byTime : left.entry[0].localeCompare(right.entry[0]);
            });
          const [featureVersion, rows] = ranked[0]!.entry;
          return [
            {
              feature_version: featureVersion,
              row_count: rows.length,
              total_amount_cents: rows.reduce((sum, row) => sum + Number(row.amount_cents), 0),
              stories: rows.filter((row) => row.is_story === true).length,
              first_key: edge(rows, "first"),
              last_key: edge(rows, "last"),
              last_at: edge(rows, "last")?.[0] ?? null,
              updated_at: rows
                .map((row) => String(row.created_at))
                .sort()
                .at(-1) ?? null,
            },
          ] as Row[];
        }

        // 2. The outcome replica row count.
        if (statement.includes("count() AS outcome_rows")) {
          return [{ outcome_rows: outcomeRows.size }] as Row[];
        }

        // 2b. The outcome replica read (whole replica or a transaction filter),
        //     the read the label view derives from.
        if (statement.includes("FROM") && statement.includes("transaction_outcomes")) {
          const filter = params?.transactionIds;
          const wanted = Array.isArray(filter) ? new Set(filter.map(String)) : undefined;
          const rows = [...outcomeRows.values()]
            .filter((row) => wanted === undefined || wanted.has(row.transaction_id))
            .sort(
              (left, right) =>
                left.transaction_id.localeCompare(right.transaction_id) ||
                left.outcome_id.localeCompare(right.outcome_id),
            );
          return rows as Row[];
        }

        // 3. The transaction and outcome watermarks. The outcome table is
        //    checked first because its name contains `ingest_state`.
        if (statement.includes("FROM") && statement.includes("outcome_ingest_state")) {
          return (outcomeIngestState === undefined ? [] : [{ ...outcomeIngestState }]) as Row[];
        }
        if (statement.includes("FROM") && statement.includes("ingest_state")) {
          return (ingestState === undefined ? [] : [{ ...ingestState }]) as Row[];
        }

        // 4. The story sample.
        if (statement.includes("WHERE is_story")) {
          const limit = Number(params?.limit ?? 7);
          const stories = all
            .filter((row) => row.is_story === true)
            .sort((left, right) => compareRows(right, left))
            .slice(0, limit);
          return stories as Row[];
        }

        // 5. The reset's pre-truncate counts.
        if (statement.includes("count() AS feature_rows")) {
          return [{ feature_rows: all.length }] as Row[];
        }

        // 5b. Label inputs: only the identity and occurrence time of the
        //     version. The feature-store read also starts with the same two
        //     columns, so the absence of `amount_cents` is the discriminator.
        if (
          statement.includes("SELECT transaction_id,") &&
          statement.includes("occurred_at") &&
          !statement.includes("amount_cents")
        ) {
          const featureVersion = String(params?.featureVersion ?? "");
          return all
            .filter((row) => row.feature_version === featureVersion)
            .sort(compareRows)
            .map((row) => ({
              transaction_id: row.transaction_id,
              occurred_at: row.occurred_at,
            })) as Row[];
        }

        // 6. One feature version, in reference order, with the optional range.
        if (statement.includes("WHERE feature_version = {featureVersion:String}")) {
          const featureVersion = String(params?.featureVersion ?? "");
          const upper = params?.upper === undefined ? undefined : at(String(params.upper));
          const from = params?.from === undefined ? undefined : at(String(params.from));
          const rows = all
            .filter(
              (row) =>
                row.feature_version === featureVersion &&
                (upper === undefined || at(row.occurred_at) <= upper) &&
                (from === undefined || at(row.occurred_at) >= from),
            )
            .sort(compareRows);
          return rows as Row[];
        }

        // 7. One transaction.
        if (statement.includes("WHERE transaction_id = {transactionId:String}")) {
          const transactionId = String(params?.transactionId ?? "");
          const rows = all.filter((row) => row.transaction_id === transactionId);
          return rows as Row[];
        }

        throw new Error(`fake ClickHouse cannot answer: ${statement}`);
      },
    },
  };

  return fake;
}
