import { isAddress } from "viem";
import type { Reward } from "./api/types.ts";
import { encodeUsdcTransfer } from "./chain/encode.ts";
import { type ChainReader, readUsdcBalance } from "./chain/reads.ts";
import {
  type EmbeddedWalletRef,
  selectWalletByStableOrder,
} from "./host/embeddedWallet.ts";
import type { HostAdapter, HostTxErrorKind } from "./host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "./host/HostAdapter.ts";
import { recoverIntent } from "./host/intents.ts";

/**
 * Recovery of USDC stranded on a non-active embedded wallet.
 *
 * A cohort of accounts carries two Privy embedded EVM wallets on one DID (see
 * `host/embeddedWallet.ts`), and money on the losing address does not move on
 * its own. Both wallets hang off the same DID, so Privy signs from either once
 * it is handed the address: the sweep is a full-balance `USDC.transfer` from
 * the duplicate into the wallet the app transacts with.
 *
 * The direction invariant. Funds move to the active canonical wallet, the one
 * every join, withdraw, and claim signs from. The destination must match both
 * the complete DID wallet set and the live host at the moment of signing.
 *
 * The settled check. The active wallet is picked over `useWallets()`, which
 * hydrates late. `linkedAccounts` provides the complete set and its HD indexes.
 * Recovery waits until the active wallet equals the canonical wallet from that
 * complete set. This uses the same selection rule as normal transactions.
 *
 * The anchor veto. The backend records which wallet each prize was credited to
 * (`league_rewards.wallet_address`). It is a veto, never a fallback: if the
 * backend names a different wallet on this DID than the one this session
 * transacts from, the account is in a state this flow cannot reason about, and
 * it moves nothing. An absent anchor is not a disagreement. The anchor counts
 * unclaimed rows only; see `sweepAnchorAddress`.
 *
 * The sweep is sent from a Privy embedded wallet, so the adapter sponsors the
 * gas and a source holding 0 ETH still sweeps. An account with one embedded
 * wallet has an empty candidate list and never sees any of this.
 */

export type SweepIneligibleReason =
  /** The DID has no known embedded wallets, or only one. Nothing to sweep. */
  | "no_candidates"
  /** No active wallet, or the active wallet is not in the embedded set. */
  | "no_active"
  /** Hydration window: the active pick could still move. See the header. */
  | "unsettled"
  /** The backend credited prizes to a different wallet on this DID. */
  | "anchor_disagrees";

export interface SweepEligibility {
  /**
   * Where recovered funds go: the wallet the app transacts with, or null
   * when no sweep may be offered. Never a wallet the user does not play with.
   */
  destination: `0x${string}` | null;
  /** Embedded wallets other than the destination: the possible sources. */
  candidates: EmbeddedWalletRef[];
  reason: SweepIneligibleReason | null;
}

const NONE = (reason: SweepIneligibleReason): SweepEligibility => ({
  destination: null,
  candidates: [],
  reason,
});

/**
 * Decide whether a sweep may be offered at all, and in which direction. The UI
 * feeds it the session's active wallet, the complete embedded set
 * (`listEmbeddedWallets`), and the backend anchor (`sweepAnchorAddress`).
 */
export function sweepEligibility(args: {
  activeWallet: `0x${string}` | null;
  /** The complete embedded set for the DID, from `listEmbeddedWallets`. */
  wallets: readonly EmbeddedWalletRef[];
  /** Backend-recorded prize wallet, or null when unknown. A veto, never a fallback. */
  anchor: `0x${string}` | null;
}): SweepEligibility {
  const { activeWallet, wallets, anchor } = args;
  if (wallets.length < 2) return NONE("no_candidates");

  const active = activeWallet?.toLowerCase() ?? null;
  const owned =
    active !== null &&
    wallets.some((wallet) => wallet.address.toLowerCase() === active);
  if (!active || !owned) return NONE("no_active");

  const canonical = selectWalletByStableOrder(wallets);
  if (canonical?.address.toLowerCase() !== active) return NONE("unsettled");

  // Only a wallet on this DID can veto. An anchor address the session cannot
  // sign from is a different problem than this card solves.
  if (
    anchor &&
    anchor.toLowerCase() !== active &&
    wallets.some(
      (wallet) => wallet.address.toLowerCase() === anchor.toLowerCase(),
    )
  ) {
    return NONE("anchor_disagrees");
  }

  return {
    destination:
      wallets.find((wallet) => wallet.address.toLowerCase() === active)
        ?.address ?? null,
    candidates: wallets.filter(
      (wallet) => wallet.address.toLowerCase() !== active,
    ),
    reason: null,
  };
}

/**
 * The backend-recorded prize wallet for this account, derived from the reward
 * rows the API already returns. When rows disagree, because the player joined
 * leagues from different wallets, the most frequent address wins with the
 * lowercase address as the tie-break, so the anchor is deterministic.
 *
 * Unclaimed rows only. Counting claimed rows makes the veto permanent: prizes
 * credited to wallet A and claimed from A leave every row naming A forever, so
 * `anchor_disagrees` vetoes every sweep and A has no other egress, because
 * withdraw signs from the active wallet only. The veto asks whether the
 * backend still credits prizes somewhere this session does not transact from,
 * which is a question about pending money. A fully-claimed history names no
 * anchor; a single unclaimed row on another wallet still vetoes.
 */
export function sweepAnchorAddress(
  rewards: readonly Reward[] | undefined,
): `0x${string}` | null {
  const tally = new Map<string, { address: `0x${string}`; count: number }>();
  for (const row of rewards ?? []) {
    if (row.claimed) continue;
    if (!row.wallet_address || !isAddress(row.wallet_address)) continue;
    const key = row.wallet_address.toLowerCase();
    const seen = tally.get(key);
    if (seen) {
      seen.count += 1;
    } else {
      tally.set(key, { address: row.wallet_address, count: 1 });
    }
  }
  if (tally.size === 0) return null;
  const best = [...tally.values()].sort(
    (a, b) =>
      b.count - a.count ||
      a.address.toLowerCase().localeCompare(b.address.toLowerCase()),
  )[0];
  return best?.address ?? null;
}

