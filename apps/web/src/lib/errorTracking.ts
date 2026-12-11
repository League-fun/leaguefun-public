import { env } from "../env";
import {
  type AllowedMetric,
  PRIVY_NETWORK_DETAIL_URLS,
  type PrivyFlow,
  privyErrorReport,
  scrubBreadcrumb,
  scrubEvent,
  scrubMetric,
  scrubRecordingEvent,
  scrubReplayEvent,
} from "./errorScrub";

/** Session replay records none of an element with this attribute. */
export const REPLAY_BLOCK_SELECTOR = "[data-replay-block]";

/**
 * The machinery that lets `@sentry/react` load late — or, with no DSN
 * configured, never at all.
 *
 * Same shape as `src/host/authRuntime.ts` uses for the Privy SDK (memoized
 * dynamic `import()`, rejection clears the memo so a retry can work), copied
 * rather than shared: each app owns its own (apps/admin/CLAUDE.md invariant 3).
 *
 * `VITE_SENTRY_DSN` is a Vite build-time constant. Unset, it inlines as
 * `undefined`, every `if (!DSN) return` short-circuits, and the `import()`
 * below is unreachable, so Rollup emits the SDK as a chunk nothing references
 * and no `<link rel="modulepreload">` is generated for it. First paint costs
 * zero bytes and zero requests. `scripts/check-sentry-dormant.sh` proves that
 * against real build output, and `pnpm check` runs it.
 *
 * The cost: an error thrown before the chunk resolves is missed. A static
 * import would close that gap and put the SDK on the critical path of every
 * visit, including every DSN-less one — the common build for a player app — so
 * the gap is accepted. {@link captureException} narrows it by awaiting the
 * same in-flight import rather than starting a second.
 *
 * What this app collects (owner, 2026-09-02, reversing the earlier call — see
 * docs/DECISIONS.md): errors, traces, fully masked
 * session replay, and profiles of sampled traces. Since
 * 2026-09-25 it also counts two draft events as metrics (see
 * {@link countMetric}). Metrics are not sampled.
 *
 * - traces: `browserTracingIntegration` makes a slow join attributable to a
 *   request. `tracePropagationTargets` extends the trace across the API
 *   boundary into the Go backend, which is why `sentry-trace` and `baggage`
 *   are in the API's CORS allow-list (`apps/api/api/middleware/cors.go`) —
 *   without them the browser refuses the headers and every cross-origin call
 *   fails preflight.
 * - replay: text, inputs and media are all masked, so what survives is layout,
 *   click targets, navigation and network timing. That is the half that
 *   catches a control rendered off screen. It is not here to watch people type.
 *
 * Sampling rates are set for signal, not to fit the current plan's quota;
 * revisit them when the plan changes. Plain constants rather than env vars,
 * because Vite bakes env at build time anyway and a constant keeps the value
 * reviewable in the diff.
 */

type SentryModule = typeof import("@sentry/react");
type InitOptions = Parameters<SentryModule["init"]>[0];
type ReplayOptions = NonNullable<
  Parameters<SentryModule["replayIntegration"]>[0]
>;
type Integration = Parameters<SentryModule["addIntegration"]>[0];

/** Build-time constant: see the module doc on why that matters. */
const DSN = import.meta.env.VITE_SENTRY_DSN;

/**
 * Fraction of page loads and navigations that produce a trace. Enough to see a
 * latency distribution and a regression in it, low enough that a traffic spike
 * cannot turn into a span bill.
 */
const TRACES_SAMPLE_RATE = 0.2;

/**
 * Fraction of sessions that profile their sampled traces
 * (`profileLifecycle: "trace"`). Profiles are the expensive signal and are
 * only readable inside a trace anyway.
 */
const PROFILE_SESSION_SAMPLE_RATE = 0.5;

/**
 * Replay: 10% of ordinary sessions, 100% of sessions with an error. The
 * baseline sample exists only so there is a "normal" to compare a broken
 * session against.
 */
const REPLAYS_SESSION_SAMPLE_RATE = 0.1;
const REPLAYS_ON_ERROR_SAMPLE_RATE = 1.0;

