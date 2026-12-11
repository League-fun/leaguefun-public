import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  ALLOWED_METRICS,
  isPrivyApiUrl,
  PRIVY_API_HOSTS,
  PRIVY_NETWORK_DETAIL_URLS,
  privyErrorReport,
  type ScrubbableEvent,
  scrubBreadcrumb,
  scrubEvent,
  scrubMetric,
  scrubRecordingEvent,
  scrubReplayEvent,
  scrubString,
} from "./errorScrub";

/**
 * Realistic sample values. None is a real credential: the address is the
 * documented signer EOA, public and on-chain, and the JWT is hand-built with a
 * throwaway signature.
 */
const PRIVY_JWT =
  "eyJhbGciOiJFUzI1NiIsInR5cCI6IkpXVCJ9." +
  "eyJzaWQiOiJjbTdzZXNzaW9uIiwiaXNzIjoicHJpdnkuaW8iLCJzdWIiOiJkaWQ6cHJpdnk6Y203dTFxOGZ2MDAxMSJ9." +
  "3s9Xk1rF6mQpZ2vLnT8bWc0dYhJgAeRu7iOx4KsNlPz";
const WALLET = "0xF87f11BD607Fac8144eb7A3f0696f8b114686820";
const TX_HASH =
  "0x8f2a559e5f0d3a9b0c2d1e4f6a7b8c9d0e1f2a3b4c5d6e7f8091a2b3c4d5e6f7";
const DID = "did:privy:cm7u1q8fv0011l40mabcd1234";
const LEAGUE_UUID = "3f2b1c8e-9d4a-4e6f-8a1b-2c3d4e5f6a7b";
const USER_EMAIL = "ops@league.fun";
const TOTP_SECRET = "JBSWY3DPEHPK3PXPGJQWEZLTORXW4Z3M";
const SESSION_TOKEN = "s8Kd0pQvL3nR7yTgB2mXwZaF6hJcE1uY";

/** Renders every reachable string on an event into one blob, so a test can
 * assert "this value appears nowhere" without hand-walking the structure. */
function flatten(value: unknown, seen = new WeakSet<object>()): string {
  if (typeof value === "string") return value;
  if (value === null || typeof value !== "object") return String(value ?? "");
  if (seen.has(value)) return "";
  seen.add(value);
  return Object.values(value as Record<string, unknown>)
    .map((v) => flatten(v, seen))
    .join(" ");
}

