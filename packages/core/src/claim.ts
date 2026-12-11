import type { Reward } from "./api/types.ts";
import { encodeClaim, encodeClaimReferral } from "./chain/encode.ts";
import {
  type ChainReader,
  readClaimable,
  readGatewayPaused,
  readReferralClaimable,
} from "./chain/reads.ts";
import type { EmbeddedWalletRef } from "./host/embeddedWallet.ts";
import type { HostAdapter, HostTxErrorKind } from "./host/HostAdapter.ts";
import { evmTransactionHash, HostTxError } from "./host/HostAdapter.ts";
import { claimIntent } from "./host/intents.ts";
import type { LinkedExternalWalletRef } from "./host/linkedExternalWallet.ts";
import { parseAtomicOr0 } from "./money.ts";

/**
 * On-chain claiming — prize money (`Gateway.claim()`) and referral earnings
 * (`Gateway.claimReferral()`), one flow for both.
 *
 * THE RULE THIS FILE EXISTS FOR (legacy PR #23, still binding per
 * docs/MIGRATION.md): once a transaction may have been broadcast, an error
 * must never offer a blind retry — a host wallet timeout can arrive after the
 * transaction reached the mempool, and resending is how a user gets
 * double-charged. The join machine enforces this through
 * `HostTxError.nonRetryable`. Claims are
 * verifiable, so this flow goes further and re-reads the on-chain claimable
 * after a possibly-broadcast failure:
 *
 *   claimable == 0  → the first send landed. Report success, send nothing.
 *   claimable  > 0  → unresolved. Surface a non-retryable error; the player
 *                     gets "check back shortly", never a resend button.
 *
 * Failures that provably precede broadcast (user rejected, preflight found
 * nothing to claim) stay retryable, because the flow re-checks claimable
 * before every send.
 */

export type ClaimKind = "prize" | "referral";

export type ClaimStep = "idle" | "preflight" | "send" | "verify" | "done";

export type ClaimErrorKind =
  | HostTxErrorKind
  /** Preflight found a zero balance — nothing to send a tx for. */
  | "nothing_to_claim"
  /** Every leaf of a claim card is paid on-chain, so nothing was sent. */
  | "already_paid"
  /**
   * Another claim from the same wallet, chain and kind is still running in
   * this session, so this one sent nothing (`claimFlight.ts`).
   */
  | "in_flight"
  /**
   * The Gateway is paused, which freezes claims along with every other user
   * money path — "pause means everything stops"
   * (packages/contracts/docs/INVARIANTS.md). The balance is untouched, and the
   * send would only revert with EnforcedPause, so the preflight refuses.
   */
  | "paused";

export class ClaimError extends Error {
  readonly kind: ClaimErrorKind;
  readonly step: ClaimStep;
  /**
   * False whenever another send could be the second send of the same value.
   * The UI must not render a retry action when this is false.
   */
  readonly retryable: boolean;
  /**
   * The send may have reached the chain. A claim card's failure stays
   * retryable, because a retry re-reads which leaves are paid, but a
   * transaction can still be pending. The in-flight guard holds the wallet
   * on this (`claimFlight.ts`), not on `retryable`.
   */
  readonly mayHaveBroadcast: boolean;

  constructor(
    kind: ClaimErrorKind,
    step: ClaimStep,
    message: string,
    retryable: boolean,
    options: { mayHaveBroadcast?: boolean } = {},
  ) {
    super(message);
    this.name = "ClaimError";
    this.kind = kind;
    this.step = step;
    this.retryable = retryable;
    // A preflight failure sent nothing, whatever its retry verdict.
    this.mayHaveBroadcast =
      options.mayHaveBroadcast ?? (!retryable && step !== "preflight");
  }
}

export interface ClaimDeps {
  host: HostAdapter;
  chain: ChainReader;
  gatewayAddress: `0x${string}`;
  /** The chain this build transacts on — named in the signing confirmation. */
  chainId: number;
  /**
   * Claim as this wallet instead of the session's active one.
   *
   * `Gateway.claim()` pays and drains only `msg.sender`'s accumulator. The
   * adapter accepts another managed wallet or the exact connected external
   * wallet linked to this DID. An unlinked sender fails before signing.
   */
  wallet?: `0x${string}`;
}

