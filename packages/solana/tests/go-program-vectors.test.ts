import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { AnchorProvider, BN, Program, Wallet } from "@anchor-lang/core";
import {
  Connection,
  Keypair,
  PublicKey,
  SYSVAR_INSTRUCTIONS_PUBKEY,
  SystemProgram,
  type TransactionInstruction,
} from "@solana/web3.js";
import { expect, test } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";

// apps/api/pkg/solanaprogram reads this file as its golden vectors: each
// instruction and event built by Anchor from the program's own IDL. The Go
// builders must produce the same accounts, in the same order, and the same
// bytes. LF_UPDATE_GO_VECTORS=1 rewrites it; otherwise the test fails when the
// IDL and the checked-in vectors disagree.
const VECTORS = resolve(
  "../../apps/api/pkg/solanaprogram/testdata/program-vectors.json",
);
const EVENT_IX_TAG = Buffer.from([
  0xe4, 0x45, 0xa5, 0x2e, 0x51, 0xcb, 0x9a, 0x1d,
]);

const key = (fill: number) =>
  Keypair.fromSeed(new Uint8Array(32).fill(fill)).publicKey;
const hex = (value: Uint8Array) => Buffer.from(value).toString("hex");

// biome-ignore lint/suspicious/noExplicitAny: Anchor's dynamic method builders are untyped here.
type AnyProgram = any;

