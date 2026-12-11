import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { League } from "@leaguefun/core";
import type { IndexHtmlTransformResult, Plugin } from "vite";
import { afterEach, describe, expect, it, vi } from "vitest";
import { API_ORIGIN_META } from "../edge/ogHandler";
import { DEFAULT_TITLE, EDGE_ROUTE_PATTERNS } from "../edge/pageMeta";
import { type PageMetaEnv, pageMetaPlugin } from "./pageMeta";

/**
 * The dev/preview twin of the Pages Function, tested the way
 * `farcasterManifest.test.ts` tests its own plugin: by calling the hooks
 * directly with the arguments Vite calls them with.
 *
 * Nothing else can fail when this is wrong. A dev server serving the generic
 * card for every route looks exactly like a dev server serving the right one
 * — the difference is inside a `<head>` nobody reads while developing — and
 * `_routes.json` is read by Cloudflare alone, days later, where "the Function
 * never ran" and "the Function ran and passed through" are the same blank
 * page to everyone who is not holding `curl -I`.
 */

const SHELL = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>League.fun — fantasy sports for crypto</title>
    <meta name="description" content="the shell's own copy" />
  </head>
  <body><div id="root"></div></body>
</html>
`;

const LEAGUE_ID = "11111111-1111-4111-8111-111111111111";

function makeLeague(overrides: Partial<League> = {}): League {
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: LEAGUE_ID,
    name: "Crypto Clash",
    entry_code: null,
    enrollment_start: "2026-01-01T00:00:00.000Z",
    enrollment_end: "2026-01-03T00:00:00.000Z",
    start_time: "2026-01-03T00:00:00.000Z",
    end_time: "2026-01-10T00:00:00.000Z",
    entry_fee: 500,
    supported_coins: [],
    league_type: "scheduled",
    sponsor_amount_usdt: 0,
    super_subs: null,
    joined: false,
    revealed: false,
    participant_count: 10,
    prize_pool: "0",
    ...overrides,
  };
}

/** A dev server, as much of one as `transformIndexHtml` ever looks at. */
function devServer(port = 5173) {
  return { config: { server: { port } } };
}

/** Runs the transformIndexHtml hook the way Vite does, and returns its result. */
async function transform(
  plugin: Plugin,
  html: string,
  ctx: Record<string, unknown>,
): Promise<IndexHtmlTransformResult> {
  const hook = plugin.transformIndexHtml;
  if (typeof hook !== "object" || hook === null || !("handler" in hook)) {
    throw new Error("expected an object hook with a handler");
  }
  const result = await hook.handler.call(plugin as never, html, ctx as never);
  if (result === undefined || result === null) {
    throw new Error("expected the hook to return something");
  }
  return result;
}

/** The rewritten HTML, whichever of the two shapes the hook returned. */
async function transformedHtml(
  plugin: Plugin,
  ctx: Record<string, unknown>,
  html = SHELL,
): Promise<string> {
  const result = await transform(plugin, html, ctx);
  if (typeof result === "string") return result;
  if (Array.isArray(result)) throw new Error("expected html, got tags only");
  return result.html ?? html;
}

/** One `<meta …>`/`<title>` value, by the attribute pair that identifies it. */
function metaContent(html: string, attribute: string, name: string): string {
  const tag = new RegExp(
    `<meta\\b[^>]*\\b${attribute}=["']${name}["'][^>]*>`,
    "i",
  ).exec(html);
  if (tag === null) throw new Error(`no <meta ${attribute}="${name}"> in html`);
  const content = /\bcontent=["']([^"']*)["']/i.exec(tag[0]);
  return content?.[1] ?? "";
}

