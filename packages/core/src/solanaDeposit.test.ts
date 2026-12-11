import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./api/client.ts";
import type { ChainInfo } from "./chain/chains.ts";
import type { SolanaRpc, SolanaTransactionWire } from "./chain/solana.ts";
import {
  testCreateAccountInstruction,
  testTransferInstruction,
} from "./chain/solanaInstructionsForTests.ts";
import { StubHostAdapter } from "./host/HostAdapter.ts";
import {
  prepareSolanaDeposit,
  sendSolanaDeposit,
  solanaDepositLamportsNeeded,
} from "./solanaDeposit.ts";

// BROUGHT is the wallet the player brought; LEAGUE is the League.fun wallet.
const BROUGHT = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const LEAGUE = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
const MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const CHAIN: ChainInfo = {
  key: "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
  name: "Solana",
  encoding: "solana",
  deployment_id: "lfd1_solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: MINT,
  token_decimals: 6,
  lookup_tables: [],
};
const AMOUNT = 2_500_000n;
const PAYER_MINIMUM = 890_880;
const ACCOUNT_RENT = 2_039_280;

async function depositWire(
  options: { create?: boolean; to?: string } = {},
): Promise<SolanaTransactionWire> {
  const to = options.to ?? LEAGUE;
  const transfer = await testTransferInstruction({
    wallet: BROUGHT,
    to,
    mint: MINT,
    amount: AMOUNT,
  });
  const create = await testCreateAccountInstruction({
    payer: BROUGHT,
    owner: to,
    mint: MINT,
  });
  return {
    encoding: "solana",
    chain: CHAIN.key,
    deployment_id: CHAIN.deployment_id,
    from: BROUGHT,
    instructions: options.create ? [create, transfer] : [transfer],
    lookup_tables: [],
  };
}

interface RpcState {
  usdc?: bigint;
  lamports?: number;
  /** Lamports already at the League.fun wallet's USDC account address. */
  accountLamports?: number;
}

function rpc(state: RpcState = {}): SolanaRpc {
  return {
    call: vi.fn(async (method: string, params: readonly unknown[]) => {
      if (method === "getMultipleAccounts") {
        return {
          value: [
            {
              data: {
                parsed: {
                  info: {
                    tokenAmount: { amount: String(state.usdc ?? AMOUNT) },
                  },
                },
              },
            },
          ],
        };
      }
      if (method === "getBalance") {
        return {
          value:
            params[0] === BROUGHT
              ? (state.lamports ?? 10_000_000)
              : (state.accountLamports ?? 0),
        };
      }
      if (method === "getMinimumBalanceForRentExemption") {
        return params[0] === 0 ? PAYER_MINIMUM : ACCOUNT_RENT;
      }
      throw new Error(`unexpected ${method}`);
    }),
  };
}

function deps(result: ApiResult<SolanaTransactionWire>, state: RpcState = {}) {
  return {
    host: new StubHostAdapter({
      did: "did:privy:abc",
      solanaWalletAddress: LEAGUE,
    }),
    api: { depositSolana: vi.fn().mockResolvedValue(result) },
    rpc: rpc(state),
    chains: [CHAIN],
  };
}

const INPUT = { chainKey: CHAIN.key, from: BROUGHT, amount: AMOUNT };

describe("solanaDepositLamportsNeeded", () => {
  const ACCOUNT = "So11111111111111111111111111111111111111112";

  it("adds the account rent only when the transfer creates the account", async () => {
    await expect(solanaDepositLamportsNeeded(rpc(), null)).resolves.toEqual({
      needed: 5_000n + BigInt(PAYER_MINIMUM),
      accountRent: 0n,
    });
    await expect(solanaDepositLamportsNeeded(rpc(), ACCOUNT)).resolves.toEqual({
      needed: 5_000n + BigInt(PAYER_MINIMUM) + BigInt(ACCOUNT_RENT),
      accountRent: BigInt(ACCOUNT_RENT),
    });
  });

  it("charges only the rent the account's address does not hold yet", async () => {
    await expect(
      solanaDepositLamportsNeeded(rpc({ accountLamports: 1_000_000 }), ACCOUNT),
    ).resolves.toEqual({
      needed: 5_000n + BigInt(PAYER_MINIMUM) + BigInt(ACCOUNT_RENT - 1_000_000),
      accountRent: BigInt(ACCOUNT_RENT - 1_000_000),
    });
    await expect(
      solanaDepositLamportsNeeded(
        rpc({ accountLamports: ACCOUNT_RENT + 1 }),
        ACCOUNT,
      ),
    ).resolves.toEqual({
      needed: 5_000n + BigInt(PAYER_MINIMUM),
      accountRent: 0n,
    });
  });
});

