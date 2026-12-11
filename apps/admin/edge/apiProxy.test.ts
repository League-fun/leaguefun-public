import { describe, expect, it, vi } from "vitest";
import { type ProxyEnv, proxyApiRequest } from "./apiProxy";

const ORIGIN: ProxyEnv = { ADMIN_API_ORIGIN: "https://test-api.league.fun" };

/** Records what reached the origin and replies with `reply`. */
function spyFetch(reply: Response) {
  return vi.fn<typeof fetch>(async () => reply);
}

function callArgs(fetchSpy: ReturnType<typeof spyFetch>) {
  const [url, init] = fetchSpy.mock.calls[0] as [string, RequestInit];
  return { url, init };
}

describe("admin /api proxy", () => {
  describe("never answers under /api with the SPA shell", () => {
    // The rule this file exists for. Without the Function, /api/admin/session
    // hits the Pages static-asset fallback and returns index.html as text/html,
    // which src/lib/api.ts turns into "invalid JSON in response body" and the
    // panel cannot render. EVERY response the proxy produces itself must
    // therefore be JSON — including its failures, which is where an HTML error
    // page would otherwise sneak back in.
    it.each([
      ["unset", { ADMIN_API_ORIGIN: undefined }],
      ["blank", { ADMIN_API_ORIGIN: "   " }],
      ["not a URL", { ADMIN_API_ORIGIN: "test-api.league.fun" }],
      ["wrong scheme", { ADMIN_API_ORIGIN: "ftp://test-api.league.fun" }],
    ])(
      "answers JSON, not HTML, when ADMIN_API_ORIGIN is %s",
      async (_label, env) => {
        const response = await proxyApiRequest(
          new Request("https://admin.league.fun/api/admin/session"),
          env as ProxyEnv,
          spyFetch(new Response(null)),
        );

        expect(response.status).toBe(500);
        expect(response.headers.get("content-type")).toMatch(
          /^application\/json/,
        );
        expect(response.headers.get("content-type")).not.toMatch(/text\/html/);
        // Parses as JSON — the exact check src/lib/api.ts performs.
        await expect(response.json()).resolves.toMatchObject({
          error: expect.stringContaining("ADMIN_API_ORIGIN"),
        });
      },
    );

    it("answers JSON when the origin is unreachable", async () => {
      const failing = vi.fn<typeof fetch>(async () => {
        throw new Error("connection refused");
      });

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/session"),
        ORIGIN,
        failing,
      );

      expect(response.status).toBe(502);
      expect(response.headers.get("content-type")).toMatch(
        /^application\/json/,
      );
      await expect(response.json()).resolves.toMatchObject({
        error: expect.stringContaining("connection refused"),
      });
    });

    it("passes the API's own content-type through unchanged", async () => {
      const fetchSpy = spyFetch(
        new Response(JSON.stringify({ error: "unauthorized" }), {
          status: 401,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      );

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/session"),
        ORIGIN,
        fetchSpy,
      );

      // A 401 is the SPA's "show the login form" signal, so it must arrive as
      // an unaltered JSON 401 rather than as any kind of proxy-authored page.
      expect(response.status).toBe(401);
      expect(response.headers.get("content-type")).toMatch(
        /^application\/json/,
      );
      await expect(response.json()).resolves.toEqual({ error: "unauthorized" });
    });
  });

  describe("prefix rewriting", () => {
    it("strips /api and preserves path and query", async () => {
      const fetchSpy = spyFetch(new Response("[]"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/referrals?last=7d"),
        ORIGIN,
        fetchSpy,
      );

      expect(callArgs(fetchSpy).url).toBe(
        "https://test-api.league.fun/admin/referrals?last=7d",
      );
    });

    it("maps bare /api to the origin root", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api"),
        ORIGIN,
        fetchSpy,
      );

      expect(callArgs(fetchSpy).url).toBe("https://test-api.league.fun/");
    });

    it("ignores any path on the configured origin", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/audit"),
        { ADMIN_API_ORIGIN: "https://test-api.league.fun/ignored/" },
        fetchSpy,
      );

      expect(callArgs(fetchSpy).url).toBe(
        "https://test-api.league.fun/admin/audit",
      );
    });

    it("refuses a path outside /api rather than forwarding it", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/apifoo/bar"),
        ORIGIN,
        fetchSpy,
      );

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toMatch(
        /^application\/json/,
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  describe("request forwarding", () => {
    it("forwards method and body", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/auth/login", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            email: "ops@league.fun",
            password: "hunter2",
          }),
        }),
        ORIGIN,
        fetchSpy,
      );

      const { init } = callArgs(fetchSpy);
      expect(init.method).toBe("POST");
      expect(new TextDecoder().decode(init.body as ArrayBuffer)).toBe(
        JSON.stringify({ email: "ops@league.fun", password: "hunter2" }),
      );
    });

    it("forwards the session cookie upstream", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/referrals", {
          headers: { cookie: "lf_admin_session=opaque-token" },
        }),
        ORIGIN,
        fetchSpy,
      );

      const headers = new Headers(callArgs(fetchSpy).init.headers);
      expect(headers.get("cookie")).toBe("lf_admin_session=opaque-token");
    });

    it("drops hop-by-hop headers that describe the browser's connection", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/audit", {
          headers: {
            host: "admin.league.fun",
            connection: "keep-alive",
            "accept-language": "en-GB",
          },
        }),
        ORIGIN,
        fetchSpy,
      );

      const headers = new Headers(callArgs(fetchSpy).init.headers);
      expect(headers.get("host")).toBeNull();
      expect(headers.get("connection")).toBeNull();
      // Everything else still rides along.
      expect(headers.get("accept-language")).toBe("en-GB");
    });

    it("does not resolve redirects on the caller's behalf", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/audit"),
        ORIGIN,
        fetchSpy,
      );

      expect(callArgs(fetchSpy).init.redirect).toBe("manual");
    });

    it("sends no body on GET", async () => {
      const fetchSpy = spyFetch(new Response("{}"));

      await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/audit"),
        ORIGIN,
        fetchSpy,
      );

      expect(callArgs(fetchSpy).init.body).toBeUndefined();
    });
  });

  describe("response pass-through", () => {
    it("returns Set-Cookie intact, attributes and all", async () => {
      // The session cookie IS the auth mechanism (docs/ADMIN_AUTH.md): if the
      // proxy drops or rewrites it, login appears to succeed and every
      // subsequent request is anonymous.
      const cookie =
        "lf_admin_session=opaque-token; Path=/; HttpOnly; Secure; SameSite=Strict; Max-Age=900";
      const fetchSpy = spyFetch(
        new Response(JSON.stringify({ totp_enrolled: false }), {
          status: 200,
          headers: { "set-cookie": cookie, "content-type": "application/json" },
        }),
      );

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/auth/login", {
          method: "POST",
          body: "{}",
        }),
        ORIGIN,
        fetchSpy,
      );

      expect(response.headers.get("set-cookie")).toBe(cookie);
    });

    it("preserves the status of a rate-limited reply", async () => {
      const fetchSpy = spyFetch(
        new Response(JSON.stringify({ error: "too many requests" }), {
          status: 429,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/auth/login", {
          method: "POST",
          body: "{}",
        }),
        ORIGIN,
        fetchSpy,
      );

      expect(response.status).toBe(429);
    });

    it("relays a 408 long-poll timeout as itself", async () => {
      // The API's confirm handlers hold a request for ~30s and then answer 408.
      // The proxy must not translate that into a failure of its own.
      const fetchSpy = spyFetch(
        new Response(JSON.stringify({ error: "timed out" }), {
          status: 408,
          headers: { "content-type": "application/json" },
        }),
      );

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/api/leagues/abc/confirm"),
        ORIGIN,
        fetchSpy,
      );

      expect(response.status).toBe(408);
      await expect(response.json()).resolves.toEqual({ error: "timed out" });
    });

    it("carries a 204 through without inventing a body", async () => {
      const fetchSpy = spyFetch(new Response(null, { status: 204 }));

      const response = await proxyApiRequest(
        new Request("https://admin.league.fun/api/admin/auth/logout", {
          method: "POST",
        }),
        ORIGIN,
        fetchSpy,
      );

      expect(response.status).toBe(204);
      expect(response.body).toBeNull();
    });
  });
});

