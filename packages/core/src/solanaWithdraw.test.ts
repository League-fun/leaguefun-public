import { describe, expect, it, vi } from "vitest";
import type { ApiResult } from "./api/client.ts";
import type { ChainInfo } from "./chain/chains.ts";
import type { SolanaTransactionWire } from "./chain/solana.ts";
import { testTransferInstruction } from "./chain/solanaInstructionsForTests.ts";
import { HostTxError, StubHostAdapter } from "./host/HostAdapter.ts";
import { runSolanaWithdraw, validateSolanaWithdraw } from "./solanaWithdraw.ts";
import { withdrawIssueMessage } from "./wallet.ts";

const WALLET = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
const TO = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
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
  lookup_tables: ["Table"],
};
async function transferWire(
  amount: bigint,
  to = TO,
): Promise<SolanaTransactionWire> {
  return {
    encoding: "solana",
    chain: CHAIN.key,
    deployment_id: CHAIN.deployment_id,
    from: WALLET,
    instructions: [
      await testTransferInstruction({ wallet: WALLET, to, mint: MINT, amount }),
    ],
    lookup_tables: ["Table"],
  };
}
const WIRE = await transferWire(2_500_000n);

function api(result: ApiResult<SolanaTransactionWire>) {
  return { withdrawSolana: vi.fn().mockResolvedValue(result) };
}

describe("validateSolanaWithdraw", () => {
  it("takes a Solana wallet address and a USDC amount", () => {
    expect(
      validateSolanaWithdraw({
        to: ` ${TO} `,
        amountText: "1.5",
        balance: 2_000_000n,
        decimals: 6,
      }),
    ).toEqual({ ok: true, to: TO, amount: 1_500_000n });
  });

  it("refuses an EVM address, a malformed key, and an amount above the balance", () => {
    expect(
      validateSolanaWithdraw({
        to: "0x5aAeb6053F3E94C9b9A09f33669435E7Ef1BeAed",
        amountText: "1",
        decimals: 6,
      }),
    ).toEqual({ ok: false, issue: "invalid_solana_address" });
    expect(
      validateSolanaWithdraw({ to: `${TO}0`, amountText: "1", decimals: 6 }),
    ).toEqual({
      ok: false,
      issue: "invalid_solana_address",
    });
    expect(
      validateSolanaWithdraw({
        to: TO,
        amountText: "3",
        balance: 2_000_000n,
        decimals: 6,
      }),
    ).toEqual({ ok: false, issue: "exceeds_balance" });
    expect(
      validateSolanaWithdraw({ to: TO, amountText: "0", decimals: 6 }),
    ).toEqual({
      ok: false,
      issue: "not_positive",
    });
    expect(withdrawIssueMessage("invalid_solana_address")).toBe(
      "Enter a valid Solana wallet address.",
    );
  });

  it("parses with the chain's token decimals, and refuses without them", () => {
    expect(
      validateSolanaWithdraw({ to: TO, amountText: "1.5", decimals: 9 }),
    ).toEqual({ ok: true, to: TO, amount: 1_500_000_000n });
    expect(
      validateSolanaWithdraw({
        to: TO,
        amountText: "1.5",
        decimals: undefined,
      }),
    ).toEqual({ ok: false, issue: "token_unknown" });
  });
});

