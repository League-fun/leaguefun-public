import { describe, expect, it } from "vitest";
import {
  balanceText,
  leagueWallets,
  shortAddress,
  totalBalanceStatus,
  totalSpansChains,
  walletSetup,
} from "./leagueWallets.ts";

describe("leagueWallets", () => {
  it("lists Base, then Solana", () => {
    expect(
      leagueWallets({ evm: "0xabc", solana: "Sol1" }).map((w) => [
        w.network.id,
        w.address,
      ]),
    ).toEqual([
      ["base", "0xabc"],
      ["solana", "Sol1"],
    ]);
  });

  it("names the Base row after the Farcaster wallet under the host signer", () => {
    const [base, solana] = leagueWallets({
      evm: "0xabc",
      solana: null,
      hostWallet: true,
      solanaSetup: "unsupported",
    });
    expect(base?.label).toBe("Farcaster wallet");
    expect(base?.network.id).toBe("base");
    expect(solana).toMatchObject({
      label: "Solana",
      address: null,
      setup: "unsupported",
    });
  });

  it("reports a failed Base wallet, so its row has an end state", () => {
    const [base, solana] = leagueWallets({
      evm: null,
      solana: null,
      evmSetup: "failed",
    });
    expect(base).toMatchObject({ address: null, setup: "failed" });
    expect(solana).toMatchObject({ address: null, setup: "creating" });
  });

  it("carries no setup on a wallet that exists", () => {
    const [base] = leagueWallets({ evm: "0xabc", solana: null });
    expect(base && "setup" in base).toBe(false);
  });

  it("names each row after its chain otherwise", () => {
    expect(
      leagueWallets({ evm: "0xabc", solana: "Sol1" }).map((w) => w.label),
    ).toEqual(["Base", "Solana"]);
  });

  it("keeps a wallet not created yet, with no address", () => {
    expect(
      leagueWallets({ evm: null, solana: undefined }).map((w) => w.address),
    ).toEqual([null, null]);
  });
});

describe("shortAddress", () => {
  it("keeps 0x and four hex characters on each side of an EVM address", () => {
    expect(shortAddress("0xD26F1234567890abcdef1234567890abcdef2cB0")).toBe(
      "0xD26F…2cB0",
    );
  });

  it("keeps four characters on each side of a Solana address", () => {
    expect(shortAddress("7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU")).toBe(
      "7xKX…gAsU",
    );
  });
});

describe("totalBalanceStatus", () => {
  const ready = (amount: bigint) => ({ kind: "ready" as const, amount });

  it("adds both balances when both are read", () => {
    expect(totalBalanceStatus(ready(12_000_000n), ready(3_500_000n))).toEqual(
      ready(15_500_000n),
    );
  });

  it("shows the Base balance when the Solana read fails or has no wallet", () => {
    expect(
      totalBalanceStatus(ready(12_000_000n), { kind: "unavailable" }),
    ).toEqual(ready(12_000_000n));
    expect(
      totalBalanceStatus(ready(12_000_000n), { kind: "no_wallet" }),
    ).toEqual(ready(12_000_000n));
  });

  it("shows the Base balance while the Solana read is loading", () => {
    expect(totalBalanceStatus(ready(12_000_000n), { kind: "loading" })).toEqual(
      ready(12_000_000n),
    );
  });

  it("follows the Base status while Base is not read", () => {
    expect(totalBalanceStatus({ kind: "loading" }, ready(1n))).toEqual({
      kind: "loading",
    });
  });
});

describe("totalSpansChains", () => {
  const ready = (amount: bigint) => ({ kind: "ready" as const, amount });

  it("holds once both wallets are read and Solana holds a cent", () => {
    expect(totalSpansChains(ready(1n), ready(3_500_000n))).toBe(true);
    expect(totalSpansChains(ready(1n), ready(10_000n))).toBe(true);
  });

  it("does not hold for an empty, loading, failed or missing Solana wallet", () => {
    expect(totalSpansChains(ready(1n), ready(0n))).toBe(false);
    expect(totalSpansChains(ready(1n), ready(4_000n))).toBe(false);
    for (const kind of [
      "loading",
      "unavailable",
      "no_wallet",
      "unconfigured",
    ] as const) {
      expect(totalSpansChains(ready(1n), { kind })).toBe(false);
    }
  });

  it("does not hold while the total itself is not read", () => {
    for (const kind of ["loading", "unavailable"] as const) {
      expect(totalSpansChains({ kind }, ready(3_500_000n))).toBe(false);
    }
  });
});

describe("balanceText", () => {
  it("names every kind of balance", () => {
    expect(balanceText({ kind: "ready", amount: 12_345_678n })).toBe("$12.34");
    expect(balanceText({ kind: "loading" })).toBe("…");
    expect(balanceText({ kind: "no_wallet" })).toBe("—");
    expect(balanceText({ kind: "unavailable" })).toBe("unavailable");
    expect(balanceText({ kind: "unconfigured" })).toBe("Not on this network");
  });

  it("masks only a figure", () => {
    expect(balanceText({ kind: "ready", amount: 1n }, { hidden: true })).toBe(
      "$ ••••",
    );
    expect(balanceText({ kind: "loading" }, { hidden: true })).toBe("…");
  });

  it("formats a figure the caller's way", () => {
    expect(
      balanceText(
        { kind: "ready", amount: 2n },
        { format: (amount) => `${amount} units` },
      ),
    ).toBe("2 units");
  });
});

describe("walletSetup", () => {
  it("is final where the session cannot hold a Solana wallet", () => {
    expect(walletSetup({ supported: false, failed: true })).toBe("unsupported");
  });

  it("tells a failed creation from one still running", () => {
    expect(walletSetup({ supported: true, failed: true })).toBe("failed");
    expect(walletSetup({ supported: true, failed: false })).toBe("creating");
  });
});
