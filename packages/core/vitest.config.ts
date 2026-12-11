import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Bounded on purpose — see "Give Docker memory" in LOCAL.md.
    maxWorkers: 2,
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      // `json-summary` is what dev/coverage-report.py reads to put this
      // package's numbers in the pull request body (see CLAUDE.md). `text`
      // keeps the local run readable; `html` is the drill-down.
      reporter: ["text", "html", "json-summary"],
      include: ["src/**/*.ts"],
      // Barrel file (re-exports only), ambient types, and the two host
      // adapters that are seams for surfaces this app doesn't ship yet —
      // their contract is tested, their SDK wiring doesn't exist to cover.
      exclude: ["src/index.ts", "src/platform.d.ts", "src/api/types.ts"],
      // Money math, query keys, the join state machine and the adapters are
      // the load-bearing logic; these floors keep them covered as the package
      // grows. Run with `pnpm test -- --coverage`.
      thresholds: {
        // Floors sit ~2 points under the measured values, so a real regression fails and ordinary churn does not.
        lines: 90,
        functions: 87,
        branches: 86,
        statements: 89,
      },
    },
  },
});
