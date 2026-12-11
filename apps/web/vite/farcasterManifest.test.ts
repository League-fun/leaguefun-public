import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Plugin } from "vite";
import { describe, expect, it } from "vitest";
import { BUTTON_TITLE } from "../edge/farcasterEmbed";
import {
  ALLOW_UNSIGNED_VAR,
  accountAssociation,
  buildManifest,
  type FarcasterEnv,
  farcasterManifest,
  isMainnetBuild,
  isSigned,
  manifestJson,
  UNSIGNED_MARKER,
  UNSIGNED_PLACEHOLDER,
  usesHostWallet,
  WEBHOOK_PATH,
  webhookUrl,
} from "./farcasterManifest";

/**
 * The manifest and the embed are read by a THIRD PARTY before a line of our
 * code runs, so nothing in the app can notice when they are wrong: a bad
 * manifest simply means the domain is not a mini app, and a bad embed means a
 * cast renders as a bare link. These tests are the only thing standing
 * between a typo and that silence.
 */

const SIGNED: FarcasterEnv = {
  VITE_APP_URL: "https://league.fun",
  VITE_FC_ACCOUNT_ASSOCIATION_HEADER: "eyJmaWQiOjF9",
  VITE_FC_ACCOUNT_ASSOCIATION_PAYLOAD: "eyJkb21haW4iOiJsZWFndWUuZnVuIn0",
  VITE_FC_ACCOUNT_ASSOCIATION_SIGNATURE: "0xsig",
};

