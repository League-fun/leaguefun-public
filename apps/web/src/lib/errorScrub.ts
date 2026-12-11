/**
 * Pure PII and secret redaction for anything this app sends to a third-party
 * error tracker.
 *
 * Imports nothing from `@sentry/react`: that keeps this module unit-testable
 * in isolation, keeps it out of the lazy Sentry chunk, and makes it plain that
 * no raw event data reaches the network without passing through here. The
 * rules mirror the Go side's (`apps/api/pkg/errtrack/scrub.go`), so a redacted
 * browser event and a redacted server event for one incident read the same.
 *
 * Redacted: Authorization headers and bearer tokens; JWTs anywhere; cookies,
 * `privy-token` above all, since Privy's client-side auth material is a live
 * credential; TOTP material; email addresses (Privy login identities); URL
 * query strings and fragments, keeping host and path; league entry codes (`/by-code/<code>`, `?code=`).
 *
 * The TOTP rules enforce an existing invariant rather than adding one: the
 * `otpauth://` URI must never reach an external service, and it does reach
 * this app (`EnrollResponse.otpauth_url`, rendered to a QR in LoginPage). The
 * table is kept aligned with the admin and Go tables even where web renders no
 * TOTP, because a drifted table costs an incident.
 *
 * Kept on purpose: wallet addresses (`0x` + 40 hex) and Privy DIDs
 * (`did:privy:...`) — identity is the DID (invariant 1), both are pseudonymous
 * public identifiers, and triage depends on seeing which wallet and which tx
 * failed. Also transaction hashes, UUIDs and amounts. The tests pin all of it,
 * so a later "make it safer" edit cannot quietly remove the reason to run
 * error tracking.
 *
 * Where a rule is a judgement call it breaks toward redacting: the console and
 * the server logs still hold the unredacted view. When scrubbing itself
 * throws, {@link scrubEvent} fails closed and drops the event.
 */

interface Redaction {
  pattern: RegExp;
  replacement: string;
}

/**
 * Ordered redaction table. The notes name the rules whose matches overlap.
 */
