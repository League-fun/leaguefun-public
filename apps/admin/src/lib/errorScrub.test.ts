import { describe, expect, it } from "vitest";
import {
  type ScrubbableEvent,
  scrubBreadcrumb,
  scrubEvent,
  scrubString,
} from "./errorScrub";

/**
 * Realistic sample values, shaped exactly like the real thing. None is a real
 * credential: the address is the documented SIGNER EOA (public, on-chain), the
 * JWT is hand-built with a throwaway signature.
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
const ADMIN_EMAIL = "ops@league.fun";
const TOTP_SECRET = "JBSWY3DPEHPK3PXPGJQWEZLTORXW4Z3M";
const SESSION_TOKEN = "s8Kd0pQvL3nR7yTgB2mXwZaF6hJcE1uY";

/** Renders every reachable string on an event into one blob, so a test can
 * assert "this value appears nowhere" without hand-walking the structure —
 * which is what catches a field nobody remembered to check. */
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
      `admin fetch failed: {"Authorization":"Bearer ${PRIVY_JWT}"}`,
    );
    expect(got).not.toContain(PRIVY_JWT);
    expect(got.toLowerCase()).toContain("bearer [redacted]");
  });

  it("redacts a bearer credential that is not a JWT", () => {
    const got = scrubString("Authorization: Bearer lf_admin_9c2Ke7RvPqZm4TnW");
    expect(got).not.toContain("lf_admin_9c2Ke7RvPqZm4TnW");
  });

  it("redacts a bare JWT anywhere in a message", () => {
    const got = scrubString(
      `session restore failed for ${PRIVY_JWT} (expired)`,
    );
    expect(got).not.toContain(PRIVY_JWT);
    expect(got).toContain("[JWT]");
    expect(got).toContain("session restore failed");
  });

  it("redacts the admin session cookie by name, leaving benign cookies alone", () => {
    const got = scrubString(
      `document.cookie = "lf_admin_session=${SESSION_TOKEN}; theme=dark"`,
    );
    expect(got).not.toContain(SESSION_TOKEN);
    expect(got).toContain("lf_admin_session=[REDACTED]");
    expect(got).toContain("theme=dark");
  });

  // CLAUDE.md invariant 6: the otpauth URI must never be sent to any external
  // service. An error tracker is exactly that, and the URI genuinely reaches
  // this app (EnrollResponse.otpauth_url → QRCode.toDataURL in LoginPage), so
  // this rule enforces an existing invariant rather than inventing a new one.
  it("redacts the otpauth enrolment URI, which carries both the seed and the admin email", () => {
    const got = scrubString(
      `QRCode.toDataURL failed for otpauth://totp/League.fun:${ADMIN_EMAIL}` +
        `?secret=${TOTP_SECRET}&issuer=League.fun`,
    );
    expect(got).not.toContain(TOTP_SECRET);
    expect(got).not.toContain(ADMIN_EMAIL);
    expect(got).not.toContain("otpauth://totp");
    expect(got).toContain("[OTPAUTH_URI]");
  });

  it("redacts a bare base32 TOTP seed", () => {
    const got = scrubString(`enrolment secret ${TOTP_SECRET} rendered`);
    expect(got).not.toContain(TOTP_SECRET);
    expect(got).toContain("[TOTP_SECRET]");
  });

  it("redacts a 6-digit TOTP code posted in a request body", () => {
    const got = scrubString(`POST /admin/auth/totp/verify {"code":"483920"}`);
    expect(got).not.toContain("483920");
    expect(got).toContain("[TOTP_CODE]");
  });

  it("redacts admin email addresses", () => {
    const got = scrubString(`login rejected for ${ADMIN_EMAIL}`);
    expect(got).not.toContain(ADMIN_EMAIL);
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
      "GET https://admin.league.fun/api/admin/referrals?access_token=s3cr3tvalue123 -> 500",
    );
    expect(got).not.toContain("s3cr3tvalue123");
    expect(got).toContain("https://admin.league.fun/api/admin/referrals");
    expect(got).toContain("[QUERY]");
    expect(got).toContain("500");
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
  // These assertions are the guard against a future "make it safer" edit
  // quietly gutting the reason to run error tracking at all.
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

  // The one place the base32 seed rule could plausibly collide with data we
  // keep. Addresses arrive in mixed-case EIP-55 and hashes in lowercase, so
  // neither can satisfy an unbroken-uppercase run — but that is an invariant of
  // how the values are rendered, so it gets a test rather than a comment.
  it("does not let the TOTP seed rule eat on-chain hex", () => {
    for (const value of [WALLET, TX_HASH]) {
      expect(scrubString(value)).not.toContain("[TOTP_SECRET]");
    }
  });

  it("leaves gin route templates intact", () => {
    // The Go side sends these as tags; the browser sees them in API error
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
      message: `admin request failed for ${DID} (${ADMIN_EMAIL})`,
      user: { id: DID, email: ADMIN_EMAIL, ip_address: "203.0.113.44" },
      request: {
        url: "https://admin.league.fun/api/admin/auth/totp/verify",
        method: "POST",
        query_string: `access_token=${SESSION_TOKEN}`,
        cookies: `lf_admin_session=${SESSION_TOKEN}`,
        headers: { Authorization: `Bearer ${PRIVY_JWT}` },
        data: `{"code":"483920","email":"${ADMIN_EMAIL}"}`,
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
          message: `fetch /api/admin/referrals?token=${SESSION_TOKEN}`,
          data: { cookie: `lf_admin_session=${SESSION_TOKEN}` },
        },
      ],
      extra: {
        responseData: { email: ADMIN_EMAIL, secret: TOTP_SECRET },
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
      ADMIN_EMAIL,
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
    expect(out?.request?.url).toContain("admin.league.fun");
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
    // A getter that throws is the realistic version of "something on this event
    // is hostile". Dropping the event beats shipping it unredacted.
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

describe("scrubBreadcrumb", () => {
  it("scrubs the message and the data payload", () => {
    const got = scrubBreadcrumb({
      message: `xhr POST /admin/auth/login {"email":"${ADMIN_EMAIL}"}`,
      data: {
        url: `https://admin.league.fun/api/admin/audit?token=${SESSION_TOKEN}`,
        cookie: `lf_admin_session=${SESSION_TOKEN}`,
        status_code: 500,
      },
    });

    expect(got.message).not.toContain(ADMIN_EMAIL);
    expect(flatten(got.data)).not.toContain(SESSION_TOKEN);
    // Non-string primitives pass through unchanged — a scrubbed status code
    // would make the breadcrumb useless.
    expect(got.data?.status_code).toBe(500);
  });
});
