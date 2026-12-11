import { describe, expect, it, vi } from "vitest";
import type { Reward } from "./api/types.ts";
import type { ChainReader } from "./chain/reads.ts";
import {
  ClaimError,
  claimableWalletSet,
  claimPlace,
  claimPlaceNote,
  claimSource,
  miniAppOnlyClaimable,
  miniAppRecordedWallet,
  noClaimWalletError,
  runClaim,
  unclaimedPrizeAmount,
  unclaimedPrizeStatus,
} from "./claim.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";

/**
 * The claim flow's one non-negotiable: after a failure that may have been
 * broadcast, never resend — re-read the chain and let the balance answer.
 * Every test that matters here counts `sentTransactions`.
 */

const GATEWAY = "0x1111111111111111111111111111111111111111" as const;
const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const CHAIN_ID = 8453;

/**
 * ChainReader whose claimable answers come from a scripted queue. The
 * preflight also reads `paused()`, so that read is dispatched by function name
 * and answers `opts.paused` (default: not paused) without consuming the queue.
 */
function readerWithClaimable(
  values: bigint[],
  opts: { paused?: boolean } = {},
): {
  reader: ChainReader;
  readContract: ReturnType<typeof vi.fn>;
} {
  const queue = [...values];
  const readContract = vi.fn((args: { functionName: string }) => {
    if (args.functionName === "paused") {
      return Promise.resolve(opts.paused ?? false);
    }
    return Promise.resolve(queue.length > 1 ? queue.shift() : queue[0]);
  });
  return {
    reader: {
      readContract: readContract as unknown as ChainReader["readContract"],
      getChainId: () => Promise.resolve(31337),
      getCode: () => Promise.resolve("0x"),
      getBalance: () => Promise.resolve(0n),
      getGasPrice: () => Promise.resolve(0n),
      getTransactionReceipt: () =>
        Promise.reject(new Error("unexpected receipt read")),
      getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    },
    readContract,
  };
}

/** The queue-consuming (claimable) reads only, ignoring `paused()` probes. */
function claimableReads(readContract: ReturnType<typeof vi.fn>) {
  return readContract.mock.calls.filter(
    (call) => call[0].functionName !== "paused",
  );
}

function host(overrides: Partial<{ wallet: `0x${string}` | null }> = {}) {
  return new StubHostAdapter({
    did: "did:privy:me",
    authToken: "token",
    walletAddress: overrides.wallet === undefined ? WALLET : overrides.wallet,
    chainId: 31337,
  });
}

