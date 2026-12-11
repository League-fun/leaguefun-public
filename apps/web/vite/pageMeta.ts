import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import type { HtmlTagDescriptor, Plugin } from "vite";
import {
  IMAGE_FONT_FILES,
  type ImageRenderer,
  renderLeagueImage,
} from "../edge/leagueImage";
import {
  API_ORIGIN_META,
  fetchLeagueForMeta,
  LEAGUE_FETCH_TIMEOUT_MS,
} from "../edge/ogHandler";
import {
  applyPageMeta,
  defaultPageMeta,
  EDGE_ROUTE_PATTERNS,
  INDEXABLE_PATHS,
  type LeagueImageVariant,
  matchLeagueImageRoute,
  matchPageRoute,
  type PageMeta,
  pageMetaFor,
} from "../edge/pageMeta";

/**
 * Open Graph, `<title>` and the canonical link for every route — the half of
 * the story that runs on THIS side of a deploy.
 *
 * ## Why an SPA needs any of this
 *
 * `apps/web` serves one `index.html` for every route. A browser fills in the
 * rest by running `src/main.tsx`; a link-preview scraper (X, Discord,
 * Telegram, Slack, iMessage, WhatsApp, Facebook, Farcaster's OG fallback)
 * fetches the HTML and stops. It never runs a line of our JavaScript, so
 * without rewriting the shell BEFORE it is handed over, every shared link —
 * `/leagues/<id>` included — renders the identical generic card. The
 * rewriting is not an enhancement; it is the only way an SPA has per-route
 * metadata at all, short of the server-rendering rewrite this repo is not
 * doing.
 *
 * ## This plugin is the dev/preview TWIN of `edge/ogHandler.ts`
 *
 * In production a Cloudflare Pages Function (`functions/[[path]].ts` →
 * `edge/ogHandler.ts`) does the rewriting. Neither the dev server nor
 * `vite preview` is Cloudflare, so the same job is done here — and the two
 * must not be able to disagree. They therefore share everything that could:
 * the route table and the copy (`edge/pageMeta.ts`), the HTML rewrite
 * (`applyPageMeta`) and even the league fetch, down to its timeout and its
 * acceptance rules (`fetchLeagueForMeta`, exported from `edge/ogHandler.ts`
 * for exactly this). What is left here is plumbing: where a request's origin
 * comes from, and which file the HTML is read out of. A second copy of the
 * table would be the classic drift — "the card looked right locally" — and
 * dev is the one place nobody would notice for weeks.
 *
 * ## The BUILT `index.html` carries the generic card, and that is correct
 *
 * At build time there is no route: one static file is the answer to every URL
 * that does not reach the Function. So the build stamps the homepage card
 * into `dist/index.html` and the Function overrides it per request. A build that
 * tried to be cleverer would be guessing.
 *
 * ## The edge modules are imported directly
 *
 * Every `../edge/*` import above is a plain, static one. Vite bundles
 * `vite.config.ts` for Node to run and externalises every bare specifier, so
 * `@leaguefun/core` — which `edge/pageMeta.ts` imports for
 * `leagueCoverUrl`/`summarizeLeague`/`formatUsdc`/`formatDate` — is a runtime
 * `import` for Node to resolve, and Node's ESM resolver has no extensionless
 * fallback: this works only because core's internal imports carry their `.ts`
 * extensions (`packages/core/CLAUDE.md`, "Extensionful imports"). Do not
 * reach for Vite's `runnerImport` instead (one nested Vite environment per
 * module, ~0.4s): a plain `import` is sufficient, and the whole point of a
 * single route table is that nothing here should need a second way to reach
 * it.
 */

/** The env this reads. Vite's `loadEnv` returns exactly this shape. */
export type PageMetaEnv = Record<string, string | undefined>;

/** Matches `vite.config.ts`'s `server.port` and `tests/e2e/stack.ts`'s WEB_URL. */
const DEFAULT_DEV_HOST = "127.0.0.1";
const DEFAULT_DEV_PORT = 5173;
/** Vite's own default for `vite preview`, used only when a client sends no Host. */
const DEFAULT_PREVIEW_PORT = 4173;

