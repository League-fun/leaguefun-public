/**
 * First-registration policy.
 *
 * A Privy sign-in creates an identity, not an account. The backend needs one
 * `POST /auth/register` call per DID to create the `users` row — and that call
 * is the ONLY moment a referral code can be attributed to a signup. Miss it
 * and the referrer is never paid, silently.
 *
 * The decisions live here rather than in the provider so they are testable
 * without a browser, and so every surface (web, Farcaster, embedded) registers
 * on identical terms.
 */

import type { RegisterRequest } from "./api/types.ts";
import { generateUsername } from "./username.ts";

/**
 * Default avatar for a brand-new account. Matches v1, which registered
 * everyone at index 1 and let them change it in the profile editor.
 */
export const DEFAULT_PFP_INDEX = 1;

export function buildRegisterRequest(options: {
  referrerCode: string | null | undefined;
}): RegisterRequest {
  const body: RegisterRequest = {
    username: generateUsername(),
    pfp_index: DEFAULT_PFP_INDEX,
  };
  // Send the key only when we actually hold a code: the backend distinguishes
  // "absent" from "empty string", and an empty string reads as a bad code.
  if (options.referrerCode) body.referrer_code = options.referrerCode;
  return body;
}

/**
 * What to do with the stored invite code after a registration attempt.
 *
 * The rule that matters: a code must be cleared whenever it can never succeed
 * again, and KEPT whenever a retry could still attribute it. Clearing too
 * eagerly loses a referrer their fee; keeping a dead code means re-sending it
 * on every mount forever.
 */
export type RegistrationOutcome =
  | "registered"
  | "already-registered"
  | "bad-code"
  | "retryable";

export function classifyRegistration(result: {
  ok: boolean;
  status?: number;
  error?: string | null;
}): RegistrationOutcome {
  if (result.ok) return "registered";

  // 409: the row already exists. The DID is registered, so this is terminal
  // and successful from the app's point of view — but note the referral was
  // attributed (or not) at the ORIGINAL registration; re-sending cannot
  // re-attribute it.
  if (result.status === 409) return "already-registered";

  switch (result.error) {
    case "invalid_referrer_code":
    case "unknown_referrer_code":
    case "self_referral":
    case "referrer_code_frozen":
      // The code itself is the problem and will never be accepted. Drop it,
      // and let the caller retry registration without one.
      return "bad-code";
    case "referral_code_required":
      // Only an API from before open sign-up answers this. During a deploy the
      // new web build can reach it for a few minutes; retrying waits it out
      // (docs/DECISIONS.md, 2026-10-06). Remove once every API is past it.
      return "retryable";
    default:
      // Network blip, 5xx, timeout — the code may still be good. Keep it.
      return "retryable";
  }
}

/**
 * Delays before each re-try of a `retryable` registration in one page load.
 * They add up to 19 minutes 40 seconds, about twice the longest measured
 * window between the web deploy and the API deploy (9 minutes 13 seconds;
 * docs/DECISIONS.md, 2026-10-06 sign-up entry, row 5). A longer outage leaves
 * the player with no account until a reload or the next sign-in.
 */
export const REGISTRATION_RETRY_DELAYS_MS: readonly number[] = [
  10_000,
  30_000,
  60_000,
  ...Array.from({ length: 9 }, () => 120_000),
];

/** Whether the stored invite code should be discarded for this outcome. */
export function shouldClearCode(outcome: RegistrationOutcome): boolean {
  return (
    outcome === "registered" ||
    outcome === "already-registered" ||
    outcome === "bad-code"
  );
}

/**
 * Whether the attempt continues after the server refused the code.
 *
 * Only for `bad-code`: the account still needs creating, and the code was the
 * sole reason it failed. `planAfterBadCode` picks what the next request sends.
 */
export function shouldRetryAfterBadCode(outcome: RegistrationOutcome): boolean {
  return outcome === "bad-code";
}

/**
 * What to do after the server refuses the code `sent`, given the code that
 * storage holds now.
 *
 * A link can store a new code while the refused request is in flight. That
 * code is still live, so it is sent next and kept. Only the refused code is
 * cleared. `mayReread` is true once per attempt. After that, the retry sends
 * no code, so a refused code cannot cause a loop. A code stored during the
 * second request is not sent.
 */
export function planAfterBadCode(options: {
  sent: string;
  stored: string | null;
  mayReread: boolean;
}): { clearStored: boolean; retryWith: string | null } {
  const { sent, stored, mayReread } = options;
  return {
    clearStored: stored === sent,
    retryWith: mayReread && stored !== sent ? stored : null,
  };
}

/**
 * Whether a signed-in DID still needs `POST /auth/register`, read from
 * `GET /users/self`.
 *
 * Only this DID's own profile skips the POST. A 404, a failed read, or another
 * DID's cached profile all register: a repeat answers 409, and a read that
 * failed must not leave a new player without an account.
 */
export type RegistrationGate = "wait" | "skip" | "register";

export function registrationGate(
  did: string,
  self: { settled: boolean; profileDid: string | null | undefined },
): RegistrationGate {
  if (!self.settled) return "wait";
  return self.profileDid === did ? "skip" : "register";
}