function titleOf(html: string): string {
  return /<title>([^<]*)<\/title>/i.exec(html)?.[1] ?? "";
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("the build-time transform", () => {
  const BUILD_CTX = { path: "/index.html", filename: "index.html" };

  it("stamps the generic homepage card into the built shell", async () => {
    // There is no route at build: one file answers every URL that does not
    // reach the Function, so the homepage card is the only honest default.
    const plugin = pageMetaPlugin({ VITE_APP_URL: "https://league.fun/" });
    const html = await transformedHtml(plugin, BUILD_CTX);

    expect(titleOf(html)).toBe(DEFAULT_TITLE);
    expect(metaContent(html, "property", "og:title")).toBe(DEFAULT_TITLE);
    // The trailing slash on VITE_APP_URL must not survive into the URL.
    expect(metaContent(html, "property", "og:url")).toBe("https://league.fun/");
    expect(metaContent(html, "property", "og:image")).toBe(
      "https://league.fun/og/card.png",
    );
    // Exactly one of each — the shell's own <title> and description were
    // replaced, not joined by a second copy.
    expect(html.match(/<title>/g)).toHaveLength(1);
    expect(html.match(/property="og:title"/g)).toHaveLength(1);
  });

  it("publishes the API origin for the Function when it is reachable", async () => {
    const plugin = pageMetaPlugin({
      VITE_APP_URL: "https://league.fun",
      VITE_API_URL: "https://api.league.fun",
    });
    const result = await transform(plugin, SHELL, BUILD_CTX);
    if (typeof result === "string" || Array.isArray(result)) {
      throw new Error("expected { html, tags }");
    }

    const tag = result.tags?.find(
      (entry) => entry.attrs?.name === API_ORIGIN_META,
    );
    expect(tag?.attrs?.content).toBe("https://api.league.fun");
  });

  it("preconnects to the API origin, without its path, at the top of <head>", async () => {
    const plugin = pageMetaPlugin({
      VITE_APP_URL: "https://league.fun",
      VITE_API_URL: "https://api.league.fun/v2/",
    });
    const result = await transform(plugin, SHELL, BUILD_CTX);
    if (typeof result === "string" || Array.isArray(result)) {
      throw new Error("expected { html, tags }");
    }

    const tag = result.tags?.find((entry) => entry.attrs?.rel === "preconnect");
    expect(tag?.attrs).toEqual({
      rel: "preconnect",
      href: "https://api.league.fun",
      crossorigin: true,
    });
    expect(tag?.injectTo).toBe("head-prepend");
  });

  it.each([
    ["the local default", "http://127.0.0.1:8080"],
    ["a plain http host", "http://api.league.fun"],
    ["an IPv6 loopback", "http://[::1]:8080"],
    ["a LAN address", "https://192.168.1.50:8080".replace("https", "http")],
    ["garbage", "not a url"],
  ])(
    "omits it for %s, which the edge cannot or must not reach",
    async (_label, apiUrl) => {
      // From Cloudflare's edge, `127.0.0.1` is the edge itself and a LAN
      // address is somebody's network; a plain http host is a league card read
      // over an unauthenticated hop. Publishing any of them would make every
      // league card wait out the fetch before falling back — the same rule
      // farcasterManifest applies to an unusable webhookUrl: https or omitted.
      const plugin = pageMetaPlugin({
        VITE_APP_URL: "https://league.fun",
        VITE_API_URL: apiUrl,
      });
      const result = await transform(plugin, SHELL, BUILD_CTX);
      if (typeof result === "string" || Array.isArray(result)) {
        throw new Error("expected { html, tags }");
      }

      expect(result.tags ?? []).toEqual([]);
    },
  );
});

describe("the dev-server transform", () => {
  it("serves the matched route's card, not the shell's", async () => {
    const plugin = pageMetaPlugin({});
    const html = await transformedHtml(plugin, {
      path: "/index.html",
      filename: "index.html",
      originalUrl: "/leaderboard",
      server: devServer(),
    });

    expect(titleOf(html)).toBe("Leaderboard — League.fun");
    expect(metaContent(html, "property", "og:url")).toBe(
      "http://127.0.0.1:5173/leaderboard",
    );
  });

  it("fetches the league from VITE_DEV_API_TARGET and names it", async () => {
    // The container case: `127.0.0.1:8080` inside the web service is the web
    // service. dev/compose.yaml sets this variable for exactly that reason.
    const fetchMock = vi.fn((_url: string, _init?: RequestInit) =>
      Promise.resolve({
        ok: true,
        headers: { get: () => "application/json" },
        json: () => Promise.resolve(makeLeague()),
      }),
    );
    vi.stubGlobal("fetch", fetchMock);

    const plugin = pageMetaPlugin({ VITE_DEV_API_TARGET: "http://api:8080/" });
    const html = await transformedHtml(plugin, {
      path: "/index.html",
      filename: "index.html",
      originalUrl: `/leagues/${LEAGUE_ID}`,
      server: devServer(),
    });

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[0]).toBe(
      `http://api:8080/leagues/${LEAGUE_ID}`,
    );
    expect(titleOf(html)).toBe("Crypto Clash — League.fun");
    // The rendered card, served by this same plugin's image middleware —
    // parity with the Pages Function is the whole point of the plugin.
    expect(metaContent(html, "property", "og:image")).toMatch(
      /^http:\/\/127\.0\.0\.1:5173\/og\/league\/[0-9a-f-]+\/card\.png$/,
    );
  });

  it("falls back to the id-only card when the API does not answer", async () => {
    // The whole point of the fallback: a dev server with no stack booted, a
    // deployed API behind bot protection, a timeout. The page still renders,
    // with the deterministic cover the id alone produces.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
    );

    const plugin = pageMetaPlugin({});
    const html = await transformedHtml(plugin, {
      path: "/index.html",
      filename: "index.html",
      originalUrl: `/leagues/${LEAGUE_ID}/draft`,
      server: devServer(),
    });

    expect(titleOf(html)).toBe("Draft your team — League.fun");
  });

  it("gives an unmatched path the homepage card", async () => {
    const plugin = pageMetaPlugin({});
    const html = await transformedHtml(plugin, {
      path: "/index.html",
      filename: "index.html",
      originalUrl: "/leagues/not-a-uuid",
      server: devServer(),
    });

    expect(titleOf(html)).toBe(DEFAULT_TITLE);
  });

  it("treats a wildcard listen address as loopback, not as somewhere to dial", async () => {
    // dev/compose.yaml starts vite with `--host 0.0.0.0` so the container is
    // reachable from the host machine. That is a LISTEN address: reflected
    // into og:image it gives `http://0.0.0.0:5173/cover/6.webp`, which
    // nothing can open.
    const plugin = pageMetaPlugin({});
    for (const host of ["0.0.0.0", "::", true]) {
      const html = await transformedHtml(plugin, {
        path: "/index.html",
        filename: "index.html",
        originalUrl: "/leaderboard",
        server: { config: { server: { host, port: 5173 } } },
      });
      expect(metaContent(html, "property", "og:url")).toBe(
        "http://127.0.0.1:5173/leaderboard",
      );
    }
  });

  it("keeps a real hostname when one is configured", async () => {
    const plugin = pageMetaPlugin({});
    const html = await transformedHtml(plugin, {
      path: "/index.html",
      filename: "index.html",
      originalUrl: "/leaderboard",
      server: { config: { server: { host: "dev.league.test", port: 5173 } } },
    });
    expect(metaContent(html, "property", "og:url")).toBe(
      "http://dev.league.test:5173/leaderboard",
    );
  });
});

