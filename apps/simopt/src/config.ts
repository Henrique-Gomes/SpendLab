/**
 * Simulator/optimizer service configuration.
 *
 * Every value comes from the environment so the same image runs locally and in
 * the target Compose stack. The three stores are named explicitly: simopt owns
 * db-control and db-analytics and talks to db-queue for queue operations only.
 */

/** Local development port for the simulator/optimizer service. */
export const DEFAULT_PORT = 4020;

/** Loopback by default: neither service publishes ports in this phase. */
export const DEFAULT_HOST = "127.0.0.1";

/** Environment variable holding the control database URL (db-control). */
export const CONTROL_DATABASE_URL_VAR = "CONTROL_DATABASE_URL";

/** Environment variable holding the analytics database URL (db-analytics). */
export const ANALYTICS_DATABASE_URL_VAR = "ANALYTICS_DATABASE_URL";

/** Environment variable holding the queue database URL (db-queue, transport only). */
export const QUEUE_DATABASE_URL_VAR = "QUEUE_DATABASE_URL";

export interface SimoptConfig {
  /** Interface the HTTP server binds to. */
  host: string;
  /** TCP port the HTTP server binds to. */
  port: number;
  /** db-control connection string; undefined when unset or empty. */
  controlDatabaseUrl: string | undefined;
  /** db-analytics connection string; undefined when unset or empty. */
  analyticsDatabaseUrl: string | undefined;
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

export function loadConfig(env: NodeJS.ProcessEnv = process.env): SimoptConfig {
  return {
    host: env.HOST?.trim() || DEFAULT_HOST,
    port: readPort(env, DEFAULT_PORT),
    controlDatabaseUrl: readUrl(env, CONTROL_DATABASE_URL_VAR),
    analyticsDatabaseUrl: readUrl(env, ANALYTICS_DATABASE_URL_VAR),
    queueDatabaseUrl: readUrl(env, QUEUE_DATABASE_URL_VAR),
  };
}
