import { isAddress } from "viem";
import { encodeUsdcTransfer } from "./chain/encode.ts";
import { type ChainReader, readUsdcBalance } from "./chain/reads.ts";
import { parseUsdc } from "./format.ts";
import type { HostAdapter, HostTxErrorKind } from "./host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "./host/HostAdapter.ts";
import { withdrawIntent } from "./host/intents.ts";

/**
 * The wallet screen's money movers.
 *
 *  - DEPOSIT is not a transaction: it shows the wallet's own receive address
 *    (QR + copy). No logic here — that stays in the UI.
 *  - WITHDRAW sends `USDC.transfer(to, amount)` from the session wallet. The
 *    conversion is `parseUsdc` (tested), the send goes through the
 *    HostAdapter (per-surface gas policy + signing intent), and a failure
 *    that MAY have been broadcast is never offered a retry, because an ERC-20
 *    transfer resent is money sent twice.
 *
 * Validation is separated from sending so the form can refuse bad input
 * without a wallet in the picture, and the tests can pin every message.
 */

/* ------------------------------- validation ------------------------------- */

export type WithdrawIssue =
  /** Recipient is empty or not a hex address. */
  | "invalid_address"
  /** Recipient is not a base58 Solana public key. */
  | "invalid_solana_address"
  /** Amount does not parse as a USDC decimal. */
  | "invalid_amount"
  /** Amount parses but is zero or negative. */
  | "not_positive"
  /** Amount exceeds the balance the caller supplied. */
  | "exceeds_balance"
  /** The session wallet changed after the player reviewed the transfer. */
  | "wallet_changed"
  /** The chain record that names the token's decimals has not loaded. */
  | "token_unknown";

export type WithdrawValidation =
  | { ok: true; to: `0x${string}`; amount: bigint }
  | { ok: false; issue: WithdrawIssue };

/**
 * Validate the withdraw form. Pure — the form calls this on every submit and
 * renders `withdrawIssueMessage` for the failures. `balance` is optional
 * because a balance read can fail while the transfer would still succeed;
 * the flow re-checks against a FRESH read before sending either way.
 */
export function validateWithdraw(input: {
  to: string;
  amountText: string;
  balance?: bigint | null;
}): WithdrawValidation {
  const to = input.to.trim();
  if (!isAddress(to)) return { ok: false, issue: "invalid_address" };

  let amount: bigint;
  try {
    amount = parseUsdc(input.amountText);
  } catch {
    return { ok: false, issue: "invalid_amount" };
  }
  if (amount <= 0n) return { ok: false, issue: "not_positive" };
  if (
    input.balance !== undefined &&
    input.balance !== null &&
    amount > input.balance
  ) {
    return { ok: false, issue: "exceeds_balance" };
  }
  return { ok: true, to: to as `0x${string}`, amount };
}

/** Player-facing message per issue. One place, so every surface agrees. */
export function withdrawIssueMessage(issue: WithdrawIssue): string {
  switch (issue) {
    case "invalid_address":
      return "Enter a valid destination address (0x…).";
    case "invalid_solana_address":
      return "Enter a valid Solana wallet address.";
    case "invalid_amount":
      return "Enter the amount as a number, like 12.50.";
    case "not_positive":
      return "Enter an amount above zero.";
    case "exceeds_balance":
      return "That is more USDC than this wallet holds.";
    case "wallet_changed":
      return "Your wallet changed. Check the details and send again.";
    case "token_unknown":
      return "The token details for this chain have not loaded yet. Try again in a moment.";
  }
}

/** A transfer the player reviewed, with the wallet it was reviewed for. */
export interface WithdrawReview {
  from: `0x${string}` | null;
  to: `0x${string}`;
  amount: bigint;
  /** The balance on screen at review. The send refuses another one. */
  balance?: bigint | null;
}

/**
 * Re-check a review at confirm. The wallet or the balance can change while
 * the review is open, and no Privy prompt follows to catch it.
 */
