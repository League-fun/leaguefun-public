import { describe, expect, it, vi } from "vitest";
import type { Reward } from "./api/types.ts";
import type { ChainReader } from "./chain/reads.ts";
import { listEmbeddedWallets } from "./host/embeddedWallet.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import {
  runOrphanSweep,
  SweepError,
  sweepAnchorAddress,
  sweepEligibility,
} from "./orphanSweep.ts";

/**
 * The orphan sweep's one non-negotiable: funds move INTO the wallet the
 * session plays with, never out of it. Every eligibility branch and both
 * point-of-signing guards are pinned here, plus the no-resend rule with the
 * full-balance verify trick.
 */

const ACTIVE = "0x00000000000000000000000000000000000000aa" as const;
const ORPHAN = "0x00000000000000000000000000000000000000bb" as const;
const USDC = "0x2222222222222222222222222222222222222222" as const;
const CHAIN_ID = 8453;

const ref = (address: `0x${string}`, walletIndex: number | null = null) => ({
  address,
  walletIndex,
  connected: false,
});

function reward(overrides: Partial<Reward> = {}): Reward {
  return {
    league_id: "l1",
    user_id: "u1",
    wallet_address: ACTIVE,
    amount_bps: 5000,
    amount_usdt: "1000000",
    amount_usdt_decimal: "1.00",
    claimed: false,
    claimed_at: null,
    claimed_tx_hash: null,
    ...overrides,
  };
}

/* ------------------------------- eligibility ------------------------------- */

describe("sweepEligibility", () => {
  it("offers nothing to a single-wallet account — everybody outside the cohort", () => {
    expect(
      sweepEligibility({
        activeWallet: ACTIVE,
        wallets: [ref(ACTIVE, 0)],
        anchor: null,
      }),
    ).toEqual({ destination: null, candidates: [], reason: "no_candidates" });
  });

  it("offers nothing while the session wallet is unknown or not on the DID", () => {
    const wallets = [ref(ACTIVE, 0), ref(ORPHAN, 1)];
    expect(
      sweepEligibility({ activeWallet: null, wallets, anchor: null }).reason,
    ).toBe("no_active");
    expect(
      sweepEligibility({
        activeWallet: "0x00000000000000000000000000000000000000cc",
        wallets,
        anchor: null,
      }).reason,
    ).toBe("no_active");
  });

  it("waits until the active wallet matches the complete set's HD order", () => {
    expect(
      sweepEligibility({
        activeWallet: ORPHAN,
        wallets: [ref(ACTIVE, 0), ref(ORPHAN, 1)],
        anchor: null,
      }).reason,
    ).toBe("unsettled");
  });

  it("uses linked-account indexes before every connector hydrates", () => {
    const index0 = "0xffffffffffffffffffffffffffffffffffffffff" as const;
    const index1 = "0x1111111111111111111111111111111111111111" as const;
    const wallets = listEmbeddedWallets(
      [
        {
          type: "wallet",
          address: index0,
          walletClientType: "privy",
          walletIndex: 0,
        },
        {
          type: "wallet",
          address: index1,
          walletClientType: "privy",
          walletIndex: 1,
        },
      ],
      [{ address: index1, walletClientType: "privy" }],
    );

    expect(
      sweepEligibility({ activeWallet: index1, wallets, anchor: null }).reason,
    ).toBe("unsettled");
  });

  it("accepts index zero when index one sorts first by address", () => {
    const index0 = "0xffffffffffffffffffffffffffffffffffffffff" as const;
    const index1 = "0x1111111111111111111111111111111111111111" as const;

    const result = sweepEligibility({
      activeWallet: index0,
      wallets: [ref(index1, 1), ref(index0, 0)],
      anchor: null,
    });

    expect(result.destination).toBe(index0);
    expect(result.candidates.map((wallet) => wallet.address)).toEqual([index1]);
    expect(result.reason).toBeNull();
  });

  it("sweeps INTO the active wallet; every other embedded wallet is a source", () => {
    const result = sweepEligibility({
      activeWallet: ACTIVE,
      wallets: [ref(ACTIVE, 0), ref(ORPHAN, 1)],
      anchor: null,
    });
    expect(result.destination).toBe(ACTIVE);
    expect(result.candidates.map((c) => c.address)).toEqual([ORPHAN]);
    expect(result.reason).toBeNull();
  });

  it("a backend anchor naming another wallet on the DID vetoes the sweep", () => {
    expect(
      sweepEligibility({
        activeWallet: ACTIVE,
        wallets: [ref(ACTIVE, 0), ref(ORPHAN, 1)],
        anchor: ORPHAN,
      }),
    ).toEqual({
      destination: null,
      candidates: [],
      reason: "anchor_disagrees",
    });
  });

  it("an anchor that agrees, or one not on the DID, does not veto", () => {
    const wallets = [ref(ACTIVE, 0), ref(ORPHAN, 1)];
    expect(
      sweepEligibility({ activeWallet: ACTIVE, wallets, anchor: ACTIVE })
        .destination,
    ).toBe(ACTIVE);
    expect(
      sweepEligibility({
        activeWallet: ACTIVE,
        wallets,
        anchor: "0x00000000000000000000000000000000000000cc",
      }).destination,
    ).toBe(ACTIVE);
  });
});

