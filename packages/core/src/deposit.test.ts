import { describe, expect, it } from "vitest";
import type { ChainInfo } from "./chain/chains.ts";
import {
  bridgeAvailable,
  bridgeFailureMessage,
  bridgeOutcomeMessage,
  bridgeRequest,
  bridgeSources,
  DEPOSIT_NETWORKS,
  depositBackTarget,
  depositMethods,
  depositNetworkChoices,
  depositNetworkFor,
  depositShownView,
  depositStartView,
  FUNDED_JOIN_FAILED,
  payFromWalletCopy,
  payFromWalletFailure,
  payFromWalletSource,
  SOLANA_PAY_FROM_WALLET_COPY,
  solanaPayFromWalletSource,
  validatePayAmount,
} from "./deposit.ts";

const WALLET = "0x2f8C1e4d6B3A9E0F7C5D2B1A8E6f4c3d0b9A7E51" as const;
const USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";

const BASE_CHAIN: ChainInfo = {
  key: "eip155:84532",
  name: "Base Sepolia",
  encoding: "evm",
  deployment_id: "base",
  explorer_tx: "",
  explorer_address: "",
  payment_token: USDC,
  token_decimals: 6,
  chain_id: 84532,
};
const SOLANA_CHAIN: ChainInfo = {
  key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
  name: "Solana Devnet",
  encoding: "solana",
  deployment_id: "solana",
  explorer_tx: "",
  explorer_address: "",
  payment_token: "4zMMC9srt5Ri5X14GAgXhaHii3GnPAEERYPJgZJDncDU",
  token_decimals: 6,
};

describe("deposit networks", () => {
  it("lists Base, then Solana, for the wallet lists", () => {
    expect(DEPOSIT_NETWORKS.map((n) => [n.id, n.encoding])).toEqual([
      ["base", "evm"],
      ["solana", "solana"],
    ]);
  });

  it("offers Solana first when this box runs a Solana chain", () => {
    const choices = depositNetworkChoices({
      fixed: null,
      choices: [SOLANA_CHAIN, BASE_CHAIN],
    });
    expect(
      choices.map((c) => [c.network.id, c.available, c.chain?.key]),
    ).toEqual([
      ["solana", true, SOLANA_CHAIN.key],
      ["base", true, BASE_CHAIN.key],
    ]);
  });

  it("shows Solana as not yet available on a box with no Solana chain", () => {
    const choices = depositNetworkChoices({
      fixed: null,
      choices: [BASE_CHAIN],
    });
    expect(choices.map((c) => [c.network.id, c.available])).toEqual([
      ["solana", false],
      ["base", true],
    ]);
  });

  it("keeps Base while the chains load", () => {
    const choices = depositNetworkChoices({ fixed: null, choices: [] });
    expect(choices.find((c) => c.network.id === "base")?.available).toBe(true);
  });

  it("offers only the network of a chain the URL fixes", () => {
    const choices = depositNetworkChoices({
      fixed: SOLANA_CHAIN,
      choices: [SOLANA_CHAIN],
    });
    expect(choices.map((c) => c.network.id)).toEqual(["solana"]);
  });

  it("maps every chain the app runs on to Base", () => {
    for (const chainId of [8453, 84532, 31337]) {
      expect(depositNetworkFor(chainId)?.id).toBe("base");
    }
    expect(depositNetworkFor(1)).toBeNull();
  });
});

describe("deposit steps", () => {
  it("starts on the network step", () => {
    expect(depositStartView({ savedCard: false, networkFixed: false })).toBe(
      "network",
    );
  });

  it("starts on the methods when a league fixes the network", () => {
    expect(depositStartView({ savedCard: false, networkFixed: true })).toBe(
      "menu",
    );
  });

  it("opens a saved card attempt on the card view, in every mount", () => {
    for (const networkFixed of [false, true]) {
      expect(depositStartView({ savedCard: true, networkFixed })).toBe("card");
    }
  });

  it("opens the method a caller asks for", () => {
    expect(
      depositStartView({
        start: "wallet",
        savedCard: true,
        networkFixed: false,
      }),
    ).toBe("wallet");
  });

  it("shows the only method in place of the method list", () => {
    expect(depositShownView("menu", "receive")).toBe("receive");
    expect(depositShownView("menu", undefined)).toBe("menu");
    expect(depositShownView("network", "receive")).toBe("network");
  });

  it("goes back one step at a time", () => {
    const open = { networkFixed: false, only: undefined };
    expect(depositBackTarget("network", open)).toBeNull();
    expect(depositBackTarget("menu", open)).toBe("network");
    expect(depositBackTarget("card", open)).toBe("menu");
  });

  it("has no way back to a network the league fixed", () => {
    const fixed = { networkFixed: true, only: undefined };
    expect(depositBackTarget("menu", fixed)).toBeNull();
    expect(depositBackTarget("receive", fixed)).toBe("menu");
  });

  it("skips the method list on the way back when it had one method", () => {
    expect(
      depositBackTarget("receive", { networkFixed: false, only: "receive" }),
    ).toBe("network");
    expect(
      depositBackTarget("receive", { networkFixed: true, only: "receive" }),
    ).toBeNull();
  });
});

