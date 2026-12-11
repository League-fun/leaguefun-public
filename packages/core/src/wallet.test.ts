import { decodeFunctionData, erc20Abi } from "viem";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainReader } from "./chain/reads.ts";
import { formatUsdc } from "./format.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import {
  type PossiblySentStore,
  type PossiblySentWithdrawal,
  recheckWithdrawReview,
  runWithdraw,
  validateWithdraw,
  WithdrawError,
  walletBalanceStatus,
  withdrawIssueMessage,
} from "./wallet.ts";

/**
 * Withdraw = USDC.transfer to an address the user TYPED. The two things that
 * can go catastrophically wrong — sending to a mistyped address, and sending
 * twice after an ambiguous failure — are what these tests pin.
 */

const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const DEST = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266" as const;
const CHAIN_ID = 8453;

function readerWithBalance(balance: bigint): ChainReader {
  return {
    readContract: vi.fn(() =>
      Promise.resolve(balance),
    ) as unknown as ChainReader["readContract"],
    getChainId: () => Promise.resolve(CHAIN_ID),
    getCode: () => Promise.resolve("0x"),
    getBalance: () => Promise.resolve(0n),
    getGasPrice: () => Promise.resolve(0n),
    getTransactionReceipt: () =>
      Promise.reject(new Error("unexpected receipt read")),
    getBlock: () => Promise.resolve({ number: 0n, timestamp: 0n }),
  };
}

function host(overrides: Partial<{ wallet: `0x${string}` | null }> = {}) {
  return new StubHostAdapter({
    did: "did:privy:me",
    authToken: "token",
    walletAddress: overrides.wallet === undefined ? WALLET : overrides.wallet,
    chainId: CHAIN_ID,
  });
}

/** The marker, as the app's storage keeps it across screens and reloads. */
let sent: PossiblySentWithdrawal | null = null;
const marker: PossiblySentStore = {
  read: () => sent,
  write: (next) => {
    sent = next;
  },
};

function deps(adapter: StubHostAdapter, chain: ChainReader) {
  return {
    host: adapter,
    chain,
    usdcAddress: USDC,
    chainId: CHAIN_ID,
    possiblySent: marker,
  };
}

/* -------------------------------- validation ------------------------------- */

describe("validateWithdraw", () => {
  it("accepts a well-formed request and returns atomic units", () => {
    const result = validateWithdraw({
      to: ` ${DEST} `,
      amountText: "12.50",
      balance: 20_000_000n,
    });
    expect(result).toEqual({ ok: true, to: DEST, amount: 12_500_000n });
  });

  it("rejects a mistyped address before anything else", () => {
    // The classic loss scenario: one character missing. There is no on-chain
    // undo, so the form must be the wall.
    const result = validateWithdraw({
      to: DEST.slice(0, -1),
      amountText: "1",
      balance: 2_000_000n,
    });
    expect(result).toEqual({ ok: false, issue: "invalid_address" });
  });

  it("rejects garbage, zero and negative amounts", () => {
    const base = { to: DEST, balance: 2_000_000n };
    expect(validateWithdraw({ ...base, amountText: "abc" })).toEqual({
      ok: false,
      issue: "invalid_amount",
    });
    expect(validateWithdraw({ ...base, amountText: "0" })).toEqual({
      ok: false,
      issue: "not_positive",
    });
    expect(validateWithdraw({ ...base, amountText: "-1" })).toEqual({
      ok: false,
      issue: "not_positive",
    });
    // 7 decimals is beyond USDC's resolution — malformed, not rounded.
    expect(validateWithdraw({ ...base, amountText: "0.1234567" })).toEqual({
      ok: false,
      issue: "invalid_amount",
    });
  });

  it("rejects an amount above the known balance, allows the exact balance", () => {
    expect(
      validateWithdraw({ to: DEST, amountText: "2.01", balance: 2_000_000n }),
    ).toEqual({ ok: false, issue: "exceeds_balance" });
    expect(
      validateWithdraw({ to: DEST, amountText: "2", balance: 2_000_000n }),
    ).toEqual({ ok: true, to: DEST, amount: 2_000_000n });
  });

  it("accepts the figure formatUsdc prints for a balance with sub-cent dust", () => {
    // The withdraw hint prints the balance through formatUsdc, which cuts
    // sub-cent digits. A player who pastes that figure must not be refused.
    const balance = 30_679_600n;
    expect(
      validateWithdraw({ to: DEST, amountText: formatUsdc(balance), balance }),
    ).toEqual({ ok: true, to: DEST, amount: 30_670_000n });
  });

  it("defers the balance check when no balance is known", () => {
    // A failed balance READ must not block a valid transfer; the flow
    // re-checks against a fresh read before sending anyway.
    expect(validateWithdraw({ to: DEST, amountText: "5" })).toEqual({
      ok: true,
      to: DEST,
      amount: 5_000_000n,
    });
  });

  it("has a message for every issue", () => {
    for (const issue of [
      "invalid_address",
      "invalid_amount",
      "not_positive",
      "exceeds_balance",
      "wallet_changed",
    ] as const) {
      expect(withdrawIssueMessage(issue).length).toBeGreaterThan(0);
    }
  });
});