describe("the manifest", () => {
  it("is valid JSON, with the keys a client looks for", () => {
    const parsed: unknown = JSON.parse(manifestJson(SIGNED));
    expect(parsed).toMatchObject({
      accountAssociation: expect.any(Object),
      miniapp: expect.any(Object),
    });
  });

  it("carries every field the client needs to draw and launch the app", () => {
    const miniapp = buildManifest(SIGNED).miniapp as Record<string, unknown>;

    expect(miniapp).toMatchObject({
      version: "1",
      name: "League.fun",
      homeUrl: "https://league.fun/",
      iconUrl: "https://league.fun/farcaster/icon.png",
      imageUrl: "https://league.fun/farcaster/hero.png",
      splashImageUrl: "https://league.fun/farcaster/splash.png",
      buttonTitle: BUTTON_TITLE,
    });
    // A missing splash colour shows as white behind a dark splash image.
    expect(miniapp.splashBackgroundColor).toBe("#0a0015");
  });

  it("publishes `frame` alongside `miniapp` for clients predating the rename", () => {
    const manifest = buildManifest(SIGNED);
    // The SAME object, so the two can never describe different apps.
    expect(manifest.frame).toEqual(manifest.miniapp);
  });

  it("declares requiredChains on a MAINNET build only", () => {
    // Base Sepolia is a legal manifest value that no client wallet can sign
    // on. Declaring it would make clients refuse to offer the app at all,
    // instead of degrading to the read-only mode the app implements.
    const mainnet = buildManifest({
      ...SIGNED,
      VITE_CHAIN: "base",
      VITE_MINIAPP_SIGNER: "host",
    }).miniapp as Record<string, unknown>;
    expect(mainnet.requiredChains).toEqual(["eip155:8453"]);

    for (const chain of ["base-sepolia", "local", undefined]) {
      const other = buildManifest({
        ...SIGNED,
        VITE_CHAIN: chain,
        VITE_MINIAPP_SIGNER: "host",
      }).miniapp as Record<string, unknown>;
      expect(other.requiredChains).toBeUndefined();
    }
  });

  it("agrees with src/env.ts about what 'mainnet' means", () => {
    // A disagreement here means a build that transacts on mainnet while its
    // manifest says otherwise, or the reverse.
    expect(isMainnetBuild({ VITE_CHAIN: "base" })).toBe(true);
    expect(isMainnetBuild({ VITE_CHAIN: " BASE " })).toBe(true);
    expect(isMainnetBuild({ VITE_CHAIN: "base-sepolia" })).toBe(false);
    expect(isMainnetBuild({ VITE_CHAIN: "local" })).toBe(false);
    expect(isMainnetBuild({})).toBe(false);
  });

  it("declares the capabilities the host signer calls", () => {
    const miniapp = buildManifest({ ...SIGNED, VITE_MINIAPP_SIGNER: "host" })
      .miniapp as Record<string, unknown>;
    // Both are load-bearing: signIn is the silent login, and the Ethereum
    // provider is the host wallet the connector attaches to.
    expect(miniapp.requiredCapabilities).toEqual([
      "actions.signIn",
      "wallet.getEthereumProvider",
    ]);
  });

  it("stops REQUIRING a client wallet when the embedded signer is on", () => {
    // requiredCapabilities and requiredChains are gates a client applies
    // before our code runs. Under the embedded signer Privy signs on Base
    // whatever the client's own wallet can reach, so declaring either would
    // exclude clients that would work perfectly.
    const miniapp = buildManifest({
      ...SIGNED,
      VITE_CHAIN: "base",
      VITE_MINIAPP_SIGNER: "embedded",
    }).miniapp as Record<string, unknown>;

    expect(miniapp.requiredCapabilities).toEqual(["actions.signIn"]);
    expect(miniapp.requiredChains).toBeUndefined();
  });

  it("agrees with src/env.ts about what the default signer is", () => {
    // A disagreement means a manifest promising a wallet the app never uses,
    // or the reverse. `src/env.ts` throws on an unknown value; here anything
    // that is not exactly "host" is the embedded signer, which is the default.
    expect(usesHostWallet({})).toBe(false);
    expect(usesHostWallet({ VITE_MINIAPP_SIGNER: "host" })).toBe(true);
    expect(usesHostWallet({ VITE_MINIAPP_SIGNER: " EMBEDDED " })).toBe(false);
  });

  it("defaults to the production origin and strips a trailing slash", () => {
    // A doubled slash in homeUrl is enough for a client to fail the URL
    // match against the manifest's own domain.
    const miniapp = buildManifest({}).miniapp as Record<string, unknown>;
    expect(miniapp.homeUrl).toBe("https://league.fun/");

    const custom = buildManifest({ VITE_APP_URL: "https://staging.example///" })
      .miniapp as Record<string, unknown>;
    expect(custom.homeUrl).toBe("https://staging.example/");
    expect(custom.imageUrl).toBe("https://staging.example/farcaster/hero.png");
  });
});

describe("the account association", () => {
  it("passes a signed association through untouched", () => {
    expect(accountAssociation(SIGNED)).toEqual({
      header: "eyJmaWQiOjF9",
      payload: "eyJkb21haW4iOiJsZWFndWUuZnVuIn0",
      signature: "0xsig",
    });
    expect(isSigned(SIGNED)).toBe(true);
  });

  it("emits a NAMED placeholder rather than an empty string", () => {
    // An empty signature reads like a serialisation bug to whoever opens the
    // file; this says what to do about it.
    expect(accountAssociation({})).toEqual({
      header: UNSIGNED_PLACEHOLDER,
      payload: UNSIGNED_PLACEHOLDER,
      signature: UNSIGNED_PLACEHOLDER,
    });
    expect(isSigned({})).toBe(false);
  });

  it("puts ONE greppable marker in the file and in the build log", () => {
    // `grep -r UNSIGNED_FARCASTER_MANIFEST dist/` has to be a complete answer
    // for an artifact someone hands you with no idea how it was built.
    expect(UNSIGNED_PLACEHOLDER).toContain(UNSIGNED_MARKER);
    expect(manifestJson({})).toContain(UNSIGNED_MARKER);
    expect(manifestJson(SIGNED)).not.toContain(UNSIGNED_MARKER);
  });

  it("treats a PARTIALLY signed association as unsigned", () => {
    // Two of three is not a proof of anything, and it must still warn.
    expect(
      isSigned({
        VITE_FC_ACCOUNT_ASSOCIATION_HEADER: "h",
        VITE_FC_ACCOUNT_ASSOCIATION_PAYLOAD: "p",
      }),
    ).toBe(false);
  });
});

