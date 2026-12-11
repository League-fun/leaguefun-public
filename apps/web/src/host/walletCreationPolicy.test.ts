import { describe, expect, it } from "vitest";
import {
  shouldCreateEmbeddedWallet,
  shouldCreateSolanaWallet,
} from "./walletCreationPolicy";

const email = { type: "email" };
const x = { type: "twitter_oauth" };
const external = {
  type: "wallet",
  address: "0x1111111111111111111111111111111111111111",
  chainType: "ethereum",
  walletClientType: "metamask",
};
const managed = {
  type: "wallet",
  address: "0x2222222222222222222222222222222222222222",
  chainType: "ethereum",
  walletClientType: "privy",
  walletIndex: 0,
};
const farcaster = { type: "farcaster" };
const solana = {
  type: "wallet",
  address: "9xQeWvG816bUx9EPjHmaT23yvVM2ZWbrrpZb9PusVFin",
  chainType: "solana",
  walletClientType: "privy",
  walletIndex: 0,
};

const phantom = {
  type: "wallet",
  address: "DRpbCBMxVnDK7maPM5tGv6MvB3v1sRMC86PZ8okm21hy",
  chainType: "solana",
  walletClientType: "phantom",
};

const create = (...linkedAccounts: object[]) =>
  shouldCreateEmbeddedWallet({ linkedAccounts });

describe("login-time embedded wallet policy", () => {
  it("creates both managed wallets for a Phantom login", () => {
    expect(create(phantom)).toBe(true);
    expect(
      shouldCreateSolanaWallet({ linkedAccounts: [phantom, managed] }),
    ).toBe(true);
  });

  it("creates one for email, X, and external-wallet accounts", () => {
    expect(create(email)).toBe(true);
    expect(create(x)).toBe(true);
    expect(create(external)).toBe(true);
    expect(create(external, x)).toBe(true);
  });

  it("does not create a second managed wallet, whatever its client type or index", () => {
    expect(create(external, managed)).toBe(false);
    expect(create(email, { ...managed, walletClientType: "privy-v2" })).toBe(
      false,
    );
    expect(create(email, { ...managed, walletIndex: null })).toBe(false);
    expect(create(email, { ...managed, walletIndex: 1 })).toBe(false);
  });

  it("creates one for an account with Farcaster linked", () => {
    expect(create(farcaster)).toBe(true);
    // Farcaster verified addresses arrive as linked external wallets.
    expect(create(farcaster, external)).toBe(true);
    expect(create(email, farcaster)).toBe(true);
  });

  it("keeps the veto for a Farcaster account that already has a managed wallet", () => {
    expect(create(farcaster, managed)).toBe(false);
    expect(create(farcaster, external, managed)).toBe(false);
  });

  it("does not treat smart wallets or imported wallets as managed", () => {
    expect(create(external, { type: "smart_wallet" })).toBe(true);
    expect(create(external, { ...managed, imported: true })).toBe(true);
  });
});

const createSolana = (...linkedAccounts: object[]) =>
  shouldCreateSolanaWallet({ linkedAccounts });

describe("the Solana wallet after login", () => {
  it("creates one once the managed EVM wallet exists", () => {
    expect(createSolana(email, managed)).toBe(true);
    expect(createSolana(external, managed)).toBe(true);
    expect(createSolana(farcaster, external, managed)).toBe(true);
  });

  it("waits for the EVM wallet", () => {
    expect(createSolana(email)).toBe(false);
    expect(createSolana(farcaster, external)).toBe(false);
  });

  it("does not create a second Solana wallet, whatever its client type or index", () => {
    expect(createSolana(email, managed, solana)).toBe(false);
    expect(createSolana(email, managed, { ...solana, walletIndex: 1 })).toBe(
      false,
    );
    expect(
      createSolana(managed, {
        ...solana,
        walletClientType: "privy-v2",
        walletIndex: 4,
      }),
    ).toBe(false);
    expect(createSolana(managed, { ...solana, walletIndex: null })).toBe(false);
    expect(createSolana(managed, { ...solana, walletIndex: undefined })).toBe(
      false,
    );
  });

  it("does not count an imported or external Solana wallet", () => {
    expect(createSolana(managed, { ...solana, imported: true })).toBe(true);
    expect(
      createSolana(managed, { ...solana, walletClientType: "phantom" }),
    ).toBe(true);
  });
});
