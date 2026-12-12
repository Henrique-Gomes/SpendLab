/**
 * `db:seed` entrypoint for the ledger service.
 *
 * Wires the real ledger pieces — the Prisma writers, the pg-boss publisher, and
 * the `LedgerMeta` store — into the deterministic seed loader and loads the
 * documented dataset through the ingest and feedback paths: 30,010 transactions
 * plus one `TransactionCreated` event each, then the 20,472 deterministic outcome
 * observations plus one `OutcomeObserved` event each. Runs with `tsx` (like the
 * root `db:seed`), because the shared `@spendlab/domain` package ships TypeScript
 * sources rather than a build.
 *
 * Usage:
 *
 *   LEDGER_DATABASE_URL=postgresql://... QUEUE_DATABASE_URL=postgresql://... \
 *     npm run db:seed:ledger
 *
 * The queue is optional: without a reachable `db-queue` the rows commit and the
 * events are lost (accepted loss), and the summary reports both counts.
 */

import { loadConfig } from "../config.js";
import { createPgBossPublisher } from "../events/publisher.js";
import { createPrismaOutcomeWriter } from "../outcomes/prisma-writer.js";
import { createOutcomeService } from "../outcomes/service.js";
import { createPrismaTransactionWriter } from "../transactions/prisma-writer.js";
import { createIngestService } from "../transactions/service.js";
import { createPrismaLedgerMetaStore } from "./ledger-meta.js";
import { seedLedger, type SeedLogger } from "./seed.js";

/** Console logger; the seed only reports progress and publish failures. */
const consoleLogger: SeedLogger = {
  info(context, message) {
    console.log(`${message} ${JSON.stringify(context)}`);
  },
  error(context, message) {
    console.error(`${message} ${JSON.stringify(context)}`);
  },
};

async function main(): Promise<number> {
  const config = loadConfig();

  if (config.ledgerDatabaseUrl === undefined) {
    console.error("LEDGER_DATABASE_URL is not set; the deterministic seed needs db-ledger");
    return 1;
  }
  if (config.queueDatabaseUrl === undefined) {
    console.error(
      "QUEUE_DATABASE_URL is not set; rows will commit but no TransactionCreated/OutcomeObserved event can be published",
    );
  }

  const transactionWriter = createPrismaTransactionWriter(config.ledgerDatabaseUrl);
  const outcomeWriter = createPrismaOutcomeWriter(config.ledgerDatabaseUrl);
  const publisher = createPgBossPublisher({
    queueDatabaseUrl: config.queueDatabaseUrl,
    logger: consoleLogger,
  });
  const meta = createPrismaLedgerMetaStore(config.ledgerDatabaseUrl);

  try {
    const result = await seedLedger({
      ingest: createIngestService(transactionWriter, publisher, consoleLogger),
      outcomes: createOutcomeService(outcomeWriter, publisher, { logger: consoleLogger }),
      meta,
      logger: consoleLogger,
    });

    console.log(JSON.stringify(result, null, 2));

    if (result.rejected > 0) {
      console.error(
        `${result.rejected} transaction(s) were already committed; POST /admin/reset reseeds from scratch`,
      );
    }
    if (result.eventsFailed > 0) {
      console.error(
        `${result.eventsFailed} of ${result.accepted + result.eventsFailed} TransactionCreated event(s) were not published; the ledger commit stands and the loss is accepted`,
      );
    }
    if (result.outcomeEventsFailed > 0) {
      console.error(
        `${result.outcomeEventsFailed} of ${result.outcomes + result.outcomeEventsFailed} OutcomeObserved event(s) were not published; the ledger commit stands and the loss is accepted`,
      );
    }

    return 0;
  } finally {
    await Promise.all([
      transactionWriter.close(),
      outcomeWriter.close(),
      publisher.close(),
      meta.close(),
    ]);
  }
}

const exitCode = await main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  return 1;
});

process.exitCode = exitCode;
