import { decodeFunctionData, erc20Abi } from "viem";
import { describe, expect, it, vi } from "vitest";
import type { ApiClient, ApiResult } from "./api/client.ts";
import type { ProPurchaseInit } from "./api/types.ts";
import { gatewayAbi } from "./chain/abis.ts";
import type { ChainReader } from "./chain/reads.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import { BuyProError, runBuyPro } from "./pro.ts";

/**
 * The PRO purchase: init → preflight → approve → buyPRO. buyPRO is not
 * idempotent — a resend is a second full-price purchase — so every
 * ambiguous-failure test counts `sentTransactions`.
 */

const GATEWAY = "0xA51c1fc2f0D1a1b8494Ed1FE312d7C3a78Ed91C0" as const;
const USDC = "0x5FbDB2315678afecb367f032d93F642f64180aa3" as const;
const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const OTHER_TOKEN = "0x1111111111111111111111111111111111111111" as const;
const CHAIN_ID = 8453;
const PRICE = 10_000_000n; // 10.00 USDC

function api(
  result: ApiResult<ProPurchaseInit> = {
    ok: true,
    data: {
      amount: PRICE.toString(),
      gateway_address: GATEWAY,
      token_address: USDC,
    },
  },
): { client: ApiClient; init: ReturnType<typeof vi.fn> } {
  const init = vi.fn(() => Promise.resolve(result));
  return { client: { initProPurchase: init } as unknown as ApiClient, init };
}

/**
 * ChainReader scripted per function name. `allowance` consumes a queue so the
 * verify step's re-read can answer differently from the preflight's.
 */