describe("runClaim — happy paths", () => {
  it("preflights the balance, sends claim(), reports amount and hash", async () => {
    const { reader, readContract } = readerWithClaimable([12_500_000n]);
    const adapter = host();
    const steps: string[] = [];

    const result = await runClaim(
      "prize",
      {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      },
      (step) => steps.push(step),
    );

    expect(result.outcome).toBe("claimed");
    expect(result.amount).toBe(12_500_000n);
    expect(result.hash).toMatch(/^0x/);
    expect(steps).toEqual(["preflight", "send", "done"]);
    expect(adapter.sentTransactions).toHaveLength(1);
    expect(adapter.sentTransactions[0]?.to).toBe(GATEWAY);
    expect(readContract.mock.calls[0]?.[0].functionName).toBe("getClaimable");
  });

  it("shows the user the exact amount and destination before they sign", async () => {
    // The preflight knows both, so the confirmation can name both.
    const { reader } = readerWithClaimable([12_500_000n]);
    const adapter = host();

    await runClaim("prize", {
      host: adapter,
      chain: reader,
      gatewayAddress: GATEWAY,
      chainId: CHAIN_ID,
    });

    const intent = adapter.sentTransactions[0]?.intent;
    expect(intent?.title).toBe("Claim 12.50 USDC");
    expect(intent?.description).toContain("12.50 USDC");
    // The claim pays msg.sender — the wallet must be named, not implied.
    expect(intent?.description).toContain(WALLET.slice(0, 6));
    expect(intent?.description).toContain("msg.sender");
  });

  it("claims referral earnings through referralClaimable + claimReferral", async () => {
    const { reader, readContract } = readerWithClaimable([5_000_000n]);
    const adapter = host();

    const result = await runClaim("referral", {
      host: adapter,
      chain: reader,
      gatewayAddress: GATEWAY,
      chainId: CHAIN_ID,
    });

    expect(result.outcome).toBe("claimed");
    expect(readContract.mock.calls[0]?.[0].functionName).toBe(
      "referralClaimable",
    );
    // claim() and claimReferral() have different selectors: a mixup claims the
    // wrong pot.
    expect(adapter.sentTransactions[0]?.data).not.toBeUndefined();
  });

  it("names the signing wallet in `from`, so the adapter can refuse a swap", async () => {
    const { reader } = readerWithClaimable([12_500_000n]);
    const adapter = host();

    await runClaim("prize", {
      host: adapter,
      chain: reader,
      gatewayAddress: GATEWAY,
      chainId: CHAIN_ID,
    });

    expect(adapter.sentTransactions[0]?.from).toBe(WALLET);
    // The adapter honors it only for a wallet we provisioned.
    expect(adapter.sentTransactions[0]?.signing).toBe("auto");
  });

  it("claims from an explicitly named wallet — the multi-wallet account's second prize", async () => {
    // claim() pays and drains msg.sender, so a prize credited to the second
    // embedded wallet is reachable only from it. Both the preflight read and
    // the send must target that wallet: reading one wallet and signing from
    // another claims nothing.
    const SECOND = "0x00000000000000000000000000000000000000bb" as const;
    const { reader, readContract } = readerWithClaimable([7_000_000n]);
    const adapter = host();

    const result = await runClaim("prize", {
      host: adapter,
      chain: reader,
      gatewayAddress: GATEWAY,
      chainId: CHAIN_ID,
      wallet: SECOND,
    });

    expect(result.amount).toBe(7_000_000n);
    expect(claimableReads(readContract)[0]?.[0].args).toEqual([SECOND]);
    expect(adapter.sentTransactions[0]?.from).toBe(SECOND);
    expect(adapter.sentTransactions[0]?.allowLinkedExternalWallet).toBe(true);
    expect(adapter.sentTransactions[0]?.intent?.description).toContain(
      SECOND.slice(0, 6),
    );
  });
});

describe("runClaim — preflight refusals (no tx is ever sent)", () => {
  it("refuses with nothing_to_claim on a zero balance", async () => {
    const { reader } = readerWithClaimable([0n]);
    const adapter = host();

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({
      kind: "nothing_to_claim",
      retryable: false,
      // A preflight refusal sent nothing, whatever its retry verdict.
      mayHaveBroadcast: false,
    });
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses without a wallet", async () => {
    const { reader } = readerWithClaimable([1n]);
    const adapter = host({ wallet: null });

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toEqual(noClaimWalletError());
    expect(noClaimWalletError()).toMatchObject({
      kind: "unavailable",
      step: "preflight",
      retryable: true,
    });
    expect(adapter.sentTransactions).toHaveLength(0);
  });
});