describe("depositMethods", () => {
  it("always offers receive first, then bridge, then card", () => {
    expect(depositMethods({ bridge: false, card: false })).toEqual(["receive"]);
    expect(depositMethods({ bridge: true, card: true })).toEqual([
      "receive",
      "bridge",
      "card",
    ]);
    expect(depositMethods({ bridge: false, card: true })).toEqual([
      "receive",
      "card",
    ]);
  });

  it("offers receive and the card in a Solana join, because the bridge lands on Base", () => {
    const methods = {
      bridge: true,
      wallet: true,
      join: true,
      network: "solana",
    } as const;
    expect(depositMethods({ ...methods, card: true })).toEqual([
      "receive",
      "card",
    ]);
    expect(depositMethods({ ...methods, card: false })).toEqual(["receive"]);
  });

  it("offers pay from your wallet on Solana outside a join only", () => {
    const methods = { bridge: true, card: true, network: "solana" } as const;
    expect(depositMethods({ ...methods, wallet: true })).toEqual([
      "receive",
      "wallet",
      "card",
    ]);
    expect(depositMethods({ ...methods, wallet: false })).toEqual([
      "receive",
      "card",
    ]);
  });

  it("puts pay from your wallet after receive outside a join", () => {
    expect(depositMethods({ bridge: true, card: true, wallet: true })).toEqual([
      "receive",
      "wallet",
      "bridge",
      "card",
    ]);
  });

  it("puts pay from your wallet first in a join", () => {
    expect(
      depositMethods({ bridge: false, card: true, wallet: true, join: true }),
    ).toEqual(["wallet", "receive", "card"]);
    expect(depositMethods({ bridge: false, card: false, join: true })).toEqual([
      "receive",
    ]);
  });
});

describe("payFromWalletSource", () => {
  const BROUGHT = "0x1111111111111111111111111111111111111111" as const;
  const base = {
    hostKind: "web" as const,
    walletAddress: WALLET,
    linkedExternalWallets: [{ address: BROUGHT, connected: true }],
    canSignTypedData: true,
  };

  it("names the connected linked wallet", () => {
    expect(payFromWalletSource(base)).toBe(BROUGHT);
  });

  it("hides without a connected linked wallet", () => {
    expect(
      payFromWalletSource({
        ...base,
        linkedExternalWallets: [{ address: BROUGHT, connected: false }],
      }),
    ).toBeNull();
    expect(
      payFromWalletSource({ ...base, linkedExternalWallets: [] }),
    ).toBeNull();
  });

  it("never pays from the League.fun wallet itself", () => {
    expect(
      payFromWalletSource({
        ...base,
        linkedExternalWallets: [
          { address: WALLET.toLowerCase() as `0x${string}`, connected: true },
        ],
      }),
    ).toBeNull();
  });

  it("names the Farcaster wallet in the mini app", () => {
    expect(payFromWalletSource({ ...base, hostKind: "farcaster" })).toBe(
      BROUGHT,
    );
  });

  it("hides in an embedded browser, without typed-data signing, or without a session wallet", () => {
    expect(payFromWalletSource({ ...base, hostKind: "embedded" })).toBeNull();
    expect(
      payFromWalletSource({ ...base, canSignTypedData: false }),
    ).toBeNull();
    expect(payFromWalletSource({ ...base, walletAddress: null })).toBeNull();
  });
});

describe("payFromWalletCopy", () => {
  it("names the Farcaster wallet and its possible fee in the mini app", () => {
    const copy = payFromWalletCopy("farcaster");
    expect(copy.title).toBe("Use your Farcaster wallet balance");
    expect(copy.joinNote).toMatch(/pays its own network fee/);
  });

  it("promises no fee on the web, where the League.fun wallet submits", () => {
    expect(payFromWalletCopy("web").joinNote).toMatch(
      /League.fun pays the network fee/,
    );
  });
});

