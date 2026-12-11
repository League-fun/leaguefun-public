import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { Plugin } from "vite";
import { DEFAULT_DESCRIPTION, SITE_NAME, TAGLINE } from "../edge/brand";
import { BUTTON_TITLE, SPLASH_BACKGROUND } from "../edge/farcasterEmbed";

/**
 * `/.well-known/farcaster.json` — the manifest, and the one thing a Farcaster
 * client reads before our JavaScript runs that is a property of the DEPLOY
 * rather than of a page. It is what makes the domain a mini app at all:
 * without it a client will not offer "open in app", and `addMiniApp()`
 * refuses.
 *
 * **This plugin injects nothing into the HTML.** The `og:*`/`twitter:*` tags
 * belong to `vite/pageMeta.ts` + `edge/pageMeta.ts`, and so does the
 * `fc:miniapp` / `fc:frame` embed, for a reason the manifest does not
 * share: it is PER PAGE. Built here, at build time, one payload would be
 * stamped on every URL with `action.url = <appUrl>/`, so tapping a shared
 * LEAGUE link in a Farcaster client would open the mini app on the homepage.
 * It comes out of the route→meta table like every other per-route tag, from
 * `edge/farcasterEmbed.ts` — which, with `edge/brand.ts`, is also where every
 * constant this file names the app with is defined, so the manifest and the
 * embed cannot describe two different apps.
 *
 * The manifest is derived from env so a testnet and a mainnet build differ by
 * one variable and cannot drift apart. Everything here is a pure function of
 * an env record except the plugin itself, which is why the interesting parts
 * are unit-tested rather than eyeballed in a built file.
 */

/** The env this reads. Vite's `loadEnv` returns exactly this shape. */
export type FarcasterEnv = Record<string, string | undefined>;

/**
 * ONE token that means "this build's manifest is not domain-verified".
 *
 * It appears in the emitted JSON, in the build log, and in this file, so a
 * single `grep -r UNSIGNED_FARCASTER_MANIFEST dist/` answers the question for
 * any artifact anyone hands you — including one they built themselves and
 * cannot remember the env for. That is the whole point of a marker over a
 * polite English sentence: it survives being pasted into a chat, and it is
 * greppable in CI.
 */
export const UNSIGNED_MARKER = "UNSIGNED_FARCASTER_MANIFEST";

/**
 * The placeholder written when the account association is unsigned.
 *
 * It has to be a VISIBLE sentinel rather than an empty string: an empty
 * `signature` looks like a serialisation bug when someone opens the file,
 * whereas this says what to do about it. On a non-mainnet build the build
 * warns and continues — requiring a real signature to produce a dev build
 * would make the app unbuildable by anyone without access to the production
 * domain's key, which is every contributor. On a MAINNET build it is a hard
 * error; see `manifestDiagnostics`.
 */
export const UNSIGNED_PLACEHOLDER = `${UNSIGNED_MARKER}__SIGN_AT_FARCASTER_XYZ_DEVELOPERS`;

/**
 * The escape hatch for the mainnet hard-fail.
 *
 * It exists for exactly one legitimate case: a preview or staging deploy that
 * points at Base MAINNET but is served from a domain the association was not
 * signed for. That build is genuinely un-signable and genuinely useful. Every
 * other use of this flag is someone about to ship a production bundle whose
 * mini app cannot be added — which is why it has to be typed out by hand, and
 * why it downgrades the failure to a warning rather than silencing it.
 */
export const ALLOW_UNSIGNED_VAR = "VITE_FC_ALLOW_UNSIGNED_MANIFEST";

/** The path the backend must serve the Farcaster webhook on. */
export const WEBHOOK_PATH = "/farcaster/webhook";

function appUrl(env: FarcasterEnv): string {
  return (env.VITE_APP_URL || "https://league.fun").replace(/\/+$/, "");
}

/**
 * Whether this build targets Base mainnet.
 *
 * MUST agree with `resolveChain()` in `src/env.ts`, or a build could transact
 * on mainnet at runtime while the manifest omits `requiredChains` (or the
 * reverse). `src/env.ts` throws on an unknown value; here an unknown value is
 * simply "not mainnet", because refusing to build a manifest is not this
 * plugin's job — `env.ts` already fails the app at boot.
 */