/**
 * Origins the browser may attach `sentry-trace` / `baggage` to, joining the
 * frontend trace to the backend one.
 *
 * Never a wildcard: sending these to a third party leaks our trace topology,
 * and breaks the request outright wherever that origin's CORS policy refuses
 * the headers.
 *
 * Read from `env.apiUrl`, not from `import.meta.env.VITE_API_URL`: only
 * `env.apiUrl` applies the local-dev default, so a build with the var unset
 * still points somewhere real. The raw var leaves this list empty in exactly
 * that case, which turns propagation off with no error while the app keeps
 * calling the default origin. One source of truth for config (invariant 6).
 */
const API_ORIGIN = env.apiUrl;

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

/**
 * Cached so repeated calls share one dynamic import, such as an early
 * `captureException` racing a still-in-flight `initErrorTracking`. A rejection
 * clears the memo — otherwise the first failure (offline, or a 404 because the
 * deploy that produced this filename has been replaced) is replayed to every
 * later caller forever.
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
 * Initializes error tracking. A no-op when `VITE_SENTRY_DSN` is unset: no SDK
 * fetched, no network. Never rejects — a failed chunk load must not become an
 * unhandled rejection in the app it is supposed to be observing.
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
    // The chain this build talks to — "mainnet", "testnet" or "local" — not
    // Vite's MODE, which is "production" for every `vite build` including the
    // testnet one and so cannot tell a real incident from a testnet one.
    // Declared on the chain record in src/env.ts so the two cannot drift.
    environment: env.chain.environment,
    // The commit SHA, set by deploy-pages.yml, so "first seen in", regression
    // detection and uploaded sourcemaps have a key. `undefined` in a local or
    // unstamped build, which correctly means "unknown".
    release: import.meta.env.VITE_SENTRY_RELEASE,

    // The SDK's own data floor, independent of the scrubbers below. Unset, it
    // collects user info, cookies and bodies.
    dataCollection: DATA_COLLECTION,

    // Streamed spans skip `beforeSendTransaction`, the hook that scrubs trace
    // URLs below. Moving to streaming needs a `beforeSendSpan` scrubber first.
    traceLifecycle: "static",

    tracesSampleRate: TRACES_SAMPLE_RATE,
    profileSessionSampleRate: PROFILE_SESSION_SAMPLE_RATE,
    profileLifecycle: "trace",
    replaysSessionSampleRate: REPLAYS_SESSION_SAMPLE_RATE,
    replaysOnErrorSampleRate: REPLAYS_ON_ERROR_SAMPLE_RATE,
    sampleRate: 1.0,
    maxBreadcrumbs: 20,

    // No `consoleLoggingIntegration`: it ships the raw arguments of every
    // `console.*` call as logs. Use `Sentry.logger.*` at deliberate call sites.

    // Only our own API. See API_ORIGIN.
    tracePropagationTargets: API_ORIGIN ? [API_ORIGIN] : [],

    // Cast: the scrubbers are typed against a local, dependency-free shape
    // (see errorScrub.ts) rather than importing @sentry/react's types into
    // that pure module. Passed by direct reference, not wrapped, so the
    // function Sentry invokes is the tested one.
    beforeSend: scrubEvent as unknown as InitOptions["beforeSend"],
    beforeBreadcrumb:
      scrubBreadcrumb as unknown as InitOptions["beforeBreadcrumb"],
    // Transactions do not go through `beforeSend`; the SDK has a separate hook
    // for them, so without this every sampled pageload and navigation would be
    // outside the scrubber. A `GET /leagues/by-code/ABC123` transaction
    // carries the raw entry code in its URL. Same scrubber, so there is one
    // set of rules rather than two that can drift.
    beforeSendTransaction:
      scrubEvent as unknown as InitOptions["beforeSendTransaction"],

    // Metrics do not go through `beforeSend`. See `scrubMetric`.
    beforeSendMetric: scrubMetric as unknown as InitOptions["beforeSendMetric"],

    integrations: (defaultIntegrations) => [
      // The highest-leverage scrub here: console breadcrumbs ship the raw
      // arguments of every `console.*` call.
      ...defaultIntegrations.filter(
        (integration) => integration.name !== CONSOLE_INTEGRATION,
      ),

      // Pageload and navigation transactions, plus the spans for every
      // fetch/xhr underneath them: this is what answers "which request made
      // the join flow slow".
      Sentry.browserTracingIntegration(),

      // Inert unless a trace is sampled, so it costs nothing on the rest.
      Sentry.browserProfilingIntegration(),

      // Session replay, masked to the studs — the masking is what makes replay
      // acceptable on an app with wallets and a Privy login. `maskAllText` and
      // `maskAllInputs` keep every user-visible string and typed character in
      // the browser; `blockAllMedia` keeps images and video out of the
      // recording. What survives is geometry and timing.
      //
      // Replay records request detail for the Privy API hosts only, so a
      // failed sign-in shows Privy's error code and message. The recording
      // scrubber keeps those two fields and drops every header and every
      // other body (docs/DECISIONS.md, 2026-11-11). This API's own bodies
      // carry entry codes and amounts and stay unrecorded.
      Sentry.replayIntegration({
        maskAllText: true,
        maskAllInputs: true,
        blockAllMedia: true,
        networkDetailAllowUrls: [...PRIVY_NETWORK_DETAIL_URLS],
        networkRequestHeaders: [],
        networkResponseHeaders: [],
        // Replay keeps element attributes. A frame URL can carry a secret, as
        // the card widget's does. Not Sentry's own selector: a no-DSN build
        // must contain no "sentry" text (scripts/check-sentry-dormant.sh).
        block: [REPLAY_BLOCK_SELECTOR],
        // Masking covers the DOM, not the URLs in navigation and request
        // frames. A draft URL carries the entry code (`?code=`).
        beforeAddRecordingEvent:
          scrubRecordingEvent as unknown as ReplayOptions["beforeAddRecordingEvent"],
      }),
      // A replay event lists its page URLs and skips `beforeSend`.
      {
        name: "ReplayUrlScrub",
        processEvent: scrubReplayEvent,
      } as unknown as Integration,
    ],

    // Never an app bug: connectivity blips, errors thrown by browser
    // extensions injected into the page (denyUrls catches the ones with a
    // recognizable script origin; "not found rainbowkit" has none — this app
    // has no RainbowKit dependency, and the frame is native code, so a
    // wallet extension is throwing it, not us), and a container-registry
    // race inside Privy's bundled `@headlessui/react` iOS scroll-lock
    // handler (`2.2.10`, the newest release as of this writing, so there is
    // no newer version to pick up a fix; vendored, so this app cannot patch
    // it directly). ignoreErrors matches on message only, with no way to also
    // require "no in-app frames" the way the production events actually had
    // — so the `containers` pattern would just as happily swallow a future
    // first-party `.containers` access this app does not have today.
    // "Proposal expired" is WalletConnect's sign-client rejecting a pairing
    // the user left open past its expiry; no in-app frame awaits it.
    // The two Chrome runtime-messaging errors come from an extension's own
    // channel: this page never calls the extension messaging API, and the
    // events have no in-app frame (docs/DECISIONS.md, 2026-11-23).
    ignoreErrors: [
      /Failed to fetch/i,
      /Load failed/i,
      /NetworkError/i,
      /^not found rainbowkit$/,
      /^Proposal expired$/,
      /^A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received$/,
      /^Could not establish connection\. Receiving end does not exist\.$/,
      /(?:undefined is not an object \(evaluating '.*\.containers'\)|Cannot read propert(?:y|ies) of undefined \(reading 'containers'\))/,
    ],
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

/**
 * Counts one event. A no-op when `VITE_SENTRY_DSN` is unset, and silent on a
 * failed chunk load, for the same reason as {@link captureException}.
 *
 * The name type is the allow-list in `errorScrub.ts`, so a new metric needs a
 * change there and its test. `attributes` holds numbers only: a string here
 * could carry an identifier.
 */
export async function countMetric(
  name: AllowedMetric,
  attributes?: Record<string, number>,
): Promise<void> {
  if (!DSN) return;
  try {
    const Sentry = await loadSentry();
    Sentry.metrics.count(name, 1, { attributes });
  } catch {
    // See initErrorTracking.
  }
}

/**
 * Reports one Privy error callback with only its flow and code. A no-op when
 * `VITE_SENTRY_DSN` is unset, for a player's own exit, and on a failed chunk
 * load, for the same reason as {@link captureException}. The fingerprint
 * keeps one issue per flow and code.
 */
export async function capturePrivyError(
  flow: PrivyFlow,
  code: unknown,
): Promise<void> {
  if (!DSN) return;
  const report = privyErrorReport(flow, code);
  if (!report) return;
  try {
    const Sentry = await loadSentry();
    Sentry.captureException(report.error, {
      tags: { privy_flow: report.flow, privy_code: report.code },
      fingerprint: ["privy", report.flow, report.code],
    });
  } catch {
    // See initErrorTracking.
  }
}