describe("runClaim — PR #23: never retry after broadcast", () => {
  it("does not mark a warm-up timeout that sent nothing (DECISIONS 2026-09-08)", async () => {
    // The host proves nothing left: `nonRetryable: false`. The guard must
    // free the wallet at once, or "you can safely try again" would lie.
    const { reader } = readerWithClaimable([12_500_000n, 12_500_000n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet warming up", {
      nonRetryable: false,
    });

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({
      kind: "timeout",
      retryable: true,
      mayHaveBroadcast: false,
    });
  });

  it("treats a timeout whose re-check finds a drained balance as SUCCESS, without resending", async () => {
    // First read (preflight): 12.5 USDC claimable. Second read (verify): 0 —
    // the timed-out send actually landed.
    const { reader } = readerWithClaimable([12_500_000n, 0n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out", {
      hash: "0xdeadbeef" as `0x${string}`,
    });
    const steps: string[] = [];

    const result = await runClaim(
      "prize",
      {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      },
      (step) => steps.push(step),
    );

    expect(result.outcome).toBe("confirmed_after_timeout");
    expect(result.hash).toBe("0xdeadbeef");
    expect(steps).toContain("verify");
    // The assertion: the flow verified instead of resending.
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("surfaces a NON-retryable error when the re-check still shows a balance", async () => {
    // The send may be in the mempool and the balance has not moved. A retry
    // here is how a user gets double-charged.
    const { reader } = readerWithClaimable([12_500_000n, 12_500_000n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");

    const promise = runClaim("prize", {
      host: adapter,
      chain: reader,
      gatewayAddress: GATEWAY,
      chainId: CHAIN_ID,
    });
    await expect(promise).rejects.toBeInstanceOf(ClaimError);
    await expect(promise).rejects.toMatchObject({
      step: "verify",
      retryable: false,
      // The in-flight guard holds the wallet on this (`claimFlight.ts`).
      mayHaveBroadcast: true,
    });
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("stays non-retryable even when the verify read itself fails", async () => {
    // Chain read down right after a timeout: the answer is "unknown, do not
    // resend", not "try again". Dispatch by function name so the preflight's
    // paused() probe succeeds and only the verify read fails.
    let claimableCalls = 0;
    const readContract = vi.fn((args: { functionName: string }) => {
      if (args.functionName === "paused") return Promise.resolve(false);
      claimableCalls += 1;
      return claimableCalls === 1
        ? Promise.resolve(12_500_000n)
        : Promise.reject(new Error("rpc down"));
    });
    const reader: ChainReader = {
      readContract: readContract as unknown as ChainReader["readContract"],
      getChainId: () => Promise.resolve(31337),
      getCode: () => Promise.resolve("0x"),
      getBalance: () => Promise.resolve(0n),
      getGasPrice: () => Promise.resolve(0n),
      getTransactionReceipt: () =>
        Promise.reject(new Error("unexpected receipt read")),
      getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
    };
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({ retryable: false });
  });

  it("keeps provably-unbroadcast failures retryable (user rejection)", async () => {
    const { reader, readContract } = readerWithClaimable([12_500_000n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("rejected", "user said no");

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({
      kind: "rejected",
      retryable: true,
      mayHaveBroadcast: false,
    });
    // No verify read happened — rejection precedes broadcast by definition.
    expect(claimableReads(readContract)).toHaveLength(1);
  });
});

describe("runClaim — pause freezes claims (owner decision 2026-08-18)", () => {
  it("refuses with `paused` before asking for a signature", async () => {
    // The balance is there, but the Gateway is paused: the send would only
    // revert with EnforcedPause, so the preflight refuses in words.
    const { reader } = readerWithClaimable([12_500_000n], { paused: true });
    const adapter = host();

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({
      kind: "paused",
      step: "preflight",
      // Nothing was broadcast, and every retry re-checks the balance first.
      retryable: true,
    });
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("applies to referral claims exactly as to prize claims", async () => {
    const { reader } = readerWithClaimable([5_000_000n], { paused: true });
    const adapter = host();

    await expect(
      runClaim("referral", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({ kind: "paused", step: "preflight" });
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("still reports nothing_to_claim on a zero balance while paused", async () => {
    // With nothing to claim, the pause is irrelevant to this wallet — the
    // zero balance is the answer the user can act on.
    const { reader } = readerWithClaimable([0n], { paused: true });
    const adapter = host();

    await expect(
      runClaim("prize", {
        host: adapter,
        chain: reader,
        gatewayAddress: GATEWAY,
        chainId: CHAIN_ID,
      }),
    ).rejects.toMatchObject({ kind: "nothing_to_claim" });
    expect(adapter.sentTransactions).toHaveLength(0);
  });
});

describe("unclaimedPrizeAmount", () => {
  function reward(overrides: Partial<Reward> = {}): Reward {
    return {
      league_id: "l1",
      user_id: "u1",
      wallet_address: "0x00000000000000000000000000000000000000aa",
      amount_bps: 500,
      amount_usdt: "10000000",
      amount_usdt_decimal: "10.00",
      claimed: false,
      claimed_at: null,
      claimed_tx_hash: null,
      ...overrides,
    };
  }

  it("prefers a resolved chain read, even when it is zero", () => {
    // The chain drains the whole accumulator in one transaction, so it is
    // authoritative whenever it has answered, including "nothing owed", which
    // must not fall back to a stale API row.
    expect(unclaimedPrizeAmount([reward()], 0n)).toBe(0n);
    expect(unclaimedPrizeAmount([reward()], 5_000_000n)).toBe(5_000_000n);
  });

  it("falls back to summing the API's unclaimed rows when the chain hasn't answered", () => {
    const rewards = [
      reward({ league_id: "l1", amount_usdt: "10000000", claimed: false }),
      reward({ league_id: "l2", amount_usdt: "3000000", claimed: true }),
      reward({ league_id: "l3", amount_usdt: "2000000", claimed: false }),
    ];
    expect(unclaimedPrizeAmount(rewards, undefined)).toBe(12_000_000n);
  });

  it("is 0 for no rewards and no chain read", () => {
    expect(unclaimedPrizeAmount(undefined, undefined)).toBe(0n);
    expect(unclaimedPrizeAmount([], undefined)).toBe(0n);
  });
});

describe("unclaimedPrizeStatus", () => {
  function reward(overrides: Partial<Reward> = {}): Reward {
    return {
      league_id: "l1",
      user_id: "u1",
      wallet_address: "0x00000000000000000000000000000000000000aa",
      amount_bps: 500,
      amount_usdt: "10000000",
      amount_usdt_decimal: "10.00",
      claimed: false,
      claimed_at: null,
      claimed_tx_hash: null,
      ...overrides,
    };
  }

  const base = {
    chainInUse: true,
    chainPending: false,
    chainError: false,
    chainAmount: undefined as bigint | undefined,
    rewardsPending: false,
    rewardsError: false,
    rewards: undefined as Reward[] | undefined,
  };

  it("prefers a resolved chain amount, even when rewards has errored", () => {
    // The chain is authoritative once it has answered: a rewards fetch failing
    // afterward must not un-ready a known good number.
    expect(
      unclaimedPrizeStatus({
        ...base,
        chainAmount: 5_000_000n,
        rewardsError: true,
      }),
    ).toEqual({ kind: "ready", amount: 5_000_000n });
  });

  it("is loading while the in-use chain read is still pending", () => {
    expect(unclaimedPrizeStatus({ ...base, chainPending: true })).toEqual({
      kind: "loading",
    });
  });

  // A failed fetch must never render as "0.00": that is indistinguishable from
  // "nothing to claim", so a player with a prize reads that they have none.
  it("is unavailable — not a silent 0 — when the chain errors AND rewards also errors", () => {
    expect(
      unclaimedPrizeStatus({ ...base, chainError: true, rewardsError: true }),
    ).toEqual({ kind: "unavailable" });
  });

  it("waits on rewards rather than reporting unavailable while a chain error's fallback is still loading", () => {
    expect(
      unclaimedPrizeStatus({
        ...base,
        chainError: true,
        rewardsPending: true,
      }),
    ).toEqual({ kind: "loading" });
  });

  it("falls back to the rewards sum once it resolves after a chain error", () => {
    expect(
      unclaimedPrizeStatus({
        ...base,
        chainError: true,
        rewards: [reward({ amount_usdt: "7000000", claimed: false })],
      }),
    ).toEqual({ kind: "ready", amount: 7_000_000n });
  });

  it("is unavailable when the chain settles with neither an amount nor an error flag", () => {
    // A state the query lifecycle should not produce, and the function must
    // not read it as "the chain says nothing to claim".
    expect(unclaimedPrizeStatus({ ...base })).toEqual({ kind: "unavailable" });
  });

  it("when the chain isn't in use, rewards alone decides loading/unavailable/ready", () => {
    expect(
      unclaimedPrizeStatus({
        ...base,
        chainInUse: false,
        rewardsPending: true,
      }),
    ).toEqual({ kind: "loading" });
    expect(
      unclaimedPrizeStatus({ ...base, chainInUse: false, rewardsError: true }),
    ).toEqual({ kind: "unavailable" });
    expect(
      unclaimedPrizeStatus({
        ...base,
        chainInUse: false,
        rewards: [reward({ amount_usdt: "1000000", claimed: false })],
      }),
    ).toEqual({ kind: "ready", amount: 1_000_000n });
  });
});

describe("claimableWalletSet", () => {
  const A = "0x00000000000000000000000000000000000000Aa" as const;
  const B = "0x00000000000000000000000000000000000000bB" as const;
  const ref = (address: `0x${string}`, walletIndex: number | null = null) => ({
    address,
    walletIndex,
    connected: false,
  });

  it("collapses to [active] for a single-wallet account — the common case", () => {
    expect(claimableWalletSet(A, [ref(A)])).toEqual([A]);
  });

  it("puts the active wallet first and includes every embedded wallet", () => {
    expect(claimableWalletSet(B, [ref(A, 0), ref(B, 1)])).toEqual([B, A]);
  });

  it("dedupes case-insensitively — one spelling per wallet, active's wins", () => {
    expect(
      claimableWalletSet(A, [ref(A.toLowerCase() as `0x${string}`), ref(B)]),
    ).toEqual([A, B]);
  });

  it("works with no active wallet (embedded set only) and with nothing at all", () => {
    expect(claimableWalletSet(null, [ref(A)])).toEqual([A]);
    expect(claimableWalletSet(null, [])).toEqual([]);
  });

  it("includes each linked external address once after embedded onboarding", () => {
    expect(
      claimableWalletSet(A, [ref(A)], [{ address: B }, { address: A }]),
    ).toEqual([A, B]);
  });
});

/**
 * The league reveal's one-button pick. `/rewards` renders a card per funded
 * wallet; the reveal is a single sheet and has to choose one.
 *
 * Reading only the session wallet renders a duplicate-wallet account's prize
 * on another embedded wallet as 0 while the API row still says `canClaim` — an
 * enabled "Claim 0.00 USDC" button that preflights to `nothing_to_claim`, and
 * a winner who cannot be paid.
 */
describe("claimSource", () => {
  const ACTIVE = "0x00000000000000000000000000000000000000Aa" as const;
  const OTHER = "0x00000000000000000000000000000000000000bB" as const;
  const THIRD = "0x00000000000000000000000000000000000000cC" as const;

  it("reports nothing decided while the read has not settled", () => {
    expect(claimSource(undefined, ACTIVE)).toEqual({
      wallet: null,
      // null, not 0n: "not read" and "read, nothing there" are different
      // answers. Conflating them prints a zero on the button and leaves it
      // enabled with no chosen signer.
      amount: null,
      fromOtherWallet: false,
      othersFunded: 0,
    });
  });

  it("prefers the active wallet whenever it is funded", () => {
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 12_500_000n },
          { player: OTHER, amount: 40_000_000n },
        ],
        ACTIVE,
      ),
    ).toEqual({
      wallet: ACTIVE,
      amount: 12_500_000n,
      fromOtherWallet: false,
      othersFunded: 1,
    });
  });

  it("falls through to the duplicate wallet holding the prize", () => {
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 0n },
          { player: OTHER, amount: 40_000_000n },
        ],
        ACTIVE,
      ),
    ).toEqual({
      wallet: OTHER,
      amount: 40_000_000n,
      // The claim is signed from this wallet and the USDC lands there, so the
      // caller names it in the UI.
      fromOtherWallet: true,
      othersFunded: 0,
    });
  });

  it("distinguishes a settled empty read from an unsettled one", () => {
    expect(claimSource([{ player: ACTIVE, amount: 0n }], ACTIVE)).toEqual({
      wallet: null,
      amount: 0n,
      fromOtherWallet: false,
      othersFunded: 0,
    });
  });

  it("does not call it another wallet when there is no active wallet to compare", () => {
    expect(
      claimSource([{ player: OTHER, amount: 5n }], null).fromOtherWallet,
    ).toBe(false);
  });

  it("compares addresses case-insensitively", () => {
    expect(
      claimSource(
        [{ player: ACTIVE, amount: 5n }],
        ACTIVE.toLowerCase() as `0x${string}`,
      ).fromOtherWallet,
    ).toBe(false);
  });

  /**
   * The wallet the league's reward row names beats any balance ranking.
   * Without it, an account with loose change on the active wallet claims the
   * loose change: `claim()` drains msg.sender, the sheet shows a "Claimed"
   * receipt that survives a reopen, and this league's prize is never offered
   * again from that screen.
   */
  it("signs from the wallet this league's reward row names, not the richer one", () => {
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 1_000_000n },
          { player: OTHER, amount: 40_000_000n },
        ],
        ACTIVE,
        OTHER,
      ),
    ).toEqual({
      wallet: OTHER,
      amount: 40_000_000n,
      fromOtherWallet: true,
      othersFunded: 1,
    });
  });

  it("prefers the credited wallet even when it holds less than another", () => {
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 90_000_000n },
          { player: OTHER, amount: 1n },
        ],
        ACTIVE,
        OTHER,
      ).wallet,
    ).toBe(OTHER);
  });

  it("falls back to the active wallet when the credited one is already drained", () => {
    // The row still names OTHER, but there is nothing there to collect, so the
    // fallback takes over.
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 5_000_000n },
          { player: OTHER, amount: 0n },
        ],
        ACTIVE,
        OTHER,
      ).wallet,
    ).toBe(ACTIVE);
  });

  it("falls back when the credited wallet is not one this DID can sign from", () => {
    expect(
      claimSource([{ player: ACTIVE, amount: 5n }], ACTIVE, THIRD).wallet,
    ).toBe(ACTIVE);
  });

  it("matches the credited wallet case-insensitively", () => {
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 1n },
          { player: OTHER, amount: 2n },
        ],
        ACTIVE,
        OTHER.toLowerCase() as `0x${string}`,
      ).wallet,
    ).toBe(OTHER);
  });

  /**
   * `othersFunded` stops the receipt claiming to be the end of the story:
   * `claim()` drains msg.sender and nobody else, so a success can leave a
   * second accumulator untouched.
   */
  it("counts the funded wallets a single claim will NOT empty", () => {
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 1n },
          { player: OTHER, amount: 2n },
          { player: THIRD, amount: 3n },
        ],
        ACTIVE,
      ).othersFunded,
    ).toBe(2);
    // Unfunded wallets are not "remaining" — there is nothing on them.
    expect(
      claimSource(
        [
          { player: ACTIVE, amount: 1n },
          { player: OTHER, amount: 0n },
        ],
        ACTIVE,
      ).othersFunded,
    ).toBe(0);
  });

  /**
   * The pick must not depend on where a wallet landed in the array:
   * `walletClaimablesQuery` canonicalizes its rows, so the caller does not
   * control that order.
   */
  it("reaches the same verdict whatever order the rows arrive in", () => {
    const rows = [
      { player: ACTIVE, amount: 1_000_000n },
      { player: OTHER, amount: 40_000_000n },
    ];
    expect(claimSource(rows, ACTIVE, OTHER)).toEqual(
      claimSource([...rows].reverse(), ACTIVE, OTHER),
    );
    // And with no credited wallet, the active-wallet preference is stated
    // rather than inherited from position.
    expect(claimSource([...rows].reverse(), ACTIVE).wallet).toBe(ACTIVE);
  });
});