describe("prepareSolanaDeposit", () => {
  it("asks the API for a transfer to the League.fun wallet and checks it", async () => {
    const d = deps({ ok: true, data: await depositWire({ create: true }) });
    const prepared = await prepareSolanaDeposit(d, INPUT);
    expect(d.api.depositSolana).toHaveBeenCalledWith({
      deployment_id: CHAIN.deployment_id,
      from: BROUGHT,
      to: LEAGUE,
      amount: "2500000",
    });
    expect(prepared).toMatchObject({
      from: BROUGHT,
      to: LEAGUE,
      amount: AMOUNT,
      createsAccount: true,
      accountRent: BigInt(ACCOUNT_RENT),
    });
  });

  it("refuses the League.fun wallet as the source", async () => {
    const d = deps({ ok: true, data: await depositWire() });
    await expect(
      prepareSolanaDeposit(d, { ...INPUT, from: LEAGUE }),
    ).rejects.toMatchObject({ kind: "invalid_wallets", retryable: false });
    expect(d.api.depositSolana).not.toHaveBeenCalled();
  });

  it("refuses before the API when the brought wallet lacks the USDC", async () => {
    const d = deps(
      { ok: true, data: await depositWire() },
      { usdc: AMOUNT - 1n },
    );
    await expect(prepareSolanaDeposit(d, INPUT)).rejects.toMatchObject({
      kind: "insufficient_funds",
      step: "balance",
    });
    expect(d.api.depositSolana).not.toHaveBeenCalled();
  });

  it("asks for SOL when the fee and the rent do not fit", async () => {
    const enoughWithoutRent = 5_000 + PAYER_MINIMUM;
    const plain = deps(
      { ok: true, data: await depositWire() },
      { lamports: enoughWithoutRent },
    );
    await expect(prepareSolanaDeposit(plain, INPUT)).resolves.toMatchObject({
      createsAccount: false,
    });
    const withCreate = deps(
      { ok: true, data: await depositWire({ create: true }) },
      { lamports: enoughWithoutRent },
    );
    await expect(prepareSolanaDeposit(withCreate, INPUT)).rejects.toMatchObject(
      { kind: "insufficient_sol", retryable: true },
    );
    // An address that already holds the rent costs the wallet nothing more.
    const prefunded = deps(
      { ok: true, data: await depositWire({ create: true }) },
      { lamports: enoughWithoutRent, accountLamports: ACCOUNT_RENT },
    );
    await expect(prepareSolanaDeposit(prefunded, INPUT)).resolves.toMatchObject(
      { createsAccount: true, accountRent: 0n },
    );
  });

  it("refuses a built transfer to another wallet, and never retries it", async () => {
    const d = deps({
      ok: true,
      data: await depositWire({
        to: "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV",
      }),
    });
    await expect(prepareSolanaDeposit(d, INPUT)).rejects.toMatchObject({
      retryable: false,
    });
  });

  it("explains the API's coded refusals", async () => {
    const privy = deps({
      ok: false,
      error: "privy_unavailable",
      code: "privy_unavailable",
      status: 502,
    });
    await expect(prepareSolanaDeposit(privy, INPUT)).rejects.toMatchObject({
      retryable: true,
      message: expect.stringContaining("linked wallets"),
    });
    const unusable = deps({
      ok: false,
      error: "solana_token_account_unusable",
      code: "solana_token_account_unusable",
      status: 400,
    });
    await expect(prepareSolanaDeposit(unusable, INPUT)).rejects.toMatchObject({
      retryable: false,
    });
  });

  it("treats a failed read as safe to retry", async () => {
    const d = deps({ ok: true, data: await depositWire() });
    d.rpc.call = vi.fn().mockRejectedValue(new Error("fetch failed"));
    await expect(prepareSolanaDeposit(d, INPUT)).rejects.toMatchObject({
      kind: "unknown",
      retryable: true,
    });
  });
});

describe("sendSolanaDeposit", () => {
  async function prepared() {
    const d = deps({ ok: true, data: await depositWire() });
    return { d, prepared: await prepareSolanaDeposit(d, INPUT) };
  }

  it("sends from the brought wallet with a prompt", async () => {
    const { d, prepared: p } = await prepared();
    await sendSolanaDeposit(d, p);
    expect(d.host.sentSolanaTransactions[0]).toMatchObject({
      from: BROUGHT,
      signing: "prompt",
      allowLinkedExternalWallet: true,
    });
  });

  it("keeps a declined prompt retryable and blocks a send that may have left", async () => {
    const { d, prepared: p } = await prepared();
    d.host.nextTxError = new Error("x", { cause: { code: -3 } });
    await expect(sendSolanaDeposit(d, p)).rejects.toMatchObject({
      kind: "rejected",
      retryable: true,
    });
    d.host.nextTxError = new Error("x", { cause: { code: -4 } });
    await expect(sendSolanaDeposit(d, p)).rejects.toMatchObject({
      step: "submit",
      retryable: false,
    });
  });

  it("names a fee shortfall as missing SOL, and a token shortfall as USDC", async () => {
    const { d, prepared: p } = await prepared();
    d.host.nextTxError = new Error("insufficient lamports 0, need 5000");
    await expect(sendSolanaDeposit(d, p)).rejects.toMatchObject({
      kind: "insufficient_sol",
      retryable: true,
    });
    d.host.nextTxError = new Error(
      "Transaction results in an account (0) with insufficient funds for rent",
    );
    await expect(sendSolanaDeposit(d, p)).rejects.toMatchObject({
      kind: "insufficient_sol",
    });
    d.host.nextTxError = new Error("Error: insufficient funds");
    await expect(sendSolanaDeposit(d, p)).rejects.toMatchObject({
      kind: "insufficient_funds",
      retryable: true,
    });
  });

  it("names the Solana network when the wallet is on another cluster", async () => {
    const { d, prepared: p } = await prepared();
    d.host.nextTxError = new Error("unsupported chain solana:devnet");
    const failure = await sendSolanaDeposit(d, p).catch((e: unknown) => e);
    expect(failure).toMatchObject({
      kind: "wrong_solana_network",
      retryable: true,
    });
    expect((failure as Error).message).toContain(CHAIN.name);
    expect((failure as Error).message).not.toMatch(/Base/);
  });
});