export function recheckWithdrawReview(
  review: WithdrawReview,
  now: { wallet: `0x${string}` | null; balance: bigint | null },
): WithdrawIssue | null {
  if (
    review.from === null ||
    now.wallet === null ||
    review.from.toLowerCase() !== now.wallet.toLowerCase()
  ) {
    return "wallet_changed";
  }
  if (now.balance !== null && review.amount > now.balance) {
    return "exceeds_balance";
  }
  return null;
}

/* --------------------------------- the flow -------------------------------- */

export type WithdrawStep = "preflight" | "send" | "done";

export type WithdrawErrorKind =
  | HostTxErrorKind
  /** The fresh balance read says the wallet cannot cover the amount. */
  | "insufficient_usdc"
  /** An earlier transfer may have broadcast and is not dismissed yet. */
  | "possibly_sent"
  /** The fresh balance differs from the one the player reviewed. */
  | "balance_changed"
  /** The active wallet is not the one the player reviewed. */
  | "wallet_changed"
  /** The Solana recipient has no USDC token account to receive into. */
  | "recipient_account_missing";

export class WithdrawError extends Error {
  readonly kind: WithdrawErrorKind;
  readonly step: WithdrawStep;
  /**
   * False whenever a resend could be the SECOND transfer of the same money.
   * The UI must not render a retry action when this is false.
   */
  readonly retryable: boolean;

  constructor(
    kind: WithdrawErrorKind,
    step: WithdrawStep,
    message: string,
    retryable: boolean,
  ) {
    super(message);
    this.name = "WithdrawError";
    this.kind = kind;
    this.step = step;
    this.retryable = retryable;
  }
}

/**
 * A transfer that may have broadcast. Our wallet signs with no prompt, so a
 * second send could pay twice. The player clears it after checking: no
 * later balance proves the outcome, because another send can move the same
 * amount.
 */
export interface PossiblySentWithdrawal {
  from: `0x${string}`;
  to: `0x${string}`;
  amount: bigint;
}

/**
 * Where the marker lives. It must outlive the screen and a reload, and it
 * belongs to one account.
 */
export interface PossiblySentStore {
  read(): PossiblySentWithdrawal | null;
  write(next: PossiblySentWithdrawal | null): void;
}

export interface WithdrawDeps {
  host: HostAdapter;
  chain: ChainReader;
  usdcAddress: `0x${string}`;
  /** Named in the signing confirmation so the user can check the network. */
  chainId: number;
  possiblySent: PossiblySentStore;
}

export interface WithdrawInput {
  /**
   * The wallet the player reviewed. The send can wait on a browser lock, and
   * the active wallet can change during that wait.
   */
  from: `0x${string}`;
  to: `0x${string}`;
  amount: bigint;
  /**
   * The balance the player reviewed. A different fresh balance means a send
   * from another tab, or a deposit, came between: review again.
   */
  reviewedBalance?: bigint | null;
}

export interface WithdrawResult {
  amount: bigint;
  to: `0x${string}`;
  hash: `0x${string}`;
}

