import { scrubBreadcrumb, scrubEvent } from "./errorScrub";

/**
 * The machinery that lets `@sentry/react` load LATE — or, with no DSN
 * configured, never at all.
 *
 * Same shape as `apps/web/src/host/authRuntime.ts` uses for the Privy SDK
 * (memoized dynamic `import()`, rejection clears the memo so a retry can work),
 * adapted rather than shared: admin code is never imported by apps/web and vice
 * versa (apps/admin/CLAUDE.md invariant 3).
 *
 * ## Dormancy
 *
 * `VITE_SENTRY_DSN` is a Vite build-time constant. Unset, it is inlined as
 * `undefined`, every `if (!DSN) return` short-circuits, and the `import()` below
 * is unreachable — so Rollup emits the SDK as a chunk nothing references and no
 * `<link rel="modulepreload">` is generated for it. First paint costs exactly
 * zero bytes and zero requests. Verify with `pnpm build` and check that no
 * Sentry chunk is reachable from the entry's module graph; `scripts/
 * check-sentry-dormant.sh` does exactly that, and `pnpm check` runs it.
 *
 * ## The trade-off, stated plainly
 *
 * Because the SDK loads lazily, an error thrown in the first few hundred
 * milliseconds — before the chunk resolves — is missed. A static import would
 * close that gap, at the cost of putting the SDK on the critical path of every
 * visit including every DSN-less one. For an internal admin panel that is the
 * wrong trade, so the gap is accepted. {@link captureException} narrows it
 * slightly by awaiting the same in-flight import rather than starting a second.
 *
 * ## Two settings that are load-bearing
 *
 * No `Console` integration: console breadcrumbs would ship the raw arguments
 * of every `console.*` call as breadcrumb data. Removing it is the single
 * highest-leverage scrub here; `beforeSend` /
 * `beforeBreadcrumb` are the second line of defence.
 *
 * No session replay and `tracesSampleRate: 0`. Replay records the DOM and form
 * input — on a page whose form fields are an admin password and a TOTP code,
 * that is a non-starter. It is not merely left unconfigured: no replay
 * integration is ever registered.
 */

type SentryModule = typeof import("@sentry/react");
type InitOptions = Parameters<SentryModule["init"]>[0];

/** The default integration that records console calls as breadcrumbs. */
const CONSOLE_INTEGRATION = "Console";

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

/** Build-time constant — see the module doc on why that matters. */
const DSN = import.meta.env.VITE_SENTRY_DSN;

/**
 * Cached so repeated calls share one dynamic import — e.g. an early
 * `captureException` racing a still-in-flight `initErrorTracking`.
 *
 * A rejection clears the memo, matching `authRuntime.loadPrivyRuntime`:
 * otherwise the first failure (offline, or a 404 because the deploy that
 * produced this filename has been replaced) is replayed to every later caller
 * forever.
 */
let sentryModulePromise: Promise<SentryModule> | null = null;

function loadSentry(): Promise<SentryModule> {
  sentryModulePromise ??= import("@sentry/react").catch((error: unknown) => {
    sentryModulePromise = null;
    throw error;
  });
  return sentryModulePromise;
}

/** Test seam: forget the memoized chunk so each case starts clean. */
export function resetErrorTrackingForTests(): void {
  sentryModulePromise = null;
}

/** Whether a DSN is configured at all. Cheap, synchronous, no SDK involved. */
export function isErrorTrackingConfigured(): boolean {
  return Boolean(DSN);
}

/**
 * Initializes error tracking. A no-op when `VITE_SENTRY_DSN` is unset — no SDK
 * fetched, no network, nothing.
 *
 * Never rejects. A failed chunk load must not become an unhandled rejection in
 * the app it is supposed to be observing.
 */
