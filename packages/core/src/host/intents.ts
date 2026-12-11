import { formatUsdcAmount, shortenHex } from "../format.ts";
import { chainLabel } from "./caip2.ts";
import type { HostTxIntent } from "./HostAdapter.ts";

/**
 * The words a player reads when they approve a movement of money. This copy is
 * a safety control: the wallet's confirmation is the last point at which
 * someone can catch a wrong amount or a wrong recipient, and a confirmation
 * showing "0x095ea7b3…" gives them nothing to catch it with.
 *
 * Two rules every intent obeys:
 *  1. Name the amount in USDC to the cent, formatted the way the rest of the
 *     app formats money. The calldata carries the atomic amount. Never wei,
 *     never a raw bigint.
 *  2. Name the exact recipient, as an address the reader can compare with the
 *     one they expect. "Your wallet" is not a recipient; `0x1234…abcd` is.
 *
 * They are pure functions of known values, so they cannot drift from what the
 * transaction does.
 */

/** `approve(spender, amount)` — the allowance, not the payment. */
export function approveIntent(params: {
  amount: bigint;
  spender: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Approve ${amount}`,
    description:
      `Lets the League.fun Gateway contract (${shortenHex(params.spender)}) ` +
      `move up to ${amount} from your wallet on ${chainLabel(params.chainId)}. ` +
      `This does NOT send anything yet — the entry fee is charged by the next ` +
      `step, which you approve separately.`,
    action: "Approve",
  };
}

/** `applyLeague(voucher)` — the step that actually takes the entry fee. */
export function joinIntent(params: {
  /** Atomic USDC. Zero for a free or fully sponsored league. */
  entryFee: bigint;
  gatewayAddress: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const chain = chainLabel(params.chainId);
  if (params.entryFee === 0n) {
    return {
      title: "Join this league",
      description:
        `Calling Gateway.applyLeague() on ${chain} (${shortenHex(params.gatewayAddress)}) ` +
        `to enter your team. This league has no entry fee: NO USDC leaves your wallet.`,
      action: "Join",
    };
  }
  const amount = formatUsdcAmount(params.entryFee);
  return {
    title: `Join for ${amount}`,
    description:
      `Calling Gateway.applyLeague() on ${chain} — transfers ${amount} from your ` +
      `wallet to the League.fun Gateway contract (${shortenHex(params.gatewayAddress)}) ` +
      `as this league's entry fee, and enters the team you drafted. This is the ` +
      `payment step.`,
    action: "Join",
  };
}

/**
 * `createLeague(voucher)` — mints a custom league.
 *
 * Creation is free by construction: the backend signs every createLeague
 * voucher with expectedValue = 0 (`apps/api/pkg/gateway/voucher.go`), and the
 * flow's preflight refuses a voucher that says otherwise. The copy says so,
 * because a prompt with no named amount is where a wrong amount would hide.
 */