export interface ClaimResult {
  /**
   * "claimed": our send mined. "confirmed_after_timeout": the wallet timed
   * out but the re-check found the balance drained — the earlier send landed.
   */
  outcome: "claimed" | "confirmed_after_timeout";
  /** Atomic USDC that was claimable when the flow started. */
  amount: bigint;
  /** The tx hash when the host reported one. */
  hash: `0x${string}` | null;
}

/** The read that answers "how much is claimable" for each kind. */
function readClaimableFor(
  kind: ClaimKind,
  deps: ClaimDeps,
  wallet: `0x${string}`,
): Promise<bigint> {
  return kind === "prize"
    ? readClaimable(deps.chain, {
        gatewayAddress: deps.gatewayAddress,
        player: wallet,
      })
    : readReferralClaimable(deps.chain, {
        gatewayAddress: deps.gatewayAddress,
        referrer: wallet,
      });
}

/**
 * The refusal when no wallet can sign a claim. Nothing was sent, so a press
 * after sign-in is safe. A caller that reads the wallet itself, to lock it
 * before the run, throws this same error.
 */
export function noClaimWalletError(): ClaimError {
  return new ClaimError(
    "unavailable",
    "preflight",
    "No wallet is available to claim with. Sign in and try again.",
    true,
  );
}

export async function runClaim(
  kind: ClaimKind,
  deps: ClaimDeps,
  onStep?: (step: ClaimStep) => void,
): Promise<ClaimResult> {
  const step = (next: ClaimStep) => onStep?.(next);

  // Preflight: a send needs a wallet and a non-zero balance.
  step("preflight");
  const wallet = deps.wallet ?? (await deps.host.getActiveWalletAddress());
  if (!wallet) throw noClaimWalletError();

  let amount: bigint;
  let paused: boolean;
  try {
    [amount, paused] = await Promise.all([
      readClaimableFor(kind, deps, wallet),
      readGatewayPaused(deps.chain, { gatewayAddress: deps.gatewayAddress }),
    ]);
  } catch (cause) {
    throw new ClaimError(
      "unknown",
      "preflight",
      cause instanceof Error ? cause.message : "Could not read the contract.",
      true,
    );
  }
  if (amount <= 0n) {
    throw new ClaimError(
      "nothing_to_claim",
      "preflight",
      "There is nothing to claim on-chain for this wallet.",
      false,
    );
  }
  // The send would revert with EnforcedPause and cost a signature for nothing.
  // Claims freeze with every other money path — packages/contracts/docs/
  // INVARIANTS.md. Retryable: nothing was broadcast, and every send re-checks
  // the balance.
  if (paused) {
    throw new ClaimError(
      "paused",
      "preflight",
      "Claims are paused while the contract is under maintenance. Your balance is safe on-chain — try again once the pause lifts.",
      true,
    );
  }

  step("send");
  const request =
    kind === "prize"
      ? encodeClaim({ gatewayAddress: deps.gatewayAddress })
      : encodeClaimReferral({ gatewayAddress: deps.gatewayAddress });

  try {
    const result = await deps.host.sendTransaction({
      ...request,
      // The wallet whose accumulator the preflight measured must be the one
      // that signs, because `claim()` pays and drains `msg.sender`. Naming it
      // in `from` makes the adapter refuse a wallet swap mid-flow.
      from: wallet,
      // The adapter permits this only for a live external connector linked to
      // this DID. Other transaction paths cannot use an external sender.
      allowLinkedExternalWallet: true,
      // Silent only for a wallet we provisioned. A linked external wallet or
      // a Farcaster host wallet keeps its own prompt; the adapter decides.
      signing: "auto",
      // The preflight knows the exact amount and wallet, so the confirmation
      // names both: this call pays `msg.sender`.
      intent: claimIntent({
        kind,
        amount,
        wallet,
        gatewayAddress: deps.gatewayAddress,
        chainId: deps.chainId,
      }),
    });
    step("done");
    return { outcome: "claimed", amount, hash: evmTransactionHash(result) };
  } catch (cause) {
    if (!(cause instanceof HostTxError)) {
      throw new ClaimError(
        "unknown",
        "send",
        cause instanceof Error ? cause.message : "The transaction failed.",
        false,
      );
    }

    // A timeout may be post-broadcast, so the witness runs before any retry
    // verdict: a warm-up failure that proves nothing costs one read, while a
    // retry past a landed claim re-sends for nothing.
    if (cause.kind === "timeout") {
      // Verify: the send may be on-chain, so the balance is the truth.
      step("verify");
      let after: bigint | null = null;
      try {
        after = await readClaimableFor(kind, deps, wallet);
      } catch {
        after = null; // Read failed too — fall through to the honest error.
      }
      if (after === 0n) {
        // The earlier send landed and drained the balance: success, not a resend.
        step("done");
        return { outcome: "confirmed_after_timeout", amount, hash: cause.hash };
      }
    }

    // Provably-not-broadcast failures may retry: a second run re-checks the
    // balance before sending, so it cannot double-claim.
    if (!cause.nonRetryable) {
      throw new ClaimError(cause.kind, "send", cause.message, true);
    }
    throw new ClaimError(
      cause.kind,
      "verify",
      "The claim may still be confirming. Check back shortly — do not resend.",
      false,
    );
  }
}

