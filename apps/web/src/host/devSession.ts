// Which anvil account is signed in, and the two calls that make it usable. Dev
// builds only: every export is inert when `devAccounts()` is empty, which it
// always is in a production build.
//
// A module-level store rather than React state, because the choice outlives
// any one component: HostProvider builds the adapter from it, the login page
// writes it, and a reload restores it.
import { env } from "../env";
import { inviteStore } from "../lib/inviteStore";
import { type DevAccount, devAccounts, devDid, mintDevJwt } from "./devLogin";

const STORAGE_KEY = "leaguefun.dev-account.v1";

let selected: DevAccount | null = null;
let hydrated = false;
const listeners = new Set<() => void>();

function notify(): void {
  for (const l of listeners) l();
}

/**
 * Restore the last choice, once. Lazy rather than at import: reading
 * localStorage at module scope runs before anything can catch a Safari
 * private-mode throw, and a dev convenience must not break the app's boot.
 */
function hydrate(): void {
  if (hydrated) return;
  hydrated = true;
  const accounts = devAccounts();
  if (accounts.length === 0) return;
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw === null) return;
    const index = Number.parseInt(raw, 10);
    selected = accounts.find((a) => a.index === index) ?? null;
  } catch {
    // Storage unavailable — start signed out rather than throwing.
  }
}

export function subscribeDevSession(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function currentDevAccount(): DevAccount | null {
  hydrate();
  return selected;
}

/** Holds an anvil account index. Set by hand or by the browser suite. */
const DEV_BROUGHT_WALLET_KEY = "leaguefun.dev-brought-wallet.v1";

/**
 * A second anvil account that stands in for a wallet the player brought, so
 * "Pay from your wallet" runs locally. Off unless the key is set, because a
 * linked wallet changes the profile, rewards and referral screens.
 */
export function devBroughtAccount(): DevAccount | null {
  const session = currentDevAccount();
  if (!session) return null;
  try {
    const raw = window.localStorage.getItem(DEV_BROUGHT_WALLET_KEY);
    if (raw === null) return null;
    const index = Number.parseInt(raw, 10);
    if (index === session.index) return null;
    return devAccounts().find((a) => a.index === index) ?? null;
  } catch {
    return null;
  }
}

export function clearDevAccount(): void {
  selected = null;
  try {
    window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    /* storage unavailable; the in-memory clear is what matters */
  }
  notify();
}

/**
 * Declare the account's wallet to the backend.
 *
 * Without this every create and join 403s: `requireWalletOwnership` asks the
 * resolver whether the caller owns the address, and in dev that resolver is a
 * mock which only knows what has been declared.
 *
 * Idempotent, because the endpoint unions addresses into the caller's set.
 */
async function declareWallet(
  account: DevAccount,
  token: string,
): Promise<void> {
  const response = await fetch(`${env.apiUrl}/dev/user/wallets`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ wallet_addresses: [account.address] }),
  });
  // `fetch` resolves on 4xx and 5xx. Without this check a 401 or a 500 looks
  // like success, `ensureDevBackendState` memoizes the account as done, and
  // every later create and join 403s forever with no retry.
  if (!response.ok) {
    throw new Error(`declare wallet failed: HTTP ${response.status}`);
  }
}

/**
 * Declare the account's Solana wallet, which the mock resolver cannot list:
 * a Solana voucher is issued only to a wallet the backend records as the
 * caller's.
 */
async function declareSolanaWallet(
  account: DevAccount,
  token: string,
): Promise<void> {
  if (!account.solana) return;
  const response = await fetch(`${env.apiUrl}/dev/user/solana-wallets`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    body: JSON.stringify({ wallet_addresses: [account.solana.address] }),
  });
  if (!response.ok) {
    throw new Error(`declare Solana wallet failed: HTTP ${response.status}`);
  }
}

/**
 * Register the DID, so the wallet declaration below has an account to attach
 * to.
 *
 * The order is the point. `/dev/user/wallets` is behind `Authenticated()`,
 * which resolves the JWT's subject to a user row, so declaring a wallet for a
 * DID the backend has never seen is a 401 rather than a no-op. AuthProvider
 * also registers, but on its own schedule after the adapter swaps, and racing
 * it produces that 401.
 *
 * Registering here as well is safe: the endpoint is idempotent for an existing
 * DID, and a conflict means AuthProvider got there first, the same end state.
 */
function pendingCode(): string | null {
  return inviteStore.readPendingCode();
}

async function registerDid(token: string): Promise<void> {
  const response = await fetch(`${env.apiUrl}/auth/register`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${token}`,
    },
    // A name a developer can recognize in the leaderboard. The pending code
    // goes too: when this call wins the race with AuthProvider, the account
    // exists before AuthProvider sends the code, and an invite link opened
    // before the dev sign-in would bind to nobody.
    body: JSON.stringify({
      username: `anvil-${Date.now()}`,
      pfp_index: 0,
      ...(pendingCode() ? { referrer_code: pendingCode() } : {}),
    }),
  });
  // 409 is success here: the DID is already registered, usually because
  // AuthProvider got there first, which is the state this function exists to
  // reach. Treating it as a failure abandons the wallet declaration below on
  // the common path.
  //
  // Every other non-2xx must throw, so the caller drops its memo and retries.
  // `fetch` resolves on 4xx and 5xx, so silence here memoizes a failure.
  if (!response.ok && response.status !== 409) {
    throw new Error(`register failed: HTTP ${response.status}`);
  }
}

/**
 * Sign in as an anvil account. Pure state: the backend work is
 * `ensureDevBackendState`, driven by whichever account is active.
 *
 * The two must stay separate. A restored session (a reload, or a second tab)
 * never passes through this function, so backend calls made here leave the
 * account signed in with its wallet never declared, and every create and join
 * 403s with nothing on screen explaining why.
 */
export function selectDevAccount(account: DevAccount): void {
  selected = account;
  try {
    window.localStorage.setItem(STORAGE_KEY, String(account.index));
  } catch {
    /* storage unavailable; the session still works for this tab */
  }
  notify();
}

/** Accounts whose backend state this page load has already established. */
const ensured = new Set<number>();

/**
 * Make the backend match the selected account: the DID exists, and its wallet
 * is declared.
 *
 * The order is fixed. `/dev/user/wallets` is behind `Authenticated()`, which
 * resolves the JWT's subject to a user row, so declaring a wallet for a DID
 * the backend has never seen is a 401 rather than a no-op.
 *
 * Idempotent and memoized per page load: both endpoints tolerate repetition
 * (register 409s, wallets unions), and the memo keeps a re-render from
 * re-issuing them.
 */
export async function ensureDevBackendState(
  account: DevAccount,
): Promise<void> {
  if (ensured.has(account.index)) return;
  ensured.add(account.index);

  const token = await mintDevJwt(devDid(account));
  if (!token) return;
  try {
    await registerDid(token);
    await declareWallet(account, token);
    await declareSolanaWallet(account, token);
  } catch {
    // Best effort and retryable: drop the memo so a later render tries again.
    // On a cold boot the API may not be up yet. A persistent failure surfaces
    // as a 403 on create and join, which says what is wrong there.
    ensured.delete(account.index);
  }
}
