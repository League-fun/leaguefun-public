import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { loadEnv, type Plugin } from "vite";
import { VitePWA } from "vite-plugin-pwa";
import { defineConfig } from "vitest/config";
import { DEFAULT_DESCRIPTION, DEFAULT_TITLE, SITE_NAME } from "./edge/brand";
import { API_CACHE_NAME, isCacheableApiRequest } from "./src/lib/swApiCache";
import { requiresRemoteSolanaRpc, resolveSolanaRpcUrl } from "./src/solanaRpc";
import { devWatch } from "./vite/devWatch";
import { farcasterManifest } from "./vite/farcasterManifest";
import { FS_DENY } from "./vite/fsDeny";
import { pageMetaPlugin } from "./vite/pageMeta";
import { collectShellChunks, isLazyChunkUrl } from "./vite/precache";

/**
 * Which emitted chunks belong to the installable app shell: the entry's
 * static closure (what the browser needs to draw the first screen) PLUS the
 * closure of every code-split route page. Everything else is behind an
 * `import()` the shell never needs offline — the wallet SDK and the ~200
 * screen chunks Privy splits itself into, the Farcaster SDK, Sentry.
 *
 * The precache is built from this set (see `manifestTransforms` below), and
 * the whole decision — what counts as a page, why lazy pages stay in the
 * install payload after leaving the first-paint waterfall — lives in
 * `vite/precache.ts`, where it is unit-tested. Deriving the set from the
 * module graph is what keeps the two halves of the PWA honest with each
 * other: a chunk cannot quietly rejoin the install payload by being renamed,
 * and adding a lazy route never needs a matching glob to be remembered.
 */
const shellChunks = new Set<string>();

function recordShellChunks(): Plugin {
  return {
    name: "leaguefun:shell-chunks",
    apply: "build",
    generateBundle(_options, bundle) {
      shellChunks.clear();
      for (const file of collectShellChunks(bundle)) shellChunks.add(file);
    },
  };
}