describe("the plugin", () => {
  const plugin = farcasterManifest(SIGNED);

  it("injects nothing into the HTML", () => {
    // The og:*/twitter:* tags belong to vite/pageMeta.ts + edge/pageMeta.ts,
    // which own one route→meta table, and so does the fc:miniapp/fc:frame
    // embed, because it is PER PAGE: built here it would always launch at
    // `<appUrl>/`, so a shared league link would open the mini app on the
    // homepage. This plugin emits one file and touches no `<head>`, so
    // nothing here can race the OG table's strip-then-insert rewrite.
    expect(plugin.transformIndexHtml).toBeUndefined();
  });

  it("serves the manifest in dev at the exact well-known path", () => {
    const routes: string[] = [];
    const configureServer = plugin.configureServer;
    if (typeof configureServer !== "function") {
      throw new Error("expected a function");
    }
    configureServer.call(
      plugin as never,
      {
        middlewares: {
          use: (path: string) => {
            routes.push(path);
          },
        },
      } as never,
    );

    // Farcaster fetches this literal path; anything else is not a mini app.
    expect(routes).toEqual(["/.well-known/farcaster.json"]);
  });

  it("responds with JSON and a no-cache header", () => {
    const handlers: Array<(req: unknown, res: unknown) => void> = [];
    const configureServer = plugin.configureServer;
    if (typeof configureServer !== "function") {
      throw new Error("expected a function");
    }
    configureServer.call(
      plugin as never,
      {
        middlewares: {
          use: (_path: string, fn: (req: unknown, res: unknown) => void) => {
            handlers.push(fn);
          },
        },
      } as never,
    );

    const handler = handlers[0];
    if (!handler) throw new Error("expected a middleware");

    const headers: Record<string, string> = {};
    let body = "";
    handler(
      {},
      {
        setHeader: (key: string, value: string) => {
          headers[key] = value;
        },
        end: (chunk: string) => {
          body = chunk;
        },
      },
    );

    expect(headers["Content-Type"]).toBe("application/json");
    // A cached manifest strands a re-signed association behind a CDN.
    expect(headers["Cache-Control"]).toBe("no-cache");
    expect(JSON.parse(body)).toMatchObject({ miniapp: { name: "League.fun" } });
  });

  it("also serves it in PREVIEW, which is the only local production check", () => {
    const routes: string[] = [];
    const configurePreviewServer = plugin.configurePreviewServer;
    if (typeof configurePreviewServer !== "function") {
      throw new Error("expected a function");
    }
    configurePreviewServer.call(
      plugin as never,
      {
        middlewares: {
          use: (path: string) => {
            routes.push(path);
          },
        },
      } as never,
    );

    expect(routes).toEqual(["/.well-known/farcaster.json"]);
  });

  it("serves the BUILT bytes in preview, not a fresh derivation", () => {
    /**
     * The whole reason to run `vite preview`. Deriving the manifest again
     * would read whatever env is set right NOW, so a build made with one
     * VITE_API_URL could be "verified" against a manifest carrying another —
     * the check passes and the artifact is still wrong.
     */
    const outDir = mkdtempSync(join(tmpdir(), "lf-manifest-"));
    mkdirSync(join(outDir, ".well-known"), { recursive: true });
    writeFileSync(
      join(outDir, ".well-known", "farcaster.json"),
      '{"builtBy":"a previous build"}',
    );

    const built = farcasterManifest({ VITE_APP_URL: "https://league.fun" });
    const configResolved = built.configResolved;
    if (typeof configResolved !== "function") {
      throw new Error("expected a function");
    }
    configResolved.call(
      built as never,
      { root: "/", build: { outDir } } as never,
    );

    expect(previewBody(built)).toBe('{"builtBy":"a previous build"}');
    rmSync(outDir, { recursive: true, force: true });
  });

  it("falls back to a derivation when nothing has been built yet", () => {
    // `preview` before any `build` should answer something interpretable, not
    // a 404 that reads like the plugin is broken.
    const fresh = farcasterManifest(SIGNED);
    const configResolved = fresh.configResolved;
    if (typeof configResolved !== "function") {
      throw new Error("expected a function");
    }
    configResolved.call(
      fresh as never,
      {
        root: "/",
        build: { outDir: join(tmpdir(), "lf-does-not-exist") },
      } as never,
    );

    expect(JSON.parse(previewBody(fresh))).toMatchObject({
      miniapp: { name: "League.fun" },
    });
  });

  it("emits the manifest into the build, at the path clients fetch", () => {
    const emitted: Array<{ fileName?: string; source?: unknown }> = [];
    const warnings: string[] = [];
    const context = {
      emitFile: (file: { fileName?: string; source?: unknown }) =>
        emitted.push(file),
      warn: (message: string) => warnings.push(message),
    };

    const generateBundle = plugin.generateBundle;
    if (typeof generateBundle !== "function") {
      throw new Error("expected a function");
    }
    generateBundle.call(context as never, {} as never, {} as never, false);

    expect(emitted).toHaveLength(1);
    expect(emitted[0]?.fileName).toBe(".well-known/farcaster.json");
    expect(() => JSON.parse(String(emitted[0]?.source))).not.toThrow();
    // Signed env: nothing to complain about.
    expect(warnings).toHaveLength(0);
  });

  it("WARNS but still builds when a NON-mainnet association is a placeholder", () => {
    // Failing the build would make the app unbuildable by anyone without the
    // production domain's signing key — which is every contributor, and every
    // preview deploy.
    const { warnings, emitted } = runGenerateBundle({
      VITE_APP_URL: "https://league.fun",
    });

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/accountAssociation/);
    // The manifest is still emitted — a dev build is a working mini app in
    // every respect except domain verification.
    expect(emitted).toHaveLength(1);
  });

  it("REFUSES to build a mainnet bundle with an unsigned association", () => {
    // The regression this whole diagnostic exists for: such a build looks
    // completely normal — it runs, the manifest parses — and fails only in
    // Farcaster's domain verification, days later, for real users.
    expect(() =>
      runGenerateBundle({
        VITE_APP_URL: "https://league.fun",
        VITE_CHAIN: "base",
      }),
    ).toThrow(new RegExp(UNSIGNED_MARKER));
  });

  it("downgrades that to a loud warning only when explicitly allowed", () => {
    // The escape hatch exists for a staging host pointed at mainnet. It must
    // still be impossible to mistake the result for a shippable build.
    const { warnings, emitted } = runGenerateBundle({
      VITE_APP_URL: "https://staging.league.fun",
      VITE_CHAIN: "base",
      [ALLOW_UNSIGNED_VAR]: "1",
    });

    expect(emitted).toHaveLength(1);
    expect(warnings.join("\n")).toMatch(/DO NOT PROMOTE THIS BUILD/);
  });
});

