import type { LinkedExternalWalletRef } from "@leaguefun/core";
import { vi } from "vitest";
import type { DiscordLink, FarcasterLink, XLink } from "../host/AuthProvider";

/** The linked Farcaster account. */
export const FARCASTER_ACCOUNT: FarcasterLink = {
  linked: true,
  username: "leaguedotfun",
  fid: 3350541,
  link: () => {},
  error: null,
};

/** The session attributes a suite flips between tests. */
interface AuthSessionFields {
  isAuthenticated: boolean;
  walletAddress: `0x${string}` | null;
  solanaWalletAddress: string | null;
  embeddedWallets: unknown[];
  linkedExternalWallets: LinkedExternalWalletRef[];
  host: unknown;
  farcaster: FarcasterLink | null;
  x: XLink | null;
  discord: DiscordLink | null;
  retryWalletSetup: (() => void) | null;
  retrySolanaWalletSetup: (() => void) | null;
  solanaWalletSetup: "creating" | "failed" | "unsupported";
  evmWalletSetup: "creating" | "failed" | "unsupported";
}

function signedInWeb(): AuthSessionFields {
  return {
    isAuthenticated: true,
    walletAddress: null,
    solanaWalletAddress: null,
    embeddedWallets: [],
    linkedExternalWallets: [],
    host: { kind: "web" },
    farcaster: null,
    x: null,
    discord: null,
    retryWalletSetup: null,
    retrySolanaWalletSetup: null,
    solanaWalletSetup: "creating",
    evmWalletSetup: "creating",
  };
}

/**
 * One mocked session for every suite that gates on it (invariant 6):
 *
 *   vi.mock("../host/AuthProvider", async () => ({
 *     useAuth: (await import("../test/authSession")).useAuth,
 *   }));
 *
 * Write a field to change the next render. Call `reset` between tests; it
 * restores a signed-in web session with no wallet, plus the suite's own
 * overrides, and clears `login`.
 */
export const authSession = {
  ...signedInWeb(),
  login: vi.fn(() => Promise.resolve()),
  reset(overrides: Partial<AuthSessionFields> = {}): void {
    Object.assign(authSession, signedInWeb(), overrides);
    authSession.login.mockClear();
  },
};

/** The session as `useAuth` hands it to a component. */
export function useAuth() {
  return {
    ready: true,
    did: authSession.isAuthenticated ? "did:privy:me" : null,
    isAuthenticated: authSession.isAuthenticated,
    walletAddress: authSession.walletAddress,
    solanaWalletAddress: authSession.solanaWalletAddress,
    embeddedWallets: authSession.embeddedWallets,
    linkedExternalWallets: authSession.linkedExternalWallets,
    login: authSession.login,
    logout: () => Promise.resolve(),
    host: authSession.host,
    farcaster: authSession.farcaster,
    x: authSession.x,
    discord: authSession.discord,
    retryWalletSetup: authSession.retryWalletSetup,
    retrySolanaWalletSetup: authSession.retrySolanaWalletSetup,
    solanaWalletSetup: authSession.solanaWalletSetup,
    evmWalletSetup: authSession.evmWalletSetup,
  };
}
