/**
 * Evaluation order for simulation and optimization (task 7.3 acceptance).
 *
 * `occurredAt` is not unique in the seeded dataset (1,542 timestamps carry more
 * than one transaction), so the analytics read must break ties itself. These
 * cases pin the contract: the order the replay walks the rows in is a property of
 * the rows, not of the physical order ClickHouse happened to return them in — a
 * reseed rewrites the table, and before this tiebreak the decision array changed
 * positions between two otherwise identical replays.
 */

import { describe, expect, it } from "vitest";
import { orderFeatureRows } from "./clickhouse-analytics.js";

/** The smallest thing the order cares about; a full feature row also satisfies it. */
interface Row {
  occurredAt: Date;
  transactionId: string;
}

function row(transactionId: string, occurredAt: string): Row {
  return { transactionId, occurredAt: new Date(occurredAt) };
}

const ids = (rows: readonly Row[]): string[] => rows.map((entry) => entry.transactionId);

describe("feature row order", () => {
  it("orders rows by occurrence time", () => {
    const ordered = orderFeatureRows([
      row("txn_c", "2025-03-03T12:00:00.000Z"),
      row("txn_a", "2025-01-01T00:00:00.000Z"),
      row("txn_b", "2025-02-02T00:00:00.000Z"),
    ]);

    expect(ids(ordered)).toEqual(["txn_a", "txn_b", "txn_c"]);
  });

  it("breaks an equal occurrence time by transaction id, not by storage order", () => {
    // The documented collision: two transactions at 2025-02-14T13:38:00Z.
    const firstStorageOrder = [
      row("txn_024220", "2025-02-14T13:38:00.000Z"),
      row("txn_002241", "2025-02-14T13:38:00.000Z"),
    ];
    const secondStorageOrder = [...firstStorageOrder].reverse();

    expect(ids(orderFeatureRows(firstStorageOrder))).toEqual(["txn_002241", "txn_024220"]);
    expect(ids(orderFeatureRows(secondStorageOrder))).toEqual(["txn_002241", "txn_024220"]);
  });

  it("produces the same order from every permutation of the same rows", () => {
    const rows = [
      row("txn_000003", "2025-04-04T09:00:00.000Z"),
      row("txn_000001", "2025-04-04T09:00:00.000Z"),
      row("txn_000004", "2025-04-04T09:00:00.000Z"),
      row("txn_000002", "2025-04-03T09:00:00.000Z"),
      row("txn_000005", "2025-04-05T09:00:00.000Z"),
    ];
    const expected = ["txn_000002", "txn_000001", "txn_000003", "txn_000004", "txn_000005"];

    const permutations = [
      rows,
      [...rows].reverse(),
      [rows[3], rows[0], rows[4], rows[2], rows[1]],
      [rows[2], rows[4], rows[1], rows[3], rows[0]],
    ];
    for (const permutation of permutations) {
      expect(ids(orderFeatureRows(permutation))).toEqual(expected);
    }
  });

  it("returns a new array and leaves the input untouched", () => {
    const input = [
      row("txn_b", "2025-05-05T10:00:00.000Z"),
      row("txn_a", "2025-05-05T10:00:00.000Z"),
    ];
    const ordered = orderFeatureRows(input);

    expect(ids(ordered)).toEqual(["txn_a", "txn_b"]);
    expect(ids(input)).toEqual(["txn_b", "txn_a"]);
    expect(ordered).not.toBe(input);
  });

  it("keeps rows with the same instant in id order across a duplicated timestamp", () => {
    const rows = [
      row("txn_000010", "2025-06-06T06:06:06.000Z"),
      row("txn_000009", "2025-06-06T06:06:06.000Z"),
      row("txn_000008", "2025-06-06T06:06:06.000Z"),
    ];

    expect(ids(orderFeatureRows(rows))).toEqual(["txn_000008", "txn_000009", "txn_000010"]);
  });
});