export default defineConfig(({ command, mode }) => {
  // The Farcaster manifest is built at CONFIG time, not in the app bundle:
  // the account association and the app URL have to be baked into a static
  // file a client fetches before any JavaScript runs. `src/env.ts` stays the
  // only place `import.meta.env` is read at RUNTIME; this is a build input.
  const env = loadEnv(mode, process.cwd(), "VITE_");
  if (command === "build") {
    resolveSolanaRpcUrl(
      env.VITE_SOLANA_RPC_URL,
      requiresRemoteSolanaRpc(env.VITE_CHAIN),
    );
  }

  return {
    plugins: [
      react(),
      tailwindcss(),
      farcasterManifest(env),
      // Open Graph, <title> and the canonical link, per route. It runs AFTER
      // the Farcaster plugin on purpose: its `transformIndexHtml` is
      // `order: "post"` and strips every og:*/twitter:* tag it finds before
      // inserting its own, so it must be the last word on the <head> it owns.
      // Same env record, same build input — see vite/pageMeta.ts's header for
      // why an SPA needs an edge rewrite at all and why this plugin is the
      // dev/preview twin of edge/ogHandler.ts.
      pageMetaPlugin(env),
      recordShellChunks(),
      VitePWA({
        registerType: "prompt",
        // Assets that live in public/ and must be precached alongside the shell.
        includeAssets: ["icons/*.png", "fonts/*.woff2", "offline.html"],
        manifest: {
          // From edge/brand.ts — the same three strings the Open Graph card,
          // the Farcaster manifest and the tab title use. An install prompt
          // showing different words than a shared link is the exact drift that
          // file exists to prevent; a plain import works because brand.ts
          // imports nothing (see its header for why it stays that way even
          // now that the config graph CAN load @leaguefun/core).
          name: DEFAULT_TITLE,
          short_name: SITE_NAME,
          description: DEFAULT_DESCRIPTION,
          // Both from packages/tokens (--lf-bg-deep / --lf-bg). The manifest is
          // JSON so it can't reference a CSS variable; these two literals are
          // the one sanctioned copy, and generate-icons.mjs imports the same
          // token module for the icon art.
          theme_color: "#0a0015",
          background_color: "#100118",
          display: "standalone",
          orientation: "portrait",
          start_url: "/leagues",
          scope: "/",
          categories: ["games", "finance", "sports"],
          icons: [
            {
              src: "/icons/icon-192.png",
              sizes: "192x192",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/icons/icon-512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any",
            },
            {
              src: "/icons/maskable-192.png",
              sizes: "192x192",
              type: "image/png",
              purpose: "maskable",
            },
            {
              src: "/icons/maskable-512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "maskable",
            },
          ],
        },
        workbox: {
          // Web Push handlers, spliced into the generated worker.
          //
          // `importScripts` rather than switching to injectManifest: the push
          // handler needs no bundling (the server sends pre-rendered copy —
          // see public/push-sw.js), and moving to a hand-written worker would
          // mean re-implementing every precache and runtime-caching decision
          // below. It is served from public/ and precached by the glob, so it
          // is available offline like the rest of the shell.
          importScripts: ["/push-sw.js"],
          // Precache the app shell. index.html is served for every route (SPA),
          // so a cold offline load still boots the app.
          //
          // `.webp` IS DELIBERATELY ABSENT, and it is load-bearing. Every
          // large raster asset in public/ — the covers, the 243 coin logos,
          // the onboarding slides, the PnL tier art — is WebP, and none of it
          // belongs in an install payload: it is per-screen art a given
          // session may never reach. The extension is therefore the line
          // between "shell" (precached here) and "art" (runtime-cached
          // below), which is why converting an asset to WebP silently but
          // correctly removes it from the install.
          //
          // Measured, because nothing else catches it: `manifestTransforms`
          // below filters only `.js`, so every PNG matched by this glob sails
          // straight into the install regardless of the shell computation.
          // With the art stored as PNG the precache is hundreds of entries
          // and ~9MB, most of it images, while the prose describes ~1MB.
          //
          // An asset that genuinely belongs in the shell must be PNG or SVG,
          // or this glob has to name its extension. Do not add `webp` here
          // without deciding what happens to the ~2.5MB behind it.
          globPatterns: ["**/*.{js,css,html,png,svg,woff2}"],
          // The cover art is ~1MB of hero photography (16 covers); it is
          // runtime-cached (see below) rather than shipped with the install.
          // Redundant since the art became WebP — the extension rule above
          // already excludes it — and kept because it states the INTENT,
          // which would otherwise vanish if a cover were ever re-encoded.
          //
          // The Farcaster manifest art (~190KB) is excluded for a different
          // reason: nothing in the app ever renders it. It exists so a
          // Farcaster CLIENT can fetch it over the network when it draws a cast
          // card, so precaching it would add a fifth of the install payload
          // that no user of the app can ever benefit from.
          //
          // The partner logos (~230KB) are marketing-page trust chrome, below
          // the fold on a page an installed-app user may never revisit —
          // runtime-cached like the covers, not shipped with the install.
          //
          // The default Open Graph card (og/card.png, ~210KB) is excluded for
          // the same reason as the Farcaster manifest art: nothing in the app
          // ever renders it. It exists purely for a link-preview scraper to
          // fetch over the network (see edge/pageMeta.ts), so precaching it
          // would spend install-payload budget on a byte no visitor's browser
          // ever displays. `vite/artCaching.test.ts` is what caught this —
          // `globPatterns` matches `.png` regardless, so a new public/ raster
          // directory joins the install by default unless it is classified
          // here, in SHELL_ART, or in a runtimeCaching rule below.
          globIgnores: ["cover/**", "farcaster/**", "partners/**", "og/**"],
          /**
           * Precache exactly the app shell: the first-paint closure plus the
           * code-split route pages. The pages left the first-paint waterfall
           * when `AppRoutes` moved them behind `lazy()`, but they stay in the
           * install payload, because an installed app must open every screen
           * offline — the full reasoning lives in `vite/precache.ts`.
           *
           * The wallet SDK is ~2.2MB and is only needed to sign in or to sign a
           * transaction — both of which require the network anyway. Precaching
           * it, or the ~1.2MB of screens Privy lazily splits out behind it,
           * would more than triple the install payload for a visitor who only
           * browses leagues. They are runtime-cached instead, so they are
           * available offline from the second visit onward.
           *
           * The set is computed from the module graph rather than matched by
           * filename, so it cannot drift: nothing has to remember to add a glob
           * when a chunk is renamed or a new lazy import appears.
           */
          manifestTransforms: [
            (entries) => ({
              manifest: entries.filter(
                (entry) => !isLazyChunkUrl(entry.url, shellChunks),
              ),
              warnings: [],
            }),
          ],
          // The transform above is the only thing that decides what is
          // precached. Workbox's own 2MiB-per-file cutoff would otherwise
          // silently drop whichever chunk happened to cross it — a size
          // accident rather than a decision, and one that changes with every
          // dependency bump.
          maximumFileSizeToCacheInBytes: 4 * 1024 * 1024,
          navigateFallback: "/index.html",
          // A navigation to an API path must never be answered from the shell.
          // Nor may the maintenance probe path: MaintenanceRedirect navigates
          // there so that Cloudflare can redirect it (docs/DEPLOY-RUNBOOK.md §18).
          // Nor may a plain-text file that a person opens in the browser
          // (`vite/wellKnown.test.ts`).
          navigateFallbackDenylist: [
            /^\/api\//,
            /^\/healthz$/,
            /^\/maintenance$/,
            /^\/\.well-known\/security\.txt$/,
            /^\/llms\.txt$/,
          ],
          cleanupOutdatedCaches: true,
          clientsClaim: true,
          // The user decides when to reload (see components/UpdatePrompt) — a
          // silent takeover mid-join would interrupt a wallet flow with money
          // in it.
          skipWaiting: false,
          runtimeCaching: [
            {
              // API reads that carry no credentials: network-first, with a
              // small cache as an offline fallback for public pages. The
              // predicate says why a signed-in read is never cached.
              //
              // Workbox only ever caches GETs — POST/PUT/DELETE bypass the
              // cache entirely — so vouchers, joins and badge claims can never
              // be replayed from disk.
              urlPattern: isCacheableApiRequest,
              handler: "NetworkFirst",
              options: {
                cacheName: API_CACHE_NAME,
                networkTimeoutSeconds: 5,
                expiration: { maxEntries: 60, maxAgeSeconds: 60 * 60 },
                // Only 200s. An auth failure or a 5xx must not be cached and
                // replayed to the next visitor of this device.
                cacheableResponse: { statuses: [200] },
              },
            },
            {
              // Everything the precache deliberately left out: the wallet SDK
              // and the screens it splits itself into. Precached assets never
              // reach this rule — workbox registers its precache route first —
              // so this is exactly the lazy set.
              //
              // CacheFirst is safe because the filenames are content-hashed: a
              // new build produces new names, and a cached entry can only ever
              // be the bytes its name describes.
              //
              // `cacheableResponse: { statuses: [200] }` is NOT enough on its
              // own, and the reason is the catch-all in public/_redirects: a
              // chunk a superseded deploy no longer has does not 404, it is
              // answered with index.html and an HTTP 200. Stored under the
              // chunk's name by a CacheFirst rule that never revalidates,
              // that HTML would be served as JavaScript for thirty days —
              // a failure no reload could clear, because the reload is
              // exactly what CacheFirst refuses to do. So the content type
              // is checked as well, and a fallback body is dropped rather
              // than cached. The app surfaces the failure and recovers
              // (src/lib/staleBuild.ts, host/SdkLoadNotice.tsx).
              //
              // maxEntries is generous because Privy is not one file: it lazily
              // loads a chunk per modal screen, and a cache that evicted them
              // would re-download the sign-in flow on every use.
              urlPattern: ({ url }) =>
                url.origin === self.location.origin &&
                url.pathname.startsWith("/assets/") &&
                url.pathname.endsWith(".js"),
              handler: "CacheFirst",
              options: {
                cacheName: "leaguefun-wallet-sdk",
                expiration: {
                  maxEntries: 250,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: { statuses: [200] },
                plugins: [
                  {
                    // Inlined on purpose: workbox-build serialises this
                    // function into sw.js, so it can close over nothing.
                    cacheWillUpdate: async ({ response }) => {
                      const type = response.headers.get("content-type") ?? "";
                      return type.includes("javascript") ? response : null;
                    },
                  },
                ],
              },
            },
            {
              // League cover art. Large and content-addressed by filename, so
              // CacheFirst is right — and they are deliberately NOT precached;
              // `globIgnores` above carries that decision and its size, which
              // is the ONE place either is written down; a second statement
              // here would drift from it.
              //
              // maxEntries has to clear the whole set with room to spare: at
              // 23 covers a ceiling of 20 would have the cache
              // evicting art it had just fetched, on a CacheFirst rule whose
              // entire job is that a cover is fetched once.
              urlPattern: ({ url }) =>
                url.origin === self.location.origin &&
                url.pathname.startsWith("/cover/"),
              handler: "CacheFirst",
              options: {
                cacheName: "leaguefun-covers",
                expiration: {
                  maxEntries: 40,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: { statuses: [200] },
              },
            },
            {
              // The marketing page's art: partner logos and the hero/section
              // illustrations in /landing.
              //
              // /landing had NO caching rule at all until `artCaching.test.ts`
              // was written and failed on its first run. It has been WebP
              // since the landing art was recompressed, so it fell out of the
              // precache then — quietly, because nothing connected "not
              // precached" to "needs a runtime rule". That is precisely the
              // gap the test now closes, and it found this one itself.
              //
              // StaleWhileRevalidate rather than CacheFirst because these
              // files are NOT content-hashed: a partner can swap their mark
              // under the same URL, and a stale logo self-heals on the next
              // visit.
              urlPattern: ({ url }) =>
                url.origin === self.location.origin &&
                (url.pathname.startsWith("/partners/") ||
                  url.pathname.startsWith("/landing/")),
              handler: "StaleWhileRevalidate",
              options: {
                cacheName: "leaguefun-marketing",
                expiration: {
                  maxEntries: 24,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: { statuses: [200] },
              },
            },
            {
              // The share-PnL card's tier art (~68KB total across 4 webp
              // files). Not precached — `globPatterns` above doesn't even
              // list `.webp` — because most sessions never open the share
              // modal; CacheFirst is right once one does, since the
              // filenames are static and the art itself never changes.
              urlPattern: ({ url }) =>
                url.origin === self.location.origin &&
                url.pathname.startsWith("/pnl/"),
              handler: "CacheFirst",
              options: {
                cacheName: "leaguefun-pnl-art",
                expiration: {
                  maxEntries: 8,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: { statuses: [200] },
              },
            },
            {
              // Coin logos (243 in /crypto-icons, 16 in /new_crypto, ~1.4MB)
              // and the six onboarding slides (~39KB).
              //
              // These WERE in the install payload, as PNGs, by accident: they
              // matched `globPatterns` and nothing excluded them. Re-encoding
              // to WebP took them out — the right destination, but it would
              // have left them with no service-worker caching AT ALL, which
              // is a real regression and not one an install-size number would
              // show. Offline, a drafted roster would fall back to `CoinAvatar`'s
              // tinted ticker circles, which look deliberate; the onboarding
              // carousel would simply have holes in it.
              //
              // CacheFirst: a coin's mark is static, the filenames are stable,
              // and a logo is never worth a network round trip once it is on
              // disk. maxEntries covers the whole curated set with room for
              // the ones `resolveCoinLogoUrl` guesses by filename convention
              // for a coin added since the last JSON sync.
              urlPattern: ({ url }) =>
                url.origin === self.location.origin &&
                (url.pathname.startsWith("/crypto-icons/") ||
                  url.pathname.startsWith("/new_crypto/") ||
                  url.pathname.startsWith("/onboarding/")),
              handler: "CacheFirst",
              options: {
                cacheName: "leaguefun-coin-art",
                expiration: {
                  maxEntries: 300,
                  maxAgeSeconds: 60 * 60 * 24 * 30,
                },
                cacheableResponse: { statuses: [200] },
              },
            },
          ],
        },
        devOptions: {
          // Off in dev: a service worker caching a Vite dev server is a
          // debugging trap. Verify the PWA against `vite preview`.
          enabled: false,
        },
      }),
    ],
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
      rolldownOptions: {
        output: {
          /**
           * Split the vendors the app needs on first paint out of the app
           * shell, so a one-line component change does not invalidate megabytes
           * of unchanged dependency code in every user's service-worker cache.
           *
           * `codeSplitting.groups` rather than `manualChunks`: Vite 8 bundles
           * with Rolldown instead of Rollup, and Rolldown accepts only the
           * FUNCTION form of `manualChunks`, not the object form. Groups are
           * not a rename of that, because a per-module
           * function would capture only the module it is asked about, and the
           * behaviour that matters here is the closure (below). Groups keep it:
           * `includeDependenciesRecursively` defaults to true, which is the
           * object form's "listing a package pulls its whole transitive
           * closure" semantics.
           *
           * That closure is exactly why there is deliberately NO `vendor-auth`
           * group, and why adding one would undo the dynamic import rather than
           * merely sit beside it. Privy's closure includes react-dom — which
           * `main.tsx` needs to render anything — so a group naming Privy would
           * make the 2.2MB chunk a STATIC dependency of the entry, Vite would
           * emit a `<link rel="modulepreload">` for it, and every visitor would
           * download the wallet SDK before first paint no matter how it was
           * imported. The hazard survived the bundler swap unchanged; so does
           * the mitigation.
           *
           * Left alone, the `import()` boundary splits correctly: shared code
           * (react-dom, the viem the app itself uses) stays with the entry, and
           * everything only `src/host/PrivyRuntime.tsx` can reach — including
           * viem's full chain list, which only Privy wants — becomes lazy
           * chunks nobody fetches until sign-in.
           *
           * Alternations are ordered longest-first so `react` cannot shadow
           * `react-dom`/`react-router`, and `[\\/]` matches either separator
           * per Rolldown's own guidance.
           */
          codeSplitting: {
            groups: [
              {
                name: "vendor-react",
                test: /node_modules[\\/](react-router|react-dom|react)[\\/]/,
              },
              {
                name: "vendor-query",
                test: /node_modules[\\/]@tanstack[\\/]react-query[\\/]/,
              },
            ],
          },
        },
      },
    },
    server: {
      port: 5173,
      fs: { deny: FS_DENY },
      // Transform the app shell and every route page at BOOT instead of on
      // first request.
      //
      // Vite dev compiles lazily, and `AppRoutes.tsx` puts each page behind
      // `lazy()`, so the first navigation to a route pays for that route's
      // whole closure. `dev/e2e-web.sh` boots a stack and starts driving it
      // immediately, and the readiness check is a 200 on `/` — which
      // index.html satisfies before a single module has been transformed. The
      // first tests to navigate raced the compiler and lost on a slow enough
      // machine: measured 9 failed / 28 passed on a cold stack, then 0 failed
      // / 36 passed on the SAME commit and the SAME stack once warm.
      //
      // A signoff is supposed to mean the app is usable; it cannot also mean
      // "this machine was fast enough". Warmup is the half of the fix that
      // helps humans too — the first click after `dev/up.sh` does not take
      // seconds.
      warmup: {
        clientFiles: [
          "./src/main.tsx",
          "./src/AppRoutes.tsx",
          "./src/pages/*.tsx",
        ],
      },
      // Bind mounts do not deliver inotify events on Docker Desktop, so vite's
      // watcher never fires and HMR silently stops working. dev/compose.yaml
      // sets LF_DEV_POLL for the containerized dev servers; a native run leaves
      // it unset and keeps free filesystem events.
      watch: devWatch(Boolean(process.env.LF_DEV_POLL)),
    },
    test: {
      // Bounded on purpose — see "Give Docker memory" in LOCAL.md. Four, not
      // the 2 the smaller suites use: this is the largest suite in the repo (80
      // files, run twice per signoff — `check` and `test:cov`), and alone in
      // the tools container it takes 45s at 2 workers, 23s at 4, 16s at 8. Four
      // is where the next doubling buys 7s for twice the jsdom instances.
      maxWorkers: 4,
      // Up from vitest's 5s. `edge/leagueImage.test.ts` runs satori and the
      // resvg wasm for real — 0.7s for the test that encodes two PNGs on an
      // idle machine, and over 5s on a loaded GitHub runner, where it failed
      // three consecutive pushes to main. A budget this size is not a license
      // for a slow test; it is what keeps the one genuinely expensive file in
      // the suite from turning runner contention into a red build. See
      // `src/test/setup.ts` for the matching wait budget.
      testTimeout: 20_000,
      environment: "jsdom",
      // `vite/` is included because the Farcaster manifest is BUILD output that
      // a third party parses before our code runs — a typo there is invisible
      // to every other test in the suite and fatal in a Farcaster client.
      // `edge/` is the Cloudflare Pages Function that rewrites Open Graph tags
      // (see edge/pageMeta.ts, edge/ogHandler.ts) — it ships to Cloudflare
      // rather than into the app bundle, but it is this app's code and gates
      // on the same `pnpm check`, same reasoning as apps/admin/vite.config.ts.
      include: [
        "src/**/*.test.tsx",
        "src/**/*.test.ts",
        "vite/**/*.test.ts",
        "edge/**/*.test.ts",
      ],
      setupFiles: ["./src/test/setup.ts"],
      coverage: {
        provider: "v8",
        // `json-summary` is what dev/coverage-report.py reads to put this
        // package's numbers in the pull request body (see CLAUDE.md). `text`
        // keeps the local run readable; `html` is the drill-down.
        reporter: ["text", "html", "json-summary"],
        include: ["src/**/*.{ts,tsx}", "vite/**/*.ts", "edge/**/*.ts"],
        exclude: ["src/main.tsx", "src/test/**", "src/vite-env.d.ts"],
        thresholds: {
          // Floors sit ~2 points under the measured values. Untested files ARE counted (Layout, RequireAuth and friends report 0), so this is real coverage, not a subset.
          lines: 68,
          functions: 64,
          branches: 65,
          statements: 66,
        },
      },
    },
  };
});
