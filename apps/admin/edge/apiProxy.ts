/**
 * Same-origin `/api/*` reverse proxy for the admin panel.
 *
 * docs/ADMIN_AUTH.md makes this infrastructure, not a convenience: the session
 * cookie is HttpOnly + Secure + SameSite=Strict, so the API MUST be first-party
 * to the panel. A cross-origin call would not send the cookie at all, and CORS
 * cannot rescue SameSite=Strict — it is a browser-side send rule, not a
 * response-side permission. So the admin host serves the SPA and forwards
 * `/api/*` to the Go API with the prefix stripped:
 *
 *   /api/admin/referrals  ->  ${ADMIN_API_ORIGIN}/admin/referrals
 *
 * `apps/admin/vite.config.ts` is the dev twin of this file; the two must agree
 * on the prefix rule or dev and prod diverge silently.
 *
 * Kept out of `functions/` on purpose. Every file under a Pages `functions/`
 * directory is mapped to a route, and Cloudflare documents no exemption for
 * underscore-prefixed names — so a shared `functions/api/_proxy.ts` would risk
 * publishing this module as its own endpoint. `functions/api/[[path]].ts` is
 * the only routed file and does nothing but delegate here, which also leaves
 * the logic importable by a plain unit test.
 */

/** Bindings the Pages project supplies at runtime. */
export interface ProxyEnv {
  /**
   * Origin of the Go API for THIS environment, e.g. https://test-api.league.fun.
   * A Pages project variable rather than a build-time constant — see
   * docs/DEPLOY-RUNBOOK.md for why, and for the one-time step that sets it.
   */
  ADMIN_API_ORIGIN?: string;
}

/** The prefix the SPA calls under and the proxy strips. */
const API_PREFIX = "/api";

/**
 * Request headers that describe THIS hop and must not be replayed on the next
 * one. `host` would address the wrong server; `content-length` is recomputed
 * from the buffered body below; the rest are hop-by-hop per RFC 9110 §7.6.1.
 */
const HOP_BY_HOP = [
  "host",
  "content-length",
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
];

/**
 * The panel's own failures answer in the API's shape, never in the SPA's.
 *
 * This is the whole point of the file. Before it existed, `/api/admin/session`
 * fell through to the Pages static-asset fallback and returned index.html with
 * `content-type: text/html`, which the client parsed as "invalid JSON in
 * response body" (apps/admin/src/lib/api.ts) instead of as a session state —
 * so the panel could not even render its login form. Any error path that
 * returns HTML from under /api/ reintroduces that bug.
 */
function jsonError(status: number, error: string): Response {
  return new Response(JSON.stringify({ error }), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      // A proxy fault is never a cacheable answer for the next admin.
      "cache-control": "no-store",
    },
  });
}

/**
 * Forwards one `/api/*` request to the Go API and returns its response.
 *
 * `fetchImpl` is injected so the unit test can assert what reaches the origin
 * without a network; production passes the Workers runtime `fetch`.
 */
export async function proxyApiRequest(
  request: Request,
  env: ProxyEnv,
  fetchImpl: typeof fetch = fetch,
): Promise<Response> {
  const configured = (env.ADMIN_API_ORIGIN ?? "").trim();
  if (configured === "") {
    return jsonError(
      500,
      "admin proxy misconfigured: ADMIN_API_ORIGIN is not set on this Pages project",
    );
  }

  let origin: URL;
  try {
    origin = new URL(configured);
  } catch {
    return jsonError(
      500,
      "admin proxy misconfigured: ADMIN_API_ORIGIN is not an absolute URL",
    );
  }
  if (origin.protocol !== "https:" && origin.protocol !== "http:") {
    return jsonError(
      500,
      "admin proxy misconfigured: ADMIN_API_ORIGIN must be an http(s) URL",
    );
  }

  const incoming = new URL(request.url);
  if (
    incoming.pathname !== API_PREFIX &&
    !incoming.pathname.startsWith(`${API_PREFIX}/`)
  ) {
    // Unreachable through the [[path]] route; a guard so a future route change
    // cannot turn this into an open forwarder for arbitrary paths.
    return jsonError(404, "not found");
  }

  // Strip the prefix, keep everything after it. `/api` alone maps to `/`.
  const path = incoming.pathname.slice(API_PREFIX.length) || "/";
  const target = `${origin.origin}${path}${incoming.search}`;

  const method = request.method.toUpperCase();
  const headers = new Headers(request.headers);
  for (const name of HOP_BY_HOP) headers.delete(name);

  // Buffered rather than streamed: admin request bodies are small JSON, and a
  // streamed body would need `duplex: "half"` and a Content-Length the origin
  // may not accept. Responses ARE streamed through untouched below, which is
  // what the 30s long-poll needs.
  const body =
    method === "GET" || method === "HEAD"
      ? undefined
      : await request.arrayBuffer();

  let response: Response;
  try {
    response = await fetchImpl(target, {
      method,
      headers,
      body,
      // A redirect is an answer for the browser, not something to resolve here:
      // following it would rewrite the URL the client thinks it called.
      redirect: "manual",
    });
  } catch (cause) {
    const detail = cause instanceof Error ? cause.message : "unknown error";
    return jsonError(502, `admin API unreachable: ${detail}`);
  }

  // Two things here look like tidying and are not. Both concern headers on the
  // way OUT, where the symmetry with HOP_BY_HOP above is a trap.
  //
  // 1. Do not rebuild these headers with `new Headers()` + `set()`. The
  //    constructor does copy the header list — it is not held by reference —
  //    but it copies faithfully, and workerd and undici keep `Set-Cookie` as
  //    separate entries through that copy. Hand-rolled copying is where a
  //    multi-valued Set-Cookie gets folded into one comma-joined value, and
  //    that header IS the admin session.
  //
  // 2. Do not strip `Content-Encoding`/`Content-Length`. The Workers runtime
  //    passes a compressed body through uncompressed-and-unrecompressed only
  //    "as long as you do not read the body of the compressed response prior to
  //    returning it to the client and keep the Content-Encoding header intact"
  //    (workers/runtime-apis/fetch). This returns `response.body` unread, so
  //    deleting the header would hand the browser a gzip payload labelled
  //    identity. Stripping is right for a proxy that reads the body; this one
  //    does not.
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers: response.headers,
  });
}