describe("_routes.json", () => {
  it("is derived from the route table, never typed by hand", async () => {
    // A hand-typed list compiles, deploys, and silently stops matching the
    // day a route is added to edge/pageMeta.ts.
    const emitted: Array<{ fileName?: string; source?: unknown }> = [];
    const plugin = pageMetaPlugin({});
    const generateBundle = plugin.generateBundle;
    if (typeof generateBundle !== "function") {
      throw new Error("expected a function");
    }
    await generateBundle.call(
      {
        emitFile: (file: { fileName?: string }) => emitted.push(file),
      } as never,
      {} as never,
      {} as never,
      false,
    );

    expect(emitted.map((file) => file.fileName)).toEqual([
      "_routes.json",
      "sitemap.xml",
      "robots.txt",
    ]);
    const parsed = JSON.parse(String(emitted[0]?.source)) as {
      version: number;
      include: string[];
      exclude: string[];
    };
    expect(parsed.version).toBe(1);
    expect(parsed.include).toEqual([...EDGE_ROUTE_PATTERNS]);
    expect(parsed.exclude).toEqual([]);
    // Belt and braces on the derivation itself: the wildcard is what covers
    // /leagues/:id AND /leagues/:id/draft, and the image endpoint has to be
    // routed to the Function too or every league card names a broken picture.
    expect(parsed.include).toContain("/leagues/*");
    expect(parsed.include).toContain("/og/league/*");
  });
});