export function createLeagueIntent(params: {
  leagueName: string;
  gatewayAddress: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  return {
    title: `Create league "${params.leagueName}"`,
    description:
      `Calling Gateway.createLeague() on ${chainLabel(params.chainId)} ` +
      `(${shortenHex(params.gatewayAddress)}) to register your custom league ` +
      `"${params.leagueName}" on-chain. Creating a league is free: NO USDC ` +
      `leaves your wallet in this step.`,
    action: "Create",
  };
}

/**
 * `USDC.transfer(to, amount)` — the wallet screen's withdraw.
 *
 * The recipient is an arbitrary address the user typed, and an ERC-20 transfer
 * has no undo. So the copy repeats the full recipient and tells the reader to
 * compare it character by character.
 */
export function withdrawIntent(params: {
  amount: bigint;
  to: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Withdraw ${amount}`,
    description:
      `Transfers ${amount} from your wallet to ${params.to} ` +
      `on ${chainLabel(params.chainId)}. Check every character of that ` +
      `address against where you mean to send — an on-chain transfer cannot ` +
      `be reversed.`,
    action: "Withdraw",
  };
}

/** A USDC transfer out of the player's Solana wallet. */
export function solanaWithdrawIntent(params: {
  amount: bigint;
  to: string;
  chainName: string;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Withdraw ${amount}`,
    description:
      `Transfers ${amount} from your wallet to ${params.to} ` +
      `on ${params.chainName}. Check every character of that ` +
      `address against where you mean to send — an on-chain transfer cannot ` +
      `be reversed.`,
    action: "Withdraw",
  };
}

/**
 * `USDC.transfer(destination, amount)` signed by a duplicate embedded wallet —
 * the orphan-wallet sweep.
 *
 * A sweep in the wrong direction moves a live wallet's balance into a dead one
 * (see `orphanSweep.ts`), so the copy names both ends and says which one the
 * user should recognize: the destination is the wallet on their wallet screen.
 */
export function recoverIntent(params: {
  amount: bigint;
  source: `0x${string}`;
  destination: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Recover ${amount}`,
    description:
      `Transfers ${amount} of stranded USDC from an older League.fun wallet ` +
      `on your account (${shortenHex(params.source)}) to your active wallet ` +
      `${params.destination} on ${chainLabel(params.chainId)}. Both wallets ` +
      `belong to your account — check that the destination matches the ` +
      `address shown on your wallet screen.`,
    action: "Recover",
  };
}

/**
 * `USDC.receiveWithAuthorization(...)` submitted by the League.fun wallet. The
 * brought wallet already signed; this send collects what it authorized.
 */
export function payFromWalletIntent(params: {
  amount: bigint;
  from: `0x${string}`;
  to: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Move ${amount} to your League.fun wallet`,
    description:
      `Transfers ${amount} from your wallet ${shortenHex(params.from)} to ` +
      `your League.fun wallet ${params.to} on ${chainLabel(params.chainId)}, ` +
      `as you signed in your wallet.`,
    action: "Move",
  };
}

/** A brought Solana wallet sends USDC to the League.fun Solana wallet. */
export function solanaPayFromWalletIntent(params: {
  amount: bigint;
  from: string;
  to: string;
  chainName: string;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Move ${amount} to your League.fun wallet`,
    description:
      `Transfers ${amount} from your wallet ${params.from} to your ` +
      `League.fun wallet ${params.to} on ${params.chainName}. Your wallet ` +
      `pays the network fee in SOL.`,
    action: "Move",
  };
}

/** `Gateway.buyPRO(amount)` — step 2 after the approve, and the payment. */
export function buyProIntent(params: {
  amount: bigint;
  gatewayAddress: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Buy PRO for ${amount}`,
    description:
      `Calling Gateway.buyPRO() on ${chainLabel(params.chainId)} ` +
      `(${shortenHex(params.gatewayAddress)}) — transfers ${amount} from ` +
      `your wallet to the League.fun Gateway contract as the one-time PRO ` +
      `badge price. This is the payment step.`,
    action: "Buy PRO",
  };
}

/**
 * `claim()` / `claimReferral()` — money coming back. Both pay `msg.sender`, so
 * the recipient is this wallet and no other address is involved. A claim
 * screen that does not name the destination is indistinguishable from one that
 * drains somewhere else.
 */
export function claimIntent(params: {
  kind: "prize" | "referral";
  amount: bigint;
  wallet: `0x${string}`;
  gatewayAddress: `0x${string}`;
  chainId: number;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  const call = params.kind === "prize" ? "claim()" : "claimReferral()";
  const what =
    params.kind === "prize"
      ? "every prize credited to your wallet across all leagues"
      : "every referral fee credited to your wallet";
  return {
    title: `Claim ${amount}`,
    description:
      `Calling Gateway.${call} on ${chainLabel(params.chainId)} ` +
      `(${shortenHex(params.gatewayAddress)}) — collects ${what} and transfers ` +
      `${amount} to ${shortenHex(params.wallet)}. The recipient is msg.sender, ` +
      `i.e. THIS wallet; no other address is involved.`,
    action: "Claim",
  };
}

/**
 * The same copy for a chain the app names by its configured display name: a
 * Solana cluster, or a Merkle action on Base. The program or contract is the
 * League.fun one on that chain, so the recipient is the wallet or the league.
 */
export function chainJoinIntent(params: {
  entryFee: bigint;
  chainName: string;
}): HostTxIntent {
  if (params.entryFee === 0n) {
    return {
      title: "Join this league",
      description: `Enters your team in this league on ${params.chainName}. This league has no entry fee: NO USDC leaves your wallet.`,
      action: "Join",
    };
  }
  const amount = formatUsdcAmount(params.entryFee);
  return {
    title: `Join for ${amount}`,
    description: `Transfers ${amount} from your wallet to this league's prize pool on ${params.chainName} as its entry fee, and enters the team you drafted. This is the payment step.`,
    action: "Join",
  };
}

export function chainCreateIntent(params: {
  leagueName: string;
  chainName: string;
}): HostTxIntent {
  return {
    title: `Create league "${params.leagueName}"`,
    description: `Registers your custom league "${params.leagueName}" on ${params.chainName}. Creating a league is free: NO USDC leaves your wallet in this step.`,
    action: "Create",
  };
}

export function chainBuyProIntent(params: {
  amount: bigint;
  chainName: string;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  return {
    title: `Buy PRO for ${amount}`,
    description: `Transfers ${amount} from your wallet to League.fun on ${params.chainName} as the one-time PRO badge price. PRO then applies on every chain. This is the payment step.`,
    action: "Buy PRO",
  };
}

/** A claim of prizes, refunds or referral fees; the wallet is the recipient. */
export function chainClaimIntent(params: {
  kind: "prize" | "refund" | "referral";
  amount: bigint;
  wallet: string;
  chainName: string;
}): HostTxIntent {
  const amount = formatUsdcAmount(params.amount);
  const what =
    params.kind === "referral"
      ? "your referral fees"
      : params.kind === "refund"
        ? "your refund"
        : "your prize";
  return {
    title: `Claim ${amount}`,
    description: `Collects ${what} on ${params.chainName} and transfers ${amount} to ${shortenHex(params.wallet)}, the wallet the payment names.`,
    action: "Claim",
  };
}
