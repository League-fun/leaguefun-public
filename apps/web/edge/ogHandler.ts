import type { League } from "@leaguefun/core";
import { type ImageRenderer, renderLeagueImage } from "./leagueImage";
import {
  applyPageMeta,
  matchLeagueImageRoute,
  matchPageRoute,
  type PageMeta,
  type PageRoute,
  pageMetaFor,
} from "./pageMeta";

/**
 * The Cloudflare Pages Function that rewrites `index.html`'s `<head>` per
 * route, so a link-preview scraper (which never runs `src/main.tsx`) sees a
 * page-specific card instead of the generic one baked into the shell at
 * build time. See `pageMeta.ts`'s header for why an SPA needs this at all,
 * which pages get rich tags, and the escaping rule — this module is the
 * runtime that calls that pure logic with real data.
 *
 * It also SERVES one thing rather than rewriting it: `/og/league/<id>/*.png`,
 * the per-league share image `edge/leagueImage.ts` draws. Both jobs are the
 * same Function because both are answers to a scraper, they read the same API
 * origin out of the same shell, and Cloudflare Pages gives a project one
 * `functions/` tree anyway — {@link handleEdgeRequest} is the one-line
 * dispatch between them.
 *
 * `functions/[[path]].ts` is the only routed file (Cloudflare maps every
 * file under `functions/` to a route); this module holds the logic so it is
 * importable by a plain unit test, same shape as
 * `apps/admin/edge/apiProxy.ts` → `apps/admin/functions/api/[[path]].ts`.
 */

/** The Pages "serve the built static assets" binding, injected at runtime. */
export interface PagesEnv {
  ASSETS: {
    fetch(input: Request | string | URL, init?: RequestInit): Promise<Response>;
  };
}

/**
 * As much of Cloudflare's Cache API as the image handler touches.
 *
 * Structural rather than `typeof caches.default`, so this module needs no
 * `@cloudflare/workers-types` dependency (the same reason `PagesEnv` names
 * only `ASSETS`) and so a test can hand over a Map with two methods.
 */
export interface EdgeCache {
  match(request: Request): Promise<Response | undefined>;
  put(request: Request, response: Response): Promise<void>;
}

export interface HandlerDeps {
  /** Injected so the unit test can assert what reached the API without a network. */
  fetchImpl?: typeof fetch;
  /** Injected so a league's phase line is reproducible in a test. */
  now?: () => number;
  /** Cut the API fetch loose rather than hold a scraper's connection open. */
  timeoutMs?: number;
  /**
   * Fonts and the resvg wasm module. Supplied by `functions/[[path]].ts`,
   * which builds it ONCE per isolate; absent means nothing can be drawn, which
   * is the one genuinely 500-able condition on the image route.
   */
  renderer?: ImageRenderer;
  /**
   * `caches.default` in production, a fake in a test, absent in `wrangler
   * pages dev` (which has no Cache API). A render is ~150ms of CPU on a paid
   * millisecond, and a popular league's card is fetched by every client that
   * unfurls the link, so the cache is the difference between one render and
   * one per scraper.
   */
  cache?: EdgeCache;
}

/**
 * How long the Function waits on the API before giving up and serving the
 * fallback card. Exported because `vite/pageMeta.ts` has to use the SAME
 * budget: a dev server that waits longer would make a card look reachable
 * that the edge would already have abandoned.
 */
export const LEAGUE_FETCH_TIMEOUT_MS = 1500;

/** The header the vite plugin injects at build (see that plugin's own doc). */
export const API_ORIGIN_META = "leaguefun:api-origin";

/** `curl -I`'s answer to "did the Function run, and which branch did it take". */
const DIAGNOSTIC_HEADER = "x-leaguefun-page-meta";

type DiagnosticValue =
  | "static"
  | "league"
  | "league-fallback"
  | "league-skipped-browser"
  | "league-cached"
  | "passthrough"
  | "error"
  | "league-image"
  | "league-image-fallback"
  | "league-image-cached"
  | "league-image-error";

/**
 * Clone `response` with the diagnostic header set, body untouched. Used for
 * every pass-through branch: the header is what lets the deploy runbook (and
 * a curious `curl -I`) tell "the Function ran and chose to pass through"
 * apart from "the Function never ran at all" — a distinction a byte-identical
 * body can't carry on its own.
 */