/** Runs the preview middleware and returns the body it wrote. */
function previewBody(plugin: Plugin): string {
  const handlers: Array<(req: unknown, res: unknown) => void> = [];
  const configurePreviewServer = plugin.configurePreviewServer;
  if (typeof configurePreviewServer !== "function") {
    throw new Error("expected a function");
  }
  configurePreviewServer.call(
    plugin as never,
    {
      middlewares: {
        use: (_path: string, fn: (req: unknown, res: unknown) => void) => {
          handlers.push(fn);
        },
      },
    } as never,
  );

  const handler = handlers[0];
  if (!handler) throw new Error("expected a middleware");

  let body = "";
  handler(
    {},
    {
      setHeader: () => {},
      end: (chunk: string) => {
        body = chunk;
      },
    },
  );
  return body;
}

/** Drives the plugin's `generateBundle` hook and collects what it reported. */
function runGenerateBundle(env: FarcasterEnv): {
  warnings: string[];
  emitted: Array<{ fileName?: string; source?: unknown }>;
} {
  const warnings: string[] = [];
  const emitted: Array<{ fileName?: string; source?: unknown }> = [];
  const plugin = farcasterManifest(env);
  const generateBundle = plugin.generateBundle;
  if (typeof generateBundle !== "function") {
    throw new Error("expected a function");
  }
  generateBundle.call(
    {
      emitFile: (file: { fileName?: string; source?: unknown }) =>
        emitted.push(file),
      warn: (message: string) => warnings.push(message),
      // Rollup's `this.error` throws; the plugin relies on that to abort.
      error: (message: string) => {
        throw new Error(message);
      },
    } as never,
    {} as never,
    {} as never,
    false,
  );
  return { warnings, emitted };
}

