import { BN } from "@anchor-lang/core";
import { Keypair, type PublicKey, SystemProgram } from "@solana/web3.js";
import { describe, expect, test } from "vitest";
import {
  claimPageAddress,
  claimSettlement,
  createLeague,
  deploy,
  expectProgramError,
  joinLeague,
  leagueAddress,
  merkleTree,
  publishSettlement,
  referralBalanceAddress,
  SPACE,
  waitForChainTime,
  wallet,
} from "./harness.ts";

// The program pays the rent of vouchered creates, of referral balances, and of
// claim pages from a rent vault it owns (docs/DECISIONS.md 2026-09-23 #8).
// These wallets hold no SOL; a separate fee payer signs, as Privy gas
// sponsorship does.
describe("program rent vault", { concurrent: false }, () => {
  test("pays create, referral, and claim rent for wallets with no SOL", async () => {
    const d = await deploy();
    const feePayer = Keypair.generate();
    await d.connection.confirmTransaction(
      await d.connection.requestAirdrop(feePayer.publicKey, 2_000_000_000),
      "confirmed",
    );
    const creator = await wallet(d, 0n, { sol: false });
    const player = await wallet(d, 50_000_000n, { sol: false });
    const second = await wallet(d, 50_000_000n, { sol: false });
    const referrer = await wallet(d, 0n, { sol: false });
    const lamports = (address: PublicKey) =>
      d.connection.getBalance(address, "confirmed");
    const rent = (space: number) =>
      d.connection.getMinimumBalanceForRentExemption(space);

    let vault = await lamports(d.rentVault);
    const created = await createLeague(d, creator.keypair, {
      payer: feePayer,
      eligibleIn: 10,
    });
    expect(created.bytes).toBeLessThanOrEqual(1232);
    expect(vault - (await lamports(d.rentVault))).toBe(
      (await rent(SPACE.league)) + (await rent(SPACE.tokenAccount)),
    );

    vault = await lamports(d.rentVault);
    const referred = await joinLeague(d, created.league, player, {
      payer: feePayer,
      referrer: referrer.publicKey,
      referralBps: 5_000,
    });
    expect(referred.bytes).toBeLessThanOrEqual(1232);
    expect(vault - (await lamports(d.rentVault))).toBe(
      await rent(SPACE.referralBalance),
    );
    expect(
      await d.connection.getAccountInfo(
        referralBalanceAddress(d, referrer.publicKey),
      ),
    ).not.toBeNull();

    vault = await lamports(d.rentVault);
    await joinLeague(d, created.league, second, {
      payer: feePayer,
      referrer: referrer.publicKey,
      referralBps: 5_000,
    });
    expect(await lamports(d.rentVault)).toBe(vault);

    const entries = [
      { account: player.publicKey, amount: 10_000_000n },
      { account: second.publicKey, amount: 9_000_000n },
    ];
    const tree = merkleTree(entries);
    await waitForChainTime(d, created.eligibleAt);
    await publishSettlement(d, created.league, tree);
    vault = await lamports(d.rentVault);
    for (const [index, entry] of entries.entries()) {
      await claimSettlement(
        d,
        created.league,
        {
          index,
          account: entry.account,
          amount: entry.amount,
          proof: tree.proof(index),
          destination: index === 0 ? player.tokenAccount : second.tokenAccount,
        },
        feePayer,
      );
    }
    // Both claims share one page, so only the first pays rent.
    expect(vault - (await lamports(d.rentVault))).toBe(
      await rent(SPACE.claimPage),
    );
    expect(
      await d.connection.getAccountInfo(claimPageAddress(created.league, 1)),
    ).not.toBeNull();
    for (const account of [creator, player, second, referrer]) {
      expect(await lamports(account.publicKey)).toBe(0);
    }
  }, 180_000);

  test("the admin withdraws from the rent vault above its reserve", async () => {
    const d = await deploy({ rentVaultLamports: 1_000_000_000 });
    const outsider = await wallet(d, 0n);
    const destination = Keypair.generate().publicKey;
    const lamports = (address: PublicKey) =>
      d.connection.getBalance(address, "confirmed");
    const withdraw = async (amount: number, authority: Keypair) =>
      d.send(
        [
          await d.program.methods
            .withdrawRentVault(new BN(amount))
            .accounts({
              config: d.config,
              rentVault: d.rentVault,
              destination,
              authority: authority.publicKey,
              systemProgram: SystemProgram.programId,
            })
            .instruction(),
        ],
        [authority],
      );

    await expectProgramError(
      () => withdraw(1, outsider.keypair),
      /caller is not authorized/i,
    );
    const vault = await lamports(d.rentVault);
    await expectProgramError(
      () => withdraw(vault, d.authority),
      /rent vault cannot pay/i,
    );
    const reserve = await d.connection.getMinimumBalanceForRentExemption(0);
    await withdraw(vault - reserve, d.authority);
    expect(await lamports(d.rentVault)).toBe(reserve);
    expect(await lamports(destination)).toBe(vault - reserve);
  }, 120_000);

  test("fails cleanly when the rent vault is empty", async () => {
    const d = await deploy({ rentVaultLamports: 0 });
    const creator = await wallet(d, 0n);
    const uuid = [...Keypair.generate().publicKey.toBytes().slice(0, 16)];
    await expectProgramError(
      () => createLeague(d, creator.keypair, { uuid }),
      /rent vault cannot pay/i,
    );
    expect(
      await d.connection.getAccountInfo(leagueAddress(d, uuid)),
    ).toBeNull();
  }, 120_000);
});
