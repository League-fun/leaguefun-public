import { BN } from "@anchor-lang/core";
import type { PublicKey } from "@solana/web3.js";
import { describe, expect, test } from "vitest";
import { createAccount, TOKEN_PROGRAM_ID } from "../lib/token-client.ts";
import {
  CONFIRMED,
  createLeague,
  type Deployment,
  deploy,
  expectProgramError,
  joinLeague,
  referralBalanceAddress,
  tokenBalance,
  type Wallet,
  wallet,
} from "./harness.ts";

const PROTOCOL_FEE = 500_000n;

describe("referrals and PRO", { concurrent: false }, () => {
  const claimReferral = (d: Deployment, referrer: Wallet) =>
    d.program.methods
      .claimReferral()
      .accounts({
        config: d.config,
        paymentMint: d.mint,
        referralBalance: referralBalanceAddress(d, referrer.publicKey),
        referralVault: d.referralVault,
        destination: referrer.tokenAccount,
        referrer: referrer.publicKey,
        tokenProgram: TOKEN_PROGRAM_ID,
      })
      // The provider pays the fee; the referrer does not sign. The PDA and
      // destination constraints still make the referrer the only recipient.
      .rpc(CONFIRMED);

  test("credits referral shares from the protocol fee and pays them once", async () => {
    const d = await deploy();
    const creator = await wallet(d, 0n);
    const referrer = await wallet(d, 0n);
    const players = [
      await wallet(d, 50_000_000n),
      await wallet(d, 50_000_000n),
    ];
    const { league } = await createLeague(d, creator.keypair);

    await expectProgramError(
      () =>
        joinLeague(d, league, players[0], {
          referrer: players[0].publicKey,
          referralBps: 100,
        }),
      /refer itself/i,
    );
    await expectProgramError(
      () =>
        joinLeague(d, league, players[0], {
          referrer: referrer.publicKey,
          referralBps: 5_001,
        }),
      /exceeds the maximum/i,
    );

    const feesBefore = await tokenBalance(d, d.feeDestination);
    for (const player of players) {
      await joinLeague(d, league, player, {
        referrer: referrer.publicKey,
        referralBps: 5_000,
      });
    }
    const share = PROTOCOL_FEE / 2n;
    expect((await tokenBalance(d, d.feeDestination)) - feesBefore).toBe(
      2n * (PROTOCOL_FEE - share),
    );
    const balance = (await d.program.account.referralBalance.fetch(
      referralBalanceAddress(d, referrer.publicKey),
    )) as { claimable: BN };
    expect(BigInt(balance.claimable.toString())).toBe(2n * share);

    await claimReferral(d, referrer);
    expect(await tokenBalance(d, referrer.tokenAccount)).toBe(2n * share);
    await expectProgramError(
      () => claimReferral(d, referrer),
      /referral balance is empty/i,
    );
  }, 180_000);

  test("sells PRO at the configured price to the fee recipient's account", async () => {
    const d = await deploy();
    const buyer = await wallet(d, 50_000_000n);
    const price = 7_000_000n;
    const buyPro = (
      amount: bigint,
      feeDestination: PublicKey = d.feeDestination,
    ) =>
      d.program.methods
        .buyPro(new BN(amount.toString()))
        .accounts({
          config: d.config,
          paymentMint: d.mint,
          source: buyer.tokenAccount,
          feeDestination,
          buyer: buyer.publicKey,
          tokenProgram: TOKEN_PROGRAM_ID,
        })
        .signers([buyer.keypair])
        .rpc(CONFIRMED);
    const setPrice = (value: bigint, signer = d.authority) =>
      d.program.methods
        .setProPrice(new BN(value.toString()))
        .accounts({ config: d.config, authority: signer.publicKey })
        .signers([signer])
        .rpc(CONFIRMED);

    await expectProgramError(() => buyPro(0n), /PRO payment/i);
    await expectProgramError(
      () => setPrice(price, buyer.keypair),
      /caller is not authorized/i,
    );
    await setPrice(price);
    await expectProgramError(() => buyPro(price - 1n), /PRO payment/i);
    // Owned by the fee recipient but not its associated token account.
    const stray = await createAccount(
      d.connection,
      d.authority,
      d.mint,
      d.feeRecipient.publicKey,
      undefined,
      CONFIRMED,
    );
    await expectProgramError(
      () => buyPro(price, stray),
      /associated|ConstraintAssociated|constraint/i,
    );
    const before = await tokenBalance(d, d.feeDestination);
    await buyPro(price);
    expect((await tokenBalance(d, d.feeDestination)) - before).toBe(price);
  }, 120_000);
});