describe("sitemap.xml and robots.txt", () => {
  async function emittedFiles(env: PageMetaEnv): Promise<Map<string, string>> {
    const emitted = new Map<string, string>();
    const generateBundle = pageMetaPlugin(env).generateBundle;
    if (typeof generateBundle !== "function") {
      throw new Error("expected a function");
    }
    await generateBundle.call(
      {
        emitFile: (file: { fileName: string; source: string }) =>
          emitted.set(file.fileName, file.source),
      } as never,
      {} as never,
      {} as never,
      false,
    );
    return emitted;
  }

  it("lists every indexable page at the deployed origin, and no noindex one", async () => {
    const files = await emittedFiles({
      VITE_APP_URL: "https://test.league.fun/",
    });
    const locs = [
      ...(files.get("sitemap.xml") ?? "").matchAll(/<loc>([^<]+)<\/loc>/g),
    ].map((match) => match[1]);
    expect(locs).toEqual([
      "https://test.league.fun/",
      "https://test.league.fun/leagues",
      "https://test.league.fun/leaderboard",
      "https://test.league.fun/referral",
      "https://test.league.fun/rewards",
      "https://test.league.fun/tutorial",
    ]);
  });

  it("names the sitemap from robots.txt at the same origin", async () => {
    const files = await emittedFiles({
      VITE_APP_URL: "https://test.league.fun",
    });
    expect(files.get("robots.txt")).toContain(
      "Sitemap: https://test.league.fun/sitemap.xml",
    );
  });
});