describe("sweepAnchorAddress", () => {
  it("returns null with no rows, and skips rows without a valid address", () => {
    expect(sweepAnchorAddress(undefined)).toBeNull();
    expect(sweepAnchorAddress([])).toBeNull();
    expect(
      sweepAnchorAddress([reward({ wallet_address: "not-an-address" })]),
    ).toBeNull();
  });

  it("the most frequent address wins, lowercase address as the tie-break", () => {
    expect(
      sweepAnchorAddress([
        reward({ wallet_address: ORPHAN }),
        reward({ wallet_address: ACTIVE }),
        reward({ wallet_address: ORPHAN }),
      ]),
    ).toBe(ORPHAN);
    // Tie: 0x…aa sorts before 0x…bb.
    expect(
      sweepAnchorAddress([
        reward({ wallet_address: ORPHAN }),
        reward({ wallet_address: ACTIVE }),
      ]),
    ).toBe(ACTIVE);
  });

  /**
   * Stranding. Counting claimed rows would keep the anchor pointing at the
   * prize wallet forever, so `anchor_disagrees` would veto every sweep and the
   * USDC sitting on that wallet would have no way out — withdraw signs from
   * the ACTIVE wallet only.
   */
  it("ignores claimed rows, so a settled history stops naming an anchor", () => {
    expect(
      sweepAnchorAddress([
        reward({ wallet_address: ORPHAN, claimed: true }),
        reward({ wallet_address: ORPHAN, claimed: true }),
      ]),
    ).toBeNull();
  });

  it("still names an anchor while a prize on that wallet is unclaimed", () => {
    expect(
      sweepAnchorAddress([
        reward({ wallet_address: ORPHAN, claimed: true }),
        reward({ wallet_address: ORPHAN, claimed: false }),
      ]),
    ).toBe(ORPHAN);
  });

  it("counts only the unclaimed rows when deciding the plurality", () => {
    // ORPHAN leads 2-1 overall but both its rows are settled; the live credit
    // is ACTIVE's, and that is what the veto is about.
    expect(
      sweepAnchorAddress([
        reward({ wallet_address: ORPHAN, claimed: true }),
        reward({ wallet_address: ORPHAN, claimed: true }),
        reward({ wallet_address: ACTIVE, claimed: false }),
      ]),
    ).toBe(ACTIVE);
  });
});

