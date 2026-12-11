import { describe, expect, it } from "vitest";
import {
  linkedExternalWalletFor,
  listLinkedExternalWallets,
  listLinkedSolanaWallets,
} from "./linkedExternalWallet.ts";

const META = "0x00000000000000000000000000000000000000aa";
const EMBEDDED = "0x00000000000000000000000000000000000000bb";

describe("listLinkedExternalWallets", () => {
  it("keeps a linked MetaMask address when a managed wallet becomes active", () => {
    const linked = [
      { type: "wallet", walletClientType: "metamask", address: META },
      { type: "wallet", walletClientType: "privy", address: EMBEDDED },
    ];
    expect(listLinkedExternalWallets(linked, [])).toEqual([
      { address: META, connected: false },
    ]);
    expect(
      listLinkedExternalWallets(linked, [
        { type: "ethereum", walletClientType: "metamask", address: META },
      ]),
    ).toEqual([{ address: META, connected: true }]);
  });

  it("does not admit an unlinked connector, imported wallet, or Solana wallet", () => {
    expect(
      listLinkedExternalWallets(
        [
          {
            type: "wallet",
            walletClientType: "metamask",
            address: META,
            imported: true,
          },
          { type: "wallet", chainType: "solana", address: "solana-address" },
        ],
        [{ type: "ethereum", walletClientType: "metamask", address: EMBEDDED }],
      ),
    ).toEqual([]);
  });

  it("does not confuse a connector with a linked account", () => {
    expect(
      listLinkedExternalWallets(
        [],
        [{ type: "ethereum", walletClientType: "metamask", address: META }],
      ),
    ).toEqual([]);
  });

  it("does not treat an imported connector as a live external signer", () => {
    expect(
      listLinkedExternalWallets(
        [{ type: "wallet", walletClientType: "metamask", address: META }],
        [
          {
            type: "ethereum",
            walletClientType: "privy",
            imported: true,
            address: META,
          },
        ],
      ),
    ).toEqual([{ address: META, connected: false }]);
  });
});

describe("linkedExternalWalletFor", () => {
  it("matches an exact address without case sensitivity", () => {
    const wallet = { address: META as `0x${string}`, connected: true };
    expect(linkedExternalWalletFor([wallet], META.toUpperCase())).toBe(wallet);
    expect(linkedExternalWalletFor([wallet], EMBEDDED)).toBeUndefined();
    expect(linkedExternalWalletFor([wallet], null)).toBeUndefined();
  });
});

describe("listLinkedSolanaWallets", () => {
  const SEEKER = "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin";
  const MANAGED = "4uhcVJyU9pJkvQyS88uRDiswHXSCkY3zQawwpjk2NsNY";
  const IMPORTED = "7EcDhSYGxXyscszYEp35KHN8vvw3svAuLKTzXwCFLtV";

  it("lists a brought Solana wallet and whether it is connected", () => {
    const linked = [
      { type: "wallet", chainType: "solana", address: SEEKER },
      {
        type: "wallet",
        chainType: "solana",
        walletClientType: "privy",
        address: MANAGED,
      },
    ];
    expect(listLinkedSolanaWallets(linked, [])).toEqual([
      { address: SEEKER, connected: false },
    ]);
    expect(listLinkedSolanaWallets(linked, [{ address: SEEKER }])).toEqual([
      { address: SEEKER, connected: true },
    ]);
  });

  it("drops an imported wallet, an EVM wallet, and a malformed address", () => {
    expect(
      listLinkedSolanaWallets(
        [
          {
            type: "wallet",
            chainType: "solana",
            address: IMPORTED,
            imported: true,
          },
          { type: "wallet", walletClientType: "metamask", address: META },
          { type: "wallet", chainType: "solana", address: "0xnot-base58" },
        ],
        [{ address: IMPORTED }],
      ),
    ).toEqual([]);
  });
});