describe("scrubString — credentials that must never leave the browser", () => {
  it("redacts Authorization headers and bearer tokens", () => {
    const got = scrubString(
      `api fetch failed: {"Authorization":"Bearer ${PRIVY_JWT}"}`,
    );
    expect(got).not.toContain(PRIVY_JWT);
    expect(got.toLowerCase()).toContain("bearer [redacted]");
  });

  it("redacts a bearer credential that is not a JWT", () => {
    const got = scrubString("Authorization: Bearer lf_bearer_9c2Ke7RvPqZm4TnW");
    expect(got).not.toContain("lf_bearer_9c2Ke7RvPqZm4TnW");
  });

  it("redacts a bare JWT anywhere in a message", () => {
    const got = scrubString(
      `session restore failed for ${PRIVY_JWT} (expired)`,
    );
    expect(got).not.toContain(PRIVY_JWT);
    expect(got).toContain("[JWT]");
    expect(got).toContain("session restore failed");
  });

  it("redacts the Privy token by name, leaving benign cookies alone", () => {
    const got = scrubString(
      `document.cookie = "privy-token=${SESSION_TOKEN}; theme=dark"`,
    );
    expect(got).not.toContain(SESSION_TOKEN);
    expect(got).toContain("privy-token=[REDACTED]");
    expect(got).toContain("theme=dark");
  });

  // The otpauth URI must never reach an external service, and it does reach
  // this app (EnrollResponse.otpauth_url → QRCode.toDataURL in LoginPage).
  it("redacts the otpauth enrolment URI, which carries both the seed and the login email", () => {
    const got = scrubString(
      `QRCode.toDataURL failed for otpauth://totp/League.fun:${USER_EMAIL}` +
        `?secret=${TOTP_SECRET}&issuer=League.fun`,
    );
    expect(got).not.toContain(TOTP_SECRET);
    expect(got).not.toContain(USER_EMAIL);
    expect(got).not.toContain("otpauth://totp");
    expect(got).toContain("[OTPAUTH_URI]");
  });

  it("redacts a bare base32 TOTP seed", () => {
    const got = scrubString(`enrolment secret ${TOTP_SECRET} rendered`);
    expect(got).not.toContain(TOTP_SECRET);
    expect(got).toContain("[TOTP_SECRET]");
  });

  it("redacts a 6-digit TOTP code posted in a request body", () => {
    const got = scrubString(`POST /auth/verify {"code":"483920"}`);
    expect(got).not.toContain("483920");
    expect(got).toContain("[TOTP_CODE]");
  });

  it("redacts email addresses", () => {
    const got = scrubString(`login rejected for ${USER_EMAIL}`);
    expect(got).not.toContain(USER_EMAIL);
    expect(got).toContain("[EMAIL]");
  });

  it("scans a long run with no @ in linear time", () => {
    // A fixed time limit fails on a slow CI runner, so the test compares
    // growth. On 8 times the input, a linear scan takes about 8 times as long,
    // and the unbounded local part that this guards against takes about 64
    // times as long.
    const fastest = (length: number): number => {
      const input = "a".repeat(length);
      let best = Number.POSITIVE_INFINITY;
      for (let run = 0; run < 3; run++) {
        const started = performance.now();
        expect(scrubString(input)).toBe(input);
        best = Math.min(best, performance.now() - started);
      }
      return best;
    };
    fastest(10_000);
    const small = fastest(25_000);
    const large = fastest(200_000);
    expect(large / small).toBeLessThan(24);
  }, 30_000);

  it("redacts the last 64 characters of an over-long local part", () => {
    // RFC 5321 caps a local part at 64, so a longer one is not an address.
    const got = scrubString(`${"b".repeat(70)}@league.fun`);
    expect(got).toBe(`${"b".repeat(6)}[EMAIL]`);
  });

  it("strips URL query strings but keeps host and path", () => {
    const got = scrubString(
      "GET https://api.league.fun/referrals?access_token=s3cr3tvalue123 -> 500",
    );
    expect(got).not.toContain("s3cr3tvalue123");
    expect(got).toContain("https://api.league.fun/referrals");
    expect(got).toContain("[QUERY]");
    expect(got).toContain("500");
  });

  it("removes card hosted credentials from navigation breadcrumbs and errors", () => {
    const token = "test-hosted-credential-only";
    const url = `https://api.aureahub.com/v1/ramp/card/hosted#${token}`;
    const clientSecret = "cos_testSession_secret_testClientSecret";
    const event = scrubEvent({
      message: `Cannot open ${url}: ${clientSecret}`,
      breadcrumbs: [{ category: "navigation", data: { to: url } }],
      extra: { clientSecret, accessToken: PRIVY_JWT, hostedUrl: url },
    });
    expect(flatten(event)).not.toContain(token);
    expect(flatten(event)).not.toContain(clientSecret);
    expect(flatten(event)).not.toContain(PRIVY_JWT);
    expect(flatten(event)).toContain(
      "https://api.aureahub.com/v1/ramp/card/hosted",
    );
    expect(scrubString(`${url}?return=private`)).not.toContain("private");
    expect(
      scrubString(`https://api.aureahub.com/path?x=private#${token}`),
    ).toBe("https://api.aureahub.com/path?[QUERY]");
  });

  it("redacts league entry codes", () => {
    const got = scrubString("no league for /leagues/by-code/PHX9QT");
    expect(got).not.toContain("PHX9QT");
    expect(got).toContain("/by-code/[REDACTED]");
  });

  it("redacts entry codes in a relative URL and keeps the TOTP rule", () => {
    const got = scrubString("navigate /leagues/abc/draft?code=PHX9QT&x=1");
    expect(got).toBe("navigate /leagues/abc/draft?code=[REDACTED]&x=1");
    expect(scrubString('{"code":"483920"}')).toBe('{"code":"[TOTP_CODE]"}');
  });
});

