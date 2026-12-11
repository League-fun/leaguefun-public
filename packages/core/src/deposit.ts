import type { ChainEncoding, ChainInfo } from "./chain/chains.ts";
import { parseUsdc } from "./format.ts";
import type { EmbeddedWalletRef } from "./host/embeddedWallet.ts";
import type { HostKind } from "./host/HostAdapter.ts";
import type {
  LinkedExternalWalletRef,
  LinkedSolanaWalletRef,
} from "./host/linkedExternalWallet.ts";
import type { PayFromWalletErrorKind } from "./payFromWallet.ts";
import { type WithdrawIssue, withdrawIssueMessage } from "./wallet.ts";

/**
 * The deposit chooser's data and decisions. The web renders it; nothing here
 * imports Privy, so the shapes below are ours and the web maps them onto the
 * SDK call.
 */

export type DepositNetworkId = "base" | "solana";

export interface DepositNetwork {
  id: DepositNetworkId;
  label: string;
  /** The wallet family that holds money on this network. */
  encoding: ChainEncoding;
  /** Chains whose money lives on this network. Local anvil stands in for Base. */
  chainIds: readonly number[];
}

/** Base, then Solana: the wallet lists keep this order (DECISIONS 2026-10-14 #1). */
export const DEPOSIT_NETWORKS: readonly DepositNetwork[] = [
  {
    id: "base",
    label: "Base",
    encoding: "evm",
    chainIds: [8453, 84532, 31337],
  },
  { id: "solana", label: "Solana", encoding: "solana", chainIds: [] },
];

/** The network that holds the money for `chainId`, or null when none does. */
export function depositNetworkFor(chainId: number): DepositNetwork | null {
  return DEPOSIT_NETWORKS.find((n) => n.chainIds.includes(chainId)) ?? null;
}

/** One tile of the deposit dialog's network step. */
export interface DepositNetworkChoice {
  network: DepositNetwork;
  /** The chain this box runs on that network, or null when it runs none. */
  chain: ChainInfo | null;
  /** False shows the tile with "Available soon". */
  available: boolean;
}

/**
 * The network step's tiles, Solana first (DECISIONS 2026-10-14, all leagues
 * #2). A network is offered when this box runs a chain on it. Base is always
 * offered, because the build itself names its Base chain. A page that the URL
 * fixes to one chain offers that chain's network only.
 */
export function depositNetworkChoices(scope: {
  fixed: ChainInfo | null;
  choices: readonly ChainInfo[];
}): DepositNetworkChoice[] {
  const ordered = [...DEPOSIT_NETWORKS].sort(
    (a, b) => Number(b.id === "solana") - Number(a.id === "solana"),
  );
  return ordered.flatMap((network) => {
    const chain =
      scope.choices.find((c) => c.encoding === network.encoding) ?? null;
    if (scope.fixed !== null && chain === null) return [];
    return [{ network, chain, available: network.id === "base" || !!chain }];
  });
}

export type DepositMethod = "wallet" | "receive" | "bridge" | "card";

/**
 * The method tiles, in display order. Receiving USDC on the app's own network
 * needs nothing, so it is always present, and first outside a join. A join
 * short of USDC puts "wallet" first: it pays the exact shortfall in one step.
 */
export function depositMethods(options: {
  bridge: boolean;
  card: boolean;
  wallet?: boolean;
  join?: boolean;
  network?: DepositNetworkId;
}): DepositMethod[] {
  const wallet: DepositMethod[] = options.wallet ? ["wallet"] : [];
  // The bridge delivers USDC on Base only. On Solana, "Pay from your wallet"
  // is a deposit, not a join shortfall's top-up.
  if (options.network === "solana") {
    return [
      "receive",
      ...(options.join ? [] : wallet),
      ...(options.card ? (["card"] as const) : []),
    ];
  }
  return [
    ...(options.join ? wallet : []),
    "receive",
    ...(options.join ? [] : wallet),
    ...(options.bridge ? (["bridge"] as const) : []),
    ...(options.card ? (["card"] as const) : []),
  ];
}

/** The deposit dialog's steps: a network, then a method, then its view. */
export type DepositView = "network" | "menu" | DepositMethod;

/**
 * The first step. A saved card attempt opens the card view, where it resumes.
 * A league fixes the network, so the join sheet starts at the methods.
 */
