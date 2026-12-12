/**
 * Environment resolution for the ClickHouse connection.
 *
 * The service must treat an empty URL as "unconfigured" rather than guessing a
 * host: the health probe is registered only when a URL is present, and the
 * bootstrap command refuses to run without one.
 */

import { describe, expect, it } from "vitest";
import { DEFAULT_CLICKHOUSE_DATABASE } from "./ddl.js";
import {
  CLICKHOUSE_DATABASE_VAR,
  CLICKHOUSE_PASSWORD_VAR,
  CLICKHOUSE_URL_VAR,
  CLICKHOUSE_USER_VAR,
  loadClickHouseSettings,
} from "./settings.js";

describe("loadClickHouseSettings", () => {
  it("leaves the store unconfigured when CLICKHOUSE_URL is unset or empty", () => {
    expect(loadClickHouseSettings({}).url).toBeUndefined();
    expect(loadClickHouseSettings({ [CLICKHOUSE_URL_VAR]: "   " }).url).toBeUndefined();
  });

  it("defaults the database and keeps user/password optional", () => {
    const settings = loadClickHouseSettings({ [CLICKHOUSE_URL_VAR]: "http://clickhouse:8123" });

    expect(settings).toEqual({
      url: "http://clickhouse:8123",
      database: DEFAULT_CLICKHOUSE_DATABASE,
      username: undefined,
      password: undefined,
    });
  });

  it("reads the development credentials Compose and .env.example publish", () => {
    const settings = loadClickHouseSettings({
      [CLICKHOUSE_URL_VAR]: "http://127.0.0.1:8123",
      [CLICKHOUSE_DATABASE_VAR]: "spendlab",
      [CLICKHOUSE_USER_VAR]: "spendlab",
      [CLICKHOUSE_PASSWORD_VAR]: "spendlab",
    });

    expect(settings).toEqual({
      url: "http://127.0.0.1:8123",
      database: "spendlab",
      username: "spendlab",
      password: "spendlab",
    });
  });
});
