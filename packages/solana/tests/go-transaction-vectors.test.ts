import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { address, createNoopSigner } from "@solana/kit";
import {
  AddressLookupTableAccount,
  Ed25519Program,
  Keypair,
  PublicKey,
  type TransactionInstruction,
  TransactionMessage,
  VersionedTransaction,
} from "@solana/web3.js";
import { getTransferCheckedInstruction } from "@solana-program/token";
import { expect, test } from "vitest";
import {
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
  toWeb3Instruction,
} from "../lib/token-client.ts";

// The Go transaction builder in apps/api/pkg/solanatx reads this file as its
// golden vectors. LF_UPDATE_GO_VECTORS=1 rewrites it from @solana/web3.js;
// otherwise the test fails when web3.js and the checked-in vectors disagree.
const VECTORS = resolve(
  "../../apps/api/pkg/solanatx/testdata/web3js-vectors.json",
);
const PROGRAM = new PublicKey("3WTypo2uYrwMHJ5yFFwUPX6T25n39PwNwke7pz22P4Ut");

const keypair = (fill: number) =>
  Keypair.fromSeed(new Uint8Array(32).fill(fill));
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");
const digest = (label: string) => createHash("sha256").update(label).digest();

function u64le(value: bigint): Buffer {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(value);
  return bytes;
}