describe("a claim the current surface cannot sign", () => {
  const EMBEDDED = "0x00000000000000000000000000000000000000e1" as const;
  const RECORDED = "0x73907cd7720f87e81ef94ad8c00151c72474edde";
  const recordedRef = (connected: boolean) => ({
    address: RECORDED as `0x${string}`,
    connected,
  });

  it("finds a recorded wallet no linked wallet matches", () => {
    const find = (recorded: string | null, claimSet: `0x${string}`[]) =>
      miniAppRecordedWallet({
        recorded,
        claimSet,
        linkedExternal: [],
        farcasterWallets: [],
      });
    expect(find(RECORDED, [EMBEDDED])).toBe(RECORDED);
    expect(
      find(RECORDED.toUpperCase().replace("0X", "0x"), [
        RECORDED as `0x${string}`,
      ]),
    ).toBeNull();
    expect(find(null, [EMBEDDED])).toBeNull();
    expect(find("not-an-address", [])).toBeNull();
  });

  it("treats the linked Farcaster wallet with no connector as mini app only", () => {
    const find = (connected: boolean, farcasterWallets: string[]) =>
      miniAppRecordedWallet({
        recorded: RECORDED,
        claimSet: [EMBEDDED, RECORDED as `0x${string}`],
        linkedExternal: [recordedRef(connected)],
        farcasterWallets,
      });
    const CLIENT = RECORDED.toUpperCase().replace("0X", "0x");
    // The API names it as the Farcaster client wallet, and it has no connector.
    expect(find(false, [CLIENT])).toBe(RECORDED);
    // A connected wallet signs on the web.
    expect(find(true, [CLIENT])).toBeNull();
    // An "unknown" wallet that is not the Farcaster client wallet is a locked
    // extension: unlock it on the web.
    expect(find(false, [])).toBeNull();
    expect(find(false, [EMBEDDED])).toBeNull();
  });

  it("counts the share only the mini app can claim", () => {
    const perWallet = [
      { player: EMBEDDED, amount: 2_000_000n },
      { player: RECORDED as `0x${string}`, amount: 7_000_000n },
    ];
    expect(
      miniAppOnlyClaimable(
        perWallet,
        "0x73907CD7720F87E81EF94AD8C00151C72474EDDE",
      ),
    ).toBe(7_000_000n);
    expect(miniAppOnlyClaimable(perWallet, null)).toBe(0n);
    expect(miniAppOnlyClaimable([], RECORDED)).toBe(0n);
  });

  it("sends the recorded Farcaster wallet to the mini app on the web", () => {
    const place = claimPlace({
      onWeb: true,
      wallet: RECORDED,
      signable: [EMBEDDED],
      miniAppRecorded: RECORDED,
    });
    expect(place).toBe("mini_app");
    expect(claimPlaceNote(place)).toBe(
      "Claim this in the League.fun mini app.",
    );
    expect(
      claimPlace({
        onWeb: true,
        wallet: EMBEDDED,
        signable: [EMBEDDED],
        miniAppRecorded: RECORDED,
      }),
    ).toBe("here");
  });

  it("signs in the host signer mini app only from the host's own wallet", () => {
    const host = "0x00000000000000000000000000000000000000aa";
    expect(
      claimPlace({
        onWeb: false,
        wallet: EMBEDDED,
        signable: [host],
        miniAppRecorded: null,
      }),
    ).toBe("website");
    expect(
      claimPlace({
        onWeb: false,
        wallet: host,
        signable: [host],
        miniAppRecorded: null,
      }),
    ).toBe("here");
    expect(claimPlaceNote("here")).toBeNull();
  });

  it("claims both wallets in the embedded signer mini app", () => {
    // The League.fun wallet signs a web prize; the Farcaster wallet signs
    // the prize it earned, because claim() pays msg.sender.
    const signable = [EMBEDDED, RECORDED];
    for (const wallet of [EMBEDDED, RECORDED]) {
      expect(
        claimPlace({ onWeb: false, wallet, signable, miniAppRecorded: null }),
      ).toBe("here");
    }
    expect(
      claimPlace({
        onWeb: false,
        wallet: "0x00000000000000000000000000000000000000bb",
        signable,
        miniAppRecorded: null,
      }),
    ).toBe("website");
  });
});