describe("scrubString — the debugging value that must SURVIVE", () => {
  // The guard against a later "make it safer" edit gutting the reason to run
  // error tracking at all.
  it("keeps wallet addresses and Privy DIDs", () => {
    const got = scrubString(`wallet triage failed for ${WALLET} (user ${DID})`);
    expect(got).toContain(WALLET);
    expect(got).toContain(DID);
  });

  it("keeps transaction hashes, league UUIDs and atomic amounts", () => {
    const got = scrubString(
      `referral row ${LEAGUE_UUID} tx ${TX_HASH} fees_generated 25000000`,
    );
    expect(got).toContain(TX_HASH);
    expect(got).toContain(LEAGUE_UUID);
    expect(got).toContain("25000000");
  });

  // The one place the base32 seed rule could collide with data we keep.
  // Addresses arrive in mixed-case EIP-55 and hashes in lowercase, so neither
  // can satisfy an unbroken uppercase run — a property of how the values are
  // rendered, hence a test rather than a comment.
  it("does not let the TOTP seed rule eat on-chain hex", () => {
    for (const value of [WALLET, TX_HASH]) {
      expect(scrubString(value)).not.toContain("[TOTP_SECRET]");
    }
  });

  it("leaves gin route templates intact", () => {
    // The Go side sends these as tags and the browser sees them in API error
    // text. ":code" is a parameter name, not an entry code.
    for (const template of [
      "/leagues/by-code/:code",
      "/leagues/:league_id/join",
    ]) {
      expect(scrubString(template)).toBe(template);
    }
  });
});

describe("scrubEvent — structural redaction no pattern can do", () => {
  function realisticEvent(): ScrubbableEvent {
    return {
      message: `api request failed for ${DID} (${USER_EMAIL})`,
      user: { id: DID, email: USER_EMAIL, ip_address: "203.0.113.44" },
      request: {
        url: "https://api.league.fun/auth/verify",
        method: "POST",
        query_string: `access_token=${SESSION_TOKEN}`,
        cookies: `privy-token=${SESSION_TOKEN}`,
        headers: { Authorization: `Bearer ${PRIVY_JWT}` },
        data: `{"code":"483920","email":"${USER_EMAIL}"}`,
      },
      exception: {
        values: [
          {
            type: "ApiError",
            value: `HTTP 500 for Bearer ${PRIVY_JWT}`,
            stacktrace: {
              frames: [
                {
                  function: "totpActivate",
                  filename: "src/lib/api.ts",
                  vars: {
                    wallet: WALLET,
                    authorization: `Bearer ${PRIVY_JWT}`,
                    otpauth_url: `otpauth://totp/x?secret=${TOTP_SECRET}`,
                  },
                },
              ],
            },
          },
        ],
      },
      breadcrumbs: [
        {
          message: `fetch /referrals?token=${SESSION_TOKEN}`,
          data: { cookie: `privy-token=${SESSION_TOKEN}` },
        },
      ],
      extra: {
        responseData: { email: USER_EMAIL, secret: TOTP_SECRET },
        league: { id: LEAGUE_UUID, creator: WALLET, entry_fee: 5000000 },
      },
      tags: { route: "/leagues/:league_id/join", status: "500" },
    };
  }

  it("removes every credential anywhere in the event", () => {
    const out = scrubEvent(realisticEvent());
    expect(out).not.toBeNull();

    const flat = flatten(out);
    for (const secret of [
      PRIVY_JWT,
      USER_EMAIL,
      TOTP_SECRET,
      SESSION_TOKEN,
      "483920",
      "203.0.113.44",
    ]) {
      expect(flat).not.toContain(secret);
    }
  });

  it("drops user context and the request's headers, cookies, query string and body outright", () => {
    const out = scrubEvent(realisticEvent());
    expect(out?.user).toBeUndefined();
    expect(out?.request?.headers).toBeUndefined();
    expect(out?.request?.cookies).toBeUndefined();
    expect(out?.request?.query_string).toBeUndefined();
    expect(out?.request?.data).toBeUndefined();
    // The useful half survives.
    expect(out?.request?.method).toBe("POST");
    expect(out?.request?.url).toContain("api.league.fun");
  });

  it("drops values by key name, whatever their type or nesting", () => {
    const out = scrubEvent(realisticEvent());
    const frame = out?.exception?.values?.[0]?.stacktrace?.frames?.[0] as
      | Record<string, unknown>
      | undefined;
    const vars = frame?.vars as Record<string, unknown> | undefined;

    expect(vars?.authorization).toBe("[REDACTED]");
    expect(vars?.otpauth_url).toBe("[REDACTED]");
    expect(out?.extra?.responseData).toBe("[REDACTED]");
    // But a benign var in the same map is untouched.
    expect(vars?.wallet).toBe(WALLET);
  });

  it("keeps the debugging context", () => {
    const flat = flatten(scrubEvent(realisticEvent()));
    expect(flat).toContain(WALLET);
    expect(flat).toContain(DID);
    expect(flat).toContain(LEAGUE_UUID);
    expect(flat).toContain("5000000");
    expect(flat).toContain("/leagues/:league_id/join");
    expect(flat).toContain("totpActivate");
  });

  it("fails CLOSED when scrubbing itself throws", () => {
    // A throwing getter is the realistic hostile event. Dropping it beats
    // shipping it unredacted.
    const hostile = {
      get message(): string {
        throw new Error("boom");
      },
    } as unknown as ScrubbableEvent;

    expect(scrubEvent(hostile)).toBeNull();
  });

  it("terminates on cyclic and pathologically deep payloads", () => {
    const cyclic: Record<string, unknown> = { jwt: PRIVY_JWT };
    cyclic.self = cyclic;

    let deep: Record<string, unknown> = { jwt: PRIVY_JWT };
    for (let i = 0; i < 200; i += 1) deep = { next: deep };

    const out = scrubEvent({ extra: { cyclic, deep } });
    expect(out).not.toBeNull();
    expect(flatten(out)).not.toContain(PRIVY_JWT);
  });
});