function buildVectors() {
  const base58 = [
    new Uint8Array(32),
    new Uint8Array([0, 0, 1, 2, 3]),
    digest("base58-a"),
    new Uint8Array(64).fill(255),
  ].map((bytes) => ({ hex: hex(bytes), text: encode58(bytes) }));

  const onCurve = Array.from({ length: 48 }, (_, i) => {
    const bytes = digest(`curve-${i}`);
    return { hex: hex(bytes), onCurve: PublicKey.isOnCurve(bytes) };
  });
  for (const fill of [1, 2, 3]) {
    const key = keypair(fill).publicKey.toBytes();
    onCurve.push({ hex: hex(key), onCurve: PublicKey.isOnCurve(key) });
  }

  const config = keypair(10).publicKey;
  const league = keypair(11).publicKey;
  const pdaSeeds: Buffer[][] = [
    [Buffer.from("league"), config.toBuffer(), Buffer.alloc(16, 7)],
    [Buffer.from("snapshot"), league.toBuffer()],
    [Buffer.from("candidate"), league.toBuffer(), u64le(3n)],
    [
      Buffer.from("ledger_frontier"),
      league.toBuffer(),
      Buffer.from([2]),
      Buffer.from([1]),
    ],
    [
      Buffer.from("authorization"),
      config.toBuffer(),
      keypair(12).publicKey.toBuffer(),
    ],
    ...Array.from({ length: 24 }, (_, i) => [Buffer.from(`seed-${i}`)]),
  ];
  const pda = pdaSeeds.map((seeds) => {
    const [address, bump] = PublicKey.findProgramAddressSync(seeds, PROGRAM);
    return {
      program: PROGRAM.toBase58(),
      seedsHex: seeds.map(hex),
      address: address.toBase58(),
      bump,
    };
  });

  const mint = keypair(20).publicKey;
  const ata = [keypair(21).publicKey, league].map((wallet) => ({
    wallet: wallet.toBase58(),
    mint: mint.toBase58(),
    tokenProgram: TOKEN_PROGRAM_ID.toBase58(),
    address: getAssociatedTokenAddressSync(mint, wallet, true).toBase58(),
  }));

  const transferChecked = [
    { amount: 1n, decimals: 6 },
    { amount: 18_446_744_073_709_551_615n, decimals: 9 },
  ].map(({ amount, decimals }, i) => {
    const source = keypair(22 + i).publicKey;
    const destination = keypair(24 + i).publicKey;
    const owner = keypair(26 + i).publicKey;
    const instruction = toWeb3Instruction(
      getTransferCheckedInstruction({
        source: address(source.toBase58()),
        mint: address(mint.toBase58()),
        destination: address(destination.toBase58()),
        authority: createNoopSigner(address(owner.toBase58())),
        amount,
        decimals,
      }),
    );
    return {
      source: source.toBase58(),
      mint: mint.toBase58(),
      destination: destination.toBase58(),
      owner: owner.toBase58(),
      amount: amount.toString(),
      decimals,
      program: instruction.programId.toBase58(),
      accounts: instruction.keys.map((key) => ({
        key: key.pubkey.toBase58(),
        signer: key.isSigner,
        writable: key.isWritable,
      })),
      dataHex: hex(instruction.data),
    };
  });

  const ed25519 = [
    Buffer.from("league.fun voucher"),
    digest("voucher-message"),
  ].map((message, i) => {
    const signer = keypair(30 + i);
    const instruction = Ed25519Program.createInstructionWithPrivateKey({
      privateKey: signer.secretKey,
      message,
    });
    return {
      seedHex: hex(new Uint8Array(32).fill(30 + i)),
      messageHex: hex(message),
      dataHex: hex(instruction.data),
    };
  });

  const payer = keypair(40);
  const user = keypair(41);
  const readonlySigner = keypair(42);
  const table = keypair(43).publicKey;
  const tableAddresses = [
    keypair(44).publicKey,
    keypair(45).publicKey,
    PROGRAM,
    keypair(46).publicKey,
    config,
  ];
  const instructions: TransactionInstruction[] = [
    {
      programId: Ed25519Program.programId,
      keys: [],
      data: Buffer.from([1, 2, 3]),
    },
    {
      programId: PROGRAM,
      keys: [
        { pubkey: config, isSigner: false, isWritable: false },
        { pubkey: tableAddresses[0], isSigner: false, isWritable: true },
        { pubkey: user.publicKey, isSigner: true, isWritable: true },
        { pubkey: tableAddresses[1], isSigner: false, isWritable: false },
        { pubkey: readonlySigner.publicKey, isSigner: true, isWritable: false },
        { pubkey: keypair(47).publicKey, isSigner: false, isWritable: true },
      ],
      data: Buffer.from("instruction-data"),
    },
    {
      programId: tableAddresses[3],
      keys: [
        { pubkey: config, isSigner: false, isWritable: true },
        { pubkey: payer.publicKey, isSigner: true, isWritable: true },
      ],
      data: Buffer.alloc(0),
    },
  ];
  const blockhash = new PublicKey(digest("blockhash")).toBase58();
  const lookup = new AddressLookupTableAccount({
    key: table,
    state: {
      deactivationSlot: BigInt("18446744073709551615"),
      lastExtendedSlot: 1,
      lastExtendedSlotStartIndex: 0,
      authority: undefined,
      addresses: tableAddresses,
    },
  });
  const messages = (["legacy", "v0"] as const).map((version) => {
    const compiler = new TransactionMessage({
      payerKey: payer.publicKey,
      recentBlockhash: blockhash,
      instructions,
    });
    const message =
      version === "legacy"
        ? compiler.compileToLegacyMessage()
        : compiler.compileToV0Message([lookup]);
    const transaction = new VersionedTransaction(message);
    transaction.sign([payer, user, readonlySigner]);
    return {
      version,
      payer: payer.publicKey.toBase58(),
      blockhash,
      instructions: instructions.map((instruction) => ({
        program: instruction.programId.toBase58(),
        accounts: instruction.keys.map((key) => ({
          key: key.pubkey.toBase58(),
          signer: key.isSigner,
          writable: key.isWritable,
        })),
        dataHex: hex(instruction.data),
      })),
      tables:
        version === "v0"
          ? [
              {
                address: table.toBase58(),
                addresses: tableAddresses.map((key) => key.toBase58()),
              },
            ]
          : [],
      messageHex: hex(message.serialize()),
      signerSeedsHex: [40, 41, 42].map((fill) =>
        hex(new Uint8Array(32).fill(fill)),
      ),
      transactionHex: hex(transaction.serialize()),
    };
  });
  return { base58, onCurve, pda, ata, transferChecked, ed25519, messages };
}

function encode58(bytes: Uint8Array): string {
  const alphabet = "123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz";
  let value = BigInt(`0x${hex(bytes) || "0"}`);
  let text = "";
  while (value > 0n) {
    text = alphabet[Number(value % 58n)] + text;
    value /= 58n;
  }
  for (const byte of bytes) {
    if (byte !== 0) break;
    text = `1${text}`;
  }
  return text;
}

test("the Go transaction vectors equal @solana/web3.js output", () => {
  const vectors = `${JSON.stringify(buildVectors(), null, 2)}\n`;
  if (process.env.LF_UPDATE_GO_VECTORS === "1") {
    writeFileSync(VECTORS, vectors);
  }
  expect(readFileSync(VECTORS, "utf8")).toBe(vectors);
  const addresses = buildVectors().base58.filter(
    (vector) => vector.hex.length === 64,
  );
  for (const vector of addresses) {
    expect(vector.text).toBe(
      new PublicKey(Buffer.from(vector.hex, "hex")).toBase58(),
    );
  }
});