async function buildVectors() {
  const idl = JSON.parse(
    readFileSync(resolve("target/idl/leaguefun_solana.json"), "utf8"),
  );
  const provider = new AnchorProvider(
    new Connection("http://127.0.0.1:1"),
    new Wallet(Keypair.generate()),
    {},
  );
  const program: AnyProgram = new Program(idl, provider);
  const programId = program.programId as PublicKey;
  const pda = (...seeds: Buffer[]) =>
    PublicKey.findProgramAddressSync(seeds, programId)[0];
  const config = key(50);
  const paymentMint = key(51);
  const ata = (owner: PublicKey) =>
    getAssociatedTokenAddressSync(paymentMint, owner, true);
  const deployment = {
    program: programId,
    config,
    paymentMint,
    tokenProgram: TOKEN_PROGRAM_ID,
    treasuryVault: ata(config),
    feeDestination: ata(key(52)),
  };
  const uuid = Buffer.alloc(16, 7);
  const league = pda(Buffer.from("league"), config.toBuffer(), uuid);
  const wallet = key(53);
  const referrer = key(54);
  const authority = key(55);
  const common = {
    config,
    paymentMint,
    tokenProgram: TOKEN_PROGRAM_ID,
    eventAuthority: pda(Buffer.from("__event_authority")),
    program: programId,
  };
  const rentVault = pda(Buffer.from("rent_vault"), config.toBuffer());
  const referralVault = pda(Buffer.from("referral_vault"), config.toBuffer());
  const referralBalance = pda(
    Buffer.from("referral"),
    config.toBuffer(),
    referrer.toBuffer(),
  );
  const index = new BN(8195);
  const claimPage = pda(
    Buffer.from("claims"),
    league.toBuffer(),
    new BN(1).toArrayLike(Buffer, "le", 8),
  );
  const root = [...Buffer.alloc(32, 9)];
  const listHash = [...Buffer.alloc(32, 10)];
  const proof = [[...Buffer.alloc(32, 11)], [...Buffer.alloc(32, 12)]];

  const built: Record<string, TransactionInstruction> = {
    createLeague: await program.methods
      .createLeague({
        uuid: [...uuid],
        entryFee: new BN(10_000_000),
        treasurySeed: new BN(250_000_000),
        settlementEligibleAt: new BN(2_000_001_000),
        referrer: PublicKey.default,
        referralBps: 0,
        expiresAt: new BN(2_000_000_000),
      })
      .accountsStrict({
        ...common,
        league,
        treasuryVault: deployment.treasuryVault,
        leagueVault: ata(league),
        creator: wallet,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
        systemProgram: SystemProgram.programId,
        rentVault,
      })
      .instruction(),
    joinLeague: await program.methods
      .joinLeague({
        amount: new BN(10_000_000),
        referrer,
        referralBps: 1000,
        expiresAt: new BN(2_000_000_000),
      })
      .accountsStrict({
        ...common,
        league,
        leagueVault: ata(league),
        source: ata(wallet),
        feeDestination: deployment.feeDestination,
        wallet,
        instructions: SYSVAR_INSTRUCTIONS_PUBKEY,
        referralVault,
        rentVault,
        systemProgram: SystemProgram.programId,
        referralBalance,
      })
      .instruction(),
    sponsorLeague: await program.methods
      .sponsorLeague(new BN(25_000_000))
      .accountsStrict({
        ...common,
        league,
        leagueVault: ata(league),
        source: ata(wallet),
        sponsor: wallet,
      })
      .instruction(),
    cancelLeague: await program.methods
      .cancelLeague()
      .accountsStrict({
        config,
        league,
        authority,
        eventAuthority: common.eventAuthority,
        program: programId,
      })
      .instruction(),
    publishSettlement: await program.methods
      .publishSettlement({
        refund: true,
        root,
        total: new BN(90_000_000),
        listHash,
      })
      .accountsStrict({
        ...common,
        league,
        leagueVault: ata(league),
        treasuryVault: deployment.treasuryVault,
        authority,
      })
      .instruction(),
    claimSettlement: await program.methods
      .claimSettlement({ index, amount: new BN(4_000_000), proof })
      .accountsStrict({
        ...common,
        league,
        leagueVault: ata(league),
        claimPage,
        account: wallet,
        destination: ata(wallet),
        systemProgram: SystemProgram.programId,
        rentVault,
      })
      .instruction(),
    buyPro: await program.methods
      .buyPro(new BN(9_990_000))
      .accountsStrict({
        ...common,
        source: ata(wallet),
        feeDestination: deployment.feeDestination,
        buyer: wallet,
      })
      .instruction(),
    claimReferral: await program.methods
      .claimReferral()
      .accountsStrict({
        ...common,
        referralBalance,
        referralVault,
        destination: ata(referrer),
        referrer,
      })
      .instruction(),
  };

  // Each event is laid out by hand, then decoded with the IDL's own event
  // coder, so the bytes the Go decoder reads are the ones the program emits.
  const u64 = (value: number) => new BN(value).toArrayLike(Buffer, "le", 8);
  const event = (name: string, fields: Buffer[], expected: object) => {
    const definition = idl.events.find(
      (candidate: { name: string }) => candidate.name === name,
    );
    const payload = Buffer.concat([
      Buffer.from(definition.discriminator),
      ...fields,
    ]);
    const decoded = program.coder.events.decode(payload.toString("base64"));
    expect(decoded?.name.toLowerCase()).toBe(name.toLowerCase());
    expect(JSON.parse(JSON.stringify(decoded?.data))).toEqual(
      JSON.parse(JSON.stringify(expected)),
    );
    return hex(Buffer.concat([EVENT_IX_TAG, payload]));
  };
  const events = {
    leagueCreated: event(
      "LeagueCreated",
      [
        config.toBuffer(),
        league.toBuffer(),
        uuid,
        wallet.toBuffer(),
        u64(10_000_000),
        u64(250_000_000),
        u64(2_000_001_000),
      ],
      {
        config,
        league,
        uuid: [...uuid],
        creator: wallet,
        entryFee: new BN(10_000_000),
        treasurySeed: new BN(250_000_000),
        settlementEligibleAt: new BN(2_000_001_000),
      },
    ),
    leagueJoined: event(
      "LeagueJoined",
      [
        config.toBuffer(),
        league.toBuffer(),
        wallet.toBuffer(),
        u64(10_000_000),
        u64(9_500_000),
        u64(500_000),
        referrer.toBuffer(),
        u64(50_000),
      ],
      {
        config,
        league,
        wallet,
        amount: new BN(10_000_000),
        refundable: new BN(9_500_000),
        protocolFee: new BN(500_000),
        referrer,
        referralAmount: new BN(50_000),
      },
    ),
    settlementPublished: event(
      "SettlementPublished",
      [
        league.toBuffer(),
        Buffer.from([1]),
        Buffer.from(root),
        u64(90_000_000),
        u64(3),
        Buffer.from(listHash),
      ],
      {
        league,
        refund: true,
        root,
        total: new BN(90_000_000),
        remainder: new BN(3),
        listHash,
      },
    ),
    settlementClaimed: event(
      "SettlementClaimed",
      [league.toBuffer(), u64(8195), wallet.toBuffer(), u64(4_000_000)],
      { league, index, account: wallet, amount: new BN(4_000_000) },
    ),
  };

  return {
    deployment: Object.fromEntries(
      Object.entries(deployment).map(([name, value]) => [
        name,
        value.toBase58(),
      ]),
    ),
    keys: {
      league: league.toBase58(),
      wallet: wallet.toBase58(),
      referrer: referrer.toBase58(),
      authority: authority.toBase58(),
    },
    instructions: Object.fromEntries(
      Object.entries(built).map(([name, instruction]) => [
        name,
        {
          program: instruction.programId.toBase58(),
          accounts: instruction.keys.map((account) => ({
            key: account.pubkey.toBase58(),
            signer: account.isSigner,
            writable: account.isWritable,
          })),
          dataHex: hex(instruction.data),
        },
      ]),
    ),
    events,
  };
}

test("the Go program builders match the IDL's instructions and events", async () => {
  const vectors = `${JSON.stringify(await buildVectors(), null, 2)}\n`;
  if (process.env.LF_UPDATE_GO_VECTORS === "1") {
    writeFileSync(VECTORS, vectors);
  }
  expect(readFileSync(VECTORS, "utf8")).toBe(vectors);
});
