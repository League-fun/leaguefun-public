import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { AnchorProvider, Program } from "@anchor-lang/core";
import { Keypair, PublicKey, SystemProgram } from "@solana/web3.js";
import { beforeAll, describe, expect, test } from "vitest";
import {
  ASSOCIATED_TOKEN_PROGRAM_ID,
  createMint,
  getAssociatedTokenAddressSync,
  TOKEN_PROGRAM_ID,
} from "../lib/token-client.ts";
import {
  CONFIRMED,
  cancelLeague,
  claimPageAddress,
  claimSettlement,
  createLeague,
  createLeagueInstructions,
  type Deployment,
  deploy,
  EMPTY_LIST,
  ENTRY_FEE,
  type Entry,
  expectProgramError,
  fetchLeague,
  joinLeague,
  joinLeagueInstructions,
  merkleTree,
  PROGRAM_ID,
  publishSettlement,
  sleep,
  sponsorLeague,
  tokenBalance,
  type Wallet,
  waitForChainTime,
  wallet,
} from "./harness.ts";

// 5 percent protocol fee: each join adds 9.5 USDC to the pool.
const NET_ENTRY = 9_500_000n;

test("uses the web3 RPC path without loading stream-json filters", () => {
  const output = execFileSync(
    process.execPath,
    [resolve("tests/rpc-reachability.cjs")],
    { encoding: "utf8" },
  );
  expect(JSON.parse(output)).toEqual({
    rpcMethod: "getGenesisHash",
    jaysonBrowserLoaded: true,
    streamJsonLoaded: false,
  });
});

