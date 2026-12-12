import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

// One root flat config lints every workspace. `eslint-config-next` carries the
// TypeScript parser, the TypeScript plugin, and the core rules, and its config
// entries target `**/*.{js,jsx,mjs,ts,tsx,mts,cts}`, so `apps/*` and
// `packages/*` are covered without adding a second lint dependency set. Run
// `eslint .` from the root; there are no per-workspace ESLint configs.
const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // The Next app moved to the apps/web workspace; tell the Next plugin where
  // its pages/app directories live so the root lint run keeps working.
  {
    settings: {
      next: {
        rootDir: "apps/web",
      },
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next, widened for the npm workspaces
    // (the upstream entries are relative to the app, not to the repo root):
    "**/.next/**",
    "**/out/**",
    "**/build/**",
    "**/next-env.d.ts",
    // Build and test output from the services and the Next app:
    "**/dist/**",
    "**/coverage/**",
    "**/*.tsbuildinfo",
    // Prisma client output (`npm run db:generate:ledger`,
    // `npm run db:generate:analytics`, `npm run db:generate:control`):
    "apps/ledger/generated/**",
    "apps/simopt/generated/**",
  ]),
]);

export default eslintConfig;