function withDiagnostic(response: Response, value: DiagnosticValue): Response {
  const headers = new Headers(response.headers);
  headers.set(DIAGNOSTIC_HEADER, value);
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

/** A string `Date` can actually read. `formatDate` on anything else is "Invalid Date". */
function isParseableDate(value: unknown): value is string {
  return isString(value) && Number.isFinite(Date.parse(value));
}

/**
 * Every field the card and the image actually READ, checked.
 *
 * A `name`-only check was not enough, and the failure was not a wrong card but
 * a thrown one: `summarizeLeague` runs `atomicFromCents(entry_fee)`, and
 * `BigInt(NaN)` is a RangeError, while `formatDate(undefined)` throws "Invalid
 * time value". Any JSON body carrying a `name` — an error envelope, a
 * half-renamed field, a different endpoint behind a redirect — therefore turned
 * a degraded card into a 500 on the PAGE. Validating here means every such body
 * is simply `null`, which is the fallback card this module already knows how to
 * serve.
 *
 * Deliberately not a schema library: this runs in a Worker on every league
 * page, the shape is nine fields, and the check has to be readable next to the
 * failure it prevents.
 */
function isLeagueLike(value: unknown): value is League {
  if (typeof value !== "object" || value === null) return false;
  const league = value as Record<string, unknown>;
  return (
    isString(league.name) &&
    isFiniteNumber(league.entry_fee) &&
    isFiniteNumber(league.sponsor_amount_usdt) &&
    isFiniteNumber(league.participant_count) &&
    isParseableDate(league.enrollment_start) &&
    isParseableDate(league.enrollment_end) &&
    isParseableDate(league.end_time) &&
    (league.entry_code === null || isString(league.entry_code)) &&
    isString(league.league_type)
  );
}

/**
 * Fetch `${apiBase}/leagues/${id}` and return a {@link League}, or `null` for
 * ANY reason short of a clean 200 JSON body that passes {@link isLeagueLike} —
 * a 404 for a private/gone league, a bot-protection HTML interstitial standing
 * in for a 403, a timeout, a network error, a malformed body. This never
 * throws: a data failure degrades the card, it must never take the page down.
 *
 * `apiBase` is a BASE URL, not an origin: it may carry a path prefix
 * (`https://api.league.fun/v2`), which is why it is concatenated rather than
 * rebuilt. See {@link readApiBase}.
 *
 * Exported so the vite plugin's dev-server transform (`vite/pageMeta.ts`)
 * can reuse the exact same fetch/timeout/acceptance
 * rules rather than re-implementing them — a second copy is exactly the kind
 * of drift invariant 6 exists to prevent, and dev is precisely where "the
 * card looked right locally" would otherwise go unnoticed.
 */
export async function fetchLeagueForMeta(
  apiBase: string,
  id: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<League | null> {
  try {
    const response = await fetchImpl(`${apiBase}/leagues/${id}`, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) return null;
    const contentType = response.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) return null;
    const data: unknown = await response.json();
    return isLeagueLike(data) ? data : null;
  } catch {
    // Covers a rejected fetch (network error) and an AbortError from the
    // timeout signal alike — both are "we don't have a league", never a
    // reason to fail the page.
    return null;
  }
}

/**
 * Read the API BASE URL out of the shell's
 * `<meta name="leaguefun:api-origin" content="…">`.
 *
 * The vite plugin emits this at build from `VITE_API_URL` — the SAME
 * variable the SPA's own `src/lib/api.ts` reads, so the Function can never
 * point at a different API than the app it is describing, and there is no
 * separate Pages environment variable to provision and keep in sync (see
 * `docs/DEPLOY-RUNBOOK.md`). Attribute order in the tag is not assumed.
 *
 * The tag NAME still says "origin" (it is published, and renaming it would
 * strand any shell already deployed), but the value is a base URL and this
 * keeps its PATH. Reducing to `.origin` silently dropped a prefix like
 * `https://api.league.fun/v2` — which `src/env.ts` and the vite plugin's own
 * `apiTarget()` both preserve — and the result would have been a 404 on every
 * league fetch, forever, degrading to the fallback card on a page that looks
 * completely fine.
 */
function readApiBase(html: string): string | null {
  const tagMatch = new RegExp(
    `<meta\\b[^>]*\\bname=["']${API_ORIGIN_META}["'][^>]*>`,
    "i",
  ).exec(html);
  if (!tagMatch) return null;

  const contentMatch = /\bcontent=["']([^"']*)["']/i.exec(tagMatch[0]);
  const raw = contentMatch?.[1]?.trim();
  if (!raw) return null;

  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    // Origin + path, minus any trailing slash: `fetchLeagueForMeta` appends
    // `/leagues/<id>`, and `//leagues` is a different URL on some routers.
    return `${parsed.origin}${parsed.pathname}`.replace(/\/+$/, "");
  } catch {
    return null;
  }
}