/**
 * A claimable read covers the active wallet and every linked wallet on the
 * DID. The set deduplicates addresses case-insensitively.
 *
 * This is a set. The active wallet comes first, but nothing may depend on
 * that: `walletClaimablesQuery` re-orders both its cache key and its rows
 * canonically so callers naming the same wallets share one entry. Consumers
 * pair rows by address, and `claimSource` states its own preference for the
 * active wallet.
 *
 * The fan-out exists because `Gateway.getClaimable` answers per address, and a
 * historical prize can remain on a wallet the session no longer uses.
 */
export function claimableWalletSet(
  active: `0x${string}` | null,
  embedded: readonly EmbeddedWalletRef[],
  linkedExternal: readonly { address: `0x${string}` }[] = [],
): `0x${string}`[] {
  const out: `0x${string}`[] = [];
  const seen = new Set<string>();
  const push = (address: `0x${string}` | null) => {
    if (!address) return;
    const key = address.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(address);
  };
  push(active);
  for (const wallet of embedded) push(wallet.address);
  for (const wallet of linkedExternal) push(wallet.address);
  return out;
}

/**
 * The unclaimed prize figure a claim UI shows and gates its button on.
 *
 * The chain is authoritative once its read has resolved: `Gateway.claim()`
 * drains the wallet's whole on-chain accumulator in one transaction, and the
 * API's reward rows can lag the indexer. Undefined — the read has not settled,
 * is not configured, or the wallet is not known yet — falls back to summing
 * the API's unclaimed rows, so the figure never blanks out.
 */
export function unclaimedPrizeAmount(
  rewards: Reward[] | undefined,
  chainClaimable: bigint | undefined,
): bigint {
  if (chainClaimable !== undefined) return chainClaimable;
  return (rewards ?? [])
    .filter((reward) => !reward.claimed)
    .reduce((total, reward) => total + parseAtomicOr0(reward.amount_usdt), 0n);
}

/** What a "claim" UI should show for the unclaimed figure and its CTA. */
export type UnclaimedPrizeStatus =
  | { kind: "loading" }
  /** A source that was actually needed for the answer failed to load. */
  | { kind: "unavailable" }
  | { kind: "ready"; amount: bigint };

/**
 * The loading/error/ready decision `unclaimedPrizeAmount` does not make. That
 * function is a pure fallback chain, which is right for the success path and
 * wrong for the failure path: a query with `undefined` data looks the same
 * whether it is loading, disabled, or errored, so a caller that feeds raw
 * `.data` values renders a silent "0.00" on a failed fetch —
 * indistinguishable from "nothing to claim".
 *
 * `chainInUse` means the chain read is the source this build would use
 * (configured, wallet known), whether or not it has resolved. It decides whose
 * pending or error state gates the answer:
 *
 *  - chain in use and resolved → its amount, whatever rewards is doing; the
 *    chain is authoritative once it has answered.
 *  - chain in use, loading → loading.
 *  - chain in use, errored → fall back to rewards, but wait on it rather than
 *    assume zero, and report "unavailable" only if rewards fails too.
 *  - chain not in use → rewards alone decides.
 */
