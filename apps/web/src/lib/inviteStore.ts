import type { InviteStore } from "@leaguefun/core";

/**
 * localStorage-backed `InviteStore` — the attribution-critical half of the
 * invite flow. Core owns the policy (normalization, when to capture, what a
 * valid code is); this file only reads and writes bytes.
 *
 * localStorage, never sessionStorage: the X sign-in is a full-page OAuth
 * round-trip to x.com and back, and Safari, iOS and in-app webviews drop
 * sessionStorage across that hop under anti-tracking. A lost code means
 * registration runs without `referrer_code`, and the referrer is unpaid.
 *
 * Cross-session bleed is bounded two ways: the auth layer clears the code the
 * moment registration consumes it (success or 409), and every new capture
 * overwrites it.
 *
 * Storage failures degrade to "code not remembered", never to a throw inside
 * a render.
 */

const CODE_KEY = "leaguefun.invite.pendingCode";

function safeStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

export const inviteStore: InviteStore = {
  readPendingCode() {
    const storage = safeStorage();
    if (!storage) return null;
    try {
      const value = storage.getItem(CODE_KEY);
      return value && value.trim().length > 0 ? value.trim() : null;
    } catch {
      return null;
    }
  },

  writePendingCode(code) {
    const storage = safeStorage();
    if (!storage) return;
    try {
      storage.setItem(CODE_KEY, code);
    } catch {
      // Private mode or quota: the visitor can still sign up, but the
      // referral does not survive a redirect.
    }
  },

  clearPendingCode() {
    const storage = safeStorage();
    if (!storage) return;
    try {
      storage.removeItem(CODE_KEY);
    } catch {
      // Nothing useful to do.
    }
  },
};
