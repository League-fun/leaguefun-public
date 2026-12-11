/**
 * errorScrub.ts — pure PII/secret redaction for anything this app might send to
 * a third-party error tracker.
 *
 * Imports NOTHING from `@sentry/react`. That is deliberate three times over: it
 * keeps this module unit-testable in isolation, it keeps it out of the lazy
 * Sentry chunk (so the scrubber is never the reason the SDK loads), and it makes
 * it trivial to show there is no path by which raw event data reaches the
 * network without passing through here.
 *
 * The rules below are the mirror image of the Go side's
 * (`apps/api/pkg/errtrack/scrub.go`). Keeping the two tables aligned is the
 * point: an operator reading a redacted browser event and a redacted server
 * event for the same incident should not have to hold two different mental
 * models of what was removed.
 *
 * ## What is redacted
 *
 * - Authorization headers and any bearer token.
 * - JWTs anywhere — message, exception value, stack frame, breadcrumb.
 * - Cookies, `lf_admin_session` above all: this SPA authenticates with a
 *   first-party HttpOnly session cookie (docs/ADMIN_AUTH.md), so that value is
 *   a live credential.
 * - TOTP material: `otpauth://` enrolment URIs, bare base32 seeds, and 6-digit
 *   codes. This one enforces an EXISTING invariant rather than adding a new
 *   one — apps/admin/CLAUDE.md invariant 6 says the otpauth URI must never be
 *   sent to any external service, and an error tracker is exactly that. The
 *   URI reaches this app (`EnrollResponse.otpauth_url`, rendered to a QR
 *   client-side in LoginPage), so an unhandled render error during enrolment is
 *   a real path by which it could have left the browser.
 * - Email addresses — admin logins.
 * - URL query strings, keeping host and path.
 * - League entry codes (`/by-code/<code>`, `?code=`).
 *
 * ## What is KEPT, on purpose
 *
 * - Wallet addresses (`0x` + 40 hex) and Privy DIDs (`did:privy:...`). This is
 *   the debugging value and the reason to run error tracking at all: identity
 *   in this system IS the DID (root CLAUDE.md invariant 1), and the admin panel
 *   exists largely to triage unresolved wallets. Both are pseudonymous public
 *   identifiers, not names, emails or credentials. The legacy PR redacted them;
 *   this port reverses that call deliberately, and the tests pin it so a future
 *   "make it safer" edit cannot quietly undo it.
 * - Transaction hashes, UUIDs and amounts. Not PII, and load-bearing context.
 *
 * ## Philosophy
 *
 * Over-scrub on anything credential-shaped; under-scrub nothing. Where a rule
 * is a judgement call the tie breaks toward redacting, because the browser
 * console and the server logs remain available to a developer who needs the
 * unredacted view. And when scrubbing itself throws, {@link scrubEvent} fails
 * CLOSED — it drops the event rather than risk shipping it unredacted.
 */

interface Redaction {
  pattern: RegExp;
  replacement: string;
}

/**
 * Ordered redaction table. Order matters wherever two rules can match
 * overlapping text; the notes call out the pairs that actually interact.
 */