export function depositStartView(options: {
  start?: DepositMethod | undefined;
  savedCard: boolean;
  networkFixed: boolean;
}): DepositView {
  if (options.start) return options.start;
  if (options.savedCard) return "card";
  return options.networkFixed ? "menu" : "network";
}

/**
 * The step on screen. With one method there is nothing to choose, so the
 * method list shows that method directly.
 */
export function depositShownView(
  view: DepositView,
  only: DepositMethod | undefined,
): DepositView {
  return view === "menu" && only !== undefined ? only : view;
}

/** Where the back control goes from `shown`, or null when there is no back. */
export function depositBackTarget(
  shown: DepositView,
  options: { networkFixed: boolean; only: DepositMethod | undefined },
): "network" | "menu" | null {
  if (shown === "network") return null;
  // With one method the method list is skipped, so back skips it too.
  if (shown !== "menu" && options.only === undefined) return "menu";
  return options.networkFixed ? null : "network";
}

/** One source asset Privy's deposit modal offers, by Privy's aliases. */
export interface BridgeSourceAsset {
  asset: string;
  chain: string;
}

/**
 * Privy refuses to open a deposit account while any listed source chain lacks
 * app-paid gas sponsorship, so this is an explicit list and not `mode: "all"`.
 * USDC on the destination chain is left out: that is the "USDC on Base" tile.
 */
export function bridgeSources(testnet: boolean): {
  mode: "include";
  values: BridgeSourceAsset[];
} {
  const destination = testnet ? "base_sepolia" : "base";
  // No Solana source: on an account with no Solana wallet, Privy's deposit
  // wallet would become the account's main Solana wallet.
  const [stablecoinChains, ethChains] = testnet
    ? [
        ["sepolia", "base_sepolia", "arbitrum_sepolia", "bsc_testnet"],
        ["sepolia", "base_sepolia", "arbitrum_sepolia"],
      ]
    : [
        ["ethereum", "base", "arbitrum", "optimism", "polygon", "bsc"],
        ["ethereum", "base", "arbitrum", "optimism"],
      ];
  const stablecoins = stablecoinChains.flatMap((chain) => [
    { asset: "usdc", chain },
    { asset: "usdt", chain },
  ]);
  return {
    mode: "include",
    values: [
      ...stablecoins.filter(
        (s) => !(s.asset === "usdc" && s.chain === destination),
      ),
      ...ethChains.map((chain) => ({ asset: "eth", chain })),
    ],
  };
}

export interface BridgeRequest {
  destination: { asset: string; chain: string; wallet: string };
  crypto: { source: ReturnType<typeof bridgeSources> };
}

/**
 * The argument for Privy's `depositFunds`. Crypto only: a `fiat` key would add
 * Privy's card option next to ours.
 *
 * Privy's default deposit-address strategy adds a deposit wallet to the
 * account. The wallet selection keeps HD index 0 as the session wallet, and
 * the orphan sweep only moves Base USDC into that same wallet.
 */
export function bridgeRequest(options: {
  usdcAddress: string;
  chainId: number;
  wallet: `0x${string}`;
}): BridgeRequest {
  return {
    destination: {
      asset: options.usdcAddress,
      chain: `eip155:${options.chainId}`,
      wallet: options.wallet,
    },
    crypto: {
      source: bridgeSources(options.chainId !== 8453),
    },
  };
}

/**
 * Whether the "From another network or token" tile shows. Privy delivers only
 * to a Privy wallet, so the session wallet must be one of the account's
 * embedded wallets. The Farcaster host wallet and an injected dapp-browser
 * wallet are not. Local anvil has no Privy route.
 */
export function bridgeAvailable(options: {
  enabled: boolean;
  hostKind: HostKind;
  chainId: number;
  walletAddress: `0x${string}` | null;
  embeddedWallets: readonly EmbeddedWalletRef[];
  hasDepositFunds: boolean;
}): boolean {
  const wallet = options.walletAddress?.toLowerCase();
  return (
    options.enabled &&
    options.hasDepositFunds &&
    options.hostKind === "web" &&
    options.chainId !== 31337 &&
    wallet !== undefined &&
    options.embeddedWallets.some((w) => w.address.toLowerCase() === wallet)
  );
}

export type BridgeOutcome = "completed" | "address_shown";

/** What the player reads after Privy's modal resolves. */
export function bridgeOutcomeMessage(outcome: BridgeOutcome): string {
  return outcome === "completed"
    ? "USDC arrived in your wallet."
    : "USDC arrives in your wallet after your transfer converts. This can take a few minutes.";
}