describe("solanaPayFromWalletSource", () => {
  const LEAGUE = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
  const SEEKER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";

  it("picks a connected brought wallet, never the League.fun wallet", () => {
    expect(
      solanaPayFromWalletSource({
        solanaWalletAddress: LEAGUE,
        linkedSolanaWallets: [
          { address: LEAGUE, connected: true },
          { address: SEEKER, connected: true },
        ],
      }),
    ).toBe(SEEKER);
    expect(
      solanaPayFromWalletSource({
        solanaWalletAddress: LEAGUE,
        linkedSolanaWallets: [{ address: SEEKER, connected: false }],
      }),
    ).toBeNull();
    expect(
      solanaPayFromWalletSource({
        solanaWalletAddress: null,
        linkedSolanaWallets: [{ address: SEEKER, connected: true }],
      }),
    ).toBeNull();
  });

  it("never promises a free network fee on Solana", () => {
    expect(SOLANA_PAY_FROM_WALLET_COPY.body).toMatch(/fee in SOL/);
    expect(SOLANA_PAY_FROM_WALLET_COPY.body).not.toMatch(/no network fee/);
  });
});

describe("validatePayAmount", () => {
  it("parses a USDC amount", () => {
    expect(validatePayAmount({ amountText: "12.5" })).toEqual({
      ok: true,
      amount: 12_500_000n,
    });
  });

  it("refuses text, zero, and more than the balance", () => {
    expect(validatePayAmount({ amountText: "abc" }).ok).toBe(false);
    expect(validatePayAmount({ amountText: "0" })).toEqual({
      ok: false,
      message: "Enter an amount above zero.",
    });
    expect(validatePayAmount({ amountText: "5", balance: 4_000_000n })).toEqual(
      {
        ok: false,
        message: "That is more USDC than this wallet holds.",
      },
    );
  });
});

describe("payFromWalletFailure", () => {
  const copy = (kind: string, retryable = true) =>
    payFromWalletFailure({ kind, retryable, message: "raw" });

  it("names a brought wallet short of USDC", () => {
    expect(copy("insufficient_funds").title).toBe(
      "Not enough USDC in your wallet",
    );
  });

  it("sends an undeployed smart wallet to another method", () => {
    expect(copy("undeployed_smart_wallet").body).toBe(
      "This wallet is not active yet on Base. Pay with another method.",
    );
  });

  it("covers each refusal before money moves", () => {
    expect(copy("invalid_wallets").title).toBe("Choose another wallet");
    expect(copy("domain_mismatch").body).toContain("Nothing was signed.");
    expect(copy("authorization_expired").body).toContain("Nothing was sent.");
    expect(copy("wrong_chain").body).toBe(
      "Switch the wallet you pay from to Base, then try again.",
    );
    expect(copy("wrong_solana_network")).toEqual({
      title: "Wrong network",
      body: "raw",
    });
    expect(copy("rejected").title).toBe("You cancelled the signature");
    expect(copy("unavailable").title).toBe("Wallet not connected");
  });

  it("never says nothing was sent when the transfer may have landed", () => {
    expect(copy("timeout", true).body).toBe("Nothing was sent. Try again.");
    expect(copy("timeout", false).body).not.toContain("Nothing was sent");
  });

  it("does not say the payment failed while an earlier one can land", () => {
    expect(copy("payment_pending")).toEqual({
      title: "A payment is on its way",
      body: "raw",
    });
    expect(copy("landed_elsewhere")).toEqual({
      title: "Your earlier payment arrived",
      body: "raw",
    });
  });

  it("falls back to the error's own message", () => {
    expect(copy("reverted")).toEqual({
      title: "The payment did not go through",
      body: "raw",
    });
  });

  it("tells a player whose join failed after the transfer where the USDC is", () => {
    expect(FUNDED_JOIN_FAILED).toBe(
      "Your USDC is in your League.fun wallet. Join again.",
    );
  });
});

describe("bridgeSources", () => {
  it("leaves out USDC on the destination chain and keeps the rest", () => {
    for (const [testnet, base] of [
      [false, "base"],
      [true, "base_sepolia"],
    ] as const) {
      const { mode, values } = bridgeSources(testnet);
      expect(mode).toBe("include");
      expect(values).not.toContainEqual({ asset: "usdc", chain: base });
      expect(values).toContainEqual({ asset: "usdt", chain: base });
      expect(values).toContainEqual({ asset: "eth", chain: base });
    }
  });

  it("lists the mainnet routes", () => {
    const { values } = bridgeSources(false);
    expect(values).toContainEqual({ asset: "usdc", chain: "arbitrum" });
    expect(values).not.toContainEqual({ asset: "eth", chain: "polygon" });
    expect(values.every((v) => !v.chain.includes("sepolia"))).toBe(true);
  });

  it("lists only test networks on testnet", () => {
    const { values } = bridgeSources(true);
    expect(values.some((v) => v.chain === "ethereum")).toBe(false);
  });

  it("offers no Solana source in phase 1", () => {
    for (const testnet of [false, true]) {
      const { values } = bridgeSources(testnet);
      expect(values.some((v) => v.chain.startsWith("solana"))).toBe(false);
      expect(values.some((v) => v.asset === "sol")).toBe(false);
    }
  });
});