/**
 * The shell, fetched at the REQUEST's OWN path.
 *
 * Cloudflare Pages serves `index.html` for any path with no matching asset
 * (the SPA fallback in `public/_redirects`), so `/leagues/<id>` through
 * `ASSETS` returns the same bytes `/` would — verified under the Pages
 * emulator, which answers `/leagues/not-a-uuid` with the shell. Asking for the
 * real path is what makes a PATH-SCOPED `_headers` rule work: `_headers`
 * applies per URL, so fetching `/` and copying its headers onto a `/wallet`
 * response would silently serve the homepage's policy there. Nothing needs
 * that today, which is exactly why it would have been found late.
 *
 * `/index.html` is deliberately NOT the path: Pages normalises it to `/` with
 * a 308 (`curl -I /index.html` under `wrangler pages dev`), and a redirect is
 * not a shell. The one-hop same-origin redirect follow below stays for the
 * same family of normalisations (a trailing slash is another 308); anything
 * further is returned as-is and tagged, so the runbook can see it.
 *
 * A PLAIN GET, deliberately not forwarding the browser's headers. Two of them
 * would break the rewrite: `if-none-match` can turn the shell into a 304 with
 * no body to rewrite, and `accept-encoding` can hand back a compressed body
 * whose `content-encoding` header would then describe uncompressed text. The
 * asset layer still applies `_headers` to this answer, which is what the
 * browser has to end up receiving.
 */
async function fetchShell(
  env: PagesEnv,
  url: URL,
  shellPath: string,
): Promise<Response> {
  const first = await env.ASSETS.fetch(new Request(new URL(shellPath, url)));
  const location = first.headers.get("location");
  if (first.status < 300 || first.status >= 400 || location === null) {
    return first;
  }
  const target = new URL(location, url);
  if (target.origin !== url.origin) return first;
  return env.ASSETS.fetch(new Request(target));
}

interface ShellRead {
  response: Response;
  html: string | null;
  apiBase: string | null;
}

async function readShell(
  env: PagesEnv,
  url: URL,
  shellPath: string = url.pathname,
): Promise<ShellRead> {
  const response = await fetchShell(env, url, shellPath);
  const contentType = response.headers.get("content-type") ?? "";
  if (response.status !== 200 || !contentType.includes("text/html")) {
    return { response, html: null, apiBase: null };
  }
  const html = await response.text();
  return { response, html, apiBase: readApiBase(html) };
}

interface ResolvedMeta {
  meta: PageMeta;
  header: DiagnosticValue;
}

/**
 * Whether this request is a real browser rather than a link-preview scraper.
 *
 * Every scraper this rewrite exists for shares one property: it does not run
 * JavaScript, so the `<head>` it is handed is the only thing it will ever
 * know. A BROWSER is the opposite — `src/components/PageTitle.tsx` sets the
 * tab title from the same table on the client, and nothing else in these tags
 * is rendered to a person. So making a browser wait on a cross-origin API
 * fetch before its first byte buys nothing at all, and costs up to
 * {@link LEAGUE_FETCH_TIMEOUT_MS} on the one request that decides how fast the
 * app feels.
 *
 * The test is deliberately lopsided: "Mozilla/" and none of the known
 * unfurler tokens. Every real browser sends `Mozilla/`; so do many bots, which
 * is why the deny-list runs second and why anything unrecognised — a bare
 * `curl`, a new scraper, an SDK with no UA at all — is treated as a SCRAPER
 * and gets the full rich card. Guessing wrong in that direction costs one API
 * fetch; guessing wrong the other way ships a generic card to X.
 */