describe("scrubEvent — wallet extension noise", () => {
  it.each([
    [{ code: 4900, message: "Message channel disconnected" }],
    [
      {
        code: 4900,
        message: "The provider is disconnected from all chains.",
        stack: "Error: x\n    at chrome-extension://abc/content-script.js:1:2",
      },
    ],
  ])("drops a rejected EIP-1193 disconnect object", (rejected) => {
    expect(scrubEvent({ extra: { __serialized__: rejected } })).toBeNull();
  });

  it("keeps a rejected object with any other code", () => {
    const event = { extra: { __serialized__: { code: 4001, message: "no" } } };
    expect(scrubEvent(event)).not.toBeNull();
  });

  it("keeps an event with no rejected object", () => {
    expect(scrubEvent({ extra: { code: 4900 } })).not.toBeNull();
  });
});

describe("scrubEvent — transactions", () => {
  it("redacts entry codes in the transaction name and its child spans", () => {
    const got = scrubEvent({
      type: "transaction",
      transaction: "/leagues/by-code/PHX9QT",
      spans: [
        {
          op: "http.client",
          description: "GET https://api.league.fun/leagues/by-code/PHX9QT",
          data: { url: "https://api.league.fun/leagues/by-code/PHX9QT" },
        },
      ],
    });
    expect(flatten(got)).not.toContain("PHX9QT");
    expect(got?.transaction).toBe("/leagues/by-code/[REDACTED]");
    expect(flatten(got?.spans)).toContain("http.client");
  });
});

