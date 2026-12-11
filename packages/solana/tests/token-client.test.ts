import { AccountRole, address, type Instruction } from "@solana/kit";
import {
  type AccountInfo,
  type Connection,
  Keypair,
  PublicKey,
} from "@solana/web3.js";
import {
  AccountState,
  getMintEncoder,
  getTokenEncoder,
} from "@solana-program/token";
import { describe, expect, it, vi } from "vitest";

import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createFreezeAccountInstruction,
  createMintToInstruction,
  createThawAccountInstruction,
  getAccount,
  getAssociatedTokenAddressSync,
  getMint,
  TOKEN_PROGRAM_ID,
  toWeb3Instruction,
} from "../lib/token-client.ts";

const MINT = new PublicKey(Uint8Array.from({ length: 32 }, (_, i) => i + 1));
const TOKEN_ACCOUNT = new PublicKey(
  Uint8Array.from({ length: 32 }, (_, i) => i + 33),
);
const AUTHORITY = new PublicKey(
  Uint8Array.from({ length: 32 }, (_, i) => i + 65),
);
const SYSTEM_OWNER = new PublicKey("11111111111111111111111111111111");

function mockConnection(
  data: ArrayLike<number> | null,
  owner = TOKEN_PROGRAM_ID,
  executable = false,
): Connection {
  const info: AccountInfo<Buffer> | null =
    data === null
      ? null
      : {
          data: Buffer.from(Array.from(data)),
          executable,
          lamports: 2_039_280,
          owner,
          rentEpoch: 0,
        };
  return {
    getAccountInfo: vi.fn().mockResolvedValue(info),
  } as unknown as Connection;
}

