import type { MiniAppSigner } from "@leaguefun/core";
import {
  requiresRemoteSolanaRpc,
  resolveSolanaRpcUrl,
  resolveSolanaWsUrl,
} from "./solanaRpc";

export {
  requiresRemoteSolanaRpc,
  resolveSolanaRpcUrl,
  resolveSolanaWsUrl,
} from "./solanaRpc";

/**
 * The only place `import.meta.env` is read.
 *
 * Everything has a local-dev default so the app boots with zero env; empty
 * addresses render as "not configured" rather than crashing. `dev/up.sh`
 * writes the real local values into `apps/web/.env.local` at boot.
 */

function withDefault(value: string | undefined, fallback: string): string {
  return value && value.length > 0 ? value : fallback;
}

/**
 * Named chains the app knows how to talk to. `VITE_CHAIN` selects one; the
 * chain id is what the HostAdapter gates transactions on, so a typo here has
 * to fail loudly rather than silently produce a wrong-network signature.
 *
 * `environment` is the Sentry environment this chain reports under: events are
 * grouped by the chain the deployment talks to, not by Vite's build mode, which
 * is "production" for every `vite build` including the testnet one.
 *
 * `gasSponsored` says whether our Privy gas sponsorship exists on this chain.
 * It is a fact about the deployment, not the wallet: Privy pays gas only where
 * the app has a paymaster, and asking on a chain without one fails the whole
 * send. Local is `false` — the embedded wallet pays its own gas there.
 *
 * `solanaCluster` is where the League.fun Solana wallet is read: devnet beside
 * the testnet, mainnet beside Base. Local has none, so no read leaves the box.
 *
 * All three live on the chain record rather than in a lookup elsewhere, so
 * adding a chain without deciding each is a type error rather than a silent
 * `undefined`.
 */
const CHAINS = {
  local: {
    id: 31337,
    name: "Local Anvil",
    explorer: "",
    environment: "local",
    gasSponsored: false,
    solanaCluster: null,
  },
  "base-sepolia": {
    id: 84532,
    name: "Base Sepolia",
    explorer: "https://sepolia.basescan.org",
    environment: "testnet",
    gasSponsored: true,
    solanaCluster: "devnet",
  },
  base: {
    id: 8453,
    name: "Base",
    explorer: "https://basescan.org",
    environment: "mainnet",
    gasSponsored: true,
    solanaCluster: "mainnet-beta",
  },
} as const;

type ChainKey = keyof typeof CHAINS;

function resolveChain(value: string | undefined) {
  const key = withDefault(value, "local");
  if (key in CHAINS) return CHAINS[key as ChainKey];
  // Refuse to boot rather than default to a chain the user's money is not on.
  throw new Error(
    `VITE_CHAIN="${key}" is not one of: ${Object.keys(CHAINS).join(", ")}`,
  );
}

const chain = resolveChain(import.meta.env.VITE_CHAIN);

/**
 * Who signs inside the Farcaster mini app. `embedded` (the default) is the
 * League.fun wallet, as on web. `host` is the escape hatch: the Farcaster
 * client's wallet signs and pays gas. See `MiniAppSigner` in `@leaguefun/core`
 * and `docs/FARCASTER.md` §5.
 *
 * An unknown value fails at boot, like `VITE_CHAIN`: every other outcome is a
 * build that signs with a wallet nobody chose.
 */
function resolveMiniAppSigner(value: string | undefined): MiniAppSigner {
  const key = withDefault(value, "embedded").trim().toLowerCase();
  if (key === "host" || key === "embedded") return key;
  throw new Error(`VITE_MINIAPP_SIGNER="${key}" is not one of: host, embedded`);
}

/** Canonical USDC on Base mainnet. THE payment token — nothing else is. */
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