export function unclaimedPrizeStatus(args: {
  chainInUse: boolean;
  chainPending: boolean;
  chainError: boolean;
  chainAmount: bigint | undefined;
  rewardsPending: boolean;
  rewardsError: boolean;
  rewards: Reward[] | undefined;
}): UnclaimedPrizeStatus {
  const {
    chainInUse,
    chainPending,
    chainError,
    chainAmount,
    rewardsPending,
    rewardsError,
    rewards,
  } = args;

  if (chainInUse) {
    if (chainAmount !== undefined) {
      return { kind: "ready", amount: chainAmount };
    }
    if (chainPending) return { kind: "loading" };
    if (!chainError) {
      // Settled, in use, no amount, no error: a state the query lifecycle
      // should not produce. Treat it as an error rather than falling through
      // to rewards as if the chain had never been consulted.
      return { kind: "unavailable" };
    }
    // Chain errored: fall back to rewards, whose own loading and error state
    // gates the answer below.
  }

  if (rewardsPending) return { kind: "loading" };
  if (rewardsError) return { kind: "unavailable" };
  return { kind: "ready", amount: unclaimedPrizeAmount(rewards, undefined) };
}

/**
 * Which wallet a single-button claim UI signs from, and how much it collects.
 * `/rewards` renders one card per funded wallet; the league reveal is one
 * sheet with one button and has to pick.
 *
 * The credited wallet wins, and balances are only the fallback. `credited` is
 * the address the backend's reward row names for this league
 * (`RevealPrize.wallet`). Ranking by balance alone gets the wrong answer
 * whenever the active wallet holds any leftover: 1 USDC stranded on A and this
 * league's 40 USDC on B would sign from A, collect the 1, show a "Claimed"
 * receipt, and never offer the 40. Balance says which wallets have money; only
 * the row says which one has this money.
 *
 * The fallback is the active wallet when it is funded, otherwise any funded
 * one. It is reached when the row names no wallet, names one this DID cannot
 * sign from, or names one already drained.
 *
 * Each preference is stated here rather than inherited from the order of
 * `perWallet`, which the caller does not control: `walletClaimablesQuery`
 * canonicalizes both its key and its rows.
 *
 * Nothing funded anywhere returns `wallet: null` with `amount: 0n`. An
 * `undefined` `perWallet` — the read has not settled — returns `amount: null`.
 * The two differ: a caller that reads "not read" as "nothing" either prints a
 * zero or signs from a default.
 */
export function claimSource(
  perWallet: readonly { player: `0x${string}`; amount: bigint }[] | undefined,
  activeWallet: `0x${string}` | null,
  /** `RevealPrize.wallet` — the wallet the backend credited THIS prize to. */
  credited?: `0x${string}` | null,
): {
  /** The funded wallet to sign from, or null when none is funded / not read. */
  wallet: `0x${string}` | null;
  /**
   * That wallet's claimable, or null when the read has not settled. A settled
   * read with nothing funded is `0n`, not null: conflating the two prints
   * "Claim 0.00 USDC".
   */
  amount: bigint | null;
  /** True when the money is on a wallet this session is not transacting from. */
  fromOtherWallet: boolean;
  /**
   * How many other wallets still hold a claimable. Non-zero means one
   * `claim()` does not empty the account, because it drains `msg.sender` and
   * nobody else, so a UI must not present its receipt as the end of the story.
   */
  othersFunded: number;
} {
  if (perWallet === undefined) {
    return {
      wallet: null,
      amount: null,
      fromOtherWallet: false,
      othersFunded: 0,
    };
  }

  const fundedShares = perWallet.filter((share) => share.amount > 0n);
  const at = (address: string | null | undefined) =>
    address
      ? fundedShares.find(
          (share) => share.player.toLowerCase() === address.toLowerCase(),
        )
      : undefined;
  // Credited first (this league's money), then the active wallet, then
  // whatever is funded.
  const chosen = at(credited) ?? at(activeWallet) ?? fundedShares[0];

  if (!chosen) {
    return {
      wallet: null,
      amount: 0n,
      fromOtherWallet: false,
      othersFunded: 0,
    };
  }

  return {
    wallet: chosen.player,
    amount: chosen.amount,
    fromOtherWallet:
      activeWallet !== null &&
      chosen.player.toLowerCase() !== activeWallet.toLowerCase(),
    othersFunded: fundedShares.length - 1,
  };
}