const REDACTIONS: Redaction[] = [
  // TOTP enrolment URI, first: it carries both a base32 seed and an email
  // label, so either of those rules would leave the rest of the URI standing.
  { pattern: /otpauth:\/\/\S+/gi, replacement: "[OTPAUTH_URI]" },

  // Authorization headers. Before the JWT rule so "Bearer eyJ..." collapses to
  // one token, and so non-JWT bearer credentials are caught too.
  {
    pattern: /bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: "Bearer [REDACTED]",
  },

  // JWTs standing alone. "eyJ" is base64 for the `{"` opening a JWT header.
  {
    pattern: /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replacement: "[JWT]",
  },

  // Cookie values and token-ish assignments, matched by name rather than by
  // value shape: an opaque session token has no recognisable shape, but its
  // key does. The 8-character floor keeps it off short config echoes.
  {
    pattern:
      /\b([A-Za-z0-9_.-]*(?:session|token|secret|key)[A-Za-z0-9_.-]*)=([^;,&\s"'`]{8,})/gi,
    replacement: "$1=[REDACTED]",
  },

  // Bare TOTP seeds: RFC 4648 base32, uppercase A-Z plus 2-7. It cannot eat
  // the on-chain hex this file keeps (addresses arrive mixed-case EIP-55,
  // hashes lowercase, and this needs an unbroken uppercase run), nor
  // SCREAMING_CASE identifiers ("_" is outside the class, so they split into
  // short runs). A test pins both.
  { pattern: /\b[A-Z2-7]{16,}={0,6}\b/g, replacement: "[TOTP_SECRET]" },

  // 6-digit TOTP codes, keyed off the field name that carries them — a login
  // posts `{"code":"123456"}`. An unlabelled 6-digit number is more likely an
  // amount or a block height, so it is left alone.
  {
    pattern: /\b(code|totp|otp)("?\s*[:=]\s*"?)\d{6}\b/gi,
    replacement: "$1$2[TOTP_CODE]",
  },

  // Email addresses. The RFC 5321 cap of 64 on the local part keeps the scan
  // linear on a long run with no "@".
  {
    pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    replacement: "[EMAIL]",
  },

  // Card hosted links carry a bearer credential in the fragment (docs/CARD-ONRAMP.md).
  {
    pattern: /((?:https?|wss?):\/\/[^\s"'`#]*)#[^\s"'`]*/gi,
    replacement: "$1#[FRAGMENT]",
  },

  // Card client secrets can appear in a string without their JSON field name.
  {
    pattern: /\bcos_[A-Za-z0-9]+_secret_[A-Za-z0-9_-]+\b/g,
    replacement: "[CARD_CLIENT_SECRET]",
  },

  // Keep the URL's host and path for diagnostics.
  {
    pattern: /((?:https?|wss?):\/\/[^\s"'`?]*)\?[^\s"'`]*/gi,
    replacement: "$1?[QUERY]",
  },

  // League entry codes. The leading [^:...] leaves route templates intact:
  // ":code" is a parameter name, not a code. Same trap as the Go table.
  {
    pattern: /\/by-code\/[^:/\s"'`?][^/\s"'`?]*/gi,
    replacement: "/by-code/[REDACTED]",
  },

  // Entry codes in a relative URL, such as a navigation to
  // /leagues/:id/draft?code=ABCD12. The query-string rule needs a scheme.
  {
    pattern: /([?&]code=)[^&\s"'`#]+/gi,
    replacement: "$1[REDACTED]",
  },
];

/** Runs every rule, in order, over one string. */
export function scrubString(input: string): string {
  let out = input;
  for (const { pattern, replacement } of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Object keys whose value is dropped wholesale at any depth. A value-shape
 * rule can only redact what it recognises; a key named `authorization` or
 * `otpauth_url` says the value is unsafe whatever its shape and whatever its
 * type — the only defence against a non-string secret, such as a Uint8Array
 * seed or a nested response object.
 *
 * `responseData` / `responseText` are here because thrown API errors carry
 * whole response bodies as own-enumerable properties, which reach Sentry as
 * `extra`.
 */
const DROP_KEY_RE =
  /authorization|cookie|password|passwd|secret|api[_-]?key|private[_-]?key|token|totp|otp|otpauth|seed|mnemonic|credential|responseData|responseText/i;

/** Bounds recursion so a pathological payload cannot hang `beforeSend`. */
const MAX_SCRUB_DEPTH = 8;

/**
 * Walks an arbitrary JSON-ish value: drops {@link DROP_KEY_RE} entries, scrubs
 * every string leaf, leaves other primitives alone. Depth- and cycle-guarded.
 */
function scrubDeep(
  value: unknown,
  depth = 0,
  seen: WeakSet<object> = new WeakSet(),
): unknown {
  if (typeof value === "string") return scrubString(value);
  if (value === null || typeof value !== "object") return value;
  if (depth >= MAX_SCRUB_DEPTH) return "[TRUNCATED]";
  if (seen.has(value)) return "[CIRCULAR]";
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => scrubDeep(item, depth + 1, seen));
  }

  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (DROP_KEY_RE.test(key)) {
      out[key] = "[REDACTED]";
      continue;
    }
    out[key] = scrubDeep(v, depth + 1, seen);
  }
  return out;
}

/**
 * Loose, duck-typed breadcrumb shape, kept independent of `@sentry/react`'s
 * own types so this module has no dependency on the SDK.
 */
export interface ScrubbableBreadcrumb {
  message?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Scrubs one breadcrumb before Sentry buffers it (`beforeBreadcrumb`).
 * Console breadcrumbs are disabled at the integration level (see
 * `errorTracking.ts`); this is the second line of defence for the types that
 * are kept, `fetch`/`xhr` above all, since every API call goes through them.
 */
export function scrubBreadcrumb(
  crumb: ScrubbableBreadcrumb,
): ScrubbableBreadcrumb {
  const out: ScrubbableBreadcrumb = { ...crumb };
  if (typeof out.message === "string") out.message = scrubString(out.message);
  if (out.data && typeof out.data === "object") {
    out.data = scrubDeep(out.data) as Record<string, unknown>;
  }
  return out;
}

/** Loose, duck-typed event shape. See {@link ScrubbableBreadcrumb}. */
export interface ScrubbableEvent {
  message?: string;
  user?: unknown;
  request?: {
    url?: string;
    query_string?: unknown;
    cookies?: unknown;
    headers?: unknown;
    data?: unknown;
    [key: string]: unknown;
  };
  exception?: {
    values?: Array<{
      value?: string;
      stacktrace?: { frames?: Array<Record<string, unknown>> };
      [key: string]: unknown;
    }>;
  };
  breadcrumbs?: ScrubbableBreadcrumb[];
  extra?: Record<string, unknown>;
  contexts?: Record<string, unknown>;
  /** Transactions only: the route name and the child spans. */
  transaction?: string;
  spans?: unknown[];
  tags?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * An unhandled rejection whose value is a plain EIP-1193 "disconnected" object.
 * A wallet extension's content script throws it when its own channel drops.
 * `denyUrls` cannot catch it: the event has no stack frames. `__serialized__`
 * exists only for a non-Error value, so a real `Error` with this code still
 * reaches Sentry.
 */
function isWalletDisconnectRejection(event: ScrubbableEvent): boolean {
  const value = event.extra?.__serialized__ as { code?: unknown } | undefined;
  return value?.code === 4900;
}

/**
 * Scrubs a full event before it leaves the browser (`beforeSend`).
 *
 * Three things are removed structurally rather than by pattern, because a
 * pattern can only redact what it recognises: `user`, where an email or a
 * session id would end up; `request.cookies` / `request.headers` /
 * `request.query_string`, which carry the Privy token and any Authorization
 * header; and `request.data`, which can carry auth material. The method and a
 * scrubbed URL survive.
 *
 * Fails closed: scrubbing that throws drops the event rather than sending it
 * unredacted.
 */
export function scrubEvent(event: ScrubbableEvent): ScrubbableEvent | null {
  try {
    if (isWalletDisconnectRejection(event)) return null;

    const out: ScrubbableEvent = { ...event };

    delete out.user;

    const request = out.request;
    if (request) {
      const nextRequest = { ...request };
      delete nextRequest.cookies;
      delete nextRequest.headers;
      delete nextRequest.query_string;
      delete nextRequest.data;
      if (typeof nextRequest.url === "string") {
        nextRequest.url = scrubString(nextRequest.url);
      }
      out.request = nextRequest;
    }

    if (typeof out.message === "string") out.message = scrubString(out.message);

    const exception = out.exception;
    if (exception?.values) {
      out.exception = {
        ...exception,
        values: exception.values.map((value) => {
          const next = { ...value };
          if (typeof next.value === "string")
            next.value = scrubString(next.value);
          if (next.stacktrace?.frames) {
            next.stacktrace = {
              ...next.stacktrace,
              frames: next.stacktrace.frames.map(
                (frame) => scrubDeep(frame) as Record<string, unknown>,
              ),
            };
          }
          return next;
        }),
      };
    }

    if (out.breadcrumbs) out.breadcrumbs = out.breadcrumbs.map(scrubBreadcrumb);
    if (out.extra) out.extra = scrubDeep(out.extra) as Record<string, unknown>;
    if (out.contexts)
      out.contexts = scrubDeep(out.contexts) as Record<string, unknown>;
    if (out.tags) out.tags = scrubDeep(out.tags) as Record<string, unknown>;
    // An http.client span carries the request URL, entry codes included.
    if (typeof out.transaction === "string")
      out.transaction = scrubString(out.transaction);
    if (out.spans) out.spans = scrubDeep(out.spans) as unknown[];

    return out;
  } catch {
    return null;
  }
}

/** Loose, duck-typed replay recording frame. See {@link ScrubbableBreadcrumb}. */
export interface ScrubbableRecordingEvent {
  data?: unknown;
  [key: string]: unknown;
}

/**
 * The Privy API hosts that the browser calls. Session replay records request
 * detail for these hosts only, and {@link scrubRecordingEvent} keeps only the
 * error fields of a failed response (docs/DECISIONS.md, 2026-11-11). The SDK
 * builds each API URL from `https://auth.privy.io`. Neither Privy app sets
 * `custom_api_url`, the one setting that moves it.
 */
export const PRIVY_API_HOSTS = ["auth.privy.io"] as const;

/**
 * The replay `networkDetailAllowUrls` for {@link PRIVY_API_HOSTS}. Anchored
 * RegExps, because the SDK matches a string pattern as a substring: the
 * string "auth.privy.io" also matches `https://auth.privy.io.example.com/`.
 */
export const PRIVY_NETWORK_DETAIL_URLS: readonly RegExp[] = PRIVY_API_HOSTS.map(
  (host) => new RegExp(`^https://${host.replaceAll(".", "\\.")}/`),
);

/** Whether `url` is an HTTPS URL on one of {@link PRIVY_API_HOSTS}. */
export function isPrivyApiUrl(url: unknown): boolean {
  if (typeof url !== "string") return false;
  try {
    const parsed = new URL(url);
    return (
      parsed.protocol === "https:" &&
      (PRIVY_API_HOSTS as readonly string[]).includes(parsed.hostname)
    );
  } catch {
    return false;
  }
}

/** The replay span ops of a recorded fetch or XHR request. */
const NETWORK_SPAN_OPS: ReadonlySet<unknown> = new Set([
  "resource.fetch",
  "resource.xhr",
]);

/**
 * The fields of a Privy error body that replay keeps. Privy's own client reads
 * an error body as `{ type, message, error, code }`.
 */
const PRIVY_ERROR_FIELDS = ["error", "message", "code", "type"] as const;
const PRIVY_ERROR_FIELD_MAX = 200;

/**
 * The {@link PRIVY_ERROR_FIELDS} strings of a Privy error body, or undefined. The SDK
 * hands over a parsed object for a JSON body, and a string for any other body
 * or for a truncated one.
 */
function privyErrorFields(body: unknown): Record<string, string> | undefined {
  let value = body;
  if (typeof value === "string") {
    try {
      value = JSON.parse(value);
    } catch {
      return undefined;
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const out: Record<string, string> = {};
  for (const key of PRIVY_ERROR_FIELDS) {
    const field = (value as Record<string, unknown>)[key];
    // Scrubbed before the cap, so the cap cannot split an email the email
    // rule would otherwise match.
    if (typeof field === "string") {
      out[key] = scrubString(field).slice(0, PRIVY_ERROR_FIELD_MAX);
    }
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * One side of a recorded request, reduced to its size and the SDK's own
 * warnings. Headers and body go.
 */
function networkSideShell(side: unknown): Record<string, unknown> | undefined {
  if (side === null || typeof side !== "object") return undefined;
  const { size, _meta } = side as { size?: unknown; _meta?: unknown };
  const out: Record<string, unknown> = {};
  if (typeof size === "number") out.size = size;
  const warnings = (_meta as { warnings?: unknown } | undefined)?.warnings;
  if (Array.isArray(warnings)) {
    out._meta = {
      warnings: warnings.filter((warning) => typeof warning === "string"),
    };
  }
  return out;
}

/**
 * Limits a recorded request to its method, status, sizes and, for a failed
 * Privy request, the error fields. Default-deny: the rule runs on every
 * request, so a host added to the allowlist alone records no body. The output
 * holds known fields only, so a key that a later SDK adds is dropped.
 */
function limitNetworkDetail(
  url: unknown,
  data: Record<string, unknown>,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  if (typeof data.method === "string") out.method = data.method;
  if (typeof data.statusCode === "number") out.statusCode = data.statusCode;
  const request = networkSideShell(data.request);
  if (request) out.request = request;
  const response = networkSideShell(data.response);
  if (!response) return out;
  const status = typeof data.statusCode === "number" ? data.statusCode : 0;
  if (status >= 400 && isPrivyApiUrl(url)) {
    const fields = privyErrorFields((data.response as { body?: unknown }).body);
    if (fields) response.body = fields;
  }
  out.response = response;
  return out;
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object";

/**
 * Applies {@link limitNetworkDetail} to a replay request span: a custom frame
 * `{ tag: "performanceSpan", payload: { op, description: url, data } }`
 * (`@sentry/replay`, `createPerformanceSpans`).
 *
 * Fails closed on the shape, because `@sentry/react` is a caret range. A frame
 * is limited, whatever its tag, when its `payload.data` holds a `request` or a
 * `response`, or when its op is a request op. The limited payload keeps its
 * known fields only.
 */
function limitRecordedRequest(data: unknown): unknown {
  if (!isObject(data) || !isObject(data.payload)) return data;
  const payload = data.payload;
  const detail = isObject(payload.data) ? payload.data : undefined;
  const carriesRequest =
    detail !== undefined && ("request" in detail || "response" in detail);
  if (!carriesRequest && !NETWORK_SPAN_OPS.has(payload.op)) return data;
  return {
    ...data,
    payload: {
      op: payload.op,
      description: payload.description,
      startTimestamp: payload.startTimestamp,
      endTimestamp: payload.endTimestamp,
      data: limitNetworkDetail(payload.description, detail ?? {}),
    },
  };
}

/**
 * Scrubs one replay frame (`beforeAddRecordingEvent`): navigation
 * breadcrumbs and request spans carry URLs. The SDK calls this for its own
 * frames only. The rrweb page frame keeps `location.href`, and no hook can
 * reach it.
 *
 * A request span keeps no headers and no request body. A response body
 * survives only for a Privy request with a status of 400 or more, as its
 * `error`, `message`, `code` and `type` strings. Privy success bodies and request bodies carry
 * live credentials (docs/DECISIONS.md, 2026-11-11).
 *
 * Fails closed: a frame that throws here is dropped, and the replay goes on.
 */
export function scrubRecordingEvent(
  event: ScrubbableRecordingEvent,
): ScrubbableRecordingEvent | null {
  try {
    return { ...event, data: scrubDeep(limitRecordedRequest(event.data)) };
  } catch {
    return null;
  }
}

/** The Privy flows whose errors this app reports. */
export type PrivyFlow = "login" | "link" | "create_wallet";

/**
 * Privy codes for a player who closed or declined a flow, or tried to link an
 * account that another League.fun user holds. They are not failures of the
 * app, so they are not reported. `invalid_credentials` stays reported: Privy
 * also sends it for a failed X, Discord, Farcaster or wallet sign-in, and the
 * login callback does not name the method (docs/DECISIONS.md, 2026-11-23).
 */
const PRIVY_USER_EXIT_CODES: ReadonlySet<string> = new Set([
  "exited_auth_flow",
  "exited_link_flow",
  "exited_update_flow",
  "user_exited_set_password_flow",
  "oauth_user_denied",
  "linked_to_another_user",
]);

/** A `PrivyErrorCode` value: lowercase words and underscores. */
const PRIVY_CODE_RE = /^[a-z0-9_]{1,64}$/;

/** What this app reports about one Privy error. */
export interface PrivyErrorReport {
  error: Error;
  flow: PrivyFlow;
  code: string;
}

/**
 * Builds the report for one Privy error callback, or null for a player's own
 * exit. The report is a new `Error` that holds only the flow and the code:
 * Privy's callbacks pass a `PrivyErrorCode` string, and a raw error object
 * would carry its own properties into the event's `extra`.
 */
export function privyErrorReport(
  flow: PrivyFlow,
  code: unknown,
): PrivyErrorReport | null {
  const safeCode =
    typeof code === "string" && PRIVY_CODE_RE.test(code) ? code : "unknown";
  if (PRIVY_USER_EXIT_CODES.has(safeCode)) return null;
  const error = new Error(`Privy ${flow} failed: ${safeCode}`);
  error.name = "PrivyFlowError";
  return { error, flow, code: safeCode };
}

/**
 * Scrubs the page URLs on a replay event, which skips `beforeSend`. Runs as
 * an event processor, so other event types pass through unchanged.
 *
 * Fails closed: a replay event that throws here is dropped.
 */
export function scrubReplayEvent(
  event: ScrubbableEvent,
): ScrubbableEvent | null {
  if (event.type !== "replay_event") return event;
  try {
    const urls = Array.isArray(event.urls) ? event.urls : [];
    return {
      ...event,
      urls: urls.map((url) =>
        typeof url === "string" ? scrubString(url) : "[REDACTED]",
      ),
    };
  } catch {
    return null;
  }
}

/** The only metrics this app sends. A new name is a decision. */
export const ALLOWED_METRICS = [
  "draft.team_completed",
  "draft.team_emptied_by_hand",
  "rpc.evm_public_fallback",
] as const;

export type AllowedMetric = (typeof ALLOWED_METRICS)[number];

const ALLOWED_METRIC_ATTRIBUTES: ReadonlySet<string> = new Set(["removals"]);

/** Loose, duck-typed metric shape. See {@link ScrubbableBreadcrumb}. */
export interface ScrubbableMetric {
  name: string;
  attributes?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Filters one metric before Sentry sends it (`beforeSendMetric`).
 *
 * Allow-lists, not patterns: the SDK adds `user.id`, `user.email` and
 * `user.name` when a user is set, and a pattern cannot list what it does not
 * recognize. The name must be in {@link ALLOWED_METRICS}. An attribute stays
 * only when the SDK owns it (`sentry.*`, such as the environment and release)
 * or it is in the fixed list above.
 *
 * Fails closed: a metric that throws here is dropped.
 */
export function scrubMetric(metric: ScrubbableMetric): ScrubbableMetric | null {
  try {
    if (!(ALLOWED_METRICS as readonly string[]).includes(metric.name)) {
      return null;
    }
    const attributes: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(metric.attributes ?? {})) {
      if (key.startsWith("sentry.") || ALLOWED_METRIC_ATTRIBUTES.has(key)) {
        attributes[key] = value;
      }
    }
    return { ...metric, attributes };
  } catch {
    return null;
  }
}
