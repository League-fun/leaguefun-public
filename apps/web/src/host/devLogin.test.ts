// The dev-login parser's rules, which are the security-relevant half of local
// sign-in: which accounts are offered, and on what evidence.
//
// The glob read is deliberately not covered. It is three lines behind an
// `import.meta.env.DEV` gate, and `bundle.test.ts` proves the only thing that
// matters about it: that it leaves no trace in a production build.
import { isManagedEmbeddedSolanaWallet } from "@leaguefun/core";
import { getBase58Decoder } from "@solana/kit";
import { describe, expect, it } from "vitest";
import {
  type DevAccount,
  devSolanaAddress,
  parseDevLoginText,
} from "./devLogin";

// anvil's standard mnemonic, indices 0 and 1. Public constants.
const KEY_0 =
  "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
const ADDR_0 = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
const KEY_1 =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const ADDR_1 = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

const PEM = "-----BEGIN PRIVATE KEY-----\nMIG...\n-----END PRIVATE KEY-----";

function file(accounts: unknown[], overrides: Record<string, unknown> = {}) {
  return JSON.stringify({
    appId: "dev-placeholder",
    apiUrl: "http://127.0.0.1:8080",
    jwtPrivateKeyPkcs8: PEM,
    accounts,
    ...overrides,
  });
}

describe("parseDevLoginText", () => {
  it("returns null rather than throwing on anything unusable", () => {
    // Another workflow writes it, so absent, half-written and a different
    // shape are all states this can be handed, and none may break the app.
    expect(parseDevLoginText(undefined)).toBeNull();
    expect(parseDevLoginText("")).toBeNull();
    expect(parseDevLoginText("{oh no")).toBeNull();
    expect(parseDevLoginText("[]")).toBeNull();
    expect(parseDevLoginText("null")).toBeNull();
    expect(parseDevLoginText(file([], { appId: "" }))).toBeNull();
    expect(
      parseDevLoginText(file([], { jwtPrivateKeyPkcs8: "not a pem" })),
    ).toBeNull();
    expect(parseDevLoginText(JSON.stringify({ appId: "x" }))).toBeNull();
  });

  it("offers a well-formed account", () => {
    const parsed = parseDevLoginText(
      file([
        { index: 1, role: "anvil #1", address: ADDR_1, privateKey: KEY_1 },
      ]),
    );
    expect(parsed?.accounts).toHaveLength(1);
    expect(parsed?.accounts[0]).toMatchObject({ index: 1, address: ADDR_1 });
  });

  it("DROPS an account whose address does not match its key", () => {
    // A file whose two halves disagree signs as somebody else, and every
    // balance and league on screen belongs to an account the developer did not
    // choose, which reads as a bug in the app.
    const parsed = parseDevLoginText(
      file([
        { index: 1, role: "anvil #1", address: ADDR_0, privateKey: KEY_1 },
      ]),
    );
    expect(parsed?.accounts).toEqual([]);
  });

  it("WITHHOLDS account 0 even when the file offers it", () => {
    // dev/up.sh does not write index 0, but the exclusion is enforced here
    // too: it is the deployer, the voucher signer and the fee recipient, and
    // neither half of the system may widen that alone.
    const parsed = parseDevLoginText(
      file([
        { index: 0, role: "anvil #0", address: ADDR_0, privateKey: KEY_0 },
        { index: 1, role: "anvil #1", address: ADDR_1, privateKey: KEY_1 },
      ]),
    );
    expect(parsed?.accounts.map((a) => a.index)).toEqual([1]);
  });

  it("skips malformed entries without discarding the good ones", () => {
    const parsed = parseDevLoginText(
      file([
        null,
        "nope",
        { index: "1", address: ADDR_1, privateKey: KEY_1 },
        { index: 2, address: "0xnothex", privateKey: KEY_1 },
        { index: 3, address: ADDR_1, privateKey: "0x00" },
        { index: 1, role: "anvil #1", address: ADDR_1, privateKey: KEY_1 },
      ]),
    );
    expect(parsed?.accounts.map((a) => a.index)).toEqual([1]);
  });

  it("sorts by index and defaults a missing role", () => {
    const parsed = parseDevLoginText(
      file([
        { index: 2, address: ADDR_0, privateKey: KEY_0 },
        { index: 1, address: ADDR_1, privateKey: KEY_1 },
      ]),
    );
    // index 2 carries account 0's key/address pair, which is consistent, so it
    // is offered — the withheld rule is about the INDEX, which is what dev/up.sh
    // controls.
    expect(parsed?.accounts.map((a) => a.index)).toEqual([1, 2]);
    expect(parsed?.accounts[0]?.role).toBe("anvil #1");
  });

  it("rejects a file with no accounts array", () => {
    expect(
      parseDevLoginText(file([] as unknown[], { accounts: "no" })),
    ).toBeNull();
  });
});

describe("parseDevLoginText — the Solana half", () => {
  const publicKey = Uint8Array.from({ length: 32 }, (_, i) => i + 1);
  const secret = new Uint8Array([...new Uint8Array(32), ...publicKey]);
  const secretBase64 = btoa(String.fromCharCode(...secret));
  const address = getBase58Decoder().decode(publicKey);

  it("carries a Solana keypair whose address is its public half", () => {
    const parsed = parseDevLoginText(
      file([
        {
          index: 1,
          address: ADDR_1,
          privateKey: KEY_1,
          solana: { address, secretKey: secretBase64 },
        },
      ]),
    );
    expect(parsed?.accounts[0]?.solana?.address).toBe(address);
    expect(parsed?.accounts[0]?.solana?.secretKey).toEqual(secret);
  });

  it("keeps the account but drops a Solana half that disagrees or is malformed", () => {
    const parsed = parseDevLoginText(
      file([
        {
          index: 1,
          address: ADDR_1,
          privateKey: KEY_1,
          solana: {
            address: "Wrong1111111111111111111111111111",
            secretKey: secretBase64,
          },
        },
        {
          index: 2,
          address: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
          privateKey:
            "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a",
          solana: { address, secretKey: "AAAA" },
        },
        {
          index: 3,
          address: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
          privateKey:
            "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6",
          solana: { address, secretKey: "%%%" },
        },
      ]),
    );
    expect(parsed?.accounts).toHaveLength(3);
    expect(parsed?.accounts.every((account) => !account.solana)).toBe(true);
  });
});

describe("devSolanaAddress", () => {
  const account = (address: string) =>
    ({ index: 0, address }) as unknown as DevAccount;

  it("is a stable address the Solana wallet rule accepts", () => {
    const sol = devSolanaAddress(account(ADDR_0), 31337) ?? "";
    expect(devSolanaAddress(account(ADDR_0), 31337)).toBe(sol);
    expect(devSolanaAddress(account(ADDR_1), 31337)).not.toBe(sol);
    expect(
      isManagedEmbeddedSolanaWallet({
        address: sol,
        chainType: "solana",
        walletClientType: "privy",
      }),
    ).toBe(true);
  });

  it("gives no address off the local chain", () => {
    for (const chainId of [84532, 8453]) {
      expect(devSolanaAddress(account(ADDR_0), chainId)).toBeNull();
    }
  });

  it("keeps a leading zero byte as a leading 1", () => {
    expect(
      devSolanaAddress(
        account("0x00f9Fd6e51aad88F6F4ce6aB8827279cffFb9226"),
        31337,
      ),
    ).toMatch(/^1[^1]/);
  });
});