const REDACTIONS: Redaction[] = [
  // TOTP enrolment URI. FIRST: it contains both a base32 seed and an email
  // label, so letting either of those rules chew it first would leave the rest
  // of the URI standing.
  { pattern: /otpauth:\/\/\S+/gi, replacement: "[OTPAUTH_URI]" },

  // Authorization headers. Before the JWT rule so "Bearer eyJ..." collapses to
  // one clean token, and so non-JWT bearer credentials are caught too.
  {
    pattern: /bearer\s+[A-Za-z0-9\-._~+/]+=*/gi,
    replacement: "Bearer [REDACTED]",
  },

  // JWTs standing alone. "eyJ" is base64 for the `{"` opening a JWT header.
  {
    pattern: /eyJ[A-Za-z0-9_-]{4,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g,
    replacement: "[JWT]",
  },

  // Cookie values and token-ish assignments, matched by NAME rather than by
  // value shape — nothing about an opaque session token's shape is
  // recognisable, but its key is. Covers `lf_admin_session=`, `privy-token=`,
  // `access_token=`, `api_key=`. The 8-character floor keeps it off short
  // config echoes; over-matching something harmless costs nothing.
  {
    pattern:
      /\b([A-Za-z0-9_.-]*(?:session|token|secret|key)[A-Za-z0-9_.-]*)=([^;,&\s"'`]{8,})/gi,
    replacement: "$1=[REDACTED]",
  },

  // Bare TOTP seeds: RFC 4648 base32, uppercase A-Z plus 2-7.
  //
  // Cannot collide with the on-chain hex this file keeps, and there is a test
  // pinning that: wallet addresses arrive in mixed-case EIP-55 and hashes in
  // lowercase, while this rule needs an unbroken uppercase run.
  // SCREAMING_CASE identifiers are safe too — "_" is outside the class, so they
  // split into runs far under the threshold.
  { pattern: /\b[A-Z2-7]{16,}={0,6}\b/g, replacement: "[TOTP_SECRET]" },

  // 6-digit TOTP codes, keyed off the field name that carries them — the admin
  // login posts `{"code":"123456"}`. An unlabelled 6-digit number is left
  // alone: it is far more likely to be an amount or a block height.
  {
    pattern: /\b(code|totp|otp)("?\s*[:=]\s*"?)\d{6}\b/gi,
    replacement: "$1$2[TOTP_CODE]",
  },

  // Admin email addresses. The RFC 5321 cap of 64 on the local part keeps the
  // scan linear on a long run with no "@".
  {
    pattern: /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g,
    replacement: "[EMAIL]",
  },

  // Query strings, host and path preserved: that is the half worth reading, and
  // the half that cannot carry a credential.
  {
    pattern: /((?:https?|wss?):\/\/[^\s"'`?]*)\?[^\s"'`]*/gi,
    replacement: "$1?[QUERY]",
  },

  // League entry codes. The leading [^:...] leaves route TEMPLATES intact
  // (":code" is a parameter name, not a code) — the same trap the Go table
  // documents.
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

/**
 * Runs every rule, in order, over one string. Safe on arbitrary input —
 * non-matching text passes through unchanged.
 */
export function scrubString(input: string): string {
  let out = input;
  for (const { pattern, replacement } of REDACTIONS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

/**
 * Object keys whose VALUE is dropped wholesale wherever the key appears, at any
 * depth. A value-shape rule can only redact what it recognises; a key named
 * `authorization` or `otpauth_url` tells us the value is unsafe whatever its
 * shape — and whatever its TYPE, which is what makes this the only defence
 * against a non-string secret (a Uint8Array seed, a nested response object).
 *
 * `responseData` / `responseText` are here because thrown API errors have
 * historically carried whole response bodies as own-enumerable properties;
 * surfaced as Sentry `extra`, that shipped unscrubbed.
 */
const DROP_KEY_RE =
  /authorization|cookie|password|passwd|secret|api[_-]?key|private[_-]?key|token|totp|otp|otpauth|seed|mnemonic|credential|responseData|responseText/i;

/** Bounds recursion so a pathological payload cannot hang `beforeSend`. */
const MAX_SCRUB_DEPTH = 8;

/**
 * Recursively walks an arbitrary JSON-ish value: drops {@link DROP_KEY_RE}
 * entries, scrubs every string leaf, leaves other primitives alone. Depth- and
 * cycle-guarded.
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
 * Loose, duck-typed breadcrumb shape. Kept independent of `@sentry/react`'s own
 * types so this module has zero dependency on the SDK — see the module doc.
 */
export interface ScrubbableBreadcrumb {
  message?: string;
  data?: Record<string, unknown>;
  [key: string]: unknown;
}

/**
 * Scrubs one breadcrumb before Sentry buffers it (`beforeBreadcrumb`).
 *
 * Console breadcrumbs are disabled outright at the integration level (see
 * `errorTracking.ts`); this is the second line of defence for the breadcrumb
 * types that are kept — and `fetch`/`xhr` breadcrumbs matter here, because
 * every admin API call goes through them.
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
 * Scrubs a full event before it leaves the browser (`beforeSend`).
 *
 * Three things are removed structurally rather than by pattern, because a
 * pattern can only redact what it recognises:
 *
 * - `user` — Sentry's user context, which is where an email or a session id
 *   would end up. Dropped unconditionally.
 * - `request.cookies` / `request.headers` / `request.query_string` — the admin
 *   session cookie and any Authorization header live here. Dropped
 *   unconditionally; the method and a scrubbed URL survive.
 * - `request.data` — request bodies, which on this app include the login
 *   password and the TOTP code.
 *
 * Fails CLOSED: if scrubbing throws for any reason the event is dropped
 * (returns `null`) rather than sent unredacted.
 */
export function scrubEvent(event: ScrubbableEvent): ScrubbableEvent | null {
  try {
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