describe("session replay", () => {
  it("scrubs URLs in navigation and request frames", () => {
    const got = scrubRecordingEvent({
      type: 5,
      data: {
        tag: "breadcrumb",
        payload: {
          category: "navigation",
          data: { from: "/", to: "/leagues/abc/draft?code=PHX9QT" },
        },
      },
    });
    expect(flatten(got)).not.toContain("PHX9QT");
    expect(flatten(got)).toContain("/leagues/abc/draft");
  });

  it("scrubs the page URLs of a replay event and passes other events", () => {
    const got = scrubReplayEvent({
      type: "replay_event",
      urls: ["https://league.fun/leagues/abc/draft?code=PHX9QT"],
    });
    expect(flatten(got)).not.toContain("PHX9QT");
    const error = { message: "x" };
    expect(scrubReplayEvent(error)).toBe(error);
  });
});

/** A replay request span as `@sentry/replay` builds it. */
function requestSpan({
  op = "resource.fetch",
  url = "https://auth.privy.io/api/v1/oauth/authenticate",
  statusCode,
  request,
  response,
}: {
  op?: string;
  url?: string;
  statusCode: number;
  request?: unknown;
  response?: unknown;
}) {
  return {
    type: 5,
    timestamp: 1,
    data: {
      tag: "performanceSpan",
      payload: {
        op,
        description: url,
        startTimestamp: 1,
        endTimestamp: 2,
        data: { method: "POST", statusCode, request, response },
      },
    },
  };
}

interface SpanData {
  method?: string;
  statusCode?: number;
  request?: unknown;
  response?: { body?: unknown; [key: string]: unknown };
}

function spanData(frame: unknown): SpanData | undefined {
  return (frame as { data?: { payload?: { data?: SpanData } } } | null)?.data
    ?.payload?.data;
}

/** A Privy OAuth request body, as the SDK records it. */
const PRIVY_REQUEST = {
  headers: { "content-type": "application/json", accept: "application/json" },
  size: 799,
  body: {
    authorization_code: "oauth-code-4f9a",
    code_verifier: "pkce-verifier-77b1",
    state_code: "state-31c2",
  },
};

/** The credentials a Privy authenticate response carries. */
const PRIVY_CREDENTIALS = {
  token: PRIVY_JWT,
  refresh_token: SESSION_TOKEN,
  identity_token: PRIVY_JWT,
  user: { id: DID, linked_accounts: [{ address: USER_EMAIL }] },
};