export function isLikelyBrowser(userAgent: string | null): boolean {
  if (userAgent === null || !userAgent.includes("Mozilla/")) return false;
  return !KNOWN_UNFURLERS.test(userAgent);
}

/** UA tokens of clients that send `Mozilla/` and are emphatically not browsers. */
const KNOWN_UNFURLERS =
  /bot|crawler|spider|preview|facebookexternalhit|slackbot|twitterbot|discordbot|telegrambot|whatsapp|linkedinbot|farcaster|warpcast|embedly|iframely|pinterest|skypeuripreview|vkshare|quora/i;

/**
 * Everything data-dependent about ONE page request, isolated so
 * {@link handlePageRequest} stays a straight-line sequence of "fetch the
 * shell, figure out the meta, rewrite it" rather than nesting the
 * static/league/fallback branch inside the shell-fetch logic — that nesting
 * is exactly what the repo's cognitive-complexity gate charges for, and this
 * function existing is the extraction rather than a suppression.
 *
 * The four-way choice itself is `pageMetaFor` in `edge/pageMeta.ts`, shared
 * with the vite plugin and `PageTitle`; what is decided HERE is only whether
 * to fetch a league at all, and which diagnostic header names the branch.
 */
async function resolveMeta(
  route: PageRoute,
  origin: string,
  pathname: string,
  shell: ShellRead,
  isBrowser: boolean,
  fetchImpl: typeof fetch,
  now: () => number,
  timeoutMs: number,
): Promise<ResolvedMeta> {
  const base = { route, origin, pathname, nowMs: now() };
  if (route.kind !== "league" && route.kind !== "draft") {
    return { meta: pageMetaFor(base), header: "static" };
  }
  if (isBrowser) {
    // See `isLikelyBrowser`: the tab title is set client-side, so the fetch
    // would only delay the page for a reader who never sees these tags.
    return { meta: pageMetaFor(base), header: "league-skipped-browser" };
  }
  // The one condition that must NEVER fetch: a shell built without
  // `VITE_API_URL` has no API to ask, so it degrades instead of hanging.
  if (shell.apiBase === null) {
    return { meta: pageMetaFor(base), header: "league-fallback" };
  }
  const league = await fetchLeagueForMeta(
    shell.apiBase,
    route.id,
    fetchImpl,
    timeoutMs,
  );
  return {
    meta: pageMetaFor({ ...base, league }),
    header: league === null ? "league-fallback" : "league",
  };
}

/**
 * How long a rewritten page stays in Cloudflare's cache, and the fact that it
 * is set ONLY on the stored copy.
 *
 * The browser gets whatever `_headers` says about the shell (typically
 * `no-cache`, because the shell names hashed asset URLs); the edge copy is
 * what saves the league fetch on the next unfurl of the same link, and five
 * minutes is short enough that a player count on a card is never meaningfully
 * stale. Browser responses are never stored: they carry the FALLBACK card by
 * design, and serving that to a scraper from cache would undo the whole
 * feature.
 */
const PAGE_CACHE_CONTROL = "public, max-age=300";

async function cachedPage(
  cache: EdgeCache | undefined,
  request: Request,
): Promise<Response | null> {
  if (cache === undefined || request.method.toUpperCase() !== "GET")
    return null;
  try {
    const hit = await cache.match(cacheKey(request));
    if (hit === undefined) return null;
    const headers = new Headers(hit.headers);
    headers.set(DIAGNOSTIC_HEADER, "league-cached");
    return new Response(hit.body, { status: hit.status, headers });
  } catch {
    return null;
  }
}

/**
 * The cache is keyed on the URL alone, as a GET — the same document is served
 * for a HEAD, and no request header changes what the rewrite produces for a
 * scraper.
 */
function cacheKey(request: Request): Request {
  return new Request(new URL(request.url).toString(), { method: "GET" });
}

async function storePage(
  cache: EdgeCache | undefined,
  request: Request,
  html: string,
  headers: Headers,
): Promise<void> {
  if (cache === undefined) return;
  try {
    const stored = new Headers(headers);
    stored.set("cache-control", PAGE_CACHE_CONTROL);
    await cache.put(cacheKey(request), new Response(html, { headers: stored }));
  } catch {
    // A cache that will not take this response is a missed optimisation.
  }
}