describe("modern SPL Token instruction adapter", () => {
  it("maps all four direct account roles and rejects unknown roles", () => {
    const roles = [
      AccountRole.READONLY,
      AccountRole.WRITABLE,
      AccountRole.READONLY_SIGNER,
      AccountRole.WRITABLE_SIGNER,
    ];
    const instruction = toWeb3Instruction({
      programAddress: address(TOKEN_PROGRAM_ID.toBase58()),
      accounts: roles.map((role, index) => ({
        address: address(
          new PublicKey(
            Uint8Array.from({ length: 32 }, () => index + 1),
          ).toBase58(),
        ),
        role,
      })),
    });
    expect(
      instruction.keys.map(({ isSigner, isWritable }) => ({
        isSigner,
        isWritable,
      })),
    ).toEqual([
      { isSigner: false, isWritable: false },
      { isSigner: false, isWritable: true },
      { isSigner: true, isWritable: false },
      { isSigner: true, isWritable: true },
    ]);

    expect(() =>
      toWeb3Instruction({
        programAddress: address(TOKEN_PROGRAM_ID.toBase58()),
        accounts: [
          {
            address: address(MINT.toBase58()),
            role: 99,
          },
        ],
      } as unknown as Instruction),
    ).toThrow(/unsupported account role/i);

    expect(() =>
      toWeb3Instruction({
        programAddress: address(TOKEN_PROGRAM_ID.toBase58()),
        accounts: [
          {
            address: address(MINT.toBase58()),
            addressIndex: 0,
            lookupTableAddress: address(TOKEN_ACCOUNT.toBase58()),
            role: AccountRole.READONLY,
          },
        ],
      }),
    ).toThrow(/lookup-table account metas/i);
  });

  it("emits the exact classic MintTo bytes and web3 account metas", () => {
    const instruction = createMintToInstruction(
      MINT,
      TOKEN_ACCOUNT,
      AUTHORITY,
      0x0102_0304_0506_0708n,
    );

    expect(instruction.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
    expect(instruction.data.toString("hex")).toBe("070807060504030201");
    expect(
      instruction.keys.map(({ pubkey, isSigner, isWritable }) => ({
        pubkey: pubkey.toBase58(),
        isSigner,
        isWritable,
      })),
    ).toEqual([
      { pubkey: MINT.toBase58(), isSigner: false, isWritable: true },
      {
        pubkey: TOKEN_ACCOUNT.toBase58(),
        isSigner: false,
        isWritable: true,
      },
      {
        pubkey: AUTHORITY.toBase58(),
        isSigner: true,
        isWritable: false,
      },
    ]);
  });

  it("rejects imprecise numbers and amounts outside classic u64", () => {
    expect(() =>
      createMintToInstruction(
        MINT,
        TOKEN_ACCOUNT,
        AUTHORITY,
        Number.MAX_SAFE_INTEGER + 1,
      ),
    ).toThrow(/safe integer/i);
    expect(() =>
      createMintToInstruction(
        MINT,
        TOKEN_ACCOUNT,
        AUTHORITY,
        0x1_0000_0000_0000_0000n,
      ),
    ).toThrow();
    expect(() =>
      createMintToInstruction(MINT, TOKEN_ACCOUNT, AUTHORITY, -1n),
    ).toThrow();
  });

  it("rejects unsupported multisig authorities before building", () => {
    expect(() =>
      createMintToInstruction(MINT, TOKEN_ACCOUNT, AUTHORITY, 1n, [
        Keypair.generate(),
      ]),
    ).toThrow(/multisig.*unsupported/i);
    expect(() =>
      createFreezeAccountInstruction(TOKEN_ACCOUNT, MINT, AUTHORITY, [
        Keypair.generate(),
      ]),
    ).toThrow(/multisig.*unsupported/i);
  });

  it("emits exact freeze and thaw discriminators with classic account order", () => {
    const freeze = createFreezeAccountInstruction(
      TOKEN_ACCOUNT,
      MINT,
      AUTHORITY,
    );
    const thaw = createThawAccountInstruction(TOKEN_ACCOUNT, MINT, AUTHORITY);

    expect([...freeze.data]).toEqual([10]);
    expect([...thaw.data]).toEqual([11]);
    for (const instruction of [freeze, thaw]) {
      expect(instruction.programId.equals(TOKEN_PROGRAM_ID)).toBe(true);
      expect(instruction.keys.map((key) => key.pubkey.toBase58())).toEqual([
        TOKEN_ACCOUNT.toBase58(),
        MINT.toBase58(),
        AUTHORITY.toBase58(),
      ]);
      expect(instruction.keys.map((key) => key.isSigner)).toEqual([
        false,
        false,
        true,
      ]);
      expect(instruction.keys.map((key) => key.isWritable)).toEqual([
        true,
        false,
        false,
      ]);
    }
  });

  it("derives a canonical ATA from the fixed seed order", () => {
    const owner = Keypair.fromSeed(
      Uint8Array.from({ length: 32 }, (_, i) => i),
    ).publicKey;
    const derived = getAssociatedTokenAddressSync(MINT, owner);

    // Literal generated independently from the canonical
    // [owner, token program, mint] PDA seeds.
    expect(derived.toBase58()).toBe(
      "3N7WdEgkT5PxaPYbZL5mVU8yG489f9jSquSy8VfJqDxJ",
    );
    expect(ASSOCIATED_TOKEN_PROGRAM_ID.toBase58()).toBe(
      "ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL",
    );
  });

  it("rejects off-curve ATA owners unless explicitly allowed", () => {
    const [owner] = PublicKey.findProgramAddressSync(
      [Buffer.from("owner")],
      AUTHORITY,
    );
    expect(() => getAssociatedTokenAddressSync(MINT, owner)).toThrow(
      /off curve/i,
    );
    expect(() =>
      getAssociatedTokenAddressSync(MINT, owner, true),
    ).not.toThrow();
  });
});

describe("strict classic SPL Token account decoding", () => {
  const mintData = getMintEncoder().encode({
    mintAuthority: address(AUTHORITY.toBase58()),
    supply: 123n,
    decimals: 6,
    isInitialized: true,
    freezeAuthority: null,
  });

  const tokenData = getTokenEncoder().encode({
    mint: address(MINT.toBase58()),
    owner: address(AUTHORITY.toBase58()),
    amount: 456n,
    delegate: null,
    state: AccountState.Frozen,
    isNative: null,
    delegatedAmount: 0n,
    closeAuthority: null,
  });

  it("decodes initialized mints and initialized-or-frozen token accounts", async () => {
    await expect(
      getMint(mockConnection(mintData), MINT),
    ).resolves.toMatchObject({
      address: MINT,
      mintAuthority: AUTHORITY,
      supply: 123n,
      decimals: 6,
      isInitialized: true,
      freezeAuthority: null,
    });
    await expect(
      getAccount(mockConnection(tokenData), TOKEN_ACCOUNT),
    ).resolves.toMatchObject({
      address: TOKEN_ACCOUNT,
      mint: MINT,
      owner: AUTHORITY,
      amount: 456n,
      isInitialized: true,
      isFrozen: true,
    });
  });

  it("rejects missing, foreign-owned, and malformed accounts", async () => {
    await expect(
      getAccount(mockConnection(null), TOKEN_ACCOUNT),
    ).rejects.toThrow(/does not exist/i);
    await expect(
      getAccount(mockConnection(tokenData, SYSTEM_OWNER), TOKEN_ACCOUNT),
    ).rejects.toThrow(/not owned by SPL Token/i);
    await expect(
      getAccount(mockConnection(tokenData.slice(0, -1)), TOKEN_ACCOUNT),
    ).rejects.toThrow(/account size/i);
    await expect(
      getMint(mockConnection(mintData.slice(0, -1)), MINT),
    ).rejects.toThrow(/mint account size/i);
    await expect(
      getAccount(
        mockConnection(tokenData, TOKEN_PROGRAM_ID, true),
        TOKEN_ACCOUNT,
      ),
    ).rejects.toThrow(/executable/i);
    await expect(
      getMint(mockConnection(mintData, TOKEN_PROGRAM_ID, true), MINT),
    ).rejects.toThrow(/executable/i);
  });

  it("rejects structurally valid but uninitialized token state", async () => {
    const uninitialized = getTokenEncoder().encode({
      mint: address(MINT.toBase58()),
      owner: address(AUTHORITY.toBase58()),
      amount: 0n,
      delegate: null,
      state: AccountState.Uninitialized,
      isNative: null,
      delegatedAmount: 0n,
      closeAuthority: null,
    });
    const uninitializedMint = getMintEncoder().encode({
      mintAuthority: null,
      supply: 0n,
      decimals: 0,
      isInitialized: false,
      freezeAuthority: null,
    });

    await expect(
      getAccount(mockConnection(uninitialized), TOKEN_ACCOUNT),
    ).rejects.toThrow(/uninitialized/i);
    await expect(
      getMint(mockConnection(uninitializedMint), MINT),
    ).rejects.toThrow(/uninitialized/i);
  });

  it("rejects token account states outside the classic enum", async () => {
    const invalidState = Uint8Array.from(tokenData);
    // Corrupt the one-byte state field in an otherwise officially encoded
    // classic token account. The official decoder must reject the variant.
    invalidState[108] = 3;

    await expect(
      getAccount(mockConnection(invalidState), TOKEN_ACCOUNT),
    ).rejects.toThrow(/failed to decode|invalid/i);
  });
});