describe("the preview middleware", () => {
  const dirs: string[] = [];

  afterEach(() => {
    for (const dir of dirs.splice(0))
      rmSync(dir, { recursive: true, force: true });
  });

  interface PreviewResult {
    body: string | null;
    headers: Record<string, string>;
    nexted: boolean;
    status: number;
  }

  /** Boots the plugin against a real dist/index.html and runs one request. */
  async function request(
    req: Record<string, unknown>,
    { withBuild = true }: { withBuild?: boolean } = {},
  ): Promise<PreviewResult> {
    // The ROOT stays the real app directory — the image middleware mounted
    // alongside the HTML rewrite (`configurePreviewServer` registers both)
    // resolves the OG fonts and the resvg wasm against it. Only the build
    // OUTPUT is redirected, to an absolute outDir — exactly what
    // `scripts/check-sentry-dormant.sh` does with `--outDir`.
    const outDir = mkdtempSync(join(tmpdir(), "lf-page-meta-"));
    dirs.push(outDir);
    if (withBuild) {
      writeFileSync(join(outDir, "index.html"), SHELL, "utf8");
    } else {
      rmSync(outDir, { recursive: true, force: true });
    }

    const plugin = pageMetaPlugin({});
    const configResolved = plugin.configResolved;
    if (typeof configResolved !== "function") {
      throw new Error("expected a function");
    }
    configResolved.call(
      plugin as never,
      {
        root: process.cwd(),
        build: { outDir },
      } as never,
    );

    const handlers: Array<
      (req: unknown, res: unknown, next: () => void) => Promise<void>
    > = [];
    const configurePreviewServer = plugin.configurePreviewServer;
    if (typeof configurePreviewServer !== "function") {
      throw new Error("expected a function");
    }
    configurePreviewServer.call(
      plugin as never,
      {
        middlewares: {
          use: (
            fn: (req: unknown, res: unknown, next: () => void) => Promise<void>,
          ) => {
            handlers.push(fn);
          },
        },
      } as never,
    );

    const result: PreviewResult = {
      body: null,
      headers: {},
      nexted: false,
      status: 0,
    };
    const res = {
      statusCode: 0,
      setHeader: (key: string, value: string) => {
        result.headers[key.toLowerCase()] = value;
      },
      end: (body?: string) => {
        result.body = body ?? "";
        result.status = res.statusCode;
      },
    };
    if (handlers.length === 0) throw new Error("no middleware registered");
    // Connect runs middlewares in registration order, each calling `next()`
    // to decline. The plugin registers TWO on preview — the image renderer
    // and the HTML rewrite — so running only the first would test whichever
    // happened to be registered first rather than the chain a request meets.
    for (const handler of handlers) {
      result.nexted = false;
      await handler(req, res, () => {
        result.nexted = true;
      });
      if (!result.nexted) break;
    }
    return result;
  }

  it("rewrites a page navigation against the BUILT shell", async () => {
    // This is the only local rehearsal of what Cloudflare will do, which is
    // why it reads dist/ rather than deriving from env a second time.
    const result = await request({
      method: "GET",
      url: "/leaderboard",
      headers: {
        accept: "text/html,application/xhtml+xml",
        host: "127.0.0.1:4173",
      },
    });

    expect(result.nexted).toBe(false);
    expect(result.status).toBe(200);
    expect(titleOf(result.body ?? "")).toBe("Leaderboard — League.fun");
    expect(metaContent(result.body ?? "", "property", "og:url")).toBe(
      "http://127.0.0.1:4173/leaderboard",
    );
    expect(result.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(result.headers["cache-control"]).toBe("no-cache");
  });

  it("answers a bare `curl` too, because that is the documented check", async () => {
    // curl sends `*/*`. A stricter Accept test would hand the runbook's own
    // command the un-rewritten shell, which looks like a working page.
    const result = await request({
      method: "GET",
      url: "/leagues?tab=upcoming",
      headers: { accept: "*/*", host: "localhost:4173" },
    });

    expect(titleOf(result.body ?? "")).toBe("Leagues — League.fun");
  });

  it("answers a HEAD with the same headers and no body", async () => {
    // `curl -I` is a HEAD. It must be intercepted — otherwise the runbook's
    // own command would fall through to the static handler and describe a
    // different response than the GET — and it must carry no body
    // (RFC 9110 §9.3.2), exactly as the edge handler answers it.
    const result = await request({
      method: "HEAD",
      url: "/leaderboard",
      headers: { accept: "*/*", host: "127.0.0.1:4173" },
    });

    expect(result.nexted).toBe(false);
    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(result.body).toBe("");
  });

  it("leaves assets alone", async () => {
    const result = await request({
      method: "GET",
      url: "/assets/x.js",
      headers: { accept: "*/*" },
    });

    expect(result.nexted).toBe(true);
    expect(result.body).toBeNull();
  });

  it("leaves a non-document request alone", async () => {
    const result = await request({
      method: "GET",
      url: "/leaderboard",
      headers: { accept: "application/json" },
    });

    expect(result.nexted).toBe(true);
  });

  it("ignores a spoofed Host and canonicalises to the documented default", async () => {
    // `Host` is client-controlled and it lands in og:url and <link canonical>
    // — the two tags whose whole job is to name the authoritative URL. Only
    // loopback is reflected; anything else gets the default a person dialling
    // preview actually used.
    const result = await request({
      method: "GET",
      url: "/leaderboard",
      headers: { accept: "text/html", host: "evil.example" },
    });

    expect(metaContent(result.body ?? "", "property", "og:url")).toBe(
      "http://127.0.0.1:4173/leaderboard",
    );
  });

  it("falls through rather than 500ing when there is no build", async () => {
    // `vite preview` before `vite build` — preview's own handler answers, or
    // 404s, exactly as it would without this plugin.
    const result = await request(
      { method: "GET", url: "/leaderboard", headers: { accept: "text/html" } },
      { withBuild: false },
    );

    expect(result.nexted).toBe(true);
  });
});

describe("the league image middleware", () => {
  /** Width and height out of the PNG's IHDR chunk, which is always first. */
  function pngSize(png: Uint8Array): { width: number; height: number } {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    return { width: view.getUint32(16), height: view.getUint32(20) };
  }

  interface ImageResult {
    body: Uint8Array | null;
    headers: Record<string, string>;
    nexted: boolean;
    status: number;
  }

  /**
   * Mounts the DEV middleware and runs one request through it. Dev rather
   * than preview because the two share one handler and dev is the one a
   * person actually hits while iterating — `curl localhost:5173/og/league/...`
   * is the documented local check.
   */
  async function imageRequest(
    url: string,
    method = "GET",
  ): Promise<ImageResult> {
    const plugin = pageMetaPlugin({});
    const configResolved = plugin.configResolved;
    if (typeof configResolved !== "function") throw new Error("expected a fn");
    configResolved.call(
      plugin as never,
      {
        root: process.cwd(),
        build: { outDir: "dist" },
      } as never,
    );

    const handlers: Array<
      (req: unknown, res: unknown, next: () => void) => Promise<void>
    > = [];
    const configureServer = plugin.configureServer;
    if (typeof configureServer !== "function") throw new Error("expected a fn");
    configureServer.call(
      plugin as never,
      {
        middlewares: {
          use: (
            fn: (req: unknown, res: unknown, next: () => void) => Promise<void>,
          ) => {
            handlers.push(fn);
          },
        },
      } as never,
    );

    const chunks: Uint8Array[] = [];
    const result: ImageResult = {
      body: null,
      headers: {},
      nexted: false,
      status: 0,
    };
    const res = {
      statusCode: 0,
      setHeader: (key: string, value: string) => {
        result.headers[key.toLowerCase()] = value;
      },
      end: (body?: string | Uint8Array) => {
        if (body instanceof Uint8Array) chunks.push(body);
        result.body = chunks[0] ?? new Uint8Array();
        result.status = res.statusCode;
      },
    };
    const handler = handlers[0];
    if (handler === undefined) throw new Error("no middleware registered");
    await handler({ method, url, headers: {} }, res, () => {
      result.nexted = true;
    });
    return result;
  }

  it("renders a real 1200x630 PNG for the card variant", async () => {
    // The card's own `og:image` points here. If dev could not serve it, the
    // documented local check would name a URL that 404s and the first proof
    // the picture renders at all would be a deploy.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        headers: { get: () => "application/json" },
        json: () => Promise.resolve(makeLeague()),
      })),
    );

    const result = await imageRequest(`/og/league/${LEAGUE_ID}/card.png`);

    expect(result.nexted).toBe(false);
    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("image/png");
    // A local check exists to see the CURRENT render; five minutes of browser
    // cache is exactly the confusion it is meant to remove.
    expect(result.headers["cache-control"]).toBe("no-cache");
    expect([...(result.body ?? []).slice(0, 4)]).toEqual([
      0x89, 0x50, 0x4e, 0x47,
    ]);
    expect(pngSize(result.body ?? new Uint8Array())).toEqual({
      width: 1200,
      height: 630,
    });
  }, 20_000);

  it("renders Farcaster's strict 3:2 for the embed variant", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => ({
        ok: true,
        headers: { get: () => "application/json" },
        json: () => Promise.resolve(makeLeague()),
      })),
    );

    const result = await imageRequest(`/og/league/${LEAGUE_ID}/embed.png`);

    expect(pngSize(result.body ?? new Uint8Array())).toEqual({
      width: 1200,
      height: 800,
    });
  }, 20_000);

  it("renders the fallback frame when no league can be read", async () => {
    // No stack running is the normal case for `pnpm dev` with nothing else up.
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connection refused");
      }),
    );

    const result = await imageRequest(`/og/league/${LEAGUE_ID}/card.png`);

    expect(result.status).toBe(200);
    expect(result.headers["content-type"]).toBe("image/png");
  }, 20_000);

  it("leaves a non-UUID id to the static handler, which 404s it", async () => {
    const result = await imageRequest("/og/league/not-a-uuid/card.png");

    expect(result.nexted).toBe(true);
    expect(result.body).toBeNull();
  });

  it("leaves every other path alone", async () => {
    expect((await imageRequest("/leaderboard")).nexted).toBe(true);
    expect((await imageRequest("/og/card.png")).nexted).toBe(true);
  });
});