/**
 * The page half of the Function, called once per matched navigation.
 *
 *  1. Not a page we describe (asset, unknown path) → pass the ORIGINAL
 *     request through to `ASSETS.fetch` untouched. Belt and braces:
 *     `_routes.json` (emitted by the vite plugin from the same route table)
 *     should already keep such requests from reaching this Function at all.
 *  2. Not GET/HEAD → pass through. There is no meta to rewrite for a method
 *     that isn't fetching a document.
 *  3. A scraper's GET may be answered from the edge cache (`league-cached`).
 *     A browser's never is — see {@link isLikelyBrowser}: the two get
 *     different cards on purpose, and one cache entry cannot hold both.
 *  4. Fetch the shell at this request's own path (see `fetchShell`). A
 *     non-200 or non-HTML answer is returned as-is — rewriting only makes
 *     sense against the real shell, and a broken asset layer is not this
 *     Function's fault to paper over.
 *  5. Decide the card (`resolveMeta` → `pageMetaFor`), fetching the league
 *     only for a scraper on a league route with an API base in the shell.
 *  6. `applyPageMeta` the shell (a HEAD gets the same headers and no body —
 *     `curl -I` is a HEAD), copy the shell's status/headers (dropping the
 *     ones that described the OLD body, while an `_headers` rule applied by
 *     the asset layer, HSTS and `frame-ancestors` included, must still reach
 *     the browser), and tag the response with `x-leaguefun-page-meta` so a
 *     runbook check can tell which branch ran without diffing the whole body.
 */
export async function handlePageRequest(
  request: Request,
  env: PagesEnv,
  deps: HandlerDeps = {},
): Promise<Response> {
  const {
    fetchImpl = fetch,
    now = Date.now,
    timeoutMs = LEAGUE_FETCH_TIMEOUT_MS,
    cache,
  } = deps;

  const url = new URL(request.url);
  const route = matchPageRoute(url.pathname);
  const method = request.method.toUpperCase();
  if (route === null || (method !== "GET" && method !== "HEAD")) {
    return withDiagnostic(await env.ASSETS.fetch(request), "passthrough");
  }

  const isBrowser = isLikelyBrowser(request.headers.get("user-agent"));
  if (!isBrowser) {
    const hit = await cachedPage(cache, request);
    if (hit !== null) return method === "HEAD" ? headOf(hit) : hit;
  }

  const shell = await readShell(env, url);
  if (shell.html === null) {
    // Tagged even though nothing was rewritten: a `curl -I` on the runbook
    // has to be able to tell "the Function ran and the asset layer answered
    // oddly" from "the Function never ran at all", and the body cannot say.
    return withDiagnostic(shell.response, "passthrough");
  }

  const { meta, header } = await resolveMeta(
    route,
    url.origin,
    url.pathname,
    shell,
    isBrowser,
    fetchImpl,
    now,
    timeoutMs,
  );

  const headers = new Headers(shell.response.headers);
  // Every header that described the OLD body. `content-length` is simply
  // wrong now; `etag` and `last-modified` are VALIDATORS — a conditional
  // request carrying either would let a client revalidate a cached copy of
  // one route's rewrite against another's, and a rewritten body has no
  // validator we can honestly supply; `content-encoding` would claim a
  // compression this plain-text body does not have.
  headers.delete("content-length");
  headers.delete("content-encoding");
  headers.delete("etag");
  headers.delete("last-modified");
  headers.set(DIAGNOSTIC_HEADER, header);

  const html = applyPageMeta(shell.html, meta);
  if (!isBrowser && method === "GET") {
    await storePage(cache, request, html, headers);
  }

  // HEAD gets every header GET would — it is what `curl -I`, and therefore
  // the runbook, sends — and no body, per RFC 9110 §9.3.2. Rewriting still
  // happens above so the diagnostic header names the branch a GET would
  // have taken, which is the whole point of asking.
  return new Response(method === "HEAD" ? null : html, {
    status: shell.response.status,
    statusText: shell.response.statusText,
    headers,
  });
}

/** The same response with its body dropped, for a HEAD served from cache. */
function headOf(response: Response): Response {
  return new Response(null, {
    status: response.status,
    headers: new Headers(response.headers),
  });
}

