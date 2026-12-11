import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Bounded on purpose — see "Give Docker memory" in LOCAL.md.
    maxWorkers: 2,
    environment: "jsdom",
    include: ["src/**/*.test.tsx", "src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      // `json-summary` is what dev/coverage-report.py reads to put this
      // package's numbers in the pull request body (see CLAUDE.md). `text`
      // keeps the local run readable; `html` is the drill-down.
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.{ts,tsx}"],
      // Barrel file only re-exports.
      exclude: ["src/index.ts"],
      thresholds: {
        // Floors sit under the measured values. Branches is the low one and the floor follows it, not an aspiration.
        lines: 95,
        functions: 95,
        branches: 81,
        statements: 94,
      },
    },
  },
});