function reader(
  opts: Partial<{
    price: bigint;
    paymentToken: `0x${string}`;
    paused: boolean;
    balance: bigint;
    allowances: bigint[];
  }> = {},
): ChainReader {
  const allowances = [...(opts.allowances ?? [0n])];
  return {
    readContract: vi.fn((args: { functionName: string }) => {
      switch (args.functionName) {
        case "proPrice":
          return Promise.resolve(opts.price ?? PRICE);
        case "paymentToken":
          return Promise.resolve(opts.paymentToken ?? USDC);
        case "paused":
          return Promise.resolve(opts.paused ?? false);
        case "balanceOf":
          return Promise.resolve(opts.balance ?? PRICE);
        case "allowance":
          return Promise.resolve(
            allowances.length > 1 ? allowances.shift() : allowances[0],
          );
        default:
          return Promise.reject(
            new Error(`unexpected read ${args.functionName}`),
          );
      }
    }) as unknown as ChainReader["readContract"],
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

function run(
  adapter: StubHostAdapter,
  chain: ChainReader,
  client: ApiClient,
  onStep?: (step: string) => void,
) {
  return runBuyPro(
    { api: client, host: adapter, chain, chainId: CHAIN_ID },
    { expectedAmount: PRICE },
    onStep,
  );
}

async function runToError(
  adapter: StubHostAdapter,
  chain: ChainReader,
  client: ApiClient,
): Promise<BuyProError> {
  const caught = await run(adapter, chain, client).catch(
    (error: unknown) => error,
  );
  expect(caught).toBeInstanceOf(BuyProError);
  return caught as BuyProError;
}

describe("runBuyPro — happy paths", () => {
  it("inits with the SENDING wallet, then approves, then buys", async () => {
    const adapter = host();
    const { client, init } = api();
    const steps: string[] = [];

    const result = await run(adapter, reader(), client, (step) =>
      steps.push(step),
    );

    expect(init).toHaveBeenCalledWith(WALLET);
    expect(steps).toEqual(["init", "preflight", "approve", "buy", "done"]);
    expect(result.outcome).toBe("purchased");
    expect(result.amount).toBe(PRICE);
    expect(result.approveHash).toMatch(/^0x/);
    expect(result.hash).toMatch(/^0x/);

    // Tx 1: approve(gateway, price) on the token, bound to the init wallet.
    const [approve, buy] = adapter.sentTransactions;
    expect(approve?.to).toBe(USDC);
    expect(approve?.from).toBe(WALLET);
    const approveData = decodeFunctionData({
      abi: erc20Abi,
      data: approve?.data as `0x${string}`,
    });
    expect(approveData.functionName).toBe("approve");
    expect(approveData.args).toEqual([GATEWAY, PRICE]);

    // Tx 2: buyPRO(price) on the gateway.
    expect(buy?.to).toBe(GATEWAY);
    expect(buy?.from).toBe(WALLET);
    const buyData = decodeFunctionData({
      abi: gatewayAbi,
      data: buy?.data as `0x${string}`,
    });
    expect(buyData.functionName).toBe("buyPRO");
    expect(buyData.args).toEqual([PRICE]);
    // The adapter honors it only for a wallet we provisioned.
    expect([approve?.signing, buy?.signing]).toEqual(["auto", "auto"]);
  });

  it("skips the approve when the allowance already covers the price", async () => {
    const adapter = host();
    const steps: string[] = [];

    const result = await run(
      adapter,
      reader({ allowances: [PRICE] }),
      api().client,
      (step) => steps.push(step),
    );

    expect(steps).toEqual(["init", "preflight", "buy", "done"]);
    expect(result.approveHash).toBeNull();
    expect(adapter.sentTransactions).toHaveLength(1);
    expect(adapter.sentTransactions[0]?.to).toBe(GATEWAY);
  });

  it("names the amount and the Gateway in both signing confirmations", async () => {
    const adapter = host();
    await run(adapter, reader(), api().client);

    const [approve, buy] = adapter.sentTransactions;
    expect(approve?.intent?.title).toBe("Approve 10.00 USDC");
    expect(buy?.intent?.title).toBe("Buy PRO for 10.00 USDC");
    expect(buy?.intent?.description).toContain("buyPRO");
    expect(buy?.intent?.description).toContain(GATEWAY.slice(0, 6));
  });
});

describe("runBuyPro — init", () => {
  it("refuses with no wallet — init must bind the wallet that will send", async () => {
    const adapter = host({ wallet: null });
    const error = await runToError(adapter, reader(), api().client);
    expect(error.kind).toBe("unavailable");
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("maps a 503 to not_configured, and does not invite a retry", async () => {
    const { client } = api({
      ok: false,
      error: "pro_purchase_not_configured",
      code: "pro_purchase_not_configured",
      status: 503,
    });
    const error = await runToError(host(), reader(), client);
    expect(error.kind).toBe("not_configured");
    expect(error.retryable).toBe(false);
  });

  it("maps a 409 to wallet_in_use — another user's pending purchase", async () => {
    const { client } = api({
      ok: false,
      error: "pending_purchase_exists",
      code: "pending_purchase_exists",
      status: 409,
    });
    const error = await runToError(host(), reader(), client);
    expect(error.kind).toBe("wallet_in_use");
    expect(error.retryable).toBe(false);
  });

  it("names the wallet-ownership refusal and forbids a retry", async () => {
    // A 403 wallet_not_owned can only 403 again with the same wallet, so the
    // error must not invite a retry and the copy must name the fix.
    const adapter = host();
    const { client } = api({
      ok: false,
      error: "wallet_not_owned",
      code: "wallet_not_owned",
      status: 403,
    });
    const error = await runToError(adapter, reader(), client);
    expect(error.kind).toBe("wallet_not_owned");
    expect(error.step).toBe("init");
    expect(error.retryable).toBe(false);
    expect(error.message).toMatch(/linked to your account/);
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("rejects a malformed init payload before any signature", async () => {
    const adapter = host();
    const { client } = api({
      ok: true,
      data: { amount: "ten", gateway_address: GATEWAY, token_address: USDC },
    });
    const error = await runToError(adapter, reader(), client);
    expect(error.kind).toBe("init_failed");
    expect(adapter.sentTransactions).toHaveLength(0);
  });
});

describe("runBuyPro — preflight refusals (no signature asked)", () => {
  it("refuses while the Gateway is paused", async () => {
    const adapter = host();
    const error = await runToError(
      adapter,
      reader({ paused: true }),
      api().client,
    );
    expect(error.kind).toBe("paused");
    expect(error.retryable).toBe(true);
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses before any signature when init's price is not the price on screen", async () => {
    // Our wallet signs with no Privy prompt, so the price the player saw is
    // the only confirmation of what the approve and the buy charge.
    const adapter = host();
    const { client } = api({
      ok: true,
      data: {
        amount: (PRICE * 2n).toString(),
        gateway_address: GATEWAY,
        token_address: USDC,
      },
    });
    const error = await runToError(
      adapter,
      reader({ price: PRICE * 2n }),
      client,
    );
    expect(error.kind).toBe("price_changed");
    expect(error.step).toBe("init");
    expect(error.retryable).toBe(true);
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses when the on-chain price moved after init", async () => {
    // buyPRO(initAmount) would revert with InvalidProAmount; a retry re-runs
    // init for the fresh price.
    const adapter = host();
    const error = await runToError(
      adapter,
      reader({ price: PRICE + 1n }),
      api().client,
    );
    expect(error.kind).toBe("price_changed");
    expect(error.retryable).toBe(true);
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses when init's token is not the Gateway's payment token", async () => {
    // Approving the wrong token succeeds silently and the buy then reverts.
    const adapter = host();
    const error = await runToError(
      adapter,
      reader({ paymentToken: OTHER_TOKEN }),
      api().client,
    );
    expect(error.kind).toBe("token_mismatch");
    expect(error.retryable).toBe(false);
    expect(adapter.sentTransactions).toHaveLength(0);
  });

  it("refuses when the balance cannot cover the price", async () => {
    const adapter = host();
    const error = await runToError(
      adapter,
      reader({ balance: PRICE - 1n }),
      api().client,
    );
    expect(error.kind).toBe("insufficient_usdc");
    expect(adapter.sentTransactions).toHaveLength(0);
  });
});

describe("runBuyPro — send failures", () => {
  it("keeps an approve failure retryable — the re-run re-reads the allowance", async () => {
    const adapter = host();
    adapter.nextTxError = new HostTxError("timeout", "wallet timed out");

    const error = await runToError(adapter, reader(), api().client);
    expect(error.step).toBe("approve");
    // Even a possibly-broadcast approve is safe to retry: a duplicate approve
    // of the same amount changes nothing.
    expect(error.retryable).toBe(true);
  });

  it("keeps a rejected buy retryable — provably nothing was broadcast", async () => {
    const adapter = host();
    // Approve succeeds; the buy is the next send.
    const original = adapter.sendTransaction.bind(adapter);
    let sends = 0;
    adapter.sendTransaction = (tx) => {
      sends += 1;
      if (sends === 2) {
        return Promise.reject(new HostTxError("rejected", "user said no"));
      }
      return original(tx);
    };

    const error = await runToError(adapter, reader(), api().client);
    expect(error.step).toBe("buy");
    expect(error.kind).toBe("rejected");
    expect(error.retryable).toBe(true);
  });

  it("confirms a timed-out buy through the allowance instead of resending", async () => {
    // The wallet timed out but the tx landed: the allowance set to PRICE was
    // consumed to 0. The flow reports success and sends nothing more.
    const adapter = host();
    const original = adapter.sendTransaction.bind(adapter);
    let sends = 0;
    adapter.sendTransaction = (tx) => {
      sends += 1;
      if (sends === 2) {
        return Promise.reject(new HostTxError("timeout", "wallet timed out"));
      }
      return original(tx);
    };
    const steps: string[] = [];

    const result = await run(
      adapter,
      // preflight allowance 0 → approve runs (allowance becomes PRICE);
      // verify re-read answers 0 = PRICE - PRICE → the buy landed.
      reader({ allowances: [0n, 0n] }),
      api().client,
      (step) => steps.push(step),
    );

    expect(result.outcome).toBe("confirmed_after_timeout");
    expect(steps).toEqual([
      "init",
      "preflight",
      "approve",
      "buy",
      "verify",
      "done",
    ]);
    expect(sends).toBe(2); // approve + the one buy attempt — never a resend
  });

  it("NEVER offers a retry when the timed-out buy is unproven (PR #23)", async () => {
    const adapter = host();
    const original = adapter.sendTransaction.bind(adapter);
    let sends = 0;
    adapter.sendTransaction = (tx) => {
      sends += 1;
      if (sends === 2) {
        return Promise.reject(new HostTxError("timeout", "wallet timed out"));
      }
      return original(tx);
    };

    const error = await runToError(
      adapter,
      // The verify re-read still shows the full allowance: not landed, but
      // possibly in the mempool, so a resend could be a second purchase.
      reader({ allowances: [0n, PRICE] }),
      api().client,
    );

    expect(error.step).toBe("verify");
    expect(error.retryable).toBe(false);
    expect(error.message).toContain("do not buy again");
    expect(sends).toBe(2);
  });
});
