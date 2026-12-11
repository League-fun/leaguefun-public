import { describe, expect, it, vi } from "vitest";
import type { ApiClient, ApiResult } from "./api/client.ts";
import type { SolanaProPurchaseInit } from "./api/types.ts";
import type { ChainInfo } from "./chain/chains.ts";
import type { ChainReader } from "./chain/reads.ts";
import type { SolanaRpc } from "./chain/solana.ts";
import {
  TEST_PROGRAM,
  testBuyProInstruction,
} from "./chain/solanaInstructionsForTests.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import { BuyProError, runBuyPro } from "./pro.ts";

const SOL_WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const PRICE = 10_000_000n;

const SOLANA: ChainInfo = {
  key: SOLANA_KEY,
  name: "Local Solana",
  encoding: "solana",
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: SOL_MINT,
  token_decimals: 6,
  program: TEST_PROGRAM,
  lookup_tables: ["Table"],
};

const INIT: SolanaProPurchaseInit = {
  encoding: "solana",
  chain: SOLANA_KEY,
  deployment_id: "lfd1_solana",
  amount: PRICE.toString(),
  instruction: await testBuyProInstruction({
    wallet: SOL_WALLET,
    mint: SOL_MINT,
    amount: PRICE,
  }),
};

function api(
  result: ApiResult<SolanaProPurchaseInit> = { ok: true, data: INIT },
) {
  const init = vi.fn(() => Promise.resolve(result));
  return {
    client: { initSolanaProPurchase: init } as unknown as ApiClient,
    init,
  };
}

function rpc(balance: bigint | Error): SolanaRpc {
  return {
    call: () =>
      balance instanceof Error
        ? Promise.reject(balance)
        : Promise.resolve({
            value: [
              {
                data: {
                  parsed: {
                    info: { tokenAmount: { amount: balance.toString() } },
                  },
                },
              },
            ],
          }),
  };
}

const unusedReader = {} as ChainReader;

function run(
  host: StubHostAdapter,
  client: ApiClient,
  options: { balance?: bigint | Error; chains?: ChainInfo[] } = {},
) {
  return runBuyPro(
    {
      api: client,
      host,
      chain: unusedReader,
      chainId: 8453,
      payOn: SOLANA_KEY,
      chains: options.chains ?? [SOLANA],
      solanaRpc: rpc(options.balance ?? PRICE),
    },
    { expectedAmount: PRICE },
  );
}

describe("runBuyPro — Solana", () => {
  it("pays from the Solana wallet with the API's buy_pro", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const { client, init } = api();
    const result = await run(host, client);
    expect(init).toHaveBeenCalledWith("lfd1_solana", SOL_WALLET);
    expect(result).toMatchObject({ outcome: "purchased", amount: PRICE });
    expect(result.hash).toMatch(/^(01)+$/);
    expect(host.sentSolanaTransactions[0]).toMatchObject({
      from: SOL_WALLET,
      lookupTables: ["Table"],
      instructions: [INIT.instruction],
      signing: "auto",
    });
  });

  it("refuses a buy_pro for another amount than the price, before any signature", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const overpriced = {
      ...INIT,
      instruction: await testBuyProInstruction({
        wallet: SOL_WALLET,
        mint: SOL_MINT,
        amount: PRICE * 10n,
      }),
    };
    await expect(
      run(host, api({ ok: true, data: overpriced }).client),
    ).rejects.toMatchObject({ step: "preflight", retryable: false });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("refuses a price other than the one the player saw", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    await expect(
      run(
        host,
        api({ ok: true, data: { ...INIT, amount: "20000000" } }).client,
      ),
    ).rejects.toMatchObject({ kind: "price_changed", retryable: true });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("refuses before any signature when the balance is short", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    const error = await run(host, api().client, { balance: 1n }).catch(
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(BuyProError);
    expect(error).toMatchObject({ kind: "insufficient_usdc", retryable: true });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("lets the program decide when the balance cannot be read", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    await expect(
      run(host, api().client, { balance: new Error("down") }),
    ).resolves.toMatchObject({ outcome: "purchased" });
  });

  it("needs a Solana wallet and a known chain", async () => {
    await expect(
      run(new StubHostAdapter({}), api().client),
    ).rejects.toMatchObject({ kind: "unavailable" });
    await expect(
      run(
        new StubHostAdapter({ solanaWalletAddress: SOL_WALLET }),
        api().client,
        {
          chains: [],
        },
      ),
    ).rejects.toMatchObject({ kind: "unavailable" });
  });

  it.each([
    [
      { ok: false, error: "no", code: "wallet_not_owned", status: 403 },
      "wallet_not_owned",
      false,
    ],
    [
      { ok: false, error: "off", code: null, status: 503 },
      "not_configured",
      false,
    ],
    [
      { ok: false, error: "busy", code: null, status: 409 },
      "wallet_in_use",
      false,
    ],
    [
      { ok: false, error: "boom", code: null, status: 500 },
      "init_failed",
      true,
    ],
  ] as const)("maps an init refusal", async (result, kind, retryable) => {
    const host = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    await expect(
      run(host, api(result as ApiResult<SolanaProPurchaseInit>).client),
    ).rejects.toMatchObject({ kind, retryable });
  });

  it("retries only a send that provably never left", async () => {
    const rejected = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    rejected.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(run(rejected, api().client)).rejects.toMatchObject({
      kind: "rejected",
      retryable: true,
    });
    const timedOut = new StubHostAdapter({ solanaWalletAddress: SOL_WALLET });
    timedOut.nextTxError = new HostTxError("timeout", "timed out");
    await expect(run(timedOut, api().client)).rejects.toMatchObject({
      step: "verify",
      retryable: false,
    });
  });
});