/** Privy rejects with its error code as the message, or as a `code` field. */
function privyErrorCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error) {
    const code = (error as { code: unknown }).code;
    if (typeof code === "string" && code.length > 0) return code;
  }
  return error instanceof Error ? error.message : String(error);
}

const STILL_CONVERTING =
  "Your transfer is still converting. USDC arrives in your wallet when it settles. Do not send it again.";
const CHECK_BEFORE_RESEND =
  "If you already sent funds, check your wallet balance before you send again.";

/**
 * The failure text, or null when the player closed the modal. A transfer the
 * player may already have sent never reads as an outage: an outage reading
 * makes them send again.
 */
export function bridgeFailureMessage(error: unknown): string | null {
  const code = privyErrorCode(error);
  if (/USER_EXITED|exited/i.test(code)) return null;
  if (/TIMEOUT_WAITING_FOR_NEXT_ORDER|TIMEOUT_ORDER_COMPLETION/.test(code))
    return STILL_CONVERTING;
  if (/DEPOSIT_REFUNDED/.test(code))
    return "Your transfer was refunded. Check the sending wallet before you try again.";
  if (/DEPOSIT_FAILED/.test(code))
    return "Your transfer could not be converted. Check the sending wallet before you send again.";
  if (/AMOUNT_TOO_LOW/.test(code))
    return `The amount is below the minimum for this route. ${CHECK_BEFORE_RESEND}`;
  if (/SANCTIONED_WALLET_ADDRESS/.test(code))
    return "This deposit cannot be accepted.";
  if (/NOT_AUTHENTICATED/.test(code))
    return "Your session expired. Sign in again, then retry the deposit.";
  if (
    /ROUTE_UNAVAILABLE|UNSUPPORTED_|NO_QUOTES|NO_SWAP_ROUTES_FOUND|NO_INTERNAL_SWAP_ROUTES_FOUND|INSUFFICIENT_LIQUIDITY/.test(
      code,
    )
  )
    return `This network or token cannot be converted right now. Choose another, or try again later. ${CHECK_BEFORE_RESEND}`;
  return `Deposits from other networks are unavailable right now. ${CHECK_BEFORE_RESEND}`;
}

/**
 * The wallet "Pay from your wallet" draws on, or null when the tile hides.
 * Only a connected linked wallet can sign, and the League.fun wallet submits
 * the transfer, so the two must differ. In the mini app the connected wallet
 * is the Farcaster wallet.
 */
export function payFromWalletSource(options: {
  hostKind: HostKind;
  walletAddress: `0x${string}` | null;
  linkedExternalWallets: readonly LinkedExternalWalletRef[];
  canSignTypedData: boolean;
}): `0x${string}` | null {
  const session = options.walletAddress?.toLowerCase();
  if (
    options.hostKind === "embedded" ||
    !options.canSignTypedData ||
    session === undefined
  )
    return null;
  const source = options.linkedExternalWallets.find(
    (wallet) => wallet.connected && wallet.address.toLowerCase() !== session,
  );
  return source?.address ?? null;
}

/**
 * The brought Solana wallet that can pay a deposit: linked, connected, and
 * not the League.fun wallet. Null hides the method.
 */
export function solanaPayFromWalletSource(options: {
  solanaWalletAddress: string | null;
  linkedSolanaWallets: readonly LinkedSolanaWalletRef[];
}): string | null {
  if (options.solanaWalletAddress === null) return null;
  const source = options.linkedSolanaWallets.find(
    (wallet) =>
      wallet.connected && wallet.address !== options.solanaWalletAddress,
  );
  return source?.address ?? null;
}

/**
 * On Solana the brought wallet sends the transfer itself, so it pays the
 * network fee in SOL. "You pay no network fee" would be false there.
 */
export const SOLANA_PAY_FROM_WALLET_COPY: PayFromWalletCopy = {
  title: "Pay from your wallet",
  body: "Approve once in the wallet you connected. It pays a small network fee in SOL.",
  joinNote: "Approve once in your wallet. It pays a small network fee in SOL.",
};

/** The words of "Pay from your wallet" on this surface. */
export interface PayFromWalletCopy {
  title: string;
  /** The method tile's one line. */
  body: string;
  /** The line above a join's pay button. */
  joinNote: string;
}

/**
 * In the mini app the brought wallet is the Farcaster wallet. It may not sign
 * typed data, and then it sends a transfer and pays that gas itself.
 */