export async function runWithdraw(
  deps: WithdrawDeps,
  input: WithdrawInput,
  onStep?: (step: WithdrawStep) => void,
): Promise<WithdrawResult> {
  const step = (next: WithdrawStep) => onStep?.(next);

  /* ---- preflight: the wallet must exist and cover the amount ---- */
  step("preflight");
  if (deps.possiblySent.read()) {
    throw new WithdrawError(
      "possibly_sent",
      "preflight",
      "An earlier withdrawal may already be on its way. Check the explorer, then dismiss it before you send again.",
      false,
    );
  }
  const wallet = await deps.host.getActiveWalletAddress();
  if (!wallet) {
    throw new WithdrawError(
      "unavailable",
      "preflight",
      "No wallet is available to withdraw from. Sign in and try again.",
      true,
    );
  }
  if (wallet.toLowerCase() !== input.from.toLowerCase()) {
    throw new WithdrawError(
      "wallet_changed",
      "preflight",
      "Your active wallet changed since you checked this withdrawal. Nothing was sent. Go back and check it again.",
      true,
    );
  }

  // A FRESH read, not the figure on screen: a stale balance is how a user
  // signs a transfer that can only revert.
  let balance: bigint;
  try {
    balance = await readUsdcBalance(deps.chain, {
      usdcAddress: deps.usdcAddress,
      owner: wallet,
    });
  } catch (cause) {
    throw new WithdrawError(
      "unknown",
      "preflight",
      cause instanceof Error ? cause.message : "Could not read your balance.",
      true,
    );
  }
  if (balance < input.amount) {
    throw new WithdrawError(
      "insufficient_usdc",
      "preflight",
      "Your wallet does not hold that much USDC.",
      true,
    );
  }
  if (
    input.reviewedBalance !== undefined &&
    input.reviewedBalance !== null &&
    balance !== input.reviewedBalance
  ) {
    throw new WithdrawError(
      "balance_changed",
      "preflight",
      "Your balance changed since you checked this withdrawal. Nothing was sent. Go back and check it again.",
      true,
    );
  }

  /* ---- send ---- */
  step("send");
  try {
    const result = await deps.host.sendTransaction({
      ...encodeUsdcTransfer({
        usdcAddress: deps.usdcAddress,
        to: input.to,
        amount: input.amount,
      }),
      // The balance shown and checked above belongs to THIS wallet; the
      // adapter must refuse to sign from any other account.
      from: wallet,
      // Silent only for a wallet we provisioned; the adapter decides. The
      // withdraw screen prints the full recipient, because no prompt will.
      signing: "auto",
      intent: withdrawIntent({
        amount: input.amount,
        to: input.to,
        chainId: deps.chainId,
      }),
    });
    step("done");
    return {
      amount: input.amount,
      to: input.to,
      hash: evmTransactionHash(result),
    };
  } catch (cause) {
    if (!(cause instanceof HostTxError)) {
      // An unclassified throw gives no proof the send never broadcast, so it
      // gets the cautious verdict: no retry.
      deps.possiblySent.write({
        from: wallet,
        to: input.to,
        amount: input.amount,
      });
      throw new WithdrawError(
        "unknown",
        "send",
        cause instanceof Error ? cause.message : "The transfer failed.",
        false,
      );
    }
    // Unlike a claim, a transfer has no on-chain balance we can re-read to
    // prove the outcome (any later balance is consistent with both). So the
    // verdict is exactly the host's: provably-not-broadcast failures retry,
    // possibly-broadcast ones never do.
    if (cause.nonRetryable) {
      deps.possiblySent.write({
        from: wallet,
        to: input.to,
        amount: input.amount,
      });
    }
    throw new WithdrawError(
      cause.kind,
      "send",
      cause.message,
      !cause.nonRetryable,
    );
  }
}

/** What a surface should print for the wallet's USDC balance. */
export type WalletBalanceStatus =
  /** The build has no chain addresses, so there is nothing to read. */
  | { kind: "unconfigured" }
  /** The session has not produced a wallet yet. */
  | { kind: "no_wallet" }
  | { kind: "loading" }
  | { kind: "unavailable" }
  | { kind: "ready"; amount: bigint };

/**
 * The loading/error/ready decision for the balance read, the sibling of
 * `unclaimedPrizeStatus`. A failed read must never print as "0.00": that is an
 * empty wallet, which this is not. `fetchStatus !== "idle"` separates a query
 * that is loading from one that is disabled and will never resolve.
 */
export function walletBalanceStatus(args: {
  chainConfigured: boolean;
  walletAddress: string | null;
  pending: boolean;
  fetchStatus: string;
  error: boolean;
  amount: bigint | undefined;
}): WalletBalanceStatus {
  if (!args.chainConfigured) return { kind: "unconfigured" };
  if (args.walletAddress === null) return { kind: "no_wallet" };
  if (args.error) return { kind: "unavailable" };
  if (args.pending && args.fetchStatus !== "idle") return { kind: "loading" };
  // Settled with no amount: a disabled or never-run query. Not zero, which
  // is an empty wallet.
  if (args.amount === undefined) return { kind: "unavailable" };
  return { kind: "ready", amount: args.amount };
}
