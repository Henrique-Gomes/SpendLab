import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["apps/web/src/**/*.test.ts", "packages/**/*.test.ts"],
    passWithNoTests: false,
  },
});