export function payFromWalletCopy(hostKind: HostKind): PayFromWalletCopy {
  if (hostKind === "farcaster") {
    return {
      title: "Use your Farcaster wallet balance",
      body: "Move USDC from your Farcaster wallet. Confirm once in Farcaster.",
      joinNote:
        "Confirm once in your Farcaster wallet. If it cannot sign the request, it sends the USDC and pays its own network fee.",
    };
  }
  return {
    title: "Pay from your wallet",
    body: "Sign once in the wallet you connected. You pay no network fee.",
    joinNote:
      "Your wallet asks you to sign once. League.fun pays the network fee.",
  };
}

export type PayAmountValidation =
  | { ok: true; amount: bigint }
  | { ok: false; message: string };

/** The amount field of "Pay from your wallet" outside a join. */
export function validatePayAmount(input: {
  amountText: string;
  balance?: bigint | null;
}): PayAmountValidation {
  const fail = (issue: WithdrawIssue): PayAmountValidation => ({
    ok: false,
    message: withdrawIssueMessage(issue),
  });
  let amount: bigint;
  try {
    amount = parseUsdc(input.amountText);
  } catch {
    return fail("invalid_amount");
  }
  if (amount <= 0n) return fail("not_positive");
  if (input.balance != null && amount > input.balance) {
    return fail("exceeds_balance");
  }
  return { ok: true, amount };
}

export interface PayFailureCopy {
  title: string;
  body: string;
}

/** The kinds only "Pay from your wallet" raises. Each refuses before money moves. */
export const PAY_REFUSAL_KINDS: ReadonlySet<string> = new Set<
  PayFromWalletErrorKind | string
>([
  "undeployed_smart_wallet",
  "invalid_wallets",
  "domain_mismatch",
  "authorization_expired",
]);

/** A join whose transfer landed and whose entry then failed. */
export const FUNDED_JOIN_FAILED =
  "Your USDC is in your League.fun wallet. Join again.";

/**
 * The text for a failed "Pay from your wallet", in the join sheet and the
 * deposit dialog. A transfer that may have landed never reads as "nothing
 * was sent".
 */
export function payFromWalletFailure(error: {
  kind: PayFromWalletErrorKind | string;
  retryable: boolean;
  message: string;
}): PayFailureCopy {
  switch (error.kind) {
    case "insufficient_funds":
      return {
        title: "Not enough USDC in your wallet",
        body: "The wallet you pay from holds less USDC than this amount. Add USDC to it, or pay with another method.",
      };
    case "insufficient_sol":
      return {
        title: "Not enough SOL for the network fee",
        body: "The wallet you pay from needs a little SOL for the network fee. Add SOL to it, then try again. Nothing was sent.",
      };
    case "undeployed_smart_wallet":
      return {
        title: "This wallet is not active yet",
        body: "This wallet is not active yet on Base. Pay with another method.",
      };
    case "invalid_wallets":
      return {
        title: "Choose another wallet",
        body: "You cannot pay from your League.fun wallet. Connect the wallet you want to pay from.",
      };
    case "domain_mismatch":
      return {
        title: "Signature format mismatch",
        body: "This app and the USDC contract do not agree on the signature format. Nothing was signed. Contact support.",
      };
    case "authorization_expired":
      return {
        title: "The signature expired",
        body: "The signature took too long. Nothing was sent. Try again.",
      };
    case "wrong_chain":
      return {
        title: "Wrong network",
        body: "Switch the wallet you pay from to Base, then try again.",
      };
    case "wrong_solana_network":
      return { title: "Wrong network", body: error.message };
    case "rejected":
      return {
        title: "You cancelled the signature",
        body: "Nothing moved. Try again when you are ready.",
      };
    case "payment_pending":
      return { title: "A payment is on its way", body: error.message };
    case "landed_elsewhere":
      return {
        title: "Your earlier payment arrived",
        body: error.message,
      };
    case "unavailable":
      return {
        title: "Wallet not connected",
        body: "Connect the wallet you pay from, then try again.",
      };
    case "timeout":
      return error.retryable
        ? {
            title: "Your wallet did not answer",
            body: "Nothing was sent. Try again.",
          }
        : {
            title: "The transfer may still arrive",
            body: "Check your League.fun wallet balance before you try again.",
          };
    default:
      return { title: "The payment did not go through", body: error.message };
  }
}