describe("session replay request detail", () => {
  it("drops a Privy success body, the request body and every header", () => {
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode: 200,
        request: PRIVY_REQUEST,
        response: {
          headers: { "content-type": "application/json" },
          size: 2048,
          body: PRIVY_CREDENTIALS,
        },
      }),
    );
    const data = spanData(got);
    expect(data?.request).toEqual({ size: 799 });
    expect(data?.response).toEqual({ size: 2048 });
    for (const secret of [
      SESSION_TOKEN,
      "oauth-code-4f9a",
      "pkce-verifier-77b1",
      "state-31c2",
      "application/json",
      USER_EMAIL,
      DID,
    ]) {
      expect(flatten(got)).not.toContain(secret);
    }
    expect(data?.statusCode).toBe(200);
    expect(data?.method).toBe("POST");
  });

  it.each([
    ["a parsed body", { error: "Origin not allowed", code: "invalid_origin" }],
    ["a string body", '{"error":"Origin not allowed","code":"invalid_origin"}'],
  ])("keeps only error and code of a Privy 403 with %s", (_, body) => {
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode: 403,
        request: PRIVY_REQUEST,
        response: {
          headers: { "content-type": "application/json" },
          size: 81,
          body,
        },
      }),
    );
    expect(spanData(got)?.response).toEqual({
      size: 81,
      body: { error: "Origin not allowed", code: "invalid_origin" },
    });
    expect(spanData(got)?.request).toEqual({ size: 799 });
  });

  it("drops credential fields from a Privy error body", () => {
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode: 401,
        response: {
          size: 500,
          body: {
            error: "Invalid",
            code: "invalid_token",
            ...PRIVY_CREDENTIALS,
          },
        },
      }),
    );
    expect(spanData(got)?.response?.body).toEqual({
      error: "Invalid",
      code: "invalid_token",
    });
    expect(flatten(got)).not.toContain(SESSION_TOKEN);
    expect(flatten(got)).not.toContain(USER_EMAIL);
  });

  it("scrubs and caps the kept fields", () => {
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode: 400,
        response: {
          size: 900,
          body: {
            error: `No account for ${USER_EMAIL}`,
            code: "x".repeat(500),
          },
        },
      }),
    );
    const body = spanData(got)?.response?.body as Record<string, string>;
    expect(body.error).toBe("No account for [EMAIL]");
    expect(body.code).toHaveLength(200);
  });

  it.each([
    ["malformed JSON", '{"error":"Origin not allowed",'],
    ["plain text", "Forbidden"],
    ["a JSON array", ["invalid_origin"]],
    ["no error field", { detail: "nope", token: SESSION_TOKEN }],
    ["non-string fields", { error: { token: SESSION_TOKEN }, code: 403 }],
  ])("drops a Privy error body with %s", (_, body) => {
    const got = scrubRecordingEvent(
      requestSpan({ statusCode: 403, response: { size: 81, body } }),
    );
    expect(spanData(got)?.response).toEqual({ size: 81 });
  });

  it("keeps no body for a failed request to any other host", () => {
    const got = scrubRecordingEvent(
      requestSpan({
        url: "https://api.league.fun/auth/register",
        statusCode: 403,
        request: { headers: { accept: "*/*" }, size: 10, body: { a: 1 } },
        response: { size: 81, body: { error: "x", code: "y" } },
      }),
    );
    expect(spanData(got)?.request).toEqual({ size: 10 });
    expect(spanData(got)?.response).toEqual({ size: 81 });
  });

  it("keeps the size and warnings of a span the allowlist skipped", () => {
    const skipped = {
      headers: {},
      size: 81,
      _meta: { warnings: ["URL_SKIPPED"] },
    };
    const kept = { size: 81, _meta: { warnings: ["URL_SKIPPED"] } };
    const got = scrubRecordingEvent(
      requestSpan({
        op: "resource.xhr",
        url: "https://api.league.fun/leagues",
        statusCode: 200,
        request: skipped,
        response: skipped,
      }),
    );
    expect(spanData(got)?.request).toEqual(kept);
    expect(spanData(got)?.response).toEqual(kept);
    expect(flatten(got)).toContain("https://api.league.fun/leagues");
  });

  it.each([
    ["error and code", { error: "Origin not allowed", code: "invalid_origin" }],
    ["message only", { message: "Origin not allowed" }],
    ["type and message", { type: "client_error", message: "Invalid origin" }],
    [
      "all four",
      { type: "t", message: "m", error: "e", code: "c", token: SESSION_TOKEN },
    ],
  ])("keeps the Privy error fields of a body with %s", (_, body) => {
    const got = scrubRecordingEvent(
      requestSpan({ statusCode: 403, response: { size: 81, body } }),
    );
    const { token: _token, ...kept } = body as Record<string, string>;
    expect(spanData(got)?.response).toEqual({ size: 81, body: kept });
  });

  it("caps each kept field at 200 characters", () => {
    const long = "y".repeat(500);
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode: 400,
        response: { size: 900, body: { message: long, type: long } },
      }),
    );
    const body = spanData(got)?.response?.body as Record<string, string>;
    expect(body.message).toHaveLength(200);
    expect(body.type).toHaveLength(200);
  });

  it.each([201, 204, 299, 399])("keeps no body at status %i", (statusCode) => {
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode,
        response: {
          size: 81,
          body: { error: "x", code: "y", ...PRIVY_CREDENTIALS },
        },
      }),
    );
    expect(spanData(got)?.response).toEqual({ size: 81 });
  });

  it.each([
    ["missing", undefined],
    ["a string", "403"],
  ])("keeps no body when the status is %s", (_, statusCode) => {
    const frame = requestSpan({
      statusCode: 0,
      response: { size: 81, body: { error: "x", code: "y" } },
    });
    (frame.data.payload.data as Record<string, unknown>).statusCode =
      statusCode;
    const got = scrubRecordingEvent(frame);
    expect(spanData(got)?.response).toEqual({ size: 81 });
  });

  /** A frame of an unknown shape that carries a Privy request and response. */
  function unknownFrame(tag: string, op: string, extra: object = {}) {
    return {
      type: 5,
      timestamp: 1,
      data: {
        tag,
        payload: {
          op,
          description: "https://auth.privy.io/api/v1/oauth/authenticate",
          requestBody: PRIVY_REQUEST.body,
          data: {
            method: "POST",
            statusCode: 200,
            request: PRIVY_REQUEST,
            response: { headers: { a: "b" }, size: 9, body: PRIVY_CREDENTIALS },
            ...extra,
          },
        },
      },
    };
  }

  it.each([
    ["an unknown op", unknownFrame("performanceSpan", "resource.http")],
    ["an unknown tag", unknownFrame("networkSpan", "resource.fetch")],
    [
      "an extra data key",
      unknownFrame("performanceSpan", "resource.fetch", {
        requestBody: PRIVY_REQUEST.body,
        user: PRIVY_CREDENTIALS.user,
      }),
    ],
  ])("keeps no body and no header for %s", (_, frame) => {
    const got = scrubRecordingEvent(frame);
    expect(spanData(got)).toEqual({
      method: "POST",
      statusCode: 200,
      request: { size: 799 },
      response: { size: 9 },
    });
    for (const secret of [
      "oauth-code-4f9a",
      "pkce-verifier-77b1",
      "state-31c2",
      "application/json",
      SESSION_TOKEN,
      DID,
    ]) {
      expect(flatten(got)).not.toContain(secret);
    }
  });

  it("limits a request-op frame with no data", () => {
    const got = scrubRecordingEvent({
      type: 5,
      data: {
        tag: "performanceSpan",
        payload: {
          op: "resource.xhr",
          description: "https://x.test/",
          body: "s",
        },
      },
    });
    expect(flatten(got)).not.toContain('"s"');
    expect(spanData(got)).toEqual({});
  });

  it("drops the frame when the span is malformed", () => {
    const got = scrubRecordingEvent(
      requestSpan({
        statusCode: 403,
        response: {
          get body() {
            throw new Error("boom");
          },
        },
      }),
    );
    expect(got).toBeNull();
  });
});