export async function initErrorTracking(): Promise<void> {
  if (!DSN) return;

  let Sentry: SentryModule;
  try {
    Sentry = await loadSentry();
  } catch {
    // Observability failing must never surface to the user or break the app.
    return;
  }

  const options: InitOptions = {
    dsn: DSN,
    // This app has no chain of its own: it is an operator console for whichever
    // API it proxies to, so its environment is the DEPLOYMENT's — injected as
    // VITE_SENTRY_ENVIRONMENT by .github/workflows/deploy-pages.yml (test =>
    // testnet, prod => mainnet).
    //
    // Same rule as apps/web and the Go services — "the chain this deployment
    // talks to" — resolved from the best signal this app actually has. It
    // falls back to "local" rather than to Vite's MODE, because an unstamped
    // build is a local one and calling it "production" would file a developer's
    // console error alongside real mainnet incidents.
    environment: import.meta.env.VITE_SENTRY_ENVIRONMENT ?? "local",
    // Release identity, so "first seen in" and regression detection mean
    // something and so uploaded sourcemaps have a key to hang on.
    //
    // This used to say "no release: nothing in this repo stamps a version into
    // the build, and inventing one is worse than omitting it". Something does
    // now — deploy-pages.yml sets VITE_SENTRY_RELEASE to the commit SHA — and a
    // SHA is not invented, so the objection no longer applies. Still absent in
    // a local or unstamped build, where `undefined` correctly means "unknown"
    // rather than a made-up version.
    release: import.meta.env.VITE_SENTRY_RELEASE,

    // The SDK's own data floor, independent of the scrubbers below. Unset, it
    // collects user info, cookies and bodies.
    dataCollection: DATA_COLLECTION,

    // Streamed spans skip `beforeSendTransaction`, so the trap guard below
    // only holds in the static lifecycle.
    traceLifecycle: "static",

    tracesSampleRate: 0,
    sampleRate: 1.0,
    maxBreadcrumbs: 20,

    // Cast: the scrubbers are intentionally typed against a local,
    // dependency-free shape (see errorScrub.ts) rather than importing
    // @sentry/react's types into that pure module. Passed by direct reference,
    // not wrapped, so the function Sentry invokes IS the tested one.
    beforeSend: scrubEvent as unknown as InitOptions["beforeSend"],
    beforeBreadcrumb:
      scrubBreadcrumb as unknown as InitOptions["beforeBreadcrumb"],
    // Wired even though `tracesSampleRate: 0` above means no transaction is
    // ever produced today, so this hook is currently unreachable.
    //
    // It is here to REMOVE A TRAP rather than to do work. The SDK routes
    // transactions to this hook and not to `beforeSend`, so whoever turns on
    // admin tracing would otherwise get an unscrubbed transaction path — on the
    // surface with the most sensitive material on screen (TOTP enrolment, admin
    // emails) — and nothing would fail to tell them. That is exactly the bug
    // apps/web shipped when tracing was switched on here, and a comment saying
    // "remember this" is a worse guard than the line itself.
    beforeSendTransaction:
      scrubEvent as unknown as InitOptions["beforeSendTransaction"],

    integrations: (defaultIntegrations) => [
      // Load-bearing: see the module doc.
      ...defaultIntegrations.filter(
        (integration) => integration.name !== CONSOLE_INTEGRATION,
      ),
    ],

    // Noise that is never an app bug: connectivity blips, and errors thrown by
    // browser extensions injected into the page.
    ignoreErrors: [/Failed to fetch/i, /Load failed/i, /NetworkError/i],
    denyUrls: [/^chrome-extension:/, /^moz-extension:/, /^safari-extension:/],
  };

  Sentry.init(options);
}

/**
 * Reports an exception. A no-op when `VITE_SENTRY_DSN` is unset, and silent on
 * a failed chunk load for the same reason {@link initErrorTracking} is.
 */
export async function captureException(error: unknown): Promise<void> {
  if (!DSN) return;
  try {
    const Sentry = await loadSentry();
    Sentry.captureException(error);
  } catch {
    // See initErrorTracking.
  }
}
