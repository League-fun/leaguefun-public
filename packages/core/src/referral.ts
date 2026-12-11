import type { ReferralCodeCheck } from "./api/types.ts";

/**
 * Referrals. A signup that loses its referral code mid-OAuth is a referrer who
 * never gets paid. Everything here keeps the code alive from "visitor
 * typed it" to "POST /auth/register carried it".
 *
 * Core owns the decisions (normalization, validity messages, tier math, what
 * to persist); the host app injects the storage (`InviteStore`). This package
 * is DOM-free, so no `localStorage` here.
 */

/**
 * Canonical form of a referral code: trimmed, upper-cased. The backend's shape
 * check (`referral.IsValidCodeShape`, Crockford base32) accepts upper case
 * only, so normalize before storage, verify and register.
 */
export function normalizeReferralCode(raw: string): string {
  return raw.trim().toUpperCase();
}

/**
 * Player-facing message for a failed code check. The `reason` strings are the
 * backend's vocabulary (`VerifyReferralCodeResponse`); the words live here so
 * every surface explains a bad code the same way. Null for a valid check.
 */
export function referralCheckMessage(check: ReferralCodeCheck): string | null {
  if (check.valid) return null;
  switch (check.reason) {
    case "invalid_referrer_code":
      return "Invalid code format. Please enter a valid referral code.";
    case "unknown_referrer_code":
      return "This referral code doesn't exist. Please enter a valid one.";
    case "self_referral":
      return "You can't use your own code. Enter a different referral code.";
    case "referrer_code_frozen":
      return "This referral code is no longer active. Please enter a valid one.";
    default:
      return "Invalid code. Please enter a valid referral code.";
  }
}

/**
 * Player-facing message for a refused POST /users/self/referrer. `error` is
 * the thrown `ApiError` message, which carries the backend's code.
 */
export function setReferrerErrorMessage(error: string): string {
  switch (error) {
    case "invalid_referrer_code":
    case "unknown_referrer_code":
    case "self_referral":
    case "referrer_code_frozen":
      return (
        referralCheckMessage({
          valid: false,
          reason: error,
          referrer_username: null,
        }) ?? ""
      );
    case "referrer_already_set":
      return "Your account already has a referrer.";
    case "invited_player":
      return "You signed up with an invite code, so you cannot add a referral code.";
    case "invite_code_signup_only":
      return "This is an invite code. Invite codes work only when you sign up. Enter a referral code.";
    default:
      return "Could not save the code. Try again.";
  }
}

/**
 * The shareable join link for a code. `origin` is injected so dev and preview
 * builds produce links that work there.
 */
export function referralShareLink(code: string, origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}/join?ref=${encodeURIComponent(normalizeReferralCode(code))}`;
}

/**
 * Whether the player already signed up with a code: a referral code or a free
 * invite code. A player signs up with one code, and an invited player cannot
 * add a referral code later (docs/DECISIONS.md, 2026-11-21). undefined is a
 * profile that has not loaded, or an API that predates `has_referrer`.
 */
export function hasSignupCode(
  self: { has_referrer?: boolean; invited?: boolean } | null | undefined,
): boolean | undefined {
  if (self?.has_referrer === undefined) return undefined;
  return self.has_referrer || self.invited === true;
}

/**
 * The shareable link for a free Reward Hub invite code. A premium code keeps
 * `?ref=`; the server tells the two apart by the code's length.
 */
export function inviteShareLink(code: string, origin: string): string {
  const base = origin.replace(/\/+$/, "");
  return `${base}/join?invite=${encodeURIComponent(normalizeReferralCode(code))}`;
}

/**
 * The storage seam the invite flow needs, implemented by the host app. On web
 * it must be localStorage, not sessionStorage: Safari and iOS drop
 * sessionStorage across the full-page OAuth round-trip to x.com, which orphans
 * the signup. Implementations must swallow storage failures, so private mode
 * degrades to "code not remembered" rather than throwing in a render.
 *
 *  - The pending code is the attribution payload. Written when a visitor
 *    lands on /join?ref=…, read at registration, cleared once consumed
 *    (success or 409) so it cannot attach to a later signup.
 */
export interface InviteStore {
  readPendingCode(): string | null;
  /** Persist a code (normalized by the caller via `normalizeReferralCode`). */
  writePendingCode(code: string): void;
  clearPendingCode(): void;
}

/**
 * Capture a code for later attribution. Returns the normalized code stored, or
 * null when there was nothing to store. Every capture point uses it, so each one normalizes
 * the same way.
 */
export function capturePendingReferral(
  store: InviteStore,
  raw: string | null | undefined,
): string | null {
  if (!raw) return null;
  const code = normalizeReferralCode(raw);
  if (code.length === 0) return null;
  store.writePendingCode(code);
  return code;
}

/**
 * The referral fee ladder: what share of the platform's 5% fee the referrer
 * earns, by how many players they brought in.
 *
 * The current split for a signed-in referrer comes from the API
 * (`ReferralStatus.current_split_bps`), which is authoritative. This table
 * only draws the ladder and the next rung.
 */
export interface ReferralTier {
  minReferees: number;
  /** null = no upper bound (the top tier). */
  maxReferees: number | null;
  /** Share of the platform fee, in percent. */
  feePercent: number;
}

export const REFERRAL_TIERS: readonly ReferralTier[] = [
  { minReferees: 0, maxReferees: 9, feePercent: 30 },
  { minReferees: 10, maxReferees: 19, feePercent: 35 },
  { minReferees: 20, maxReferees: 49, feePercent: 40 },
  { minReferees: 50, maxReferees: 99, feePercent: 45 },
  { minReferees: 100, maxReferees: null, feePercent: 50 },
];

/** The tier a referee count sits in. Negative or NaN clamps to the base tier. */
export function currentReferralTier(refereeCount: number): ReferralTier {
  const count = Number.isFinite(refereeCount) ? refereeCount : 0;
  let match = REFERRAL_TIERS[0] as ReferralTier;
  for (const tier of REFERRAL_TIERS) {
    if (count >= tier.minReferees) match = tier;
  }
  return match;
}

/** Label for a tier row: "0–9", "100+". */
export function referralTierLabel(tier: ReferralTier): string {
  return tier.maxReferees === null
    ? `${tier.minReferees}+`
    : `${tier.minReferees}–${tier.maxReferees}`;
}

/**
 * Whether this viewer may see their referral code, link and earnings. Mirrors
 * the backend's gate on /referrals/me content: PRO badge holders and flagged
 * influencers. The endpoint 200s for everyone with `referral_code: null` for
 * the ungated, so the badge or flag is the signal, not the code's presence.
 */
export function canSeeReferrals(
  viewer: { claimed_badge: string | null } | null | undefined,
  status: { is_influencer: boolean } | null | undefined,
): boolean {
  return viewer?.claimed_badge === "pro" || status?.is_influencer === true;
}
