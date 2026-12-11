import { describe, expect, it } from "vitest";
import {
  isEvmWallet,
  isManagedEmbeddedEvmWallet,
  isManagedEmbeddedSolanaWallet,
  isPrivyEmbedded,
  listEmbeddedWallets,
  selectEmbeddedSolanaAddress,
  selectEmbeddedWallet,
} from "./embeddedWallet.ts";

// Index 1 sorts first alphabetically, the case where address-only ordering
// picks the wrong wallet.
const walletIndex0 = {
  address: "0xF87f11BD607Fac8144eb7A3f0696f8b114686820",
  walletClientType: "privy",
  chainType: "ethereum",
  walletIndex: 0,
};
const walletIndex1 = {
  address: "0xA0ee7A142d267C1f36714E4a8F75612F20a79720",
  walletClientType: "privy",
  chainType: "ethereum",
  walletIndex: 1,
};

describe("selectEmbeddedWallet", () => {
  it("picks HD index 0 even when index 1 sorts first by address", () => {
    // Address-only ordering picks 0xA0ee… (index 1). The rule must not.
    expect(selectEmbeddedWallet([walletIndex1, walletIndex0])).toBe(
      walletIndex0,
    );
    expect(selectEmbeddedWallet([walletIndex0, walletIndex1])).toBe(
      walletIndex0,
    );
  });

  it("never selects a non-EVM embedded wallet", () => {
    const solana = {
      address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      walletClientType: "privy",
      chainType: "solana",
      walletIndex: 0,
    };
    expect(selectEmbeddedWallet([solana])).toBeNull();
    expect(selectEmbeddedWallet([solana, walletIndex1])).toBe(walletIndex1);
  });

  it("never selects an external wallet", () => {
    const metamask = {
      address: "0x1111111111111111111111111111111111111111",
      walletClientType: "metamask",
      chainType: "ethereum",
    };
    expect(selectEmbeddedWallet([metamask])).toBeNull();
    expect(selectEmbeddedWallet([metamask, walletIndex0])).toBe(walletIndex0);
  });

  it("selects a Privy connected Ethereum wallet", () => {
    const connected = {
      type: "ethereum",
      address: walletIndex0.address,
      walletClientType: "privy",
      connectorType: "embedded",
      imported: false,
    };
    expect(selectEmbeddedWallet([connected])).toBe(connected);
  });

  it("rejects an imported Privy connector", () => {
    expect(
      selectEmbeddedWallet([
        {
          type: "ethereum",
          address: walletIndex0.address,
          walletClientType: "privy",
          imported: true,
        },
      ]),
    ).toBeNull();
  });

  it("treats an unset chainType as Ethereum (Privy's payload convention)", () => {
    const noChain = {
      address: "0x2222222222222222222222222222222222222222",
      walletClientType: "privy",
      walletIndex: 0,
    };
    expect(selectEmbeddedWallet([noChain])).toBe(noChain);
  });

  it("falls back to lowercase-address order when no wallet carries an index", () => {
    const a = {
      address: "0xAAA0000000000000000000000000000000000000",
      walletClientType: "privy",
    };
    const b = {
      address: "0x0Bb0000000000000000000000000000000000000",
      walletClientType: "privy",
    };
    expect(selectEmbeddedWallet([a, b])).toBe(b);
  });

  it("indexed wallets beat unindexed ones regardless of address", () => {
    const unindexed = {
      address: "0x0000000000000000000000000000000000000001",
      walletClientType: "privy",
    };
    expect(selectEmbeddedWallet([unindexed, walletIndex1])).toBe(walletIndex1);
  });

  it("returns null for empty or address-less lists", () => {
    expect(selectEmbeddedWallet([])).toBeNull();
    expect(
      selectEmbeddedWallet([{ walletClientType: "privy", walletIndex: 0 }]),
    ).toBeNull();
  });
});

