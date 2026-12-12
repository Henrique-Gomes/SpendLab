/**
 * `db:seed` entrypoint for the simulator/optimizer service.
 *
 * Wires the real `db-control` writer and `db-analytics` reader into the
 * deterministic baseline policy seed (`src/seed/control-policy.ts`) and prints
 * the summary. Runs with `tsx` (like the ledger and root seeds) because
 * `@spendlab/domain` ships TypeScript sources rather than a build.
 *
 * Usage, after the ledger seed has been drained into analytics:
 *
 *   CONTROL_DATABASE_URL=postgresql://... ANALYTICS_DATABASE_URL=postgresql://... \
 *     npm run db:seed:simopt
 *
 * The command is idempotent: a second run verifies the baseline policy, version,
 * active pointer, and config hash and reports `created: { policy: false,
 * version: false }`. It never writes a baseline without analytics rows, because
 * the version's stored metrics are computed from them.
 *
 * Exit codes: `0` success, `1` a missing store URL or a failed seed (the reason is
 * printed to stderr).
 */

import { loadConfig } from "../config.js";
import { createPrismaControlStore } from "../policies/store.js";
import { createPrismaAnalyticsReader } from "../sim/analytics.js";
import { seedBaselinePolicy } from "./control-policy.js";

async function main(): Promise<number> {
  const config = loadConfig();

  if (config.controlDatabaseUrl === undefined) {
    console.error("CONTROL_DATABASE_URL is not set; the baseline policy lives in db-control");
    return 1;
  }
  if (config.analyticsDatabaseUrl === undefined) {
    console.error(
      "ANALYTICS_DATABASE_URL is not set; the baseline metrics are computed from the drained analytics store",
    );
    return 1;
  }

  const control = createPrismaControlStore({
    controlDatabaseUrl: config.controlDatabaseUrl,
    logger: { error: (context, message) => console.error(`${message} ${JSON.stringify(context)}`) },
  });
  const analytics = createPrismaAnalyticsReader({
    analyticsDatabaseUrl: config.analyticsDatabaseUrl,
    logger: { error: (context, message) => console.error(`${message} ${JSON.stringify(context)}`) },
  });

  try {
    const summary = await seedBaselinePolicy({ control, analytics });
    console.log(JSON.stringify(summary, null, 2));
    return 0;
  } finally {
    await Promise.all([control.close(), analytics.close()]);
  }
}

const exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});

process.exitCode = exitCode;