export function isMainnetBuild(env: FarcasterEnv): boolean {
  return (env.VITE_CHAIN ?? "").trim().toLowerCase() === "base";
}

/**
 * Whether this build signs with the CLIENT's wallet.
 *
 * MUST agree with `resolveMiniAppSigner()` in `src/env.ts` — the manifest is a
 * set of gates a client applies BEFORE our code runs, so declaring a
 * requirement the app does not actually have only shrinks the set of clients
 * willing to render League.fun at all. Same default (`embedded`), same
 * spelling.
 */
export function usesHostWallet(env: FarcasterEnv): boolean {
  const signer = (env.VITE_MINIAPP_SIGNER ?? "").trim().toLowerCase();
  return signer === "host";
}

export function accountAssociation(env: FarcasterEnv): {
  header: string;
  payload: string;
  signature: string;
} {
  return {
    header: env.VITE_FC_ACCOUNT_ASSOCIATION_HEADER || UNSIGNED_PLACEHOLDER,
    payload: env.VITE_FC_ACCOUNT_ASSOCIATION_PAYLOAD || UNSIGNED_PLACEHOLDER,
    signature:
      env.VITE_FC_ACCOUNT_ASSOCIATION_SIGNATURE || UNSIGNED_PLACEHOLDER,
  };
}

export function isSigned(env: FarcasterEnv): boolean {
  const association = accountAssociation(env);
  return Object.values(association).every(
    (part) => part !== UNSIGNED_PLACEHOLDER,
  );
}

function truthy(value: string | undefined): boolean {
  const normalized = (value ?? "").trim().toLowerCase();
  return normalized === "1" || normalized === "true" || normalized === "yes";
}

function allowsUnsigned(env: FarcasterEnv): boolean {
  return truthy(env[ALLOW_UNSIGNED_VAR]);
}

/**
 * Where Farcaster POSTs `miniapp_added` / `notifications_disabled` / … .
 *
 * Farcaster's servers call this from the public internet, so it has to be an
 * absolute HTTPS URL — `http://127.0.0.1:8080` (the local default for
 * `VITE_API_URL`) is not a webhook, it is a promise the manifest cannot keep.
 * Rather than publish an unreachable endpoint and have notification tokens
 * silently never arrive, an unusable value yields `null` and the key is
 * OMITTED: a manifest with no `webhookUrl` means "addable, no notifications",
 * which is exactly what a build with no reachable backend can offer.
 *
 * Derived from `VITE_API_URL` by default so the common case needs no new
 * variable, with `VITE_FC_WEBHOOK_URL` as the override for a deploy where the
 * webhook does not live on the API origin.
 */