/* ------------------------- the league image endpoint ---------------------- */

/**
 * Five minutes in a browser, an hour in Cloudflare's own cache.
 *
 * The picture changes on a schedule a scraper cannot predict — the player
 * count ticks up, the phase line flips from "Starts" to "Ends" — but nothing
 * on it is worth a re-render per unfurl. The short browser TTL keeps a shared
 * link from freezing in someone's tab; the long edge TTL is what makes the
 * common case free.
 */
const IMAGE_CACHE_CONTROL = "public, max-age=300, s-maxage=3600";

/** Headers every image answer carries, hit or miss. */
function imageHeaders(diagnostic: DiagnosticValue): Headers {
  return new Headers({
    "content-type": "image/png",
    "cache-control": IMAGE_CACHE_CONTROL,
    [DIAGNOSTIC_HEADER]: diagnostic,
  });
}

/**
 * The Cache API keys on the request, and only ever answers a GET — a HEAD
 * lookup returns `undefined` in workerd, which would silently mean "never
 * cached" for exactly the request `curl -I` sends. So a HEAD is served by
 * rendering (or by the fallback) and simply never reads or writes the cache;
 * it is a runbook check, not traffic.
 *
 * Every cache operation is wrapped: a cache that throws (an unsupported
 * request, a full store, `wrangler pages dev` having no Cache API at all) must
 * degrade to a render, never to a 500 on a picture.
 */
async function cachedImage(
  cache: EdgeCache | undefined,
  request: Request,
): Promise<Response | null> {
  if (cache === undefined || request.method.toUpperCase() !== "GET")
    return null;
  try {
    const hit = await cache.match(request);
    if (hit === undefined) return null;
    const headers = new Headers(hit.headers);
    headers.set(DIAGNOSTIC_HEADER, "league-image-cached");
    return new Response(hit.body, { status: hit.status, headers });
  } catch {
    return null;
  }
}

async function storeImage(
  cache: EdgeCache | undefined,
  request: Request,
  response: Response,
): Promise<void> {
  if (cache === undefined || request.method.toUpperCase() !== "GET") return;
  try {
    await cache.put(request, response.clone());
  } catch {
    // A cache that will not take this response is a missed optimisation, not
    // a failed request. The bytes have already been rendered.
  }
}

/**
 * Serve `/og/league/<uuid>/{card,embed}.png`.
 *
 *  1. Not that route, or not GET/HEAD → hand the ORIGINAL request to the
 *     asset layer, which 404s. Belt and braces behind `_routes.json`.
 *  2. Cache hit → return it, tagged `league-image-cached`.
 *  3. Read the shell for the API origin (the SAME read the page handler
 *     does), fetch the league, and draw it. A missing origin, a 404, a
 *     timeout, a private league: all of them render the FALLBACK frame rather
 *     than an error, because the alternative a scraper shows for a broken
 *     image is a broken-image icon on somebody's shared link.
 *  4. A RENDER failure is the one 500 here — no fonts, no wasm, satori
 *     throwing — and it is safe precisely because this is a separate request
 *     from the page: the card degrades to no picture, the page is untouched.
 *     It answers in plain text so the reason is readable in a `curl`.
 */
export async function handleLeagueImageRequest(
  request: Request,
  env: PagesEnv,
  deps: HandlerDeps = {},
): Promise<Response> {
  const {
    fetchImpl = fetch,
    now = Date.now,
    timeoutMs = LEAGUE_FETCH_TIMEOUT_MS,
    renderer,
    cache,
  } = deps;

  const url = new URL(request.url);
  const route = matchLeagueImageRoute(url.pathname);
  const method = request.method.toUpperCase();
  if (route === null || (method !== "GET" && method !== "HEAD")) {
    return withDiagnostic(await env.ASSETS.fetch(request), "passthrough");
  }

  const hit = await cachedImage(cache, request);
  if (hit !== null) return hit;

  const league = await leagueForImage(env, url, route.id, fetchImpl, timeoutMs);
  let png: Uint8Array<ArrayBuffer>;
  try {
    if (renderer === undefined) throw new Error("no image renderer configured");
    png = await renderLeagueImage(league, route.variant, renderer, now());
  } catch (error) {
    return renderFailure(error);
  }

  const diagnostic: DiagnosticValue =
    league === null ? "league-image-fallback" : "league-image";
  const response = new Response(method === "HEAD" ? null : png, {
    status: 200,
    headers: imageHeaders(diagnostic),
  });
  if (method !== "HEAD") await storeImage(cache, request, response);
  return response;
}