describe("leaguefun Solana program", { concurrent: false }, () => {
  let d: Deployment;
  let creator: Wallet;
  let players: Wallet[];
  let sponsor: Wallet;
  let outsider: Wallet;

  beforeAll(async () => {
    d = await deploy();
    creator = await wallet(d, 0n);
    players = [
      await wallet(d, 50_000_000n),
      await wallet(d, 50_000_000n),
      await wallet(d, 50_000_000n),
    ];
    sponsor = await wallet(d, 50_000_000n);
    outsider = await wallet(d, 0n);
  }, 180_000);

  const claimFor = (
    tree: ReturnType<typeof merkleTree>,
    entries: Entry[],
    index: number,
    destination: PublicKey,
  ) => ({
    index,
    account: entries[index].account,
    amount: entries[index].amount,
    proof: tree.proof(index),
    destination,
  });

  test("rejects unauthorized and invalid configuration", async () => {
    const initialize = async (
      signer: Keypair,
      paymentMint: PublicKey,
      networkGenesisHash: number[],
    ) => {
      const configId = [...Keypair.generate().publicKey.toBytes()];
      const [config] = PublicKey.findProgramAddressSync(
        [Buffer.from("config"), Buffer.from(configId)],
        PROGRAM_ID,
      );
      const [referralVault] = PublicKey.findProgramAddressSync(
        [Buffer.from("referral_vault"), config.toBuffer()],
        PROGRAM_ID,
      );
      return d.program.methods
        .initializeConfig({
          configId,
          networkGenesisHash,
          maintainer: d.authority.publicKey,
          settlementAuthority: d.authority.publicKey,
          voucherSigner: [...d.voucherSigner.publicKey.toBytes()],
          feeRecipient: d.authority.publicKey,
          protocolFeeBps: 500,
        })
        .accounts({
          config,
          treasuryVault: getAssociatedTokenAddressSync(
            paymentMint,
            config,
            true,
          ),
          referralVault,
          paymentMint,
          program: PROGRAM_ID,
          programData: d.programData,
          authority: signer.publicKey,
          associatedTokenProgram: ASSOCIATED_TOKEN_PROGRAM_ID,
          tokenProgram: TOKEN_PROGRAM_ID,
          systemProgram: SystemProgram.programId,
        })
        .signers([signer])
        .rpc(CONFIRMED);
    };
    const attacker = await wallet(d, 0n);
    await expectProgramError(
      () => initialize(attacker.keypair, d.mint, d.genesisHash),
      /caller is not authorized/i,
    );
    await expectProgramError(
      () => initialize(d.authority, d.mint, Array(32).fill(0)),
      /genesis hash/i,
    );
    const nineDecimals = await createMint(
      d.connection,
      d.authority,
      d.authority.publicKey,
      null,
      9,
    );
    while (
      (await d.connection.getAccountInfo(nineDecimals, "confirmed")) === null
    ) {
      await sleep(200);
    }
    await expectProgramError(
      () => initialize(d.authority, nineDecimals, d.genesisHash),
      /six decimals/i,
    );
    await expectProgramError(
      () =>
        d.program.methods
          .setPaused(true)
          .accounts({ config: d.config, authority: attacker.publicKey })
          .signers([attacker.keypair])
          .rpc(CONFIRMED),
      /caller is not authorized/i,
    );

    await d.program.methods
      .setPaused(true)
      .accounts({ config: d.config, authority: d.authority.publicKey })
      .signers([d.authority])
      .rpc(CONFIRMED);
    await expectProgramError(
      () => createLeague(d, creator.keypair),
      /program is paused/i,
    );
    await d.program.methods
      .setPaused(false)
      .accounts({ config: d.config, authority: d.authority.publicKey })
      .signers([d.authority])
      .rpc(CONFIRMED);
  }, 120_000);

  test("rejects bad vouchers and replayed creates", async () => {
    const attackerIdl = JSON.parse(
      readFileSync(resolve("target/idl/voucher_cpi_attacker.json"), "utf8"),
    );
    const attacker = new Program(attackerIdl, AnchorProvider.env());
    const forged = Keypair.generate();
    const now = BigInt(Math.floor(Date.now() / 1000));
    await expectProgramError(
      () => createLeague(d, creator.keypair, { expiresAt: now - 10n }),
      /voucher expired/i,
    );
    await expectProgramError(
      () => createLeague(d, creator.keypair, { voucherSigner: forged }),
      /voucher signer does not match/i,
    );
    await expectProgramError(
      () =>
        createLeague(d, creator.keypair, {
          referrer: outsider.publicKey,
          referralBps: 1,
        }),
      /referral/i,
    );
    const built = await createLeagueInstructions(d, creator.publicKey);
    const [verification, inner] = built.instructions;
    const forwarded = await attacker.methods
      .forward(Buffer.from(inner.data))
      .accounts({ targetProgram: PROGRAM_ID })
      .remainingAccounts(inner.keys)
      .instruction();
    await expectProgramError(
      () => d.send([verification, forwarded], [creator.keypair]),
      /top-level instruction/i,
    );
    const mutated = Buffer.from(verification.data);
    mutated.writeUInt16LE(0, 4);
    await expectProgramError(
      () =>
        d.send([{ ...verification, data: mutated }, inner], [creator.keypair]),
      /ed25519|signature|offset|invalid instruction data/i,
    );
    expect(await d.connection.getAccountInfo(built.league)).toBeNull();

    await d.send(built.instructions, [creator.keypair]);
    // The league address is the create's replay guard.
    await expectProgramError(
      () => d.send(built.instructions, [outsider.keypair, creator.keypair]),
      /account already exists|already in use/i,
    );

    await expectProgramError(
      () => joinLeague(d, built.league, players[0], { amount: ENTRY_FEE - 1n }),
      /entry fee/i,
    );
    const stolen = await joinLeagueInstructions(d, built.league, players[0]);
    stolen[1].keys = stolen[1].keys.map((key) =>
      key.pubkey.equals(players[0].publicKey)
        ? { ...key, pubkey: players[1].publicKey }
        : key.pubkey.equals(players[0].tokenAccount)
          ? { ...key, pubkey: players[1].tokenAccount }
          : key,
    );
    await expectProgramError(
      () => d.send(stolen, [players[1].keypair]),
      /voucher message/i,
    );
  }, 120_000);

  test("pays a prize list and sends the remainder to the treasury", async () => {
    const seed = 5_000_000n;
    const { league, leagueVault, eligibleAt } = await createLeague(
      d,
      creator.keypair,
      { treasurySeed: seed, eligibleIn: 12 },
    );
    await joinLeague(d, league, players[0]);
    await joinLeague(d, league, players[1]);
    await sponsorLeague(d, league, sponsor, 3_000_000n);
    const pool = seed + 2n * NET_ENTRY + 3_000_000n;
    expect(BigInt((await fetchLeague(d, league)).pool.toString())).toBe(pool);
    expect(await tokenBalance(d, leagueVault)).toBe(pool);

    const entries: Entry[] = [
      { account: players[0].publicKey, amount: 12_000_000n },
      { account: players[1].publicKey, amount: 8_000_000n },
    ];
    const tree = merkleTree(entries);
    await expectProgramError(
      () => publishSettlement(d, league, tree),
      /not reached its settlement eligibility/i,
    );
    await waitForChainTime(d, eligibleAt);
    await expectProgramError(
      () => sponsorLeague(d, league, sponsor, 1n),
      /sponsorship closes/i,
    );
    await expectProgramError(
      () => joinLeague(d, league, players[2]),
      /joins close/i,
    );
    await expectProgramError(
      () => publishSettlement(d, league, tree, players[0].keypair),
      /caller is not authorized/i,
    );
    await expectProgramError(
      () => publishSettlement(d, league, { ...tree, total: pool + 1n }),
      /exceeds the league pool/i,
    );
    await expectProgramError(
      () => publishSettlement(d, league, { ...tree, total: 0n }),
      /zero root with a zero total/i,
    );
    await expectProgramError(
      () => publishSettlement(d, league, tree, d.authority, true),
      /list kind does not match/i,
    );

    const treasuryBefore = await tokenBalance(d, d.treasuryVault);
    await publishSettlement(d, league, tree);
    expect((await tokenBalance(d, d.treasuryVault)) - treasuryBefore).toBe(
      pool - tree.total,
    );
    const settled = await fetchLeague(d, league);
    expect(settled.settled).toBe(true);
    expect(Object.keys(settled.state)).toEqual(["completed"]);
    await expectProgramError(
      () => publishSettlement(d, league, tree),
      /already settled/i,
    );

    await expectProgramError(
      () =>
        claimSettlement(d, league, {
          ...claimFor(tree, entries, 0, players[0].tokenAccount),
          amount: 12_000_001n,
        }),
      /proof does not match/i,
    );
    await expectProgramError(
      () =>
        claimSettlement(
          d,
          league,
          claimFor(tree, entries, 0, players[1].tokenAccount),
        ),
      /constraint|token owner|ConstraintTokenOwner/i,
    );
    const before = await tokenBalance(d, players[0].tokenAccount);
    // Anyone can submit a claim; the tokens still go to the leaf's account.
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 0, players[0].tokenAccount),
      outsider.keypair,
    );
    expect((await tokenBalance(d, players[0].tokenAccount)) - before).toBe(
      12_000_000n,
    );
    await expectProgramError(
      () =>
        claimSettlement(
          d,
          league,
          claimFor(tree, entries, 0, players[0].tokenAccount),
        ),
      /already claimed/i,
    );
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 1, players[1].tokenAccount),
    );
    expect(BigInt((await fetchLeague(d, league)).paid.toString())).toBe(
      tree.total,
    );
    expect(await tokenBalance(d, leagueVault)).toBe(0n);
  }, 180_000);

  test("refunds every join and sponsorship of a cancelled league", async () => {
    const seed = 2_000_000n;
    const { league, leagueVault } = await createLeague(d, creator.keypair, {
      treasurySeed: seed,
    });
    await joinLeague(d, league, players[2]);
    await joinLeague(d, league, players[2]);
    await sponsorLeague(d, league, sponsor, 1_000_000n);
    await expectProgramError(
      () => cancelLeague(d, league, players[2].keypair),
      /caller is not authorized/i,
    );
    await cancelLeague(d, league);
    expect(await tokenBalance(d, leagueVault)).toBe(
      seed + 2n * NET_ENTRY + 1_000_000n,
    );
    await expectProgramError(
      () => joinLeague(d, league, players[0]),
      /league is not open/i,
    );
    await expectProgramError(
      () => sponsorLeague(d, league, sponsor, 1n),
      /league is not open/i,
    );

    // A repeated join is a second paid entry, so it gets its own leaf.
    const entries: Entry[] = [
      { account: players[2].publicKey, amount: NET_ENTRY },
      { account: players[2].publicKey, amount: NET_ENTRY },
      { account: sponsor.publicKey, amount: 1_000_000n },
    ];
    const tree = merkleTree(entries);
    // A prize list built before the cancel is refused.
    await expectProgramError(
      () => publishSettlement(d, league, tree),
      /list kind does not match/i,
    );
    const treasuryBefore = await tokenBalance(d, d.treasuryVault);
    await publishSettlement(d, league, tree, d.authority, true);
    expect((await tokenBalance(d, d.treasuryVault)) - treasuryBefore).toBe(
      seed,
    );
    const refunded = await fetchLeague(d, league);
    expect(Object.keys(refunded.state)).toEqual(["cancelled"]);
    expect(refunded.settled).toBe(true);

    const playerBefore = await tokenBalance(d, players[2].tokenAccount);
    const sponsorBefore = await tokenBalance(d, sponsor.tokenAccount);
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 0, players[2].tokenAccount),
    );
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 1, players[2].tokenAccount),
    );
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 2, sponsor.tokenAccount),
    );
    expect(
      (await tokenBalance(d, players[2].tokenAccount)) - playerBefore,
    ).toBe(2n * NET_ENTRY);
    expect((await tokenBalance(d, sponsor.tokenAccount)) - sponsorBefore).toBe(
      1_000_000n,
    );
    expect(await tokenBalance(d, leagueVault)).toBe(0n);
  }, 180_000);

  test("settles a cancelled league with nothing to refund by an empty list", async () => {
    const seed = 4_000_000n;
    const { league, leagueVault } = await createLeague(d, creator.keypair, {
      treasurySeed: seed,
    });
    await cancelLeague(d, league);
    await expectProgramError(
      () => cancelLeague(d, league),
      /league is not open/i,
    );
    const treasuryBefore = await tokenBalance(d, d.treasuryVault);
    await publishSettlement(d, league, EMPTY_LIST, d.authority, true);
    expect((await tokenBalance(d, d.treasuryVault)) - treasuryBefore).toBe(
      seed,
    );
    expect(await tokenBalance(d, leagueVault)).toBe(0n);
    await expectProgramError(
      () =>
        claimSettlement(d, league, {
          index: 0,
          account: players[0].publicKey,
          amount: 1n,
          proof: [],
          destination: players[0].tokenAccount,
        }),
      /no published list/i,
    );
  }, 120_000);

  test("never pays past the published total", async () => {
    const { league, eligibleAt } = await createLeague(d, creator.keypair, {
      eligibleIn: 8,
    });
    await joinLeague(d, league, players[0]);
    await joinLeague(d, league, players[1]);
    const entries: Entry[] = [
      { account: players[0].publicKey, amount: 9_000_000n },
      { account: players[1].publicKey, amount: 9_000_000n },
    ];
    // A list whose total is below the sum of its leaves: the chain caps
    // payouts at the total, so one league cannot spend another's money.
    const tree = { ...merkleTree(entries), total: 10_000_000n };
    await waitForChainTime(d, eligibleAt);
    await publishSettlement(d, league, tree);
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 0, players[0].tokenAccount),
    );
    await expectProgramError(
      () =>
        claimSettlement(
          d,
          league,
          claimFor(tree, entries, 1, players[1].tokenAccount),
        ),
      /unpaid part of the published total/i,
    );
  }, 120_000);

  test("claims index pages across the bitmap page boundary", async () => {
    const { league, eligibleAt } = await createLeague(d, creator.keypair, {
      eligibleIn: 8,
    });
    await joinLeague(d, league, players[0]);
    // Index 8192 lives on the second claim page.
    const filler = Array.from({ length: 8192 }, () => ({
      account: outsider.publicKey,
      amount: 1n,
    }));
    const entries: Entry[] = [
      ...filler,
      { account: players[0].publicKey, amount: 2_000_000n },
    ];
    const tree = merkleTree(entries);
    await waitForChainTime(d, eligibleAt);
    await publishSettlement(d, league, { ...tree, total: 2_000_000n });
    const before = await tokenBalance(d, players[0].tokenAccount);
    await claimSettlement(
      d,
      league,
      claimFor(tree, entries, 8192, players[0].tokenAccount),
    );
    expect((await tokenBalance(d, players[0].tokenAccount)) - before).toBe(
      2_000_000n,
    );
    // ClaimPage: discriminator, version, league, then the page index.
    const page = await d.connection.getAccountInfo(
      claimPageAddress(league, 8192),
    );
    expect(page?.data.readBigUInt64LE(8 + 1 + 32)).toBe(1n);
  }, 120_000);
});