const EVM_ADDRESS = /^0x[0-9a-fA-F]{40}$/;

const sameAddress = (a: string | null, b: string | null): boolean =>
  a !== null && b !== null && a.toLowerCase() === b.toLowerCase();

/** `address` when it is an EVM address that no wallet in `claimSet` matches. */
export function unlinkedRecordedWallet(
  recorded: string | null | undefined,
  claimSet: readonly `0x${string}`[],
): `0x${string}` | null {
  const address = (recorded ?? "").trim();
  if (!EVM_ADDRESS.test(address)) return null;
  if (claimSet.some((wallet) => sameAddress(wallet, address))) return null;
  return address as `0x${string}`;
}

/**
 * The account's recorded wallet (`users.wallet_address`) when only the mini
 * app can sign for it, on the web. A mini app join records the Farcaster
 * wallet. Privy may not link it, and a linked one has no browser connector
 * (docs/DECISIONS.md, 2026-10-12). A linked wallet counts only when the API
 * names it as the Farcaster client wallet: any other is a locked extension,
 * which the web can sign for once unlocked.
 */
export function miniAppRecordedWallet(args: {
  recorded: string | null | undefined;
  claimSet: readonly `0x${string}`[];
  linkedExternal: readonly LinkedExternalWalletRef[];
  /** `GET /users/self/farcaster-wallets`. */
  farcasterWallets: readonly string[];
}): `0x${string}` | null {
  const address = (args.recorded ?? "").trim();
  if (!EVM_ADDRESS.test(address)) return null;
  const linked = args.linkedExternal.find((wallet) =>
    sameAddress(wallet.address, address),
  );
  if (linked) {
    const farcaster = args.farcasterWallets.some((wallet) =>
      sameAddress(wallet, address),
    );
    return !linked.connected && farcaster ? (address as `0x${string}`) : null;
  }
  return unlinkedRecordedWallet(address, args.claimSet);
}

/**
 * The part of a claimable read that only the mini app can claim: the share of
 * `miniAppRecorded`. Zero when no such wallet exists or it holds nothing.
 */
export function miniAppOnlyClaimable(
  perWallet: readonly { player: `0x${string}`; amount: bigint }[],
  miniAppRecorded: string | null,
): bigint {
  return (
    perWallet.find((share) => sameAddress(share.player, miniAppRecorded))
      ?.amount ?? 0n
  );
}

/**
 * Where a claim for `wallet` can be signed. `claim()` pays `msg.sender`, so a
 * claim signed by any other wallet reverts or drains the wrong balance.
 *
 *   here      this surface signs for the wallet
 *   mini_app  the web cannot sign: the recorded Farcaster wallet
 *   website   the mini app signs only from its League.fun wallet and the
 *             Farcaster wallet
 */
export type ClaimPlace = "here" | "mini_app" | "website";

export function claimPlace(args: {
  onWeb: boolean;
  wallet: string | null;
  /**
   * In the mini app, the wallets it signs for: the session wallet, and the
   * Farcaster wallet when the League.fun wallet is the session wallet.
   */
  signable: readonly string[];
  /** `miniAppRecordedWallet`, on the web only. */
  miniAppRecorded: string | null;
}): ClaimPlace {
  if (args.wallet === null) return "here";
  if (args.onWeb) {
    return sameAddress(args.wallet, args.miniAppRecorded) ? "mini_app" : "here";
  }
  return args.signable.some((wallet) => sameAddress(wallet, args.wallet))
    ? "here"
    : "website";
}

/** The sentence a claim UI shows in place of its button, or null. */
export function claimPlaceNote(place: ClaimPlace): string | null {
  if (place === "mini_app") return "Claim this in the League.fun mini app.";
  if (place === "website") {
    return "Claim this on the League.fun website, where this wallet signs.";
  }
  return null;
}
