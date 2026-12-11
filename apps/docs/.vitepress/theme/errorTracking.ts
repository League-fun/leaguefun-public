/**
 * Error tracking and page-view tracing for the documentation site.
 *
 * ## Why this file exists at all
 *
 * The docs site is the one surface with a question that is not "did it crash":
 * **which pages do people actually read?** Sentry answers that through tracing
 * rather than through an analytics product — a pageload transaction per visit,
 * named by route — so this app registers `browserTracingIntegration` and no
 * replay. Insights → Web Vitals then lists pages by volume, with the load time
 * of each alongside.
 *
 * Being honest about the limit: Sentry is an observability tool wearing an
 * analytics hat here. It will tell you which pages are hit and how fast they
 * are. It will not tell you referrers, funnels, or returning-vs-new visitors,
 * and it does not try to. If those questions become important, they want a
 * real analytics tool, not a bigger sample rate here.
 *
 * ## Dormancy — the same contract as apps/web and apps/admin
 *
 * `VITE_SENTRY_DSN` is a build-time constant. Unset, it inlines as `undefined`,
 * the guard below short-circuits, and the dynamic `import()` is unreachable, so
 * Rollup never puts the SDK in the graph. A DSN-less docs build ships zero
 * Sentry bytes.
 *
 * Unlike apps/web and apps/admin there is no `check-sentry-dormant.sh` here.
 * That check costs a second full production build, and `pnpm check` for this
 * package is already a `vitepress build`; doubling the slowest step to guard a
 * static content site was the wrong trade. The property is enforced on the two
 * apps where a regression actually costs a user something — and this file uses
 * their exact pattern precisely so it does not drift into a different one.
 *
 * ## No replay, deliberately
 *
 * Screen recording on the docs site buys nothing (docs/DECISIONS.md). There
 * is no flow to debug, no form to mis-render, and nothing a
 * recording would show that a trace does not. Not "left unconfigured" — no
 * replay integration is ever registered.
 */

import { scrubBreadcrumb, scrubEvent } from "./errorScrub";

type SentryModule = typeof import("@sentry/browser");
// NonNullable: @sentry/browser types `init`'s parameter as optional, so the
// bare Parameters<> lookup yields `BrowserOptions | undefined` and every
// property access on it fails to compile.
type InitOptions = NonNullable<Parameters<SentryModule["init"]>[0]>;

/**
 * The SDK's restrictive baseline. An unset `dataCollection` collects user
 * info, cookies, headers and bodies. Every key that collects user or request
 * data is set, so none falls back to that default.
 */
/** Header names, not query parameters. */
const SENSITIVE_HEADERS = ["forwarded", "-ip", "remote-", "via", "-user"];
const DATA_COLLECTION = {
  userInfo: false,
  cookies: false,
  httpHeaders: {
    request: { deny: SENSITIVE_HEADERS },
    response: { deny: SENSITIVE_HEADERS },
  },
  httpBodies: [],
  urlQueryParams: false,
  genAI: { inputs: false, outputs: false },
  databaseQueryData: false,
  queues: false,
  graphQL: { document: false, variables: false },
  mcp: { inputs: false, outputs: false },
  stackFrameVariables: false,
} satisfies InitOptions["dataCollection"];

/** Build-time constant — see the module doc. */
const DSN = import.meta.env.VITE_SENTRY_DSN;

/**
 * Every pageload is traced.
 *
 * A rate below 1.0 would make the page-popularity numbers an extrapolation
 * rather than a count, which is the one thing this app is instrumented to
 * measure. Affordable because a docs site is low-traffic by nature; if that
 * ever stops being true, lower this and start reading the numbers as a sample.
 */
const TRACES_SAMPLE_RATE = 1.0;

let sentryModulePromise: Promise<SentryModule> | null = null;

function loadSentry(): Promise<SentryModule> {
  sentryModulePromise ??= import("@sentry/browser").catch((error: unknown) => {
    sentryModulePromise = null;
    throw error;
  });
  return sentryModulePromise;
}

/**
 * Initializes tracking. A no-op when `VITE_SENTRY_DSN` is unset, and a no-op
 * during SSR — VitePress renders every page on the server at build time, where
 * there is no browser to instrument and where initializing would attach the SDK
 * to the build process instead of to a visit.
 *
 * Never rejects: a failed chunk load must not become an unhandled rejection in
 * the site it is supposed to be observing.
 */
export async function initErrorTracking(): Promise<void> {
  if (!DSN) return;
  if (typeof window === "undefined") return;

  let Sentry: SentryModule;
  try {
    Sentry = await loadSentry();
  } catch {
    return;
  }

  const options: InitOptions = {
    dsn: DSN,
    // This app has no chain of its own: it is an static content site with no API and no chain, so its environment is the DEPLOYMENT's — injected as
    // VITE_SENTRY_ENVIRONMENT by .github/workflows/deploy-pages.yml (test =>
    // testnet, prod => mainnet).
    //
    // Same rule as apps/web and the Go services — "the chain this deployment
    // talks to" — resolved from the best signal this app actually has. It
    // falls back to "local" rather than to Vite's MODE, because an unstamped
    // build is a local one and calling it "production" would file a developer's
    // local error alongside real mainnet incidents.
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? "local",
    // Release identity, so "first seen in" and regression detection mean
    // something and so uploaded sourcemaps have a key to hang on.
    //
    // deploy-pages.yml sets VITE_SENTRY_RELEASE to the commit SHA, so the
    // value is never invented. Absent in a local or unstamped build, where
    // `undefined` correctly means "unknown" rather than a made-up version.
    release: import.meta.env.VITE_SENTRY_RELEASE,
    // The SDK's own data floor. Unset, it collects user info and cookies.
    dataCollection: DATA_COLLECTION,

    // Streamed spans skip `beforeSendTransaction`, the scrubber hook below.
    traceLifecycle: "static",

    // Both hooks, not just beforeSend: at tracesSampleRate 1.0 every pageload is
    // a TRANSACTION, and the SDK routes those to beforeSendTransaction. A
    // scrubber on beforeSend alone would cover this app's rarest events and miss
    // every single one of its common ones. See errorScrub.ts.
    beforeSend: scrubEvent as unknown as InitOptions["beforeSend"],
    beforeSendTransaction:
      scrubEvent as unknown as InitOptions["beforeSendTransaction"],
    beforeBreadcrumb:
      scrubBreadcrumb as unknown as InitOptions["beforeBreadcrumb"],
    tracesSampleRate: TRACES_SAMPLE_RATE,
    sampleRate: 1.0,
    maxBreadcrumbs: 20,

    integrations: (defaultIntegrations) => [
      // Same reasoning as apps/web: console breadcrumbs would ship the raw
      // arguments of every console.* call.
      ...defaultIntegrations.filter(
        (integration) => integration.name !== "Console",
      ),
      // The reason this file exists. VitePress navigates with the History API,
      // so this produces a pageload transaction on entry and a navigation
      // transaction per in-site link — one row per page, which is the shape the
      // "most visited" question needs.
      Sentry.browserTracingIntegration(),
    ],

    // A docs site is a static read. There is no API to propagate a trace into,
    // and an empty list is how you say "attach these headers to nothing"
    // explicitly rather than inheriting the SDK's same-origin default.
    tracePropagationTargets: [],

    ignoreErrors: [/Failed to fetch/i, /Load failed/i, /NetworkError/i],
    denyUrls: [/^chrome-extension:/, /^moz-extension:/, /^safari-extension:/],
  };

  Sentry.init(options);
}
