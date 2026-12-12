import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: {
    // The web workspace uses the Next.js `@/*` path alias. Vitest does not read
    // tsconfig paths, so register the same mapping for the component tests.
    alias: {
      "@": fileURLToPath(new URL("./apps/web/src", import.meta.url)),
    },
  },
  test: {
    environment: "node",
    // One root run covers every workspace: the web app, the two services, and
    // the pure packages.
    include: [
      "apps/*/src/**/*.test.ts",
      "apps/*/src/**/*.test.tsx",
      "packages/**/*.test.ts",
    ],
    passWithNoTests: false,
  },
});