describe("runSolanaWithdraw", () => {
  it("asks the API for the transfer from the session wallet and sends it", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
    const deps = { host, api: api({ ok: true, data: WIRE }), chains: [CHAIN] };
    const steps: string[] = [];
    const result = await runSolanaWithdraw(
      deps,
      { chainKey: CHAIN.key, from: WALLET, to: TO, amount: 2_500_000n },
      (step) => steps.push(step),
    );
    expect(deps.api.withdrawSolana).toHaveBeenCalledWith({
      deployment_id: "lfd1_solana",
      from: WALLET,
      to: TO,
      amount: "2500000",
    });
    const sent = host.sentSolanaTransactions[0];
    expect(sent?.from).toBe(WALLET);
    expect(sent?.instructions).toEqual(WIRE.instructions);
    expect(sent?.intent?.title).toBe("Withdraw 2.50 USDC");
    expect(sent?.signing).toBe("auto");
    expect(result).toMatchObject({ amount: 2_500_000n, to: TO });
    expect(steps).toEqual(["preflight", "send", "done"]);
  });

  it("refuses a transfer for another amount or recipient, and sends nothing", async () => {
    for (const wire of [
      await transferWire(25_000_000n),
      await transferWire(2_500_000n, "11111111111111111111111111111111"),
    ]) {
      const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
      const deps = {
        host,
        api: api({ ok: true, data: wire }),
        chains: [CHAIN],
      };
      await expect(
        runSolanaWithdraw(deps, {
          chainKey: CHAIN.key,
          from: WALLET,
          to: TO,
          amount: 2_500_000n,
        }),
      ).rejects.toMatchObject({ step: "preflight", retryable: false });
      expect(host.sentSolanaTransactions).toHaveLength(0);
    }
  });

  it("refuses without a session Solana wallet, and sends nothing", async () => {
    const host = new StubHostAdapter({});
    const deps = { host, api: api({ ok: true, data: WIRE }), chains: [CHAIN] };
    await expect(
      runSolanaWithdraw(deps, {
        chainKey: CHAIN.key,
        from: WALLET,
        to: TO,
        amount: 1n,
      }),
    ).rejects.toMatchObject({ kind: "unavailable" });
    expect(deps.api.withdrawSolana).not.toHaveBeenCalled();
  });

  it("refuses when the active wallet is not the reviewed one, and sends nothing", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
    const deps = { host, api: api({ ok: true, data: WIRE }), chains: [CHAIN] };
    await expect(
      runSolanaWithdraw(deps, {
        chainKey: CHAIN.key,
        from: TO,
        to: TO,
        amount: 2_500_000n,
      }),
    ).rejects.toMatchObject({ kind: "wallet_changed", step: "preflight" });
    expect(deps.api.withdrawSolana).not.toHaveBeenCalled();
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("surfaces the API's refusal as retryable, since nothing was sent", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
    const deps = {
      host,
      api: api({
        ok: false,
        error: "amount is more than the wallet holds",
        code: null,
        status: 400,
      }),
      chains: [CHAIN],
    };
    await expect(
      runSolanaWithdraw(deps, {
        chainKey: CHAIN.key,
        from: WALLET,
        to: TO,
        amount: 9n,
      }),
    ).rejects.toMatchObject({
      step: "preflight",
      message: "amount is more than the wallet holds",
      retryable: true,
    });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("names a recipient with no USDC account, and sends nothing", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
    const deps = {
      host,
      api: api({
        ok: false,
        error: "recipient_token_account_missing",
        code: "recipient_token_account_missing",
        status: 400,
      }),
      chains: [CHAIN],
    };
    await expect(
      runSolanaWithdraw(deps, {
        chainKey: CHAIN.key,
        from: WALLET,
        to: TO,
        amount: 9n,
      }),
    ).rejects.toMatchObject({
      kind: "recipient_account_missing",
      step: "preflight",
      retryable: true,
    });
    expect(host.sentSolanaTransactions).toHaveLength(0);
  });

  it("never offers a retry after a send that may have left", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
    host.nextTxError = new HostTxError("timeout", "no answer", {
      nonRetryable: true,
    });
    const deps = { host, api: api({ ok: true, data: WIRE }), chains: [CHAIN] };
    await expect(
      runSolanaWithdraw(deps, {
        chainKey: CHAIN.key,
        from: WALLET,
        to: TO,
        amount: 2_500_000n,
      }),
    ).rejects.toMatchObject({ kind: "timeout", retryable: false });
  });

  it("never offers a retry after an unclear failure of a send it cannot see", async () => {
    const host = new StubHostAdapter({ solanaWalletAddress: WALLET });
    host.nextTxError = new HostTxError("timeout", "no answer");
    const deps = { host, api: api({ ok: true, data: WIRE }), chains: [CHAIN] };
    await expect(
      runSolanaWithdraw(deps, {
        chainKey: CHAIN.key,
        from: WALLET,
        to: TO,
        amount: 2_500_000n,
      }),
    ).rejects.toMatchObject({ kind: "timeout", retryable: false });
    const rejected = new StubHostAdapter({ solanaWalletAddress: WALLET });
    rejected.nextTxError = new HostTxError("rejected", "User rejected");
    await expect(
      runSolanaWithdraw(
        { ...deps, host: rejected },
        { chainKey: CHAIN.key, from: WALLET, to: TO, amount: 2_500_000n },
      ),
    ).rejects.toMatchObject({ kind: "rejected", retryable: true });
  });
});