describe("sweepEligibility — the claimed-history stranding bug", () => {
  it("offers the sweep once the prizes on the other wallet are claimed", () => {
    const wallets = [ref(ACTIVE), ref(ORPHAN)];
    const rewards = [
      reward({ wallet_address: ORPHAN, claimed: true }),
      reward({ wallet_address: ORPHAN, claimed: true }),
    ];

    const eligibility = sweepEligibility({
      activeWallet: ACTIVE,
      wallets,
      anchor: sweepAnchorAddress(rewards),
    });

    expect(eligibility.reason).toBeNull();
    expect(eligibility.destination).toBe(ACTIVE);
    expect(eligibility.candidates.map((w) => w.address)).toEqual([ORPHAN]);
  });

  it("still refuses while that wallet has an unclaimed prize waiting", () => {
    const rewards = [reward({ wallet_address: ORPHAN, claimed: false })];

    expect(
      sweepEligibility({
        activeWallet: ACTIVE,
        wallets: [ref(ACTIVE), ref(ORPHAN)],
        anchor: sweepAnchorAddress(rewards),
      }).reason,
    ).toBe("anchor_disagrees");
  });
});

/* --------------------------------- the flow -------------------------------- */

function balanceReader(values: bigint[] | Error): {
  reader: ChainReader;
  readContract: ReturnType<typeof vi.fn>;
} {
  const queue = Array.isArray(values) ? [...values] : values;
  const readContract = vi.fn(() => {
    if (queue instanceof Error) return Promise.reject(queue);
    return Promise.resolve(queue.length > 1 ? queue.shift() : queue[0]);
  });
  return {
    reader: {
      readContract: readContract as unknown as ChainReader["readContract"],
      getChainId: () => Promise.resolve(CHAIN_ID),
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

function host() {
  return new StubHostAdapter({
    did: "did:privy:me",
    authToken: "token",
    walletAddress: ACTIVE,
    chainId: CHAIN_ID,
  });
}

function deps(adapter: StubHostAdapter, reader: ChainReader) {
  return { host: adapter, chain: reader, usdcAddress: USDC, chainId: CHAIN_ID };
}

describe("runOrphanSweep — happy path", () => {
  it("re-reads the balance fresh, transfers it all FROM the orphan, reports the hash", async () => {
    const { reader } = balanceReader([3_500_000n]);
    const adapter = host();
    const steps: string[] = [];

    const result = await runOrphanSweep(
      deps(adapter, reader),
      { source: ORPHAN, destination: ACTIVE },
      (step) => steps.push(step),
    );

    expect(result.outcome).toBe("swept");
    expect(result.amount).toBe(3_500_000n);
    expect(steps).toEqual(["preflight", "send", "done"]);
    expect(adapter.sentTransactions).toHaveLength(1);
    const tx = adapter.sentTransactions[0];
    // The transfer is a call ON the USDC contract, signed BY the orphan.
    expect(tx?.to).toBe(USDC);
    expect(tx?.from).toBe(ORPHAN);
    // The confirmation names amount, both ends, and the direction.
    expect(tx?.intent?.title).toBe("Recover 3.50 USDC");
    expect(tx?.intent?.description).toContain(ACTIVE);
    expect(tx?.intent?.description).toContain(ORPHAN.slice(0, 6));
    expect(tx?.signing).toBe("auto");
  });
});

describe("runOrphanSweep — the direction invariant, at the point of signing", () => {
  it("refuses to sweep FROM the wallet the session plays with, whatever the caller says", async () => {
    // The point-of-signing guard: a sweep drains a live wallet if nothing
    // checks this at the moment of signing. Evaluated against the
    // LIVE host, not the caller's (possibly stale) lists.
    const { reader, readContract } = balanceReader([3_500_000n]);
    const adapter = host(); // active wallet is ACTIVE

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: ACTIVE,
        destination: ORPHAN,
      }),
    ).rejects.toMatchObject({ kind: "wrong_direction", retryable: false });
    expect(adapter.sentTransactions).toHaveLength(0);
    expect(readContract).not.toHaveBeenCalled();
  });

  it("refuses a destination that no longer matches the live active wallet", async () => {
    const { reader, readContract } = balanceReader([3_500_000n]);
    const adapter = new StubHostAdapter({
      did: "did:privy:me",
      authToken: "token",
      walletAddress: ORPHAN,
      chainId: CHAIN_ID,
    });

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: "0x00000000000000000000000000000000000000cc",
        destination: ACTIVE,
      }),
    ).rejects.toMatchObject({ kind: "wrong_direction", retryable: false });
    expect(adapter.sentTransactions).toHaveLength(0);
    expect(readContract).not.toHaveBeenCalled();
  });

  it("refuses source == destination", async () => {
    const { reader } = balanceReader([1n]);
    const adapter = host();

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: ORPHAN,
        destination: ORPHAN,
      }),
    ).rejects.toMatchObject({ kind: "wrong_direction" });
    expect(adapter.sentTransactions).toHaveLength(0);
  });
});