/** `dev/compose.yaml`'s api service, and `src/env.ts`'s own local default. */
const DEFAULT_API_TARGET = "http://127.0.0.1:8080";

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/, "");
}

/**
 * Where the dev/preview transform fetches a league from.
 *
 * `VITE_DEV_API_TARGET` first because a containerized dev server cannot dial
 * `127.0.0.1:8080` — that is the web container itself, not the api one
 * (`dev/compose.yaml` sets it to `http://api:8080`, exactly as the admin app
 * already does). `VITE_API_URL` next, so a native `pnpm dev` pointed at a
 * deployed API describes leagues from that API. The literal default last,
 * so a plain `pnpm dev` with no env at all still produces rich cards against
 * the stack `dev/up.sh` boots.
 */
function apiTarget(env: PageMetaEnv): string {
  return stripTrailingSlashes(
    env.VITE_DEV_API_TARGET || env.VITE_API_URL || DEFAULT_API_TARGET,
  );
}

/** The deployed origin, for the one card the build can know: the homepage's. */
function appUrl(env: PageMetaEnv): string {
  return stripTrailingSlashes(env.VITE_APP_URL || "https://league.fun");
}

/** As much of a dev server as the transform ever looks at. */
interface DevServerLike {
  config: { server: { host?: string | boolean | undefined; port?: number } };
}

/**
 * The origin a dev request's absolute URLs (`og:url`, canonical, `og:image`)
 * are built from.
 *
 * Derived from the dev server's own resolved config rather than the request's
 * `Host` header: `transformIndexHtml` gets the URL but not the headers, and
 * the config is what `dev/up.sh` and `tests/e2e/stack.ts` both already agree
 * on. A LISTEN address is not necessarily a DIAL address, though: `true`,
 * `0.0.0.0` and `::` mean "every interface" — which is exactly what
 * `dev/compose.yaml` passes (`--host 0.0.0.0`) so the container is reachable
 * from the host machine — and name nothing a browser can open. Those fall
 * back to loopback, which is what a person and `tests/e2e/stack.ts` both
 * dial; the browser suite caught `http://0.0.0.0:5173/cover/6.webp` in an
 * `og:image` on its first run against the real stack. These URLs are only
 * ever read by a person or a test running locally.
 */
function devOrigin(server: DevServerLike): string {
  const config = server.config.server;
  const host =
    typeof config.host === "string" && !isWildcardHost(config.host)
      ? config.host
      : DEFAULT_DEV_HOST;
  const port = config.port ?? DEFAULT_DEV_PORT;
  return `http://${host}:${port}`;
}

/** The "listen everywhere" spellings — none of them is somewhere to connect. */
function isWildcardHost(host: string): boolean {
  const trimmed = host.trim();
  return trimmed === "0.0.0.0" || trimmed === "::" || trimmed === "[::]";
}

/**
 * The origin a PREVIEW request's absolute URLs are built from.
 *
 * Unlike the dev transform, this one has the request headers, so it uses the
 * `Host` the client actually dialled — `vite preview` takes `--port`, and a
 * canonical URL naming a port nobody is listening on is worse than useless in
 * the one check that exists to rehearse production. Falls back to the
 * documented default only when a client sends no Host at all (HTTP/1.0).
 */
function previewOrigin(host: string | string[] | undefined): string {
  const value = (Array.isArray(host) ? host[0] : host)?.trim();
  const fallback = `http://${DEFAULT_DEV_HOST}:${DEFAULT_PREVIEW_PORT}`;
  if (!value || !LOOPBACK_HOST_RE.test(value)) return fallback;
  return `http://${value}`;
}

/**
 * `Host` is CLIENT-controlled, and it lands in `og:url` and `<link
 * rel=canonical>` — the two tags whose whole job is to name the authoritative
 * URL for a page. Reflecting an arbitrary one turns a local preview into a
 * canonical-injection demo (`curl -H "Host: evil.example"` → a page that
 * declares itself canonical at evil.example), and while `vite preview` is a
 * local rehearsal rather than a public server, that is not a property worth
 * relying on. Only loopback is accepted, with an optional port; anything else
 * gets the documented default, which is what a person dialling this actually
 * used.
 */
