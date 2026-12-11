import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";
import { FS_DENY } from "./src/devFsDeny";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "VITE_");

  return {
    plugins: [react(), tailwindcss()],
    build: {
      /**
       * Emit sourcemaps, but WITHOUT the `//# sourceMappingURL=` comment that
       * points a browser at them ("hidden" rather than `true`).
       *
       * Both halves matter. Without maps at all, the sourcemap upload in
       * `.github/workflows/deploy-pages.yml` has nothing to upload and every
       * React stack trace in Sentry stays a wall of `t` and `Nn`. With a
       * plain `true`, the deployed bundle advertises its own map and anyone
       * can pull unminified first-party source straight out of the CDN.
       *
       * "hidden" gives Sentry what it needs and gives a curious visitor
       * nothing: sentry-cli's `sourcemaps inject` stamps a debug id into the
       * bundle and the map alike, and Sentry pairs them on THAT — it never
       * needs the URL comment. The workflow then deletes the .map files from
       * dist/ before the deploy step, so they are uploaded and never served.
       */
      sourcemap: "hidden",
    },
    server: {
      port: 5174,
      fs: { deny: FS_DENY },
      // Bind mounts do not deliver inotify events on Docker Desktop, so vite's
      // watcher never fires and HMR silently stops working. dev/compose.yaml
      // sets LF_DEV_POLL for the containerized dev servers; a native run leaves
      // it unset and keeps free filesystem events.
      watch: process.env.LF_DEV_POLL
        ? { usePolling: true, interval: 300 }
        : undefined,
      // Mirror the production topology: the admin host (VITE_ADMIN_DOMAIN,
      // default admin.league.fun) serves this SPA and reverse-proxies the Go
      // API under the SAME origin at /api/* (first-party cookies,
      // SameSite=Strict). In dev, Vite plays the reverse proxy —
      // /api/foo → VITE_DEV_API_TARGET/foo (prefix stripped).
      proxy: {
        "/api": {
          target: env.VITE_DEV_API_TARGET || "http://127.0.0.1:8080",
          changeOrigin: true,
          rewrite: (path) => path.replace(/^\/api/, ""),
        },
      },
    },
    test: {
      // Bounded on purpose — see "Give Docker memory" in LOCAL.md.
      maxWorkers: 2,
      environment: "jsdom",
      include: [
        "src/**/*.test.tsx",
        "src/**/*.test.ts",
        // The Pages Function's logic (edge/apiProxy.ts). It ships to Cloudflare
        // rather than into the bundle, but it is this app's code and gates on
        // the same `pnpm check`.
        "edge/**/*.test.ts",
      ],
      coverage: {
        provider: "v8",
        // `json-summary` is what dev/coverage-report.py reads to put this
        // package's numbers in the pull request body (see CLAUDE.md). `text`
        // keeps the local run readable; `html` is the drill-down.
        reporter: ["text", "html", "json-summary"],
        include: ["src/**/*.{ts,tsx}", "edge/**/*.ts"],
        // The bootstrap and the ambient types, matching apps/web. Everything
        // else is counted, including the pages nothing tests yet — which is
        // why the floors below are where they are.
        exclude: ["src/main.tsx", "src/vite-env.d.ts"],
        thresholds: {
          // Floors sit ~2 points under the measured values, the same rule the
          // other three packages follow — which is why they are not round
          // numbers.
          //
          // These are LOW, and the floor is deliberately not an aspiration.
          // Three pages, the layout, the session guard and queries.ts have no
          // tests at all and are counted at 0, which is what drags functions to
          // a quarter. A floor set where the app WISHES it were would fail on
          // the next honest commit and be lowered; set where it IS, it refuses
          // a regression today and can be raised as tests land.
          lines: 44,
          functions: 23,
          branches: 42,
          statements: 46,
        },
      },
    },
  };
});