describe("bridgeRequest", () => {
  it("delivers USDC to the session wallet on the app's chain, crypto only", () => {
    const request = bridgeRequest({
      usdcAddress: USDC,
      chainId: 8453,
      wallet: WALLET,
    });
    expect(request.destination).toEqual({
      asset: USDC,
      chain: "eip155:8453",
      wallet: WALLET,
    });
    expect(Object.keys(request.crypto)).toEqual(["source"]);
    expect(request.crypto.source).toEqual(bridgeSources(false));
    expect("fiat" in request).toBe(false);
  });

  it("uses testnet sources off mainnet", () => {
    const request = bridgeRequest({
      usdcAddress: USDC,
      chainId: 84532,
      wallet: WALLET,
    });
    expect(request.crypto.source).toEqual(bridgeSources(true));
  });
});

describe("bridgeAvailable", () => {
  const base = {
    enabled: true,
    hostKind: "web" as const,
    chainId: 8453,
    walletAddress: WALLET,
    embeddedWallets: [
      {
        address: WALLET.toLowerCase() as `0x${string}`,
        walletIndex: 0,
        connected: true,
      },
    ],
    hasDepositFunds: true,
  };

  it("is available for a Privy embedded wallet on the web", () => {
    expect(bridgeAvailable(base)).toBe(true);
  });

  it.each([
    ["the flag is off", { enabled: false }],
    ["the hook is absent", { hasDepositFunds: false }],
    ["the host is Farcaster", { hostKind: "farcaster" as const }],
    ["the host is a dapp browser", { hostKind: "embedded" as const }],
    ["the chain is local anvil", { chainId: 31337 }],
    ["there is no wallet", { walletAddress: null }],
    ["the wallet is not embedded", { embeddedWallets: [] }],
  ])("is hidden when %s", (_, override) => {
    expect(bridgeAvailable({ ...base, ...override })).toBe(false);
  });
});

describe("bridge outcome and failure text", () => {
  it("reports a completed and a pending transfer", () => {
    expect(bridgeOutcomeMessage("completed")).toMatch(/arrived/);
    expect(bridgeOutcomeMessage("address_shown")).toMatch(
      /after your transfer converts/,
    );
  });

  it("says nothing when the player closes the modal", () => {
    expect(bridgeFailureMessage(new Error("USER_EXITED"))).toBeNull();
    expect(bridgeFailureMessage("exited_flow")).toBeNull();
  });

  it("reads the code from the message, a string, or a code field", () => {
    const text = /still converting/;
    expect(bridgeFailureMessage(new Error("TIMEOUT_ORDER_COMPLETION"))).toMatch(
      text,
    );
    expect(bridgeFailureMessage("TIMEOUT_WAITING_FOR_NEXT_ORDER")).toMatch(
      text,
    );
    expect(
      bridgeFailureMessage({ code: "TIMEOUT_ORDER_COMPLETION", message: "x" }),
    ).toMatch(text);
  });

  it.each([
    "TIMEOUT_WAITING_FOR_NEXT_ORDER",
    "TIMEOUT_ORDER_COMPLETION",
    "DEPOSIT_FAILED",
    "DEPOSIT_REFUNDED",
    "AMOUNT_TOO_LOW",
    "NO_QUOTES",
    "INSUFFICIENT_LIQUIDITY",
    "UNSUPPORTED_CHAIN",
    "UNKNOWN_ERROR",
    "UNEXPECTED_STATE",
  ])("never tells a player who may have sent %s to send again", (code) => {
    const text = bridgeFailureMessage(new Error(code)) ?? "";
    expect(text).toMatch(/do not send|before you (send|try) again/i);
  });

  it("names the specific failures", () => {
    expect(bridgeFailureMessage(new Error("DEPOSIT_REFUNDED"))).toMatch(
      /refunded/,
    );
    expect(bridgeFailureMessage(new Error("DEPOSIT_FAILED"))).toMatch(
      /could not be converted/,
    );
    expect(bridgeFailureMessage(new Error("AMOUNT_TOO_LOW"))).toMatch(
      /minimum/,
    );
    expect(bridgeFailureMessage(new Error("NO_SWAP_ROUTES_FOUND"))).toMatch(
      /cannot be converted/,
    );
    expect(
      bridgeFailureMessage(new Error("SANCTIONED_WALLET_ADDRESS")),
    ).toMatch(/cannot be accepted/);
    expect(bridgeFailureMessage(new Error("NOT_AUTHENTICATED"))).toMatch(
      /Sign in again/,
    );
    expect(
      bridgeFailureMessage(new Error("DEPOSIT_ADDRESSES_NOT_ENABLED")),
    ).toMatch(/unavailable right now/);
  });
});
