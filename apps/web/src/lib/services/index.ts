/**
 * Service access for the web app: the only way `apps/web` reads data after the
 * split.
 *
 * | Module | Endpoint |
 * | --- | --- |
 * | `./simopt` | `GET /api/policies`, `GET /api/policies/:id`, `GET /api/policies/:id/compare`, `GET /api/data/summary`, `GET /health` |
 * | `./ledger` | `GET /health` (totals and status) |
 * | `./http` | URL resolution, `no-store` fetch, and the shared `ServiceError` path |
 * | `./types` | Local response types (no Prisma, no service-internal imports) |
 *
 * Server-only: import this from server components, route handlers, and server
 * actions. Client components keep calling the same-origin `/api/*` and
 * `/ledger/*` paths, which the Next rewrites proxy to the services.
 *
 * Usage from a page (task 5.2):
 *
 * ```ts
 * import { getPolicy, getDataSummary, getLedgerStatus } from "@/lib/services";
 *
 * const policy = await getPolicy(id);
 * if (policy === null) notFound();
 * ```
 */

export * from "./http";
export * from "./types";
export * from "./simopt";
export * from "./ledger";
