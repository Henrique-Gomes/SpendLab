import type { NextConfig } from "next";

/**
 * Where the browser's same-origin calls are proxied.
 *
 * `SIMOPT_URL` / `LEDGER_URL` name the service base URLs (`LEDGER_URL` is the
 * same variable simopt reads for its own ledger client). Both default to
 * loopback so a developer running the services locally needs no extra
 * configuration; Compose overrides them with the service hostnames.
 *
 * The value is read when this config is evaluated — `next dev`, `next build`,
 * and `next start` all load it — not per request. With `output: "standalone"`
 * the resulting rewrites are baked into the build, so the web image must be
 * built with the target URLs (phase 6 owns the Dockerfile args).
 */
const SIMOPT_URL = readServiceUrl("SIMOPT_URL", "http://127.0.0.1:4020");
const LEDGER_URL = readServiceUrl("LEDGER_URL", "http://127.0.0.1:4010");

function readServiceUrl(name: string, fallback: string): string {
  const value = process.env[name]?.trim();
  return (value && value.length > 0 ? value : fallback).replace(/\/+$/, "");
}

const nextConfig: NextConfig = {
  output: "standalone",
  // Workspace packages ship TypeScript sources; compile them with the app.
  transpilePackages: ["@spendlab/domain", "@spendlab/optimizer"],
  experimental: {
    /**
     * Bound for the external-rewrite proxy, in milliseconds.
     *
     * Next defaults this to **30 s** (`proxyTimeout || 30000` in
     * `next/dist/server/lib/router-utils/proxy-request.js`), and it is an idle
     * socket timeout: a proxied request that produces no bytes for 30 s is
     * aborted with a plain-text `500`. The product reset is exactly that shape —
     * `POST /api/data/reset` is synchronous, drains the republished event stream
     * before it answers, and takes roughly two minutes for the 30,010-row seed
     * (measured: 120 s through this proxy — 14 s ledger reseed, 106 s drain) — so
     * the default would cut a healthy reset in half. Four minutes covers a slower
     * machine while still bounding a hung upstream. It is the *only* timeout on
     * that path: the client component sets none, and neither do the server-side
     * service helpers (which never call the reset). See
     * `src/components/reset-button.tsx`.
     */
    proxyTimeout: 240_000,
  },
  turbopack: {
    rules: {
      "*.css": {
        loaders: ["@tailwindcss/turbopack"],
        as: "*.css",
      },
    },
  },
  /**
   * Same-origin proxy: the browser keeps calling `/api/*` and `/ledger/*`, and
   * Next forwards each request to the owning service. The client never makes a
   * cross-origin request, so no CORS layer is needed.
   *
   * `beforeFiles` is required, not cosmetic. Next checks rewrites in this order:
   * headers → redirects → proxy → **beforeFiles** → filesystem routes (`app/**`,
   * including any `app/api/**` route handler) → afterFiles → dynamic routes →
   * fallback. The pre-split `app/api/**` handlers existed until task 5.4 and
   * would have won over an `afterFiles` rewrite (or a plain rewrite array, which
   * behaves the same way), so `beforeFiles` is what keeps `/api/*` on the
   * service side of the boundary regardless of what the filesystem holds. With
   * `beforeFiles`, `/api/*` always reaches simopt; a page path such as
   * `/policies` has no matching rewrite and is still served by Next.
   *
   * The ledger rewrite strips the prefix: `/ledger/health` is the ledger
   * service's own `GET /health`, and `/ledger/admin/reset` its
   * `POST /admin/reset`. The query string and the method are forwarded as-is.
   *
   * `/api/health` is the one product path that is not an `/api/*` service path:
   * simopt serves health at `/health`, so without this first, exact entry the
   * general rewrite would ask for simopt's `/api/health` and answer 404. It comes
   * before the wildcard because an external rewrite ends route resolution at the
   * first match (`next/dist/server/lib/router-utils/resolve-routes.js`); the
   * product path is what `scripts/e2e.ts` and the README document.
   */
  rewrites() {
    return {
      beforeFiles: [
        { source: "/api/health", destination: `${SIMOPT_URL}/health` },
        { source: "/api/:path*", destination: `${SIMOPT_URL}/api/:path*` },
        { source: "/ledger/:path*", destination: `${LEDGER_URL}/:path*` },
      ],
      afterFiles: [],
      fallback: [],
    };
  },
};

export default nextConfig;