export function webhookUrl(env: FarcasterEnv): string | null {
  const explicit = (env.VITE_FC_WEBHOOK_URL ?? "").trim();
  if (explicit) {
    return /^https:\/\/\S+$/i.test(explicit)
      ? explicit.replace(/\/+$/, "")
      : null;
  }
  const api = (env.VITE_API_URL ?? "").trim().replace(/\/+$/, "");
  if (!api || !/^https:\/\//i.test(api)) return null;
  return `${api}${WEBHOOK_PATH}`;
}

interface ManifestDiagnostic {
  level: "error" | "warn";
  message: string;
}

/**
 * Everything wrong with the manifest this env would produce, in the order a
 * person should fix it.
 *
 * Split out from the plugin so the POLICY — which combination of env is fatal
 * and which is merely regrettable — is a pure function with tests, rather
 * than three `if`s buried in a Rollup hook where nothing can observe them.
 *
 * The one rule worth stating out loud: **an unsigned association on a mainnet
 * build fails the build.** A placeholder is invisible in a green CI log, the
 * app looks completely normal in a browser, and the failure only surfaces as
 * "Add mini app" doing nothing for real users on the real domain — days
 * later, with no error anywhere. That is precisely the class of mistake a
 * build is supposed to catch.
 */
function manifestDiagnostics(env: FarcasterEnv): ManifestDiagnostic[] {
  const diagnostics: ManifestDiagnostic[] = [];
  const mainnet = isMainnetBuild(env);

  if (!isSigned(env)) {
    const remedy =
      "Sign the account association for this build's domain with the Manifest tool at " +
      "https://farcaster.xyz/~/developers and set VITE_FC_ACCOUNT_ASSOCIATION_{HEADER,PAYLOAD,SIGNATURE}. " +
      "See docs/FARCASTER.md §2.";
    if (!mainnet) {
      diagnostics.push({
        level: "warn",
        message:
          `${UNSIGNED_MARKER}: farcaster.json is being emitted with placeholder accountAssociation values. ` +
          `Domain verification and addMiniApp() will fail. This is expected for a local or testnet build. ${remedy}`,
      });
    } else if (allowsUnsigned(env)) {
      diagnostics.push({
        level: "warn",
        message:
          `${UNSIGNED_MARKER}: this is a MAINNET build with an UNSIGNED account association, ` +
          `allowed only because ${ALLOW_UNSIGNED_VAR} is set. Players cannot add this mini app and ` +
          `will never receive a notification. DO NOT PROMOTE THIS BUILD TO PRODUCTION. ${remedy}`,
      });
    } else {
      diagnostics.push({
        level: "error",
        message:
          `${UNSIGNED_MARKER}: refusing to build a MAINNET bundle with an unsigned account association. ` +
          `Such a build is indistinguishable from a valid one in every way a person can check — the app runs, ` +
          `the manifest parses, and only Farcaster's domain verification silently fails. ${remedy} ` +
          `If this deploy genuinely cannot be signed (a preview host on another domain), set ${ALLOW_UNSIGNED_VAR}=1 ` +
          `to downgrade this to a warning.`,
      });
    }
  }

  const explicitWebhook = (env.VITE_FC_WEBHOOK_URL ?? "").trim();
  if (explicitWebhook && webhookUrl(env) === null) {
    diagnostics.push({
      level: "error",
      message:
        `VITE_FC_WEBHOOK_URL="${explicitWebhook}" is not an absolute https:// URL. ` +
        "Farcaster calls this endpoint from its own servers; anything else cannot be reached.",
    });
  } else if (mainnet && webhookUrl(env) === null) {
    diagnostics.push({
      level: "warn",
      message:
        "farcaster.json has no webhookUrl, so this build can be ADDED but will never send a notification. " +
        `Set VITE_API_URL to the public https origin of the API (the webhook is ${WEBHOOK_PATH}) ` +
        "or set VITE_FC_WEBHOOK_URL. See docs/FARCASTER.md §3.",
    });
  }

  return diagnostics;
}

export function buildManifest(env: FarcasterEnv): Record<string, unknown> {
  const url = appUrl(env);
  const webhook = webhookUrl(env);
  const miniapp = {
    version: "1",
    name: SITE_NAME,
    homeUrl: `${url}/`,
    // 1024x1024, generated by scripts/generate-icons.mjs from the tokens.
    iconUrl: `${url}/farcaster/icon.png`,
    // Strict 3:2. A different ratio is cropped by the client, which is how
    // a wordmark ends up half-missing in every cast.
    imageUrl: `${url}/farcaster/hero.png`,
    buttonTitle: BUTTON_TITLE,
    // 200x200, shown until `sdk.actions.ready()` fires.
    splashImageUrl: `${url}/farcaster/splash.png`,
    splashBackgroundColor: SPLASH_BACKGROUND,
    subtitle: TAGLINE,
    description: DEFAULT_DESCRIPTION,
    primaryCategory: "games",
    tags: ["fantasy", "sports", "base", "usdc"],
    /**
     * Declared on a MAINNET build that signs with the CLIENT's wallet — and
     * only then.
     *
     * `requiredChains` means "refuse to offer this app unless your wallet can
     * sign here". That is right when the client's wallet is the signer, and
     * simply false under the embedded signer: Privy signs on Base whatever the
     * client's own wallet can reach, so declaring it would exclude clients
     * that would work perfectly.
     *
     * `eip155:84532` is a legal manifest value that no Farcaster client wallet
     * can sign on, so a testnet build never declares it either — it relies on
     * the runtime chain gate, which puts the app in read-only mode and
     * explains why (see `MiniAppNotice`).
     */
    ...(isMainnetBuild(env) && usesHostWallet(env)
      ? { requiredChains: ["eip155:8453"] }
      : {}),
    /**
     * Only what the app cannot run without. `wallet.getEthereumProvider` is
     * the client's injected wallet: the signer under the host signer, and
     * only a funding source under the embedded one, where a client without a
     * wallet still plays.
     */
    requiredCapabilities: [
      "actions.signIn",
      ...(usesHostWallet(env) ? ["wallet.getEthereumProvider"] : []),
    ],
    /**
     * Where the client POSTs when someone adds or removes the app, or turns
     * notifications on or off. Its presence is what makes NOTIFICATION TOKENS
     * exist at all: without it a player can still add the mini app, but no
     * token is ever minted and we can never send them anything.
     *
     * OMITTED rather than emitted empty when there is no reachable https
     * endpoint — see `webhookUrl`. `actions.addMiniApp` is deliberately NOT in
     * `requiredCapabilities`: a client that lacks it should still run the app
     * (the prompt just never appears), and requiring it would make those
     * clients refuse to offer League.fun at all.
     */
    ...(webhook ? { webhookUrl: webhook } : {}),
  };

  return {
    accountAssociation: accountAssociation(env),
    // `miniapp` is the current key; `frame` is what clients predating the
    // rename read. Same object, so the two cannot describe different apps.
    miniapp,
    frame: miniapp,
  };
}

export function manifestJson(env: FarcasterEnv): string {
  return `${JSON.stringify(buildManifest(env), null, 2)}\n`;
}

const MANIFEST_PATH = "/.well-known/farcaster.json";

interface ManifestResponse {
  setHeader: (key: string, value: string) => void;
  end: (body: string) => void;
}

export function farcasterManifest(env: FarcasterEnv): Plugin {
  /** Where `generateBundle` put the real file. Known after `configResolved`. */
  let builtManifest: string | null = null;

  const respond = (res: ManifestResponse, body: string) => {
    res.setHeader("Content-Type", "application/json");
    // Clients re-fetch this; a long cache would strand a re-signed
    // association behind a CDN for a day.
    res.setHeader("Cache-Control", "no-cache");
    res.end(body);
  };

  /** Dev: there is no build, so derive from env. */
  const serveDerived = (_req: unknown, res: ManifestResponse) => {
    respond(res, manifestJson(env));
  };

  /**
   * Preview: serve the BYTES THAT WERE BUILT, not a fresh derivation.
   *
   * The difference is the whole reason to run `vite preview` at all. Deriving
   * again would read whatever env happens to be set right now, so a build made
   * with one `VITE_API_URL` could be "verified" against a manifest carrying a
   * different one — the check would pass and the artifact would still be
   * wrong. Reading the emitted file makes preview a test of the artifact.
   *
   * Falling back to a derivation keeps `preview` useful before a build has
   * ever run, where the honest alternative is a 404 nobody can interpret.
   */
  const servePreview = (_req: unknown, res: ManifestResponse) => {
    if (builtManifest) {
      try {
        respond(res, readFileSync(builtManifest, "utf8"));
        return;
      } catch {
        // No build yet, or an outDir that was cleaned. Derive below.
      }
    }
    respond(res, manifestJson(env));
  };

  return {
    name: "leaguefun:farcaster-manifest",

    configResolved(config) {
      builtManifest = resolve(
        config.root,
        config.build.outDir,
        ".well-known/farcaster.json",
      );
    },

    configureServer(server) {
      server.middlewares.use(MANIFEST_PATH, serveDerived);
    },

    /**
     * Preview serves `dist/` statically, and the emitted file IS in `dist`.
     * This middleware exists anyway because `vite preview` is the only local
     * way to check the production build, and a static server that declines to
     * serve dot-directories would make that check silently pass by serving
     * nothing — or worse, fall through to the SPA catch-all and answer with
     * `index.html`, which is valid HTML and invalid JSON.
     */
    configurePreviewServer(server) {
      server.middlewares.use(MANIFEST_PATH, servePreview);
    },

    generateBundle() {
      const diagnostics = manifestDiagnostics(env);
      for (const diagnostic of diagnostics) {
        if (diagnostic.level === "warn") this.warn(diagnostic.message);
      }
      // Errors LAST, so every warning is already on screen when the build
      // stops — `this.error` throws, and a fix-one-thing-at-a-time build log
      // is how a two-variable mistake takes two round trips instead of one.
      const fatal = diagnostics.find(
        (diagnostic) => diagnostic.level === "error",
      );
      if (fatal) this.error(fatal.message);
      this.emitFile({
        type: "asset",
        fileName: ".well-known/farcaster.json",
        source: manifestJson(env),
      });
    },
  };
}