describe("Privy hosts", () => {
  const allowed = (url: string) =>
    PRIVY_NETWORK_DETAIL_URLS.some((pattern) => pattern.test(url));

  it("allowlists exactly the hosts the scrubber treats as Privy", () => {
    expect(PRIVY_NETWORK_DETAIL_URLS).toHaveLength(PRIVY_API_HOSTS.length);
    const urls = [
      ...PRIVY_API_HOSTS.map((host) => `https://${host}/api/v1/sessions`),
      "https://auth.privy.io.example.com/api/v1/sessions",
      "https://example.com/?next=https://auth.privy.io/",
      "https://evil-auth.privy.io/api/v1/sessions",
      "http://auth.privy.io/api/v1/sessions",
      "https://api.league.fun/auth/register",
      "https://mainnet.rpc.privy.systems/",
    ];
    for (const url of urls) {
      expect([url, allowed(url)]).toEqual([url, isPrivyApiUrl(url)]);
    }
    for (const host of PRIVY_API_HOSTS) {
      expect(allowed(`https://${host}/api/v1/sessions`)).toBe(true);
    }
  });
});

describe("privyErrorReport", () => {
  it("holds only the flow and the code", () => {
    const got = privyErrorReport("login", "invalid_data");
    expect(got?.error.message).toBe("Privy login failed: invalid_data");
    expect(got?.error.name).toBe("PrivyFlowError");
    expect(Object.keys(got?.error ?? {})).toEqual(["name"]);
    expect(got).toMatchObject({ flow: "login", code: "invalid_data" });
  });

  it("replaces a value that is not a Privy code", () => {
    for (const code of [PRIVY_JWT, `x ${USER_EMAIL}`, 403, undefined, {}]) {
      const got = privyErrorReport("create_wallet", code);
      expect(got?.code).toBe("unknown");
      expect(got?.error.message).toBe("Privy create_wallet failed: unknown");
    }
  });

  it("keeps the app's own wallet-creation codes", () => {
    // `PrivyRuntime` sends these, and its test mocks the reporter.
    for (const code of [
      "evm_setup_failed",
      "solana_setup_failed",
      "evm_creator_not_started",
    ]) {
      expect(privyErrorReport("create_wallet", code)?.code).toBe(code);
    }
  });

  it("skips a player's own exit", () => {
    expect(privyErrorReport("login", "exited_auth_flow")).toBeNull();
    expect(privyErrorReport("link", "exited_link_flow")).toBeNull();
    expect(privyErrorReport("login", "oauth_user_denied")).toBeNull();
  });

  it("skips an account that another user holds", () => {
    expect(privyErrorReport("link", "linked_to_another_user")).toBeNull();
  });

  it("keeps invalid_credentials, which a failed OAuth sign-in also sends", () => {
    expect(privyErrorReport("login", "invalid_credentials")?.code).toBe(
      "invalid_credentials",
    );
  });
});