describe("managed wallet classification", () => {
  it("recognizes only Privy's managed wallet clients", () => {
    expect(isPrivyEmbedded({ walletClientType: "privy" })).toBe(true);
    expect(isPrivyEmbedded({ walletClientType: "privy-v2" })).toBe(true);
    expect(isPrivyEmbedded({ connectorType: "embedded" })).toBe(false);
    expect(isPrivyEmbedded({ type: "ethereum-embedded" })).toBe(false);
    expect(isPrivyEmbedded({ walletClientType: "not-privy" })).toBe(false);
    expect(isPrivyEmbedded({ walletClientType: "metamask" })).toBe(false);
    expect(isPrivyEmbedded(null)).toBe(false);
  });

  it("uses linked and connected wallet shapes without confusing external connectors", () => {
    const address = walletIndex0.address;
    expect(
      isManagedEmbeddedEvmWallet({
        type: "wallet",
        address,
        walletClientType: "privy-v2",
      }),
    ).toBe(true);
    expect(
      isManagedEmbeddedEvmWallet({
        type: "ethereum",
        address,
        walletClientType: "privy",
        connectorType: "embedded",
        imported: false,
      }),
    ).toBe(true);
    expect(
      isManagedEmbeddedEvmWallet({
        type: "ethereum",
        address,
        walletClientType: "metamask",
        connectorType: "embedded",
      }),
    ).toBe(false);
    expect(
      isManagedEmbeddedEvmWallet({
        type: "email",
        address,
        walletClientType: "privy",
      }),
    ).toBe(false);
  });

  it("accepts ethereum and unset, rejects everything else", () => {
    expect(isEvmWallet({ chainType: "ethereum" })).toBe(true);
    expect(isEvmWallet({})).toBe(true);
    expect(isEvmWallet({ chainType: "solana" })).toBe(false);
  });

  it("recognizes managed Solana wallets at any HD index", () => {
    const solana = {
      type: "wallet",
      address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
      chainType: "solana",
      walletClientType: "privy",
      walletIndex: 7,
    };
    expect(isManagedEmbeddedSolanaWallet(solana)).toBe(true);
    expect(
      isManagedEmbeddedSolanaWallet({
        ...solana,
        walletClientType: "privy-v2",
        walletIndex: null,
      }),
    ).toBe(true);
    expect(isManagedEmbeddedSolanaWallet({ ...solana, imported: true })).toBe(
      false,
    );
    expect(
      isManagedEmbeddedSolanaWallet({
        ...solana,
        walletClientType: "phantom",
      }),
    ).toBe(false);
    expect(
      isManagedEmbeddedSolanaWallet({ ...solana, chainType: "ethereum" }),
    ).toBe(false);
  });
});

describe("listEmbeddedWallets", () => {
  const A = "0x00000000000000000000000000000000000000Aa";
  const B = "0x00000000000000000000000000000000000000Bb";

  const linkedA = {
    type: "wallet",
    address: A,
    walletClientType: "privy",
    walletIndex: 0,
  };
  const linkedB = {
    type: "wallet",
    address: B,
    walletClientType: "privy",
    walletIndex: 1,
  };

  it("lists the complete set from linkedAccounts before any connector hydrates", () => {
    // linkedAccounts hydrates first and is the authority for "Privy signs for
    // it", so the duplicate must be visible from the first render.
    const merged = listEmbeddedWallets([linkedA, linkedB], []);
    expect(merged.map((w) => w.address)).toEqual([A, B]);
    expect(merged.map((w) => w.walletIndex)).toEqual([0, 1]);
    expect(merged.every((w) => !w.connected)).toBe(true);
  });

  it("marks connector-hydrated wallets connected without duplicating them", () => {
    const merged = listEmbeddedWallets(
      [linkedA, linkedB],
      // Connector spells the address in a different case — same wallet.
      [
        {
          type: "ethereum",
          address: A.toLowerCase(),
          walletClientType: "privy",
        },
      ],
    );
    expect(merged).toHaveLength(2);
    expect(merged[0]?.connected).toBe(true);
    expect(merged[1]?.connected).toBe(false);
  });

  it("keeps the linked HD order when connectors omit wallet indices", () => {
    const merged = listEmbeddedWallets(
      [
        { ...linkedA, address: B, walletIndex: 0 },
        { ...linkedB, address: A, walletIndex: 1 },
      ],
      [
        { type: "ethereum", address: A, walletClientType: "privy" },
        { type: "ethereum", address: B, walletClientType: "privy" },
      ],
    );
    expect(merged.map((wallet) => wallet.address)).toEqual([B, A]);
    expect(merged.every((wallet) => wallet.connected)).toBe(true);
  });

  it("orders by HD index, not by address — the incident's exact trap", () => {
    // B sorts after A alphabetically but carries index 0: index wins.
    const merged = listEmbeddedWallets(
      [
        { ...linkedA, walletIndex: 1 },
        { ...linkedB, walletIndex: 0 },
      ],
      [],
    );
    expect(merged.map((w) => w.address)).toEqual([B, A]);
  });

  /**
   * Both loops must agree about what "embedded" means, or admission depends on
   * which source carries the wallet. Membership here is what the multi-wallet
   * surfaces treat as "the account can sign for this": it feeds the claim
   * fan-out's signer choice and the orphan sweep's candidate set, and
   * downstream that means an authorized `from` and sponsored gas.
   */
  it("excludes an imported wallet that arrives only through the connector list", () => {
    const merged = listEmbeddedWallets(
      [linkedA],
      [
        {
          type: "ethereum",
          address: B,
          walletClientType: "privy",
          imported: true,
        },
      ],
    );
    expect(merged.map((w) => w.address)).toEqual([A]);
  });

  it("does not let an imported connector entry mark a linked wallet connected", () => {
    // A contradiction between the sources resolves toward exclusion.
    const merged = listEmbeddedWallets(
      [linkedA],
      [
        {
          type: "ethereum",
          address: A,
          walletClientType: "privy",
          imported: true,
        },
      ],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]?.connected).toBe(false);
  });

  it("excludes imported, external, non-EVM and non-wallet linked accounts", () => {
    const merged = listEmbeddedWallets(
      [
        linkedA,
        { ...linkedB, imported: true },
        { type: "email", address: "a@b.c" },
        { type: "wallet", address: B, walletClientType: "metamask" },
        {
          type: "wallet",
          address: B,
          walletClientType: "privy",
          chainType: "solana",
        },
      ],
      [{ address: "not-an-address", walletClientType: "privy" }],
    );
    expect(merged.map((w) => w.address)).toEqual([A]);
  });

  it("adds a connector-only embedded wallet linkedAccounts has not caught up with", () => {
    const merged = listEmbeddedWallets(
      [linkedA],
      [{ type: "ethereum", address: B, walletClientType: "privy" }],
    );
    expect(merged.map((w) => w.address)).toEqual([A, B]);
    // No guessed index: unindexed sorts last, never "index 0".
    expect(merged[1]?.walletIndex).toBeNull();
    expect(merged[1]?.connected).toBe(true);
  });

  it("handles null/undefined sources", () => {
    expect(listEmbeddedWallets(null, undefined)).toEqual([]);
  });
});

