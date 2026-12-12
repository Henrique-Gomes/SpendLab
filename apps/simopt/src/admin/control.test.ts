/**
 * Control-store reset contract (task 7.1).
 *
 * The reset must return `db-control` to the seeded baseline, not just to "no
 * drafts". The e2e accepts a candidate and activates it; a draft-only purge would
 * leave that version active and the sandbox would not be at `pv_baseline`.
 *
 * These cases drive a scripted `pg` client, so the statement order (delete first,
 * then the pointer, so the `ON DELETE SET NULL` foreign key cannot race the
 * pointer update), the reported counts, the baseline check, the rollback, and the
 * client release are asserted without a database.
 */

import { describe, expect, it } from "vitest";
import type { QueryResult, QueryResultRow } from "pg";
import {
  createControlResetter,
  DELETE_SANDBOX_VERSIONS_SQL,
  READ_BASELINE_STATE_SQL,
  RESTORE_BASELINE_POINTER_SQL,
  RESTORE_BASELINE_VERSION_SQL,
  type ControlResetClient,
} from "./control.js";

interface Statement {
  sql: string;
  values: unknown[] | undefined;
}

interface ScriptedClient extends ControlResetClient {
  readonly statements: Statement[];
  readonly released: boolean;
}

interface ScriptOptions {
  /** Rows the delete reports (`RETURNING "status"`). */
  deleted?: { status: string }[];
  /** Rows the read-back reports: the baseline version status and the pointer. */
  state?: { versionStatus: string | null; activeVersionId: string | null };
  /** Fail on this statement (a `sql` prefix), after recording it. */
  failOn?: string;
  /** Fail the rollback too (a connection that died mid-transaction). */
  failRollback?: boolean;
}

/** One client that answers the four statements by shape and records the order. */
function scriptedClient(options: ScriptOptions = {}): ScriptedClient {
  const statements: Statement[] = [];
  let released = false;

  function answer<T extends QueryResultRow>(sql: string): QueryResult<T> {
    const rows = (sql === DELETE_SANDBOX_VERSIONS_SQL
      ? (options.deleted ?? [])
      : sql === READ_BASELINE_STATE_SQL
        ? [options.state ?? { versionStatus: null, activeVersionId: null }]
        : []) as unknown as T[];
    return { rows, rowCount: rows.length, command: sql.split(/\s/, 1)[0] ?? "", oid: 0, fields: [] };
  }

  return {
    get statements() {
      return statements;
    },
    get released() {
      return released;
    },
    async query<T extends QueryResultRow = QueryResultRow>(
      sql: string,
      values?: unknown[],
    ): Promise<QueryResult<T>> {
      statements.push({ sql, values });
      if (options.failOn !== undefined && sql.startsWith(options.failOn)) {
        throw new Error(`${options.failOn} failed`);
      }
      if (sql === "ROLLBACK" && options.failRollback) {
        throw new Error("the connection is gone");
      }
      return answer<T>(sql);
    },
    release() {
      released = true;
    },
  };
}

function resetterWith(client: ControlResetClient) {
  return createControlResetter({
    controlDatabaseUrl: "postgresql://unused/test",
    connect: async () => client,
  });
}

describe("createControlResetter", () => {
  it("deletes every non-baseline version and restores the seeded baseline", async () => {
    const client = scriptedClient({
      deleted: [{ status: "draft" }, { status: "active" }, { status: "archived" }],
      state: { versionStatus: "active", activeVersionId: "pv_baseline" },
    });

    const summary = await resetterWith(client).resetControl();

    expect(client.statements.map((statement) => statement.sql)).toEqual([
      "BEGIN",
      DELETE_SANDBOX_VERSIONS_SQL,
      RESTORE_BASELINE_VERSION_SQL,
      RESTORE_BASELINE_POINTER_SQL,
      READ_BASELINE_STATE_SQL,
      "COMMIT",
    ]);
    // The deletion is scoped to the seeded identity, both parameters bound.
    expect(client.statements[1]?.values).toEqual(["pol_corp_spend", "pv_baseline"]);
    expect(client.statements[2]?.values).toEqual(["pv_baseline"]);
    expect(client.statements[3]?.values).toEqual(["pv_baseline", "pol_corp_spend"]);
    expect(summary).toEqual({ drafts: 1, versions: 3, baselineRestored: true });
    expect(client.released).toBe(true);
  });

  it("counts an activated draft as a version, not as a draft", async () => {
    // What the e2e leaves behind: the accepted draft is active, the baseline
    // archived. The reset deletes one version and rebuilds the baseline.
    const client = scriptedClient({
      deleted: [{ status: "active" }],
      state: { versionStatus: "active", activeVersionId: "pv_baseline" },
    });

    expect(await resetterWith(client).resetControl()).toEqual({
      drafts: 0,
      versions: 1,
      baselineRestored: true,
    });
  });

  it("reports a control store without the seeded baseline instead of claiming a restore", async () => {
    const client = scriptedClient({ deleted: [], state: { versionStatus: null, activeVersionId: null } });

    expect(await resetterWith(client).resetControl()).toEqual({
      drafts: 0,
      versions: 0,
      baselineRestored: false,
    });
  });

  it("does not report a restore when the pointer names another version", async () => {
    const client = scriptedClient({
      deleted: [],
      state: { versionStatus: "active", activeVersionId: "pv_other" },
    });

    expect((await resetterWith(client).resetControl()).baselineRestored).toBe(false);
  });

  it("rolls back, releases the client, and rethrows when a statement fails", async () => {
    const client = scriptedClient({ failOn: "UPDATE" });

    await expect(resetterWith(client).resetControl()).rejects.toThrow("UPDATE failed");

    expect(client.statements.map((statement) => statement.sql)).toEqual([
      "BEGIN",
      DELETE_SANDBOX_VERSIONS_SQL,
      RESTORE_BASELINE_VERSION_SQL,
      "ROLLBACK",
    ]);
    expect(client.statements.some((statement) => statement.sql === "COMMIT")).toBe(false);
    expect(client.released).toBe(true);
  });

  it("releases the client even when the rollback fails", async () => {
    const client = scriptedClient({ failOn: "DELETE", failRollback: true });

    await expect(resetterWith(client).resetControl()).rejects.toThrow("DELETE failed");
    expect(client.released).toBe(true);
  });

  it("fails when the control URL is unset and no connect seam is given", async () => {
    const resetter = createControlResetter({ controlDatabaseUrl: undefined });

    await expect(resetter.resetControl()).rejects.toThrow("CONTROL_DATABASE_URL is not set");
    await resetter.close();
  });
});