/**
 * The webhook URL is the difference between "players can add League.fun" and
 * "players can add League.fun AND we can ever reach them again". It is also
 * the one manifest field derived from a variable (`VITE_API_URL`) whose local
 * default is unreachable from the public internet, so the emit/omit rule is
 * worth more than a comment.
 */
describe("the notification webhook", () => {
  it("derives from the API origin, at the path the backend must serve", () => {
    expect(webhookUrl({ VITE_API_URL: "https://api.league.fun" })).toBe(
      `https://api.league.fun${WEBHOOK_PATH}`,
    );
    expect(webhookUrl({ VITE_API_URL: "https://api.league.fun/" })).toBe(
      `https://api.league.fun${WEBHOOK_PATH}`,
    );
  });

  it("is OMITTED for anything Farcaster's servers cannot reach", () => {
    // The local default. Publishing it would mean tokens that silently never
    // arrive — worse than a manifest that honestly offers no notifications.
    expect(webhookUrl({ VITE_API_URL: "http://127.0.0.1:8080" })).toBeNull();
    expect(webhookUrl({})).toBeNull();

    const miniapp = buildManifest({ VITE_API_URL: "http://127.0.0.1:8080" })
      .miniapp as Record<string, unknown>;
    expect(miniapp).not.toHaveProperty("webhookUrl");
  });

  it("takes an explicit override for a webhook off the API origin", () => {
    expect(
      webhookUrl({
        VITE_API_URL: "https://api.league.fun",
        VITE_FC_WEBHOOK_URL: "https://hooks.league.fun/fc",
      }),
    ).toBe("https://hooks.league.fun/fc");
  });

  it("FAILS the build when the override is not an absolute https URL", () => {
    // Silently ignoring it would leave a deploy that believes it configured
    // notifications and has none.
    expect(() =>
      runGenerateBundle({
        ...SIGNED,
        VITE_FC_WEBHOOK_URL: "/farcaster/webhook",
      }),
    ).toThrow(/absolute https/i);
  });

  it("warns on a mainnet build that can be added but never notify", () => {
    const { warnings } = runGenerateBundle({
      ...SIGNED,
      VITE_CHAIN: "base",
      VITE_API_URL: "http://127.0.0.1:8080",
    });
    expect(warnings.join("\n")).toMatch(/never send a notification/);
  });

  it("is published in the manifest when it is usable", () => {
    const miniapp = buildManifest({
      ...SIGNED,
      VITE_API_URL: "https://api.league.fun",
    }).miniapp as Record<string, unknown>;
    expect(miniapp.webhookUrl).toBe(`https://api.league.fun${WEBHOOK_PATH}`);
  });
});
