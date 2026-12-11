import { ApiError } from "./api/client.ts";

/**
 * Single-use codes that grant the PRO badge (docs/DECISIONS.md, 2026-11-26).
 * `apps/api/pkg/procode` is the authority. `normalizeProCode` mirrors its
 * `Normalize`, so the redeem form can refuse a typo without a request, and
 * `proCode.test.ts` pins the two to the same cases.
 */

const ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PREFIX = "PRO";
const BODY_LENGTH = 10;

/** The query parameter a contest link carries: `/redeem?code=PRO-…`. */
export const PRO_CODE_PARAM = "code";

/** What a PRO code gives, above every redeem form. */
export const PRO_CODE_PITCH =
  "Enter the code you received. PRO unlocks more features, boosted XP and a special XP allocation.";

/**
 * The stored form of what a player typed, or null when it cannot be a code.
 * Case, spaces, dashes and the prefix are optional. O reads as 0 and I or L
 * as 1, because a player copies a code by eye.
 */
export function normalizeProCode(input: string): string | null {
  let compact = input.trim().toUpperCase().replace(/[\s-]/g, "");
  if (compact.length === PREFIX.length + BODY_LENGTH) {
    if (!compact.startsWith(PREFIX)) return null;
    compact = compact.slice(PREFIX.length);
  }
  if (compact.length !== BODY_LENGTH) return null;
  const body = compact.replace(/O/g, "0").replace(/[IL]/g, "1");
  for (const c of body) if (!ALPHABET.includes(c)) return null;
  return `${PREFIX}-${body.slice(0, 5)}-${body.slice(5)}`;
}

export type ProCodeRefusal =
  | "invalid"
  | "not_found"
  | "redeemed"
  | "revoked"
  | "already_pro"
  | "rate_limited"
  | "unknown";

/** What a failed redeem means, from the API's machine code. */
export function proCodeRefusal(error: unknown): ProCodeRefusal {
  if (!(error instanceof ApiError)) return "unknown";
  switch (error.code) {
    case "invalid_code":
      return "invalid";
    case "code_not_found":
      return "not_found";
    case "code_redeemed":
      return "redeemed";
    case "code_revoked":
      return "revoked";
    case "already_pro":
      return "already_pro";
    case "rate_limited":
      return "rate_limited";
    default:
      return error.status === 429 ? "rate_limited" : "unknown";
  }
}
