import { env } from "../env";
import { captureException } from "../lib/errorTracking";
import type { privyCluster } from "../lib/solana";
import { maybeInMiniApp } from "./miniapp";

/**
 * Registers the phone's own wallet (the Seed Vault wallet on a Seeker or a
 * Saga) through Mobile Wallet Adapter (MWA). It joins the Wallet Standard
 * list, so Privy's login modal shows it under `detected_solana_wallets`. It
 * is the login, and the League.fun wallets sign every game action
 * (docs/DECISIONS.md, 2026-12-08, the Seeker wallet). The one transaction it
 * signs is a deposit into the League.fun Solana wallet (docs/DECISIONS.md,
 * 2026-12-08, Solana "Pay from your wallet").
 *
 * `loadPrivyRuntime` awaits this beside the Privy chunk. The wallet is then
 * in the list before Privy builds its connectors, and a first tap on Sign in
 * cannot open a modal without it.
 */

type SolanaCluster = NonNullable<(typeof env.chain)["solanaCluster"]>;

/**
 * The chain MWA asks the wallet to authorize. Each value is a Privy cluster
 * name, the keys of `SOLANA_RPCS` in PrivyRuntime.tsx.
 */
const MWA_CHAINS = {
  devnet: "solana:devnet",
  "mainnet-beta": "solana:mainnet",
} as const satisfies Record<
  SolanaCluster,
  NonNullable<ReturnType<typeof privyCluster>>
>;

/**
 * The icon the wallet shows on its connect screen. MWA resolves it against
 * `appIdentity.uri`, so it is relative. `seekerWallet.test.ts` checks the
 * file exists in `public/`.
 */
export const MWA_ICON = "icons/icon-192.png";

export interface SeekerWalletContext {
  cluster: SolanaCluster | null;
  userAgent: string;
  origin: string;
  inMiniApp: boolean;
}

/** Only Android has a local MWA wallet. Desktop and iOS get nothing. */
export function mwaChainFor(
  context: SeekerWalletContext,
): (typeof MWA_CHAINS)[SolanaCluster] | null {
  // The Farcaster mini app plays Base only (2026-10-14, all leagues #5).
  if (context.inMiniApp) return null;
  // The local stack has no Solana cluster a phone wallet can sign for.
  if (context.cluster === null) return null;
  if (!/android/i.test(context.userAgent)) return null;
  return MWA_CHAINS[context.cluster];
}

let registration: Promise<void> | null = null;

/**
 * Register once per page. Never rejects: a failure costs the Seeker wallet,
 * not the login. A failure clears the memo, so the next Sign in tries again
 * (the Privy bridge's `login`). A failed download of the module does not
 * recover that way on Chrome before about version 156: it keeps the failed
 * import for the life of the page, so only a reload recovers.
 */
export function registerSeekerWallet(
  context: SeekerWalletContext = currentContext(),
): Promise<void> {
  const chain = mwaChainFor(context);
  if (chain === null) return Promise.resolve();
  registration ??= import("@solana-mobile/wallet-standard-mobile")
    .then((mwa) => {
      // No `remoteHostAuthority`: without it MWA registers no QR wallet on
      // desktop, and the package itself refuses an Android WebView.
      mwa.registerMwa({
        appIdentity: {
          name: "League.fun",
          uri: context.origin,
          icon: MWA_ICON,
        },
        authorizationCache: mwa.createDefaultAuthorizationCache(),
        chains: [chain],
        chainSelector: mwa.createDefaultChainSelector(),
        onWalletNotFound: mwa.createDefaultWalletNotFoundHandler(),
      });
    })
    .catch((error: unknown) => {
      registration = null;
      console.warn("[auth] the Seeker wallet could not be registered", error);
      void captureException(error);
    });
  return registration;
}

function currentContext(): SeekerWalletContext {
  return {
    cluster: env.chain.solanaCluster,
    userAgent: typeof navigator === "undefined" ? "" : navigator.userAgent,
    origin: typeof window === "undefined" ? "" : window.location.origin,
    inMiniApp: maybeInMiniApp(),
  };
}

export function resetSeekerWalletForTests(): void {
  registration = null;
}