describe("recheckWithdrawReview", () => {
  const review = { from: WALLET, to: DEST, amount: 5_000_000n };

  it("passes when the wallet and the balance still hold", () => {
    expect(
      recheckWithdrawReview(review, {
        wallet: WALLET.toUpperCase().replace("0X", "0x") as `0x${string}`,
        balance: 5_000_000n,
      }),
    ).toBeNull();
  });

  it("refuses when the wallet changed or went away after the review", () => {
    const other = "0x00000000000000000000000000000000000000bb" as const;
    expect(
      recheckWithdrawReview(review, { wallet: other, balance: 9_000_000n }),
    ).toBe("wallet_changed");
    expect(
      recheckWithdrawReview(review, { wallet: null, balance: 9_000_000n }),
    ).toBe("wallet_changed");
  });

  it("refuses when the balance dropped below the amount after the review", () => {
    expect(
      recheckWithdrawReview(review, { wallet: WALLET, balance: 4_999_999n }),
    ).toBe("exceeds_balance");
  });
});

/* --------------------------------- the flow -------------------------------- */

describe("runWithdraw", () => {
  beforeEach(() => {
    sent = null;
  });

  it("sends transfer() calldata to the TOKEN contract, not the recipient", async () => {
    const adapter = host();
    const steps: string[] = [];

    const result = await runWithdraw(
      deps(adapter, readerWithBalance(20_000_000n)),
      { from: WALLET, to: DEST, amount: 12_500_000n },
      (step) => steps.push(step),
    );

    expect(steps).toEqual(["preflight", "send", "done"]);
    expect(result.hash).toMatch(/^0x/);
    const tx = adapter.sentTransactions[0];
    expect(tx?.to).toBe(USDC);
    expect(tx?.from).toBe(WALLET);
    const decoded = decodeFunctionData({
      abi: erc20Abi,
      data: tx?.data as `0x${string}`,
    });
    expect(decoded.functionName).toBe("transfer");
    expect(decoded.args).toEqual([DEST, 12_500_000n]);
    // The adapter honors it only for a wallet we provisioned.
    expect(tx?.signing).toBe("auto");
  });

  it("shows the exact amount and full recipient before the user signs", async () => {
    const adapter = host();
    await runWithdraw(deps(adapter, readerWithBalance(20_000_000n)), {
      from: WALLET,
      to: DEST,
      amount: 12_500_000n,
    });

    const intent = adapter.sentTransactions[0]?.intent;
    expect(intent?.title).toBe("Withdraw 12.50 USDC");
    // The FULL address: a shortened one cannot be compared character by
    // character, and this recipient was typed by hand.
    expect(intent?.description).toContain(DEST);
    expect(intent?.description).toContain("cannot be reversed");
  });

  it("refuses on a fresh balance short of the amount — no signature asked", async () => {
    const adapter = host();
    const error = await runWithdraw(
      deps(adapter, readerWithBalance(1_000_000n)),
      { from: WALLET, to: DEST, amount: 12_500_000n },
    ).catch((caught: unknown) => caught);

    expect(error).toBeInstanceOf(WithdrawError);
    expect((error as WithdrawError).kind).toBe("insufficient_usdc");
    expect((error as WithdrawError).retryable).toBe(true);
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses when the balance moved since the review — another tab sent first", async () => {
    // Both tabs reviewed 20.00. The first sent 5.00, so this tab reads 15.00.
    const adapter = host();
    const error = await runWithdraw(
      deps(adapter, readerWithBalance(15_000_000n)),
      {
        from: WALLET,
        to: DEST,
        amount: 5_000_000n,
        reviewedBalance: 20_000_000n,
      },
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ kind: "balance_changed", retryable: true });
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses with no wallet in the session", async () => {
    const adapter = host({ wallet: null });
    const error = await runWithdraw(
      deps(adapter, readerWithBalance(20_000_000n)),
      { from: WALLET, to: DEST, amount: 1_000_000n },
    ).catch((caught: unknown) => caught);

    expect((error as WithdrawError).kind).toBe("unavailable");
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("keeps a wallet rejection retryable — provably nothing was broadcast", async () => {
    const adapter = host();
    adapter.nextTxError = new HostTxError("rejected", "user said no");

    const error = await runWithdraw(
      deps(adapter, readerWithBalance(20_000_000n)),
      { from: WALLET, to: DEST, amount: 1_000_000n },
    ).catch((caught: unknown) => caught);

    expect((error as WithdrawError).kind).toBe("rejected");
    expect((error as WithdrawError).retryable).toBe(true);
  });

  it("NEVER marks a possibly-broadcast failure retryable (PR #23)", async () => {
    // A timeout can arrive after the tx hit the mempool. A transfer has no
    // claimable-style balance to verify against, so the only safe verdict is
    // "no resend".
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");

    const error = await runWithdraw(
      deps(adapter, readerWithBalance(20_000_000n)),
      { from: WALLET, to: DEST, amount: 1_000_000n },
    ).catch((caught: unknown) => caught);

    expect((error as WithdrawError).kind).toBe("timeout");
    expect((error as WithdrawError).retryable).toBe(false);
  });

  it("refuses a second send while an earlier one may be on its way, until cleared", async () => {
    // The marker outlives the screen: our wallet signs with no prompt, so
    // nothing else stops a reopened screen from paying twice.
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");
    const send = () =>
      runWithdraw(deps(adapter, readerWithBalance(20_000_000n)), {
        from: WALLET,
        to: DEST,
        amount: 1_000_000n,
      }).then(
        () => {
          throw new Error("expected a refusal");
        },
        (caught: unknown) => caught as WithdrawError,
      );

    await send();
    expect(sent).toEqual({
      from: WALLET,
      to: DEST,
      amount: 1_000_000n,
    });

    adapter.nextTxError = null;
    const refused = await send();
    expect(refused.kind).toBe("possibly_sent");
    expect(refused.retryable).toBe(false);
    expect(adapter.sentTransactions).toHaveLength(0);

    sent = null;
    await runWithdraw(deps(adapter, readerWithBalance(20_000_000n)), {
      from: WALLET,
      to: DEST,
      amount: 1_000_000n,
    });
    expect(adapter.sentTransactions).toHaveLength(1);
  });

  it("marks a send whose receipt wait failed after broadcast", async () => {
    const adapter = host();
    adapter.nextTxError = new HostTxError("unknown", "HTTP 503", {
      hash: "0xabc",
    });

    const error = await runWithdraw(
      deps(adapter, readerWithBalance(20_000_000n)),
      { from: WALLET, to: DEST, amount: 1_000_000n },
    ).catch((caught: unknown) => caught);

    expect((error as WithdrawError).retryable).toBe(false);
    expect(sent).toEqual({ from: WALLET, to: DEST, amount: 1_000_000n });
  });

  it("refuses when the active wallet is not the reviewed one, even with the balance", async () => {
    // Another account signed in while this send waited on the browser lock.
    const adapter = host({
      wallet: "0x00000000000000000000000000000000000000bb",
    });
    const error = await runWithdraw(
      deps(adapter, readerWithBalance(20_000_000n)),
      {
        from: WALLET,
        to: DEST,
        amount: 1_000_000n,
        reviewedBalance: 20_000_000n,
      },
    ).catch((caught: unknown) => caught);

    expect(error).toMatchObject({ kind: "wallet_changed", step: "preflight" });
    expect(adapter.sentTransactions).toHaveLength(0);
    expect(sent).toBeNull();
  });

  it("leaves no marker after a failure that provably sent nothing", async () => {
    const adapter = host();
    adapter.nextTxError = new HostTxError("rejected", "user said no");
    await runWithdraw(deps(adapter, readerWithBalance(20_000_000n)), {
      from: WALLET,
      to: DEST,
      amount: 1_000_000n,
    }).catch(() => undefined);
    expect(sent).toBeNull();
  });
});

describe("walletBalanceStatus", () => {
  const base = {
    chainConfigured: true,
    walletAddress: "0x00000000000000000000000000000000000000aa",
    pending: false,
    fetchStatus: "idle",
    error: false,
    amount: 12_340_000n,
  };

  it("answers the two states that have nothing to read before anything else", () => {
    expect(walletBalanceStatus({ ...base, chainConfigured: false })).toEqual({
      kind: "unconfigured",
    });
    expect(walletBalanceStatus({ ...base, walletAddress: null })).toEqual({
      kind: "no_wallet",
    });
  });

  it("never turns a failed or unfinished read into a figure", () => {
    expect(
      walletBalanceStatus({ ...base, error: true, amount: undefined }),
    ).toEqual({ kind: "unavailable" });
    expect(
      walletBalanceStatus({
        ...base,
        pending: true,
        fetchStatus: "fetching",
        amount: undefined,
      }),
    ).toEqual({ kind: "loading" });
  });

  it("reads a settled query as ready, and a query that never ran as unavailable, not zero", () => {
    expect(walletBalanceStatus(base)).toEqual({
      kind: "ready",
      amount: 12_340_000n,
    });
    expect(walletBalanceStatus({ ...base, amount: 0n })).toEqual({
      kind: "ready",
      amount: 0n,
    });
    expect(walletBalanceStatus({ ...base, amount: undefined })).toEqual({
      kind: "unavailable",
    });
  });
});