describe("scrubBreadcrumb", () => {
  it("scrubs the message and the data payload", () => {
    const got = scrubBreadcrumb({
      message: `xhr POST /auth/login {"email":"${USER_EMAIL}"}`,
      data: {
        url: `https://api.league.fun/audit?token=${SESSION_TOKEN}`,
        cookie: `privy-token=${SESSION_TOKEN}`,
        status_code: 500,
      },
    });

    expect(got.message).not.toContain(USER_EMAIL);
    expect(flatten(got.data)).not.toContain(SESSION_TOKEN);
    // Non-string primitives pass through: a scrubbed status code would make
    // the breadcrumb useless.
    expect(got.data?.status_code).toBe(500);
  });
});

describe("scrubMetric", () => {
  const base = { type: "counter", value: 1 };

  it("keeps a metric on the allow-list", () => {
    for (const name of ALLOWED_METRICS) {
      expect(scrubMetric({ ...base, name })?.name).toBe(name);
    }
  });

  it("drops a metric whose name is not on the allow-list", () => {
    expect(scrubMetric({ ...base, name: "join.paid" })).toBeNull();
  });

  it("drops the user attributes the SDK adds and keeps the rest", () => {
    const got = scrubMetric({
      ...base,
      name: "draft.team_emptied_by_hand",
      attributes: {
        removals: 5,
        "user.id": DID,
        "user.email": USER_EMAIL,
        "user.name": "someone",
        "sentry.environment": "mainnet",
        "sentry.release": "abc123",
        wallet: WALLET,
      },
    });

    expect(got?.attributes).toEqual({
      removals: 5,
      "sentry.environment": "mainnet",
      "sentry.release": "abc123",
    });
    expect(flatten(got)).not.toContain(DID);
    expect(flatten(got)).not.toContain(WALLET);
  });

  it("fails closed when the attributes cannot be read", () => {
    const hostile = {
      ...base,
      name: "draft.team_completed",
      get attributes(): Record<string, unknown> {
        throw new Error("boom");
      },
    };
    expect(scrubMetric(hostile)).toBeNull();
  });
});

/** Walks up from the test's working directory: `import.meta.url` is an http
 * URL under jsdom. */
function repoFile(relative: string): string {
  let dir = process.cwd();
  for (;;) {
    const candidate = join(dir, relative);
    if (existsSync(candidate)) return candidate;
    const parent = join(dir, "..");
    if (parent === dir) {
      throw new Error(`${relative} not found above ${process.cwd()}`);
    }
    dir = parent;
  }
}

describe("the metric allow-list and its runbook", () => {
  it("names every allowed metric in deploy/sentry/README.md", () => {
    const readme = readFileSync(repoFile("deploy/sentry/README.md"), "utf8");
    for (const name of ALLOWED_METRICS) {
      expect(readme, `README does not mention ${name}`).toContain(
        `\`${name}\``,
      );
    }
  });
});