describe("the League.fun Solana wallet", () => {
  const solana0 = {
    type: "wallet",
    address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
    walletClientType: "privy",
    chainType: "solana",
    walletIndex: 0,
  };
  const solana1 = {
    ...solana0,
    address: "2wmVCSfPxGPjrnMMn7rchp4uaeoTqN39mXFC2zhPdri9",
    walletIndex: 1,
  };

  it("admits only a managed, non-imported Solana wallet", () => {
    expect(isManagedEmbeddedSolanaWallet(solana0)).toBe(true);
    expect(isManagedEmbeddedSolanaWallet({ ...solana0, imported: true })).toBe(
      false,
    );
    expect(
      isManagedEmbeddedSolanaWallet({
        ...solana0,
        walletClientType: "phantom",
      }),
    ).toBe(false);
    expect(isManagedEmbeddedSolanaWallet(walletIndex0)).toBe(false);
  });

  it("requires a base58 address of 32 to 44 characters", () => {
    const at = (address: string) =>
      isManagedEmbeddedSolanaWallet({ ...solana0, address });
    expect(at("11111111111111111111111111111111")).toBe(true);
    expect(at("1".repeat(31))).toBe(false);
    expect(at("1".repeat(45))).toBe(false);
    // 0, O, I and l are not base58.
    expect(at(`0${solana0.address.slice(1)}`)).toBe(false);
    expect(at(`l${solana0.address.slice(1)}`)).toBe(false);
    expect(at("")).toBe(false);
  });

  it("picks the lowest HD index, and ignores EVM and external wallets", () => {
    expect(
      selectEmbeddedSolanaAddress([
        walletIndex0,
        solana1,
        { ...solana0, walletClientType: "phantom", walletIndex: null },
        solana0,
      ]),
    ).toBe(solana0.address);
    expect(selectEmbeddedSolanaAddress([walletIndex0])).toBeNull();
    expect(selectEmbeddedSolanaAddress(undefined)).toBeNull();
  });

  it("never becomes the EVM session wallet", () => {
    expect(selectEmbeddedWallet([solana0, walletIndex1])).toBe(walletIndex1);
    expect(
      listEmbeddedWallets([solana0], [solana0]).map((w) => w.address),
    ).toEqual([]);
  });
});