/**
 * The payment-token address gets the same boot-time rigor as VITE_CHAIN, and it
 * is the more dangerous variable: a mainnet build pointed at a mock token fails
 * nothing until users move the wrong asset. Rules:
 *
 *   - local chain: empty is fine (dev/up.sh writes the deployed address);
 *     the UI renders "not configured" instead of crashing.
 *   - any real chain: the address must be a 0x40-hex literal, and on Base
 *     mainnet it must be canonical USDC exactly. A build aimed at real
 *     money with a wrong token must not exist.
 */
function resolveUsdcAddress(value: string | undefined): string {
  const address = value ?? "";
  if (chain.id === 31337) return address;
  if (!/^0x[0-9a-fA-F]{40}$/.test(address)) {
    throw new Error(
      `VITE_USDC_ADDRESS="${address}" is not a token address — refusing to build a money UI around it`,
    );
  }
  if (
    chain.id === 8453 &&
    address.toLowerCase() !== BASE_MAINNET_USDC.toLowerCase()
  ) {
    throw new Error(
      `VITE_USDC_ADDRESS="${address}" is not canonical Base USDC (${BASE_MAINNET_USDC}) — v1 shipped exactly this mistake as issue #20`,
    );
  }
  return address;
}

const solanaRemote = requiresRemoteSolanaRpc(import.meta.env.VITE_CHAIN);
const solanaRpcUrl = resolveSolanaRpcUrl(
  import.meta.env.VITE_SOLANA_RPC_URL,
  solanaRemote,
);

export const env = {
  apiUrl: withDefault(import.meta.env.VITE_API_URL, "http://127.0.0.1:8080"),
  rpcUrl: withDefault(import.meta.env.VITE_RPC_URL, "http://127.0.0.1:8545"),
  /**
   * The Solana cluster the box's Solana leagues run on. It serves balance
   * reads, blockhashes, lookup tables and confirmations, so it ships in the
   * bundle and must be a key-restricted or public endpoint.
   */
  solanaRpcUrl,
  /** The same cluster's WebSocket endpoint, for transaction confirmations. */
  solanaWsUrl: resolveSolanaWsUrl(
    import.meta.env.VITE_SOLANA_WS_URL,
    solanaRpcUrl,
    solanaRemote,
  ),
  /** Empty string = not configured. */
  gatewayAddress: import.meta.env.VITE_GATEWAY_ADDRESS ?? "",
  /** Validated at boot — see resolveUsdcAddress. */
  usdcAddress: resolveUsdcAddress(import.meta.env.VITE_USDC_ADDRESS),
  /**
   * Privy app id. Empty means "no auth configured" — the app still renders
   * every public page and the login screen explains why it can't sign in,
   * which is far more useful in local dev than a white screen.
   */
  privyAppId: import.meta.env.VITE_PRIVY_APP_ID ?? "",
  /**
   * The documentation site (docs.league.fun). Empty means it is not deployed,
   * and the marketing footer omits the Documentation link.
   *
   * Empty is the DEFAULT rather than the production URL: this repo does not
   * advertise a host it cannot serve. A deploy that forgets this var loses a
   * footer link; a default of the bare URL would ship a 404 to every visitor
   * until DNS caught up. `vite/farcasterManifest` makes the same call about
   * `webhookUrl`. See docs/DEPLOY.md §8.
   */
  docsUrl: import.meta.env.VITE_DOCS_URL ?? "",
  chain,
  miniAppSigner: resolveMiniAppSigner(import.meta.env.VITE_MINIAPP_SIGNER),
  /**
   * Shows the "From another network or token" deposit, which opens Privy's
   * deposit modal. Only "1" enables it, because the Privy dashboard needs
   * swaps and app-paid gas on every source chain first (docs/DEPLOY-RUNBOOK.md).
   */
  privyDeposits: import.meta.env.VITE_PRIVY_DEPOSITS === "1",
} as const;

/** True when Privy is wired up. Guards the login route and auth-only UI. */
export const authConfigured = env.privyAppId.length > 0;

/** True when the docs site is live. Guards the footer's Documentation link. */
export const docsConfigured = env.docsUrl.length > 0;
