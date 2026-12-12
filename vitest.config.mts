import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    // One root run covers every workspace: the web app, the two services, and
    // the pure packages.
    include: ["apps/*/src/**/*.test.ts", "packages/**/*.test.ts"],
    passWithNoTests: false,
  },
});