/**
 * The league behind an image request, or `null` for every reason there might
 * not be one. Never throws — a data failure is a fallback frame, exactly as it
 * is a fallback card on the page.
 */
async function leagueForImage(
  env: PagesEnv,
  url: URL,
  id: string,
  fetchImpl: typeof fetch,
  timeoutMs: number,
): Promise<League | null> {
  // The ROOT, not the image's own path. The page handler asks for its own
  // path so a path-scoped `_headers` rule reaches the browser; an image
  // response carries headers this module writes from scratch, and
  // `/og/league/<id>/card.png` LOOKS like a file — whether the SPA catch-all
  // covers such a path is a `_redirects` detail this should not depend on.
  const { apiBase } = await readShell(env, url, "/");
  if (apiBase === null) return null;
  return fetchLeagueForMeta(apiBase, id, fetchImpl, timeoutMs);
}

/** The one 500 this Function can produce, and it costs the page nothing. */
function renderFailure(error: unknown): Response {
  const reason = error instanceof Error ? error.message : String(error);
  // Scrapers discard the body, so the Workers log is the only record.
  console.error("league image render failed", error);
  return new Response(`league image render failed: ${reason}\n`, {
    status: 500,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "no-store",
      [DIAGNOSTIC_HEADER]: "league-image-error",
    },
  });
}

/**
 * The whole Function's entry point: an image request goes to the renderer,
 * everything else to the `<head>` rewrite — and NOTHING gets out of here as a
 * rejection.
 *
 * This is the outermost frame of a Worker that `_routes.json` puts in front of
 * `/` and every navigable route. An unhandled throw there is not a degraded
 * card, it is the site down: Cloudflare answers a rejected Function with its
 * own error page for every page view. So one class of bug anywhere below —
 * a malformed URL, a header a runtime rejects, an asset layer that fails
 * mid-read — has to end as the untouched static shell instead. The app then
 * boots and renders normally; only the per-route tags are missing, which is
 * exactly the shell's build-time behaviour and invisible to a person.
 *
 * `x-leaguefun-page-meta: error` is how a runbook tells that apart from a
 * healthy pass-through, because the BODY is identical in both cases. Same
 * shape as `apps/admin/edge/apiProxy.ts` wrapping its own risky call.
 *
 * An IMAGE request is the deliberate exception: it fails as a 500 rather than
 * as HTML, because a scraper asked for a PNG and the page it belongs to is a
 * separate request that is unaffected either way.
 */
export async function handleEdgeRequest(
  request: Request,
  env: PagesEnv,
  deps: HandlerDeps = {},
): Promise<Response> {
  const isImage = isLeagueImageRequest(request);
  try {
    return isImage
      ? await handleLeagueImageRequest(request, env, deps)
      : await handlePageRequest(request, env, deps);
  } catch (error) {
    return isImage
      ? renderFailure(error)
      : await serveShellUntouched(request, env);
  }
}

/** `null` for a malformed URL — which is itself a reason to take the page path. */
function isLeagueImageRequest(request: Request): boolean {
  try {
    return matchLeagueImageRoute(new URL(request.url).pathname) !== null;
  } catch {
    return false;
  }
}

/**
 * The last resort: hand the request to the asset layer and tag the answer.
 *
 * If even THAT throws there is nothing left to serve, so a plain 500 is the
 * honest answer — but it is written here, once, rather than left to
 * Cloudflare's own error page, so the diagnostic header survives.
 */
async function serveShellUntouched(
  request: Request,
  env: PagesEnv,
): Promise<Response> {
  try {
    return withDiagnostic(await env.ASSETS.fetch(request), "error");
  } catch {
    return new Response("league.fun is temporarily unavailable\n", {
      status: 500,
      headers: {
        "content-type": "text/plain; charset=utf-8",
        "cache-control": "no-store",
        [DIAGNOSTIC_HEADER]: "error",
      },
    });
  }
}