describe("portability", () => {
  // The proxy is deployed as a Cloudflare Pages Function, but the vendor
  // surface is meant to be the 19-line adapter in functions/api/[[path]].ts and
  // nothing else. This module must stay on standard Web APIs so moving hosts
  // means writing a new adapter, not rewriting or re-testing the logic.
  //
  // Asserted against the source rather than left to review, because the drift
  // is silent: a `import type { PagesFunction }` or a `caches.default` compiles
  // and passes every test above while quietly welding this to one platform.
  it("imports nothing and names no vendor API", async () => {
    const { readFile } = await import("node:fs/promises");
    // A path, not import.meta.url: vitest serves modules over http, so its
    // import.meta.url is not a file: URL and readFile rejects it. The cwd is
    // the vitest root, apps/admin.
    const source = await readFile("edge/apiProxy.ts", "utf8");

    expect(source).not.toMatch(/^\s*import\s/m);
    expect(source).not.toMatch(/\brequire\s*\(/);
    for (const vendorism of [
      "@cloudflare",
      "PagesFunction",
      "EventContext",
      "caches.default",
      "cf:",
      "process.env",
      "Deno.",
    ]) {
      expect(source).not.toContain(vendorism);
    }
  });

  // The suite itself is the evidence: these 20 tests exercise the module under
  // Node/undici, not workerd. A runtime with WHATWG fetch is the whole contract.
  it("runs on this Node runtime with only fetch injected", async () => {
    const response = await proxyApiRequest(
      new Request("https://admin.league.fun/api/admin/session"),
      ORIGIN,
      async (url) =>
        new Response(JSON.stringify({ reached: String(url) }), {
          headers: { "content-type": "application/json" },
        }),
    );

    await expect(response.json()).resolves.toEqual({
      reached: "https://test-api.league.fun/admin/session",
    });
  });
});