const LOOPBACK_HOST_RE = /^(localhost|127\.0\.0\.1|\[::1\])(:\d{1,5})?$/i;

/** `/leagues/x?from=cast` → `/leagues/x`. Vite hands over a URL, not a path. */
function pathnameOf(url: string): string {
  try {
    return new URL(url, "http://localhost").pathname;
  } catch {
    return "/";
  }
}

/**
 * One deliberate difference from the edge: this ALWAYS fetches, where the
 * Pages Function skips the fetch for a real browser (`isLikelyBrowser`, which
 * exists to keep a player waiting on nothing). Locally the API is on the same
 * machine or the same compose network, the point of `pnpm dev` is to SEE the
 * rich card in a browser, and a dev server that hid it from the browser would
 * make the one place a person looks the one place it never appears.
 *
 * Fetch what a card needs, then let `pageMetaFor` decide — the SAME function
 * the Pages Function and `PageTitle` call. A branch ladder written here would
 * be a third copy of a decision that has to be identical in all three places,
 * or the dev server describes a URL differently from the edge. What is here
 * is the plumbing: where a league comes from.
 */
async function resolvePageMeta(
  pathname: string,
  origin: string,
  target: string,
): Promise<PageMeta> {
  const route = matchPageRoute(pathname);
  const needsLeague = route?.kind === "league" || route?.kind === "draft";
  // `fetch` is read off the global at call time on purpose: it is what lets a
  // test stub it, and what lets one helper serve a Node dev server and
  // workerd without either importing a client. The timeout is the edge's own
  // constant, imported rather than retyped: a dev server that waited longer
  // would make a card look reachable that production had already abandoned.
  const league = needsLeague
    ? await fetchLeagueForMeta(target, route.id, fetch, LEAGUE_FETCH_TIMEOUT_MS)
    : undefined;
  return pageMetaFor({
    route,
    origin,
    pathname,
    league,
    nowMs: Date.now(),
  });
}

/**
 * The tag the Pages Function reads to learn which API to ask about a league
 * (`readApiOrigin` in `edge/ogHandler.ts`).
 *
 * Emitted ONLY for an absolute `https://` `VITE_API_URL`. The Function reads
 * it from Cloudflare's edge, and from there anything else is unreachable or
 * untrustworthy: the local default `http://127.0.0.1:8080` is the edge
 * itself, an RFC-1918 or `[::1]` address is somebody's LAN, and a plain
 * `http://` host is a league card read over an unauthenticated hop. Publishing
 * any of them would make every league card wait out the fetch before falling
 * back — silently, since the fallback is a page that looks fine. This is the
 * identical rule `farcasterManifest.ts`'s `webhookUrl` applies (absolute
 * https or omitted), for the identical reason: a value that cannot be reached
 * from where it will be read is worse than no value, because no value degrades
 * immediately and knowably. A hostname allow-list would be the weaker guard —
 * it names the hosts someone thought of.
 */