export type SweepStep = "preflight" | "send" | "verify" | "done";

export type SweepErrorKind =
  | HostTxErrorKind
  /** The source wallet holds no USDC: already swept, or spent elsewhere. */
  | "nothing_to_recover"
  /**
   * The requested sweep would move money out of the wallet the session plays
   * with, or into itself. Refused unconditionally; see the direction invariant
   * in the module header.
   */
  | "wrong_direction";

export class SweepError extends Error {
  readonly kind: SweepErrorKind;
  readonly step: SweepStep;
  /**
   * False whenever a resend could be the second transfer of the same money.
   * The UI must not render a retry action when this is false.
   */
  readonly retryable: boolean;

  constructor(
    kind: SweepErrorKind,
    step: SweepStep,
    message: string,
    retryable: boolean,
  ) {
    super(message);
    this.name = "SweepError";
    this.kind = kind;
    this.step = step;
    this.retryable = retryable;
  }
}

export interface SweepDeps {
  host: HostAdapter;
  chain: ChainReader;
  usdcAddress: `0x${string}`;
  /** Named in the signing confirmation so the user can check the network. */
  chainId: number;
}

export interface SweepResult {
  /**
   * "swept": the send mined. "confirmed_after_timeout": the wallet timed out,
   * and the re-read found the source drained, so the earlier send landed.
   */
  outcome: "swept" | "confirmed_after_timeout";
  /** Atomic USDC transferred: the source's fresh full balance. */
  amount: bigint;
  hash: `0x${string}` | null;
}

/**
 * Sweep the source wallet's entire USDC balance into the destination.
 *
 * A resent transfer is money sent twice, but unlike a plain withdraw this flow
 * can verify: it sweeps the full balance, so after a possibly-broadcast
 * failure a source balance of exactly 0 proves the transfer landed.
 */
export async function runOrphanSweep(
  deps: SweepDeps,
  input: { source: `0x${string}`; destination: `0x${string}` },
  onStep?: (step: SweepStep) => void,
): Promise<SweepResult> {
  const step = (next: SweepStep) => onStep?.(next);
  const { source, destination } = input;

  step("preflight");
  if (source.toLowerCase() === destination.toLowerCase()) {
    throw new SweepError(
      "wrong_direction",
      "preflight",
      "Source and destination are the same wallet.",
      false,
    );
  }
  // Recheck the destination against the live host. The rendered eligibility
  // result can become stale before the user confirms the transfer.
  const active = await deps.host.getActiveWalletAddress();
  if (!active || destination.toLowerCase() !== active.toLowerCase()) {
    throw new SweepError(
      "wrong_direction",
      "preflight",
      "The recovery destination is no longer the active wallet.",
      false,
    );
  }

  // A fresh read, not the figure on screen: the scan may be minutes old, and
  // transferring a stale higher amount reverts.
  let amount: bigint;
  try {
    amount = await readUsdcBalance(deps.chain, {
      usdcAddress: deps.usdcAddress,
      owner: source,
    });
  } catch (cause) {
    throw new SweepError(
      "unknown",
      "preflight",
      cause instanceof Error ? cause.message : "Could not read the balance.",
      true,
    );
  }
  if (amount <= 0n) {
    throw new SweepError(
      "nothing_to_recover",
      "preflight",
      "That wallet is already empty.",
      false,
    );
  }

  step("send");
  try {
    const result = await deps.host.sendTransaction({
      ...encodeUsdcTransfer({
        usdcAddress: deps.usdcAddress,
        to: destination,
        amount,
      }),
      // Sign with the stranded wallet: Privy signs for any embedded wallet on
      // the logged-in DID, and the adapter refuses an address that is not on
      // the DID, so a wrong value fails closed.
      from: source,
      // The source is always an embedded wallet on the DID, so this is silent.
      signing: "auto",
      intent: recoverIntent({
        amount,
        source,
        destination,
        chainId: deps.chainId,
      }),
    });
    step("done");
    return { outcome: "swept", amount, hash: evmTransactionHash(result) };
  } catch (cause) {
    if (!(cause instanceof HostTxError)) {
      // An unclassified throw is no proof the send never broadcast, so it gets
      // the cautious verdict: no retry.
      throw new SweepError(
        "unknown",
        "send",
        cause instanceof Error ? cause.message : "The transfer failed.",
        false,
      );
    }
    // A timeout may be post-broadcast, so the witness runs before any retry
    // verdict: a warm-up failure that proves nothing costs one read, while a
    // retry past a landed sweep transfers twice.
    if (cause.kind === "timeout") {
      // A drained source proves the send landed.
      step("verify");
      let after: bigint | null = null;
      try {
        after = await readUsdcBalance(deps.chain, {
          usdcAddress: deps.usdcAddress,
          owner: source,
        });
      } catch {
        after = null; // The read failed too, so fall through to the error.
      }
      if (after === 0n) {
        step("done");
        return { outcome: "confirmed_after_timeout", amount, hash: cause.hash };
      }
    }
    if (!cause.nonRetryable) {
      // Provably-not-broadcast failures may retry: the flow re-reads the
      // balance before every send, so a second run cannot double-transfer.
      throw new SweepError(cause.kind, "send", cause.message, true);
    }
    throw new SweepError(
      cause.kind,
      "verify",
      "The recovery may still be confirming. Check back shortly — do not resend.",
      false,
    );
  }
}
