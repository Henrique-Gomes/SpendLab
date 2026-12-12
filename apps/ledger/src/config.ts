/**
 * Ledger service configuration.
 *
 * Every value comes from the environment so the same image runs locally and in
 * the target Compose stack. The service binds to loopback by default; Compose
 * overrides HOST when the process has to listen inside a container network.
 */

/** Local development port for the ledger service. */
export const DEFAULT_PORT = 4010;

/** Loopback by default: neither service publishes ports in this phase. */
export const DEFAULT_HOST = "127.0.0.1";

/** Environment variable holding the ledger database URL (db-ledger). */
export const LEDGER_DATABASE_URL_VAR = "LEDGER_DATABASE_URL";

/** Environment variable holding the queue database URL (db-queue, pg-boss only). */
export const QUEUE_DATABASE_URL_VAR = "QUEUE_DATABASE_URL";

export interface LedgerConfig {
  /** Interface the HTTP server binds to. */
  host: string;
  /** TCP port the HTTP server listens on. */
  port: number;
  /** db-ledger connection string; undefined when unset or empty. */
  ledgerDatabaseUrl: string | undefined;
  /** db-queue connection string; undefined when unset or empty. */
  queueDatabaseUrl: string | undefined;
}

function readUrl(env: NodeJS.ProcessEnv, name: string): string | undefined {
  const value = env[name]?.trim();
  return value ? value : undefined;
}

function readPort(env: NodeJS.ProcessEnv, fallback: number): number {
  const raw = env.PORT?.trim();
  if (!raw) {
    return fallback;
  }
  const port = Number.parseInt(raw, 10);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`PORT must be an integer between 1 and 65535, received "${raw}"`);
  }
  return port;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): LedgerConfig {
  return {
    host: env.HOST?.trim() || DEFAULT_HOST,
    port: readPort(env, DEFAULT_PORT),
    ledgerDatabaseUrl: readUrl(env, LEDGER_DATABASE_URL_VAR),
    queueDatabaseUrl: readUrl(env, QUEUE_DATABASE_URL_VAR),
  };
}