describe("runOrphanSweep — preflight refusals", () => {
  it("an already-empty source sends nothing", async () => {
    const { reader } = balanceReader([0n]);
    const adapter = host();

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: ORPHAN,
        destination: ACTIVE,
      }),
    ).rejects.toMatchObject({ kind: "nothing_to_recover", retryable: false });
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("a failed balance read is retryable — nothing was broadcast", async () => {
    const { reader } = balanceReader(new Error("rpc down"));
    const adapter = host();

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: ORPHAN,
        destination: ACTIVE,
      }),
    ).rejects.toMatchObject({ kind: "unknown", retryable: true });
    expect(adapter.sentTransactions).toHaveLength(0);
  });
});

describe("runOrphanSweep — PR #23: never resend after a possible broadcast", () => {
  it("a provably-not-broadcast failure (user rejected) stays retryable", async () => {
    const { reader } = balanceReader([3_500_000n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("rejected", "user said no");

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: ORPHAN,
        destination: ACTIVE,
      }),
    ).rejects.toMatchObject({ kind: "rejected", retryable: true });
  });

  it("a timeout with the source drained is SUCCESS, not a resend", async () => {
    // Full-balance sweep: a source at exactly 0 after the failure proves the
    // transfer landed — the same re-read-the-chain trick runClaim uses.
    const { reader } = balanceReader([3_500_000n, 0n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out", {
      hash: "0xdead",
    });
    const steps: string[] = [];

    const result = await runOrphanSweep(
      deps(adapter, reader),
      { source: ORPHAN, destination: ACTIVE },
      (step) => steps.push(step),
    );

    expect(result.outcome).toBe("confirmed_after_timeout");
    expect(result.hash).toBe("0xdead");
    expect(steps).toEqual(["preflight", "send", "verify", "done"]);
    // Critically: the stub recorded NO successful send — nothing was resent.
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("a timeout with the source still funded is a NON-retryable error", async () => {
    const { reader } = balanceReader([3_500_000n, 3_500_000n]);
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");

    const failure = await runOrphanSweep(deps(adapter, reader), {
      source: ORPHAN,
      destination: ACTIVE,
    }).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(SweepError);
    expect(failure).toMatchObject({
      kind: "timeout",
      step: "verify",
      retryable: false,
    });
  });

  it("even a failed verify read never flips the verdict to retryable", async () => {
    const { reader, readContract } = balanceReader([3_500_000n]);
    // First read (preflight) succeeds from the queue; make the SECOND fail.
    readContract
      .mockImplementationOnce(() => Promise.resolve(3_500_000n))
      .mockImplementationOnce(() => Promise.reject(new Error("rpc down")));
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");

    await expect(
      runOrphanSweep(deps(adapter, reader), {
        source: ORPHAN,
        destination: ACTIVE,
      }),
    ).rejects.toMatchObject({ retryable: false });
  });
});