function apiOriginTags(
  env: PageMetaEnv,
  metaName: string,
): HtmlTagDescriptor[] {
  const raw = (env.VITE_API_URL ?? "").trim();
  if (!raw) return [];
  let base: string;
  let origin: string;
  try {
    const parsed = new URL(raw);
    origin = parsed.origin;
    // https only — see this function's doc for why http and loopback are out.
    if (parsed.protocol !== "https:") return [];
    // Origin AND path: a deployment can serve the API under a prefix
    // (`https://api.league.fun/v2`), which `src/env.ts` and `apiTarget()`
    // above both preserve. Publishing only the origin would 404 every league
    // fetch at the edge, forever, on a page that looks completely fine.
    base = `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return [];
  }
  return [
    {
      tag: "meta",
      attrs: { name: metaName, content: base },
      injectTo: "head",
    },
    // The first API call waits for the JS chunks; this opens the TLS
    // connection while they download. `crossorigin` because the API client
    // fetches without credentials, and only a matching socket is reused.
    {
      tag: "link",
      attrs: { rel: "preconnect", href: origin, crossorigin: true },
      injectTo: "head-prepend",
    },
  ];
}

/**
 * `_routes.json` — which paths Cloudflare invokes the Function for.
 *
 * DERIVED from the same route table the Function itself matches against, and
 * that is the whole point. Without an `include` list a Pages project with a
 * `functions/` directory runs the Function in front of EVERY request: one
 * invocation per JS chunk, per font, per cover image, per service-worker
 * fetch — a cost and a latency penalty on the precache that buys nothing,
 * since none of those requests has a `<head>` to rewrite. And a hand-typed
 * list is the sibling failure: it compiles, it deploys, and it silently stops
 * matching the day someone adds a route to `edge/pageMeta.ts` and forgets
 * this file. One table, two consumers.
 */
function routesJson(patterns: readonly string[]): string {
  return `${JSON.stringify(
    { version: 1, include: [...patterns], exclude: [] },
    null,
    2,
  )}\n`;
}

/**
 * `sitemap.xml` and the `robots.txt` that names it. Both need the absolute
 * origin, which only the build knows, so neither can be a file in `public/`.
 * Both must exist: the SPA fallback answers a missing one with index.html and
 * a 200.
 */
function sitemapXml(origin: string): string {
  const urls = INDEXABLE_PATHS.map(
    (path) => `  <url><loc>${origin}${path}</loc></url>`,
  ).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

/** No `Disallow`: private pages sit behind auth, and the list would name them. */
function robotsTxt(origin: string): string {
  return `User-agent: *
Allow: /

Sitemap: ${origin}/sitemap.xml
`;
}

/** The minimum of `http.IncomingMessage` these middlewares read. */
interface PreviewRequest {
  method?: string | undefined;
  url?: string | undefined;
  headers: Record<string, string | string[] | undefined>;
}

/**
 * The minimum of `http.ServerResponse` these middlewares write. `end` takes
 * bytes as well as a string because one of them answers with a PNG.
 */
interface PreviewResponse {
  statusCode: number;
  setHeader: (key: string, value: string) => void;
  end: (body?: string | Uint8Array) => void;
}

/**
 * The league-image renderer for the dev and preview servers, memoised per app
 * root — the fonts are ~43KB off disk and the wasm is 2.5MB, and re-reading
 * them per request would make a local check feel like a bug.
 *
 * Where each piece comes from is the whole difference between this and the
 * Pages Function: there, the fonts are `env.ASSETS.fetch`ed out of the deployed
 * asset layer and the wasm is a module Cloudflare's bundler compiled in. Here
 * both are files, which is why `edge/leagueImage.ts` takes them as a parameter
 * instead of reading either itself.
 */
const rendererByRoot = new Map<string, Promise<ImageRenderer>>();

/** Node's Buffer is a view into a pooled arena; satori wants only our bytes. */
function fileBytes(path: string): ArrayBuffer {
  const buffer = readFileSync(path);
  return buffer.buffer.slice(
    buffer.byteOffset,
    buffer.byteOffset + buffer.byteLength,
  ) as ArrayBuffer;
}

function loadRenderer(appRoot: string): Promise<ImageRenderer> {
  const cached = rendererByRoot.get(appRoot);
  if (cached !== undefined) return cached;
  const loading = (async (): Promise<ImageRenderer> => {
    // Resolved from the APP's own package rather than `import.meta.url`: Vite
    // bundles this file into a temporary module to hand Node, and a require
    // rooted there has no node_modules to walk up to.
    const requireFromApp = createRequire(resolve(appRoot, "package.json"));
    return {
      fonts: {
        unbounded: fileBytes(
          resolve(appRoot, `public${IMAGE_FONT_FILES.unbounded}`),
        ),
        spaceGrotesk: fileBytes(
          resolve(appRoot, `public${IMAGE_FONT_FILES.spaceGrotesk}`),
        ),
      },
      wasm: fileBytes(
        requireFromApp.resolve("@resvg/resvg-wasm/index_bg.wasm"),
      ),
    };
  })().catch((error: unknown) => {
    rendererByRoot.delete(appRoot);
    throw error;
  });
  rendererByRoot.set(appRoot, loading);
  return loading;
}

/**
 * Whether this request wants a document.
 *
 * The same rule Vite's own `htmlFallbackMiddleware` applies: `text/html`, the
 * catch-all wildcard every `curl` and every fetch-without-headers sends, or no
 * Accept at all. Deliberately NOT `text/html` alone — the documented local
 * check is `curl -s http://localhost:4173/leaderboard | grep og:`, and a
 * stricter test would answer it with the un-rewritten shell, which looks
 * exactly like a working page and proves nothing. `application/json` and
 * friends still fall through, which is what keeps this off the API-shaped
 * requests a preview of the built app makes.
 */
function acceptsHtml(accept: string | string[] | undefined): boolean {
  const value = Array.isArray(accept) ? accept.join(",") : (accept ?? "");
  if (value.trim() === "") return true;
  return value.includes("text/html") || value.includes("*/*");
}

export function pageMetaPlugin(env: PageMetaEnv): Plugin {
  /**
   * The app's own directory, and where `edge/` is found. `process.cwd()`
   * until `configResolved`, which is the truth for every real invocation
   * (`pnpm dev`, `pnpm build`, `vitest`) and the only value a hook can see
   * before Vite has resolved anything.
   */
  let appRoot = process.cwd();
  /** `dist/index.html`, known after `configResolved` — as farcasterManifest does. */
  let builtShell: string | null = null;

  /**
   * `vite preview` serves `dist/` statically, so without this the only local
   * rehearsal of the production behaviour would serve the generic card for
   * every route and pass. It reads the BUILT bytes (never a fresh
   * derivation), so what it proves is a property of the artifact — the same
   * argument the Farcaster manifest's preview middleware makes.
   */
  const rewritePreview = async (
    req: PreviewRequest,
    res: PreviewResponse,
    next: () => void,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return next();
    if (!acceptsHtml(req.headers.accept)) return next();

    const pathname = pathnameOf(req.url ?? "/");
    // Assets, the manifest, the service worker: nothing with a `<head>` we
    // own. `_routes.json` keeps them away from the Function in production;
    // this is the same gate.
    if (matchPageRoute(pathname) === null) return next();

    let html: string;
    try {
      if (builtShell === null) return next();
      html = readFileSync(builtShell, "utf8");
    } catch {
      // No build yet, or a cleaned outDir. Falling through beats a 500:
      // preview's own static handler will answer (or 404) exactly as it
      // would have without this plugin.
      return next();
    }

    const meta = await resolvePageMeta(
      pathname,
      previewOrigin(req.headers.host),
      apiTarget(env),
    );
    res.statusCode = 200;
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    // The shell is rewritten per request; a cached copy would serve one
    // route's card for another's URL.
    res.setHeader("Cache-Control", "no-cache");
    // HEAD: the same headers a GET would carry and no body (RFC 9110
    // §9.3.2) — `curl -I` is a HEAD, and the edge handler makes the same
    // call, so preview and production answer it identically.
    if (method === "HEAD") {
      res.end();
      return;
    }
    res.end(applyPageMeta(html, meta));
  };

  /**
   * An async connect middleware that rejects does not produce a 500 — it
   * produces a request that never answers, because nobody is left to call
   * `next()`. Anything thrown above (a malformed URL, an unreadable shell)
   * therefore falls through to preview's own static handler, which is the
   * same answer the request would have had without this plugin.
   */
  const previewMiddleware = (
    req: PreviewRequest,
    res: PreviewResponse,
    next: () => void,
  ): Promise<void> => rewritePreview(req, res, next).catch(() => next());

  /**
   * `/og/league/<uuid>/{card,embed}.png`, rendered here exactly as the Pages
   * Function renders it in production.
   *
   * Parity is this plugin's entire job. A league card whose `og:image` points
   * at an endpoint only Cloudflare implements would be unverifiable locally:
   * `curl -s localhost:5173/leagues/<id> | grep og:image` would name a URL
   * that 404s, `tests/e2e/og.spec.ts` could not fetch it, and the first proof
   * the picture renders at all would be a deploy. So both servers mount this,
   * over the same `edge/leagueImage.ts`, with the same league fetch
   * (`fetchLeagueForMeta`, same timeout, same acceptance rules) the card
   * itself uses.
   *
   * `no-cache` rather than the edge's `max-age=300`: a local check exists to
   * see the CURRENT render, and a browser holding yesterday's PNG for five
   * minutes is exactly the confusion this is meant to remove.
   */
  const renderImage = async (
    req: PreviewRequest,
    res: PreviewResponse,
    next: () => void,
  ): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") return next();

    const route = matchLeagueImageRoute(pathnameOf(req.url ?? "/"));
    // A non-UUID id, or any other path: hand it back. The static handler 404s,
    // which is the honest answer for an image that does not exist — and the
    // same thing `_routes.json` + the asset layer do in production.
    if (route === null) return next();

    const league = await fetchLeagueForMeta(
      apiTarget(env),
      route.id,
      fetch,
      LEAGUE_FETCH_TIMEOUT_MS,
    );
    const png = await renderLeagueImage(
      league,
      route.variant satisfies LeagueImageVariant,
      await loadRenderer(appRoot),
      Date.now(),
    );

    res.statusCode = 200;
    res.setHeader("Content-Type", "image/png");
    res.setHeader("Cache-Control", "no-cache");
    if (method === "HEAD") {
      res.end();
      return;
    }
    res.end(png);
  };

  /**
   * Same discipline as `previewMiddleware`: a rejected async connect
   * middleware leaves the request hanging with nobody to call `next()`, so
   * anything thrown — a missing font, a wasm that will not instantiate — falls
   * through to the server's own handler and 404s, rather than stalling the
   * page that referenced the image.
   */
  const imageMiddleware = (
    req: PreviewRequest,
    res: PreviewResponse,
    next: () => void,
  ): Promise<void> => renderImage(req, res, next).catch(() => next());

  return {
    name: "leaguefun:page-meta",

    configResolved(config) {
      appRoot = config.root;
      builtShell = resolve(config.root, config.build.outDir, "index.html");
    },

    transformIndexHtml: {
      /**
       * `post`, so every other plugin's tags are already in the HTML when
       * `applyPageMeta` runs. That matters because the rewrite is a
       * STRIP-then-insert: it removes every `og:*`/`twitter:*`/`<title>` it
       * finds, whoever wrote them, and inserts exactly one set. Ordered
       * `pre`, another plugin's stale `og:title` would land on top of ours
       * and the `<head>` would carry two.
       */
      order: "post",
      handler: async (html, ctx) => {
        const server = ctx.server as DevServerLike | undefined;
        if (server === undefined) {
          // Build: one file, every URL, no route to know. The homepage card
          // plus the tag that tells the Function which API to ask.
          return {
            html: applyPageMeta(html, defaultPageMeta(appUrl(env), "/")),
            tags: apiOriginTags(env, API_ORIGIN_META),
          };
        }
        const meta = await resolvePageMeta(
          pathnameOf(ctx.originalUrl ?? ctx.path),
          devOrigin(server),
          apiTarget(env),
        );
        return applyPageMeta(html, meta);
      },
    },

    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "_routes.json",
        // Page navigations AND the image endpoint: the Function serves the
        // PNG as well as rewriting the `<head>`, so a card that named an image
        // Cloudflare never routed to it would unfurl with a broken picture.
        source: routesJson(EDGE_ROUTE_PATTERNS),
      });
      this.emitFile({
        type: "asset",
        fileName: "sitemap.xml",
        source: sitemapXml(appUrl(env)),
      });
      this.emitFile({
        type: "asset",
        fileName: "robots.txt",
        source: robotsTxt(appUrl(env)),
      });
    },

    /**
     * Dev has no middleware for the HTML (the `transformIndexHtml` hook above
     * handles that), but it needs one for the image: `vite dev` serves
     * `public/` and the SPA fallback, neither of which knows how to draw a
     * league.
     */
    configureServer(server) {
      server.middlewares.use(imageMiddleware);
    },

    configurePreviewServer(server) {
      server.middlewares.use(imageMiddleware);
      server.middlewares.use(previewMiddleware);
    },
  };
}
