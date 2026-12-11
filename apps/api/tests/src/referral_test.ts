// On-chain referral lifecycle integration suite.
//
// The backend broadcasts no referral payouts and there is no POST
// /referrals/claim route. Referral splits are baked into the apply-league
// voucher at issuance, accrued on-chain by the Gateway (ReferralAccrued), and
// self-claimed on-chain by the referrer (claimReferral). The backend only
// MIRRORS those events into the read-only
// users.referral_earnings_{pending,claimed} columns surfaced by GET /referrals/me.
//
// This suite exercises that full chain↔scheduler↔DB loop against the deployed
// Gateway:
//   A. apply-with-referrer → ReferralAccrued → GET /referrals/me pending mirrors
//      the on-chain amount (== ownerFee * referralBps / 10000).
//   B. claimReferral → ReferralClaimed → pending→claimed (the pool is funded
//      atomically at accrual time, so there is no top-up step).
//   C. no-referrer apply → NO accrual (referrer 0x0, pending stays 0).
//
// Sibling to referral_retention_test.ts.
//
// Real chain + real scheduler. Reuses the polling-for-sync discipline from
// leagues_test.ts (the scheduler ingests events asynchronously, so dependent
// reads must poll, not assume).

import { STATUS_CODE } from "@std/http/status";
import { ethers } from "ethers";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";
import { OWNER_FEE_BPS, TOTAL_BPS } from "./contractConstants.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { createTestUser } from "./auth.ts";
import * as chain from "./chain.ts";

// anvil well-known addresses (all USDT+ETH funded, #0-#9) used by the on-chain
// referral scenarios.
//
// CRITICAL — DISTINCT REFERRER WALLET PER SCENARIO. The scheduler's
// handleReferralAccrued resolves the on-chain referrer address back to a user via
// UserRepo.GetByWallet(addr). In production a wallet maps 1:1 to a user, so that
// lookup is unambiguous. In THIS suite, however, every scenario creates a FRESH
// referrer user (utils.randUser) and seeds users.wallet_address by having that
// user join a throwaway league. If two scenarios reuse the same on-chain wallet
// for their referrer, MANY distinct user records end up with the same
// wallet_address, and GetByWallet returns the WRONG (earliest) one — so the
// referral credit lands on a different user than the scenario polls, and the
// assertion `pending == expected` fails. We therefore assign each scenario its
// OWN referrer wallet (and, for cleanliness, its own referee wallet) so the
// GetByWallet resolution is unambiguous within the suite's accumulated rows.
//
//   #3 — referrer wallet for Scenario A (accrual).
//   #8 — referee join wallet for Scenario A.
//   #5 — referral-pool funder (tops up the pool for Scenario B's claim).
const HARDHAT_3_ADDR = "0x90F79bf6EB2c4f870365E785982E1f101E93b906"; // referrer A on-chain wallet (Scenario A)
const HARDHAT_8_ADDR = "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f"; // referee join wallet (Scenario A)

// Distinct per-scenario referrer/referee on-chain wallets (USDT+ETH funded).
// #5 is reserved as the referral-pool funder, so it is excluded from these pairs.
//   Scenario A (accrual)            → referrer #3, referee #8 (the HARDHAT_*_ADDR above)
//   Scenario B (claim)              → referrer #6, referee #7
//   #155 attribution resumes        → referrer #9, referee #4
//   #155 influencer attributes      → referrer #2, referee #1
//   #155 attribution stops (no accr)→ referrer #0, referee #4 (resolution yields 0x0, no credit)
const HARDHAT_0_ADDR = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // deployer (USDT+ETH)
const HARDHAT_1_ADDR = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";
const HARDHAT_2_ADDR = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const HARDHAT_4_ADDR = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";
const HARDHAT_6_ADDR = "0x976EA74026E726554dB657fA54763abd0C3a0aa9";
const HARDHAT_7_ADDR = "0x14dC79964da2C08b23698B3D3cc7Ca32193d9955";
const HARDHAT_9_ADDR = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720";

// On-chain constants, from the suite's single mirror. reset_chain_state.ts
// pins these against the deployed proxy before the suite starts, so computing
// the expected accrual from them is independent of the chain read WITHOUT being
// unverified against the chain.
const PRO_SPLIT_BPS = 3000n; // Pro referrer with <10 referees (referral.SplitBps)
const INFLUENCER_SPLIT_BPS = 5000n; // Influencer referrer (referral.SplitBps, isInfluencer=true)

// Entry fee in atomic units. utils.createLeague defaults entry_fee=10 (whole
// tokens); the join voucher's expectedValue is that fee in atomic units. We read
// it back off the voucher rather than hard-coding the token decimals.
function expectedAccrual(entryFeeAtomic: bigint, splitBps: bigint): bigint {
	const ownerFee = (entryFeeAtomic * OWNER_FEE_BPS) / TOTAL_BPS;
	return (ownerFee * splitBps) / TOTAL_BPS;
}

/** Poll GET /referrals/me until pending_amount > `floor`, or time out. */
async function pollPendingAbove(api: apilib.Api, floor: bigint, timeoutMs = 8000): Promise<apilib.ReferralStatus> {
	const deadline = Date.now() + timeoutMs;
	let status = await api.getReferralStatus();
	while (Date.now() < deadline) {
		status = await api.getReferralStatus();
		if (status.error === null && status.data && BigInt(status.data.pending_amount) > floor) {
			return status.data;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	utils.assertResponse(status, STATUS_CODE.OK);
	return status.data!;
}

/** Poll GET /referrals/me until claimed_amount > `floor`, or time out. */
async function pollClaimedAbove(api: apilib.Api, floor: bigint, timeoutMs = 8000): Promise<apilib.ReferralStatus> {
	const deadline = Date.now() + timeoutMs;
	let status = await api.getReferralStatus();
	while (Date.now() < deadline) {
		status = await api.getReferralStatus();
		if (status.error === null && status.data && BigInt(status.data.claimed_amount) > floor) {
			return status.data;
		}
		await new Promise((r) => setTimeout(r, 100));
	}
	utils.assertResponse(status, STATUS_CODE.OK);
	return status.data!;
}

/**
 * Sets up a Pro referrer A whose on-chain wallet (#3) is resolvable, plus a
 * referee B (referred by A) who has joined A's league via wallet #8 — so the
 * apply-league voucher carries (referrer=#3, referralBps=3000) and the Gateway
 * emits ReferralAccrued.
 *
  * Why A must JOIN a league first: resolveReferralVoucherFields resolves
 * the referrer's on-chain wallet from users.wallet_address (or a prior
 * participation wallet). HandleCreateLeague does NOT persist wallet_address;
 * HandleJoinLeague does (SetWalletAddress). And the scheduler's
 * handleReferralAccrued mirror resolves the referrer via GetByWallet(#3). So A
 * must have a confirmed participation under #3 for BOTH the voucher resolution
 * and the event mirror to land. We seed that by having A join a throwaway league.
 */
async function setupOnChainReferral(
	referrerWallet: string = HARDHAT_3_ADDR,
	refereeWallet: string = HARDHAT_8_ADDR,
) {
	// 1. Pro referrer A (becomePro auto-issues a referral_code).
	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "referrer A must register");
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeA = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeA !== null, "Pro referrer A must have an auto-issued referral_code");

	// 2. Seed A's on-chain wallet = referrerWallet by having A join a throwaway
	//    league created by an unrelated user. This persists users.wallet_address
	//    (SetWalletAddress) AND a participation row, both used to resolve A as a
	//    referrer downstream. The throwaway creator uses the refereeWallet (create
	//    needs no USDT and does NOT persist wallet_address, so this is safe).
	const seedCreatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(seedCreatorApi);
	const seedLeague = await utils.createLeague(seedCreatorApi, {
		wallet_address: refereeWallet,
	});
	utils.assertResponse(seedLeague, STATUS_CODE.Created);
	const seedJoin = await utils.joinLeague(aApi, seedLeague.data!.league_id!, undefined, {
		wallet_address: referrerWallet, // A's on-chain wallet (per-scenario, distinct)
	});
	utils.assertResponse(seedJoin, STATUS_CODE.OK);

	// 2b. Restore the prod 1:1 wallet↔user invariant: NULL referrerWallet on every
	//     OTHER (stale, prior-run) user so the scheduler's GetByWallet(referrerWallet)
	//     resolves unambiguously to THIS scenario's A. Without this, GetByWallet
	//     (LIMIT 1, no ORDER) returns an arbitrary stale row and the accrual credits
	//     the wrong user (pending stays 0 on A). See utils.isolateWalletToUser.
	await utils.isolateWalletToUser(referrerWallet, referrerA!.privy_user_id);

	// 3. Referee B registers with A's code, so B.referrer_user_id = A.
	const bApi = new apilib.Api(config.BASE_URL);
	const refereeB = await utils.randUserWithReferrer(bApi, codeA!);
	assert(refereeB !== null && refereeB !== undefined, "referee B must register with A's code");

	// 4. A creates the league B will join (A creates with its wallet — no USDT needed for create).
	const league = await utils.createLeague(aApi, {
		wallet_address: referrerWallet,
	});
	utils.assertResponse(league, STATUS_CODE.Created);

	// 5. B joins A's league with refereeWallet. The issued voucher resolves
	//    referrer=referrerWallet, referralBps=3000 (Pro, 1 referee). The on-chain
	//    applyLeague emits ReferralAccrued(leagueId, referrerWallet, refereeWallet,
	//    ownerFee*3000/10000).
	// Declare B's ownership of refereeWallet — without this,
	// requireWalletOwnership 403s the join below. refereeWallet is always
	// distinct from referrerWallet across every setupOnChainReferral call site
	// in this file, so this does not trip the self-referral guard.
	await utils.devAddWallets(bApi, [refereeWallet]);
	// The voucher is issued (the API reads the wallet's on-chain nonce) and
	// submitted (the Gateway consumes it) under one per-wallet lock, as
	// utils.joinLeague does: other files drive this wallet under
	// `deno test --parallel`, and an interleaved voucher is InvalidNonce.
	const { joinResp, voucher, entryFeeAtomic, owedBefore, contractLeagueId } = await utils.withWalletVoucherLock(refereeWallet, async () => {
		const joinResp = await bApi.joinLeague(league.data!.league_id!, {
			captain: "bitcoin",
			players: ["ethereum", "solana", "cardano", "ripple"],
			reserves: [],
			wallet_address: refereeWallet,
			entry_code: utils.entryCodeFor(league.data!.league_id!),
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
		const voucher = joinResp.data!.voucher;

		// Sanity: the voucher must carry A as referrer with the Pro split (proves
		// backend resolution baked the split in, not the client).
		assertEquals(
			(voucher.referrer as string).toLowerCase(),
			referrerWallet.toLowerCase(),
			"join voucher must carry referrer = A's on-chain wallet",
		);
		assertEquals(String(voucher.referralBps), String(PRO_SPLIT_BPS), "join voucher must carry the Pro split (3000 bps)");

		const entryFeeAtomic = BigInt(voucher.expectedValue);

		// Capture the on-chain owed for referrerWallet BEFORE this apply. The chain's
		// referralClaimable accumulates across ALL historical runs (chain state, like
		// the DB, persists between suite runs and is reset only by the orchestrator), so
		// the absolute value is not 1500 — the test must assert the DELTA this apply adds.
		const owedBefore = await chain.referralClaimable(referrerWallet);

		// Submit the apply on-chain (approve + applyLeague), then confirm the
		// participation promotion so the scheduler has ingested the league join.
		const contractLeagueId = BigInt(voucher.leagueId);
		await chain.execApplyLeague(voucher, contractLeagueId, utils.getPrivateKey(refereeWallet));
		return { joinResp, voucher, entryFeeAtomic, owedBefore, contractLeagueId };
	});
	const confirm = await bApi.confirmParticipation(league.data!.league_id!);
	assert(confirm.error === null, `B participation confirmation failed: ${confirm.error}`);

	return {
		referrerA: referrerA!,
		referrerApi: aApi,
		refereeB: refereeB!,
		refereeApi: bApi,
		referralCode: codeA!,
		leagueId: league.data!.league_id!,
		entryFeeAtomic,
		expected: expectedAccrual(entryFeeAtomic, PRO_SPLIT_BPS),
		referrerWallet,
		refereeWallet,
		owedBefore,
	};
}

// ─── Scenario: zero-state (read endpoint, no on-chain activity) ─────────────────
//
// Fresh user with no referral history → GET /referrals/me returns 200 with all
// 10 fields at their zero/null values. Sources pending/claimed from the
// chain-mirror columns, which start at zero for a user with no accrual.
Deno.test("API - REF-11 zero-state: fresh user gets 10 fields all zero/null", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user !== null && user !== undefined, "fresh user fixture must register cleanly");

	const resp = await api.getReferralStatus();
	utils.assertResponse(resp, STATUS_CODE.OK);

	const data = resp.data!;
	assertEquals(data.referral_code, null);
	assertEquals(data.is_influencer, false);
	assertEquals(data.referees_count, 0);
	assertEquals(data.pending_amount, "0");
	assertEquals(data.claimed_amount, "0");
	assertEquals(data.current_split_bps, 0);
	assertEquals(data.last_claim_tx_hash, null);
	assertEquals(data.last_claim_at, null);
	assert(data.pending_amount_decimal.startsWith("0"), "pending_amount_decimal must start with 0");
	assert(data.claimed_amount_decimal.startsWith("0"), "claimed_amount_decimal must start with 0");
});

// ─── Scenario A — on-chain accrual ──────────────────────────────────────────────
//
// B joins A's league with a referrer-bearing voucher (referrer=#3, bps=3000).
// The Gateway emits ReferralAccrued(amount = ownerFee * 3000 / 10000); the
// scheduler mirrors it into users.referral_earnings_pending. Assert:
//   - GET /referrals/me pending == the chain amount (not a backend recompute),
//   - the same amount is owed on-chain (referralClaimable(#3)),
//   - referees_count=1, current_split_bps=3000.
Deno.test("API - OREF-08 accrual: apply-with-referrer emits ReferralAccrued, mirror pending = ownerFee*bps/10000", async () => {
	const fixture = await setupOnChainReferral();
	assert(fixture.expected > 0n, "expected accrual must be > 0");

	// Mirror lands asynchronously — poll until pending reflects the chain amount.
	const data = await pollPendingAbove(fixture.referrerApi, 0n);

	assertEquals(
		BigInt(data.pending_amount),
		fixture.expected,
		"mirrored pending must equal the on-chain accrual (ownerFee * referralBps / 10000)",
	);
	assertEquals(data.referees_count, 1, "A referred exactly one user (B)");
	assertEquals(data.current_split_bps, Number(PRO_SPLIT_BPS), "Pro referrer, <10 referees → 3000");
	assertEquals(data.is_influencer, false);

	// Chain truth: this apply added exactly `expected` to the referrer's on-chain
	// owed. We assert the DELTA (owedAfter - owedBefore), not the absolute value:
	// referralClaimable accumulates across runs (persistent chain state).
	const owedAfter = await chain.referralClaimable(fixture.referrerWallet);
	assertEquals(
		owedAfter - fixture.owedBefore,
		fixture.expected,
		"on-chain referralClaimable(referrer) must increase by exactly the accrued amount",
	);
});

// ─── Scenario B — claim ─────────────────────────────────────────────────────────
//
// After accrual, the referrer self-claims on-chain (claimReferral from #3). The
// referral pool needs no funding step — the Gateway adds referralOwed to it out of
// the owner fee at accrual time, so a claim can never be insolvent. The Gateway emits
// ReferralClaimed; the scheduler mirrors pending→claimed. Assert GET /referrals/me
// drains pending to 0 and reflects the claimed amount, and the on-chain owed
// drops to 0.
Deno.test("API - OREF-08 claim: claimReferral mirrors pending→claimed", async () => {
	// Distinct referrer/referee wallets (#6/#7) so this scenario's referrer A is
	// the unambiguous GetByWallet(#6) target (see the wallet-allocation note above).
	const fixture = await setupOnChainReferral(HARDHAT_6_ADDR, HARDHAT_7_ADDR);
	const accrued = await pollPendingAbove(fixture.referrerApi, 0n);
	const pending = BigInt(accrued.pending_amount);
	assertEquals(pending, fixture.expected, "pending must reflect the accrual before claiming");

		// No pool top-up step: the Gateway funds _referralPool atomically out of
		// the owner fee as each accrual happens (Gateway.sol "_referralPool +=
		// referralOwed" in the apply path), so claimReferral() is solvent by
		// construction.

	// Referrer self-claims on-chain (all-or-nothing). The referrer wallet must
	// have ETH for gas (all #0-#9 are ETH-funded).
	await chain.claimReferral(utils.getPrivateKey(fixture.referrerWallet));

		// On-chain owed drains to 0 immediately (synchronous under automining).
	const owedAfter = await chain.referralClaimable(fixture.referrerWallet);
	assertEquals(owedAfter, 0n, "on-chain referralClaimable(referrer) must be 0 after claim");

	// The scheduler mirrors ReferralClaimed asynchronously — poll for claimed.
	const data = await pollClaimedAbove(fixture.referrerApi, 0n);
	assertEquals(BigInt(data.claimed_amount), pending, "mirrored claimed must equal the claimed amount");
	assertEquals(data.pending_amount, "0", "pending must drain to 0 after the on-chain claim mirrors");
});

// ─── Scenario B2 — credit goes to the League.fun wallet ─────────────────────────
//
// Referrals are bound to the user (docs/DECISIONS.md, 2026-10-13). A's recorded
// wallet_address (X) is an unfunded external address, and A's Privy embedded
// wallet is #6. The voucher must name #6, not X. A then claims from #6, and
// the mirror must move pending to claimed through league_wallet_address.
//
// Reuses Scenario B's pair (#6/#7): tests in one file run in sequence, and the
// isolation below makes #6 resolve to this A only.
Deno.test("API - one wallet: new referral credit goes to the League.fun wallet and is claimable from it", async () => {
	const referrerWallet = HARDHAT_6_ADDR;
	const refereeWallet = HARDHAT_7_ADDR;
	// Unique per run, so no other user holds it.
	const external = "0x" + crypto.randomUUID().replaceAll("-", "").padEnd(40, "e").slice(0, 40);

	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "referrer A must register");
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeA = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeA !== null, "Pro referrer A must have an auto-issued referral_code");

	// Privy (the dev mock) reports #6 as A's embedded wallet. The recorded
	// wallet is X, as for a Farcaster-first account.
	await utils.devAddWallets(aApi, [referrerWallet]);
	await devSetWallet(aApi, external);
	await utils.isolateWalletToUser(referrerWallet, referrerA!.privy_user_id);

	const bApi = new apilib.Api(config.BASE_URL);
	const refereeB = await utils.randUserWithReferrer(bApi, codeA!);
	assert(refereeB !== null && refereeB !== undefined, "referee B must register with A's code");

	const league = await utils.createLeague(aApi, { wallet_address: referrerWallet });
	utils.assertResponse(league, STATUS_CODE.Created);

	await utils.devAddWallets(bApi, [refereeWallet]);
	const expected = await utils.withWalletVoucherLock(refereeWallet, async () => {
		const joinResp = await bApi.joinLeague(league.data!.league_id!, {
			captain: "bitcoin",
			players: ["ethereum", "solana", "cardano", "ripple"],
			reserves: [],
			wallet_address: refereeWallet,
			entry_code: utils.entryCodeFor(league.data!.league_id!),
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
		const voucher = joinResp.data!.voucher;
		const referrer = (voucher.referrer as string).toLowerCase();
		assertEquals(referrer, referrerWallet.toLowerCase(), "voucher must name A's League.fun wallet");
		assert(referrer !== external.toLowerCase(), "voucher must not name A's recorded external wallet");
		assertEquals(String(voucher.referralBps), String(PRO_SPLIT_BPS));

		await chain.execApplyLeague(voucher, BigInt(voucher.leagueId), utils.getPrivateKey(refereeWallet));
		return expectedAccrual(BigInt(voucher.expectedValue), PRO_SPLIT_BPS);
	});
	const confirm = await bApi.confirmParticipation(league.data!.league_id!);
	assert(confirm.error === null, `B participation confirmation failed: ${confirm.error}`);

	// The resolver stored the League.fun wallet, and /users/self shows it.
	const self = await aApi.getUser("self");
	utils.assertResponse(self, STATUS_CODE.OK);
	assertEquals(
		(self.data as unknown as { league_wallet_address?: string | null }).league_wallet_address,
		referrerWallet.toLowerCase(),
		"GET /users/self must carry the League.fun wallet",
	);

	const accrued = await pollPendingAbove(aApi, 0n);
	assertEquals(BigInt(accrued.pending_amount), expected, "pending must equal this accrual");

	// Claim from the League.fun wallet. The claim drains every unit owed to #6,
	// which can include earlier runs' leftovers, so assert at least `expected`.
	await chain.claimReferral(utils.getPrivateKey(referrerWallet));
	assertEquals(await chain.referralClaimable(referrerWallet), 0n);

	const data = await pollClaimedAbove(aApi, 0n);
	assert(BigInt(data.claimed_amount) >= expected, "the claim from the League.fun wallet must mirror to A");
	assertEquals(data.pending_amount, "0", "pending must drain to 0 after the claim mirrors");
});

// An existing referrer: credit earned before the League.fun wallet existed sits
// on the recorded wallet X. After the League.fun wallet E appears, new credit
// goes to E. A claim from either wallet mirrors to the same user
// (docs/DECISIONS.md, 2026-10-13, referral entries #2 and #3).
//
// X and E are random keys, so no other file or run touches them.
Deno.test("API - one wallet: an old balance on the recorded wallet and new credit on the League.fun wallet both mirror to the referrer", async () => {
	const refereeWallet = HARDHAT_7_ADDR;
	const recorded = ethers.Wallet.createRandom();
	const league = ethers.Wallet.createRandom();
	await chain.ensureEthBalance(recorded.address);
	await chain.ensureEthBalance(league.address);

	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "referrer A must register");
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeA = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeA !== null, "Pro referrer A must have an auto-issued referral_code");
	// Privy (the dev mock) knows no embedded wallet for A yet.
	await devSetWallet(aApi, recorded.address);
	await utils.isolateWalletToUser(recorded.address, referrerA!.privy_user_id);

	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);

	/** A new referee of A joins a new league; returns the expected accrual. */
	const refereeJoins = async (expectedReferrer: string): Promise<bigint> => {
		const created = await utils.createLeague(creatorApi, { wallet_address: refereeWallet });
		utils.assertResponse(created, STATUS_CODE.Created);
		const bApi = new apilib.Api(config.BASE_URL);
		const referee = await utils.randUserWithReferrer(bApi, codeA!);
		assert(referee !== null && referee !== undefined, "referee must register with A's code");
		const joined = await utils.joinLeague(bApi, created.data!.league_id!, undefined, {
			wallet_address: refereeWallet,
		});
		utils.assertResponse(joined, STATUS_CODE.OK);
		const voucher = joined.data!.voucher;
		assertEquals((voucher.referrer as string).toLowerCase(), expectedReferrer.toLowerCase());
		return expectedAccrual(BigInt(voucher.expectedValue), PRO_SPLIT_BPS);
	};

	const old = await refereeJoins(recorded.address);
	assertEquals(BigInt((await pollPendingAbove(aApi, old - 1n)).pending_amount), old);

	// The League.fun wallet appears. The dev seam also drops the cached
	// "no wallet" answer.
	await utils.devAddWallets(aApi, [league.address]);
	const fresh = await refereeJoins(league.address);
	assertEquals(BigInt((await pollPendingAbove(aApi, old + fresh - 1n)).pending_amount), old + fresh);
	assertEquals(await chain.referralClaimable(recorded.address), old);
	assertEquals(await chain.referralClaimable(league.address), fresh);

	await chain.claimReferral(recorded.privateKey);
	await pollClaimedAbove(aApi, old - 1n);
	await chain.claimReferral(league.privateKey);
	const data = await pollClaimedAbove(aApi, old + fresh - 1n);
	assertEquals(BigInt(data.claimed_amount), old + fresh, "both claims must mirror to A");
	assertEquals(data.pending_amount, "0");
});

// ─── Scenario C — no-referrer join → no accrual ─────────────────────────────────
//
// A user with NO referrer joins a league. resolveReferralVoucherFields returns
// (0x0, 0), so the voucher carries referrer=0x0 / bps=0 and the Gateway emits NO
// ReferralAccrued. Assert the voucher fields and that the joiner accrues nothing
// (pending stays 0, on-chain owed stays 0).
Deno.test("API - OREF-08 no-referrer: join with no referrer emits no accrual (referrer 0x0, pending 0)", async () => {
	// Creator (no referrer needed) makes a league; joiner has no referrer either.
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const league = await utils.createLeague(creatorApi, { wallet_address: HARDHAT_3_ADDR });
	utils.assertResponse(league, STATUS_CODE.Created);

	const joinerApi = new apilib.Api(config.BASE_URL);
	const joiner = await utils.randUser(joinerApi);
	assert(joiner !== null && joiner !== undefined, "no-referrer joiner must register");

		// Declare ownership of HARDHAT_8_ADDR before the direct join.
	await utils.devAddWallets(joinerApi, [HARDHAT_8_ADDR]);
	// The voucher is issued (the API reads the wallet's on-chain nonce) and
	// submitted (the Gateway consumes it) under one per-wallet lock, as
	// utils.joinLeague does: other files drive this wallet under
	// `deno test --parallel`, and an interleaved voucher is InvalidNonce.
	const { joinResp, voucher, outstandingBefore, contractLeagueId } = await utils.withWalletVoucherLock(HARDHAT_8_ADDR, async () => {
		const joinResp = await joinerApi.joinLeague(league.data!.league_id!, {
			captain: "bitcoin",
			players: ["ethereum", "solana", "cardano", "ripple"],
			reserves: [],
			wallet_address: HARDHAT_8_ADDR,
			entry_code: utils.entryCodeFor(league.data!.league_id!),
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
		const voucher = joinResp.data!.voucher;

		// The voucher must carry the zero referrer + zero bps (no signable referral).
		assertEquals(
			(voucher.referrer as string).toLowerCase(),
			"0x0000000000000000000000000000000000000000",
			"no-referrer join voucher must carry the zero referrer address",
		);
		assertEquals(String(voucher.referralBps), "0", "no-referrer join voucher must carry referralBps = 0");

		// Capture the chain's referral liability before the apply so we can assert this
		// join adds nothing to it (the apply emits no ReferralAccrued). Reads
		// referralPool(), which grows by exactly referralOwed on each accrual.
		const outstandingBefore = await chain.referralPool();

		const contractLeagueId = BigInt(voucher.leagueId);
		await chain.execApplyLeague(voucher, contractLeagueId, utils.getPrivateKey(HARDHAT_8_ADDR));
		return { joinResp, voucher, outstandingBefore, contractLeagueId };
	});
	const confirm = await joinerApi.confirmParticipation(league.data!.league_id!);
	assert(confirm.error === null, `joiner participation confirmation failed: ${confirm.error}`);

	// No accrual: referral liability is unchanged, and the joiner is owed nothing.
	const outstandingAfter = await chain.referralPool();
	assertEquals(outstandingAfter, outstandingBefore, "no-referrer join must not increase outstanding referral debt");
	const owed = await chain.referralClaimable(HARDHAT_8_ADDR);
	assertEquals(owed, 0n, "no-referrer joiner must be owed nothing on-chain");

	// Give the scheduler a beat, then assert the joiner's mirror pending is still 0.
	await new Promise((r) => setTimeout(r, 1000));
	const status = await joinerApi.getReferralStatus();
	utils.assertResponse(status, STATUS_CODE.OK);
	assertEquals(status.data!.pending_amount, "0", "no-referrer joiner must accrue no pending");
});

// ─── referral code freezes when the referrer loses Pro ──────────────────────────
//
// Spec: a non-influencer's referral code only FUNCTIONS while they currently hold
// Pro. On Pro loss the code FREEZES — it stays bound (ClearClaimedBadge never
// clears referral_code) and reactivates when Pro returns. Influencer codes always
// function. The freeze is enforced at SIGNUP (api/handlers/auth.go):
// registering with a frozen code returns 400 referrer_code_frozen so the frontend
// can drop the code and retry. Attribution freezing (split=0 for non-pro
// non-influencers) is independent and already handled by referral.SplitBps.

/**
 * Raw POST /auth/register that returns the API response WITHOUT asserting
 * success — the freeze tests need to inspect the 400 referrer_code_frozen body
 * (utils.randUserWithReferrer asserts error === null and is therefore unusable
 * for the rejection path). Mirrors randUserWithReferrer's two-step pattern:
 * createTestUser sets the JWT auth provider, then POST /auth/register carries
 * the referrer_code.
 */
async function rawRegisterWithReferrer(api: apilib.Api, referrerCode: string, pfpIndex = 0) {
	const username = `test-user-${crypto.randomUUID()}`;
	await createTestUser(api);
	return await api.request<
		"BadRequest" | "InternalServerError" | "Conflict" | "Unauthorized",
		"Created",
		apilib.User
	>(
		"/auth/register",
		{
			method: "POST",
			body: JSON.stringify({ username, pfp_index: pfpIndex, referrer_code: referrerCode }),
		},
		apilib.User,
	);
}

/**
 * Assign the AUTHENTICATED caller a known on-chain wallet via the dev seam
  * POST /dev/user/wallet. This SIMULATES "Privy returned the embedded
 * wallet": it sets users.wallet_address unconditionally WITHOUT the user ever
 * joining/creating a league. Used by the influencer-never-joins scenario so an
 * influencer who never touches the chain still resolves to a referrer wallet in
 * the referees' apply vouchers. The api-lib has no typed method for this dev
 * route, so we call it via api.request like the other /dev endpoints.
 */
async function devSetWallet(api: apilib.Api, walletAddress: string) {
	const resp = await api.request<
		"BadRequest" | "InternalServerError" | "Unauthorized",
		"OK",
		Record<PropertyKey, never>
	>(
		"/dev/user/wallet",
		{
			method: "POST",
			body: JSON.stringify({ wallet_address: walletAddress }),
		},
	);
	utils.assertResponse(resp, STATUS_CODE.OK);
}

/** Flip a user's influencer flag via the dev route (auto-issues a code on ON). */
async function devSetInfluencer(api: apilib.Api, userId: string, isInfluencer: boolean) {
	const resp = await api.request<
		"BadRequest" | "InternalServerError" | "NotFound" | "Unauthorized",
		"OK",
		Record<PropertyKey, never>
	>(
		"/dev/referrals/influencer",
		{
			method: "POST",
			body: JSON.stringify({ user_id: userId, is_influencer: isInfluencer }),
		},
	);
	utils.assertResponse(resp, STATUS_CODE.OK);
}

// ─── signup with a frozen (non-pro, non-influencer) code is rejected ────────────
//
// A referrer earns a code while Pro, then loses Pro (removePro). The code is
// preserved but FROZEN. A new user registering with that code must be
// rejected with 400 referrer_code_frozen — mirroring the unknown_referrer_code
// shape so the frontend can drop the code and retry.
Deno.test("API - #155 signup with a frozen (non-pro, non-influencer) code is rejected", async () => {
	// 1. Pro referrer with an auto-issued code.
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	utils.assertResponse(await refApi.becomePro(), STATUS_CODE.OK);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "Pro referrer must have an auto-issued referral_code");

		// 2. Referrer loses Pro → code freezes (but is preserved).
	utils.assertResponse(await refApi.removePro(), STATUS_CODE.OK);
	const codeAfterLoss = await utils.getUserReferralCode(referrer!.privy_user_id);
	assertEquals(codeAfterLoss, code, "referral_code must be preserved across Pro loss (REF-04)");

	// 3. A new user registering with the frozen code is rejected.
	const resp = await rawRegisterWithReferrer(new apilib.Api(config.BASE_URL), code!);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
	assertEquals(resp.error, "referrer_code_frozen");
});

// ─── signup with an active Pro referrer's code succeeds and binds ───────────────
Deno.test("API - #155 signup with an active pro referrer's code succeeds and binds the link", async () => {
	// 1. Pro referrer with an auto-issued code (still Pro → code is ACTIVE).
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	utils.assertResponse(await refApi.becomePro(), STATUS_CODE.OK);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "Pro referrer must have an auto-issued referral_code");

	// 2. Signup with the active code succeeds (201 Created).
	const resp = await rawRegisterWithReferrer(new apilib.Api(config.BASE_URL), code!);
	utils.assertResponse(resp, STATUS_CODE.Created);
	assert(resp.data !== null, "register must return the new user");

	// 3. The link is bound: the referrer now sees exactly that referee.
	const referees = await refApi.getReferees();
	utils.assertResponse(referees, STATUS_CODE.OK);
	const ids = referees.data!.map((r) => r.privy_user_id);
	assert(ids.includes(resp.data!.privy_user_id), "referrer must see the newly-bound referee");
});

// ─── signup with an influencer code succeeds even with no Pro ───────────────────
//
// Influencer codes always FUNCTION regardless of Pro. Flip influencer ON (which
// auto-issues a code) WITHOUT ever becoming Pro, then a new user signs up with it.
Deno.test("API - #155 signup with an influencer code succeeds even when the influencer has no pro", async () => {
	// 1. Plain user, never Pro. Flip influencer ON → auto-issues a code.
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	await devSetInfluencer(refApi, referrer!.privy_user_id, true);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "influencer ON must auto-issue a referral_code");

	// 2. Sanity: the referrer is NOT Pro (no claimed_badge) — proves it's the
	//    influencer flag, not Pro, that keeps the code active.
	const streak = await refApi.getStreak();
	utils.assertResponse(streak, STATUS_CODE.OK);
	assertEquals(streak.data!.claimed_badge, null, "referrer must NOT be Pro for this test");

	// 3. Signup with the influencer code succeeds despite no Pro.
	const resp = await rawRegisterWithReferrer(new apilib.Api(config.BASE_URL), code!);
	utils.assertResponse(resp, STATUS_CODE.Created);
	assert(resp.data !== null, "register must return the new user");
});

// ─── attribution stops after the referrer loses Pro ────────────────────────────
//
// Referee B signs up with Pro referrer A's code (counted at signup). A loses Pro.
// B then joins a league: resolveReferralVoucherFields runs while A is non-Pro
// non-influencer, so referral.SplitBps returns 0 → the voucher carries referrer
// 0x0 / bps 0, no on-chain accrual fires, pending is unchanged and
// current_split_bps reads 0. referees_count stays at 1 (the signup link).
Deno.test("API - #155 attribution stops after referrer loses pro", async () => {
	// 1. Pro referrer A; referee B signs up with A's code while A is Pro.
	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "referrer A must register");
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeA = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeA !== null, "Pro referrer must have a code");

	const bApi = new apilib.Api(config.BASE_URL);
	const refereeB = await utils.randUserWithReferrer(bApi, codeA!);
	assert(refereeB !== null && refereeB !== undefined, "referee B must register with A's code");

	// 2. A loses Pro BEFORE B joins → resolution will compute split=0.
	utils.assertResponse(await aApi.removePro(), STATUS_CODE.OK);

	const beforeJoin = await aApi.getReferralStatus();
	utils.assertResponse(beforeJoin, STATUS_CODE.OK);
	assertEquals(beforeJoin.data!.referees_count, 1, "B's signup link counts regardless of Pro");
	const pendingBeforeJoin = beforeJoin.data!.pending_amount;

	// 3. A creates a league (wallet #0); B joins (wallet #4). Distinct referrer
	//    wallet (#0) so seeding A's wallet_address here does NOT collide with the
	//    accrual scenarios' GetByWallet targets. No accrual fires anyway (A is
	//    non-Pro non-influencer → resolution yields 0x0), so the referee wallet is
	//    immaterial; #4 is reused only as a funded join wallet.
	const create = await utils.createLeague(aApi, { wallet_address: HARDHAT_0_ADDR });
	utils.assertResponse(create, STATUS_CODE.Created);
	const join = await utils.joinLeague(bApi, create.data!.league_id!, undefined, {
		wallet_address: HARDHAT_4_ADDR,
	});
	utils.assertResponse(join, STATUS_CODE.OK);

	// 4. Give the scheduler a moment to (not) attribute, then assert frozen.
	//    We EXPECT no change, so we assert stability after a short wait.
	await new Promise((r) => setTimeout(r, 1500));
	const after = await aApi.getReferralStatus();
	utils.assertResponse(after, STATUS_CODE.OK);
	assertEquals(after.data!.referees_count, 1, "referees_count unchanged (still the one signup link)");
	assertEquals(after.data!.pending_amount, pendingBeforeJoin, "pending must NOT grow while frozen");
	assertEquals(after.data!.current_split_bps, 0, "split must be 0 for a non-Pro non-influencer");
});

// ─── attribution resumes after the referrer regains Pro ────────────────────────
//
// Continues the freeze scenario: A regains Pro (reusing the SAME preserved code),
// a fresh referee C signs up with that code and joins a league. Attribution now
// runs while A is Pro → the on-chain accrual fires, pending grows and
// current_split_bps reads 3000 (<10 referees). Proves the code thaws on the same
// preserved code. A must have a resolvable on-chain wallet (#3) for the referrer
// field to be baked into C's voucher, so A joins a throwaway league first.
Deno.test("API - #155 attribution resumes after referrer regains pro", async () => {
	// 1. Pro referrer A with a code; capture it.
	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "referrer A must register");
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeWhilePro = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeWhilePro !== null, "Pro referrer must have a code");

	// 2. Lose Pro (code freezes, preserved), then regain Pro (code thaws).
	utils.assertResponse(await aApi.removePro(), STATUS_CODE.OK);
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeAfterRegain = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assertEquals(codeAfterRegain, codeWhilePro, "regaining Pro must reuse the SAME preserved code");

	// 3. Seed A's on-chain wallet (#9) so resolution can bake A in as referrer.
	//    Distinct referrer/referee wallets (#9/#4) keep GetByWallet(#9) pointing at
	//    THIS scenario's A (see the wallet-allocation note above).
	const seedCreatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(seedCreatorApi);
	const seedLeague = await utils.createLeague(seedCreatorApi, { wallet_address: HARDHAT_4_ADDR });
	utils.assertResponse(seedLeague, STATUS_CODE.Created);
	const seedJoin = await utils.joinLeague(aApi, seedLeague.data!.league_id!, undefined, {
		wallet_address: HARDHAT_9_ADDR,
	});
	utils.assertResponse(seedJoin, STATUS_CODE.OK);

	// Isolate #9 to this A so GetByWallet resolves to A (see isolateWalletToUser).
	await utils.isolateWalletToUser(HARDHAT_9_ADDR, referrerA!.privy_user_id);

	const before = await aApi.getReferralStatus();
	utils.assertResponse(before, STATUS_CODE.OK);
	const pendingBefore = before.data!.pending_amount;

	// 4. Fresh referee C signs up with the (now-active) code and joins A's league.
	const cApi = new apilib.Api(config.BASE_URL);
	const refereeC = await utils.randUserWithReferrer(cApi, codeAfterRegain!);
	assert(refereeC !== null && refereeC !== undefined, "referee C must register with the thawed code");

	const create = await utils.createLeague(aApi, { wallet_address: HARDHAT_9_ADDR });
	utils.assertResponse(create, STATUS_CODE.Created);
	const join = await utils.joinLeague(cApi, create.data!.league_id!, undefined, {
		wallet_address: HARDHAT_4_ADDR,
	});
	utils.assertResponse(join, STATUS_CODE.OK);

	// 5. Poll until the on-chain accrual mirrors (pending grows).
	const deadline = Date.now() + 8000;
	let after = await aApi.getReferralStatus();
	while (Date.now() < deadline) {
		after = await aApi.getReferralStatus();
		if (after.error === null && BigInt(after.data!.pending_amount) > BigInt(pendingBefore)) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	utils.assertResponse(after, STATUS_CODE.OK);
	assert(
		BigInt(after.data!.pending_amount) > BigInt(pendingBefore),
		"pending must grow after Pro is regained (attribution resumed)",
	);
	assertEquals(after.data!.referees_count, 1, "exactly one referee (C) signed up with the code");
	assertEquals(after.data!.current_split_bps, 3000, "Pro user, <10 referees → 3000");
});

// ─── influencer attributes with no Pro (split=5000) ────────────────────────────
//
// An influencer (never Pro) referrer's code both functions at signup AND
// attributes on-chain at the influencer rate (5000 bps), independent of Pro.
Deno.test("API - #155 influencer attributes with no pro", async () => {
	// 1. Plain user → influencer ON (auto-issues a code), never Pro.
	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "influencer referrer must register");
	await devSetInfluencer(aApi, referrerA!.privy_user_id, true);
	const codeA = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeA !== null, "influencer ON must auto-issue a code");

	// 2. Seed A's on-chain wallet (#2) so resolution can bake A in as referrer.
	//    Distinct referrer/referee wallets (#2/#1) keep GetByWallet(#2) pointing at
	//    THIS scenario's A (see the wallet-allocation note above).
	const seedCreatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(seedCreatorApi);
	const seedLeague = await utils.createLeague(seedCreatorApi, { wallet_address: HARDHAT_1_ADDR });
	utils.assertResponse(seedLeague, STATUS_CODE.Created);
	const seedJoin = await utils.joinLeague(aApi, seedLeague.data!.league_id!, undefined, {
		wallet_address: HARDHAT_2_ADDR,
	});
	utils.assertResponse(seedJoin, STATUS_CODE.OK);

	// Isolate #2 to this A so GetByWallet resolves to A (see isolateWalletToUser).
	await utils.isolateWalletToUser(HARDHAT_2_ADDR, referrerA!.privy_user_id);

	// 3. Referee signs up with the influencer code and joins A's league.
	const bApi = new apilib.Api(config.BASE_URL);
	const refereeB = await utils.randUserWithReferrer(bApi, codeA!);
	assert(refereeB !== null && refereeB !== undefined, "referee must register with influencer code");

	const create = await utils.createLeague(aApi, { wallet_address: HARDHAT_2_ADDR });
	utils.assertResponse(create, STATUS_CODE.Created);
	const join = await utils.joinLeague(bApi, create.data!.league_id!, undefined, {
		wallet_address: HARDHAT_1_ADDR,
	});
	utils.assertResponse(join, STATUS_CODE.OK);

	// 4. Poll until the on-chain accrual mirrors; influencer split is 5000.
	const deadline = Date.now() + 8000;
	let after = await aApi.getReferralStatus();
	while (Date.now() < deadline) {
		after = await aApi.getReferralStatus();
		if (after.error === null && BigInt(after.data!.pending_amount) > 0n) break;
		await new Promise((r) => setTimeout(r, 100));
	}
	utils.assertResponse(after, STATUS_CODE.OK);
	assertEquals(after.data!.is_influencer, true);
	assert(BigInt(after.data!.pending_amount) > 0n, "influencer must accrue pending with no Pro");
	assertEquals(after.data!.current_split_bps, 5000, "influencer split is 5000 regardless of Pro");
});

// ─── influencer attributes WITHOUT ever joining/creating ────────────────────────
//
// An influencer who promotes referral links but NEVER joins or creates a league
// has NO on-chain participation, so a resolution ladder of stored wallet →
// participation wallet → 0x0 would yield 0x0 and the referee's apply would bake
// in NO referrer. The Privy embedded wallet is the canonical
// users.wallet_address, populated WITHOUT any chain activity; the dev seam
// POST /dev/user/wallet (devSetWallet) stands in for that Privy populate here.
//
// Scenario: influencer A is assigned a known anvil wallet (#7) via the dev seam
// and NEVER joins/creates. Referee B signs up with A's influencer code and joins a
// league created by an UNRELATED user. Assert:
//   - B's join voucher carries referrer = A's wallet (lowercased) + bps = 5000,
//   - GET /referrals/me pending for A == expectedAccrual(entryFee, 5000),
//   - on-chain referralClaimable(A) grew by exactly that amount (delta),
//   - top-up + on-chain claimReferral(A) mirrors pending → claimed.
//
// Wallet allocation (see the per-scenario note at the top of the file): A uses #7
// purely as its CANONICAL referrer wallet — A never sends a tx from it, so there is
// no nonce contention with Scenario B's referee use of #7; referralClaimable(#7) is
// driven only by referral accrual (referees never accrue), so the delta is this
// scenario's alone. The unrelated league creator uses #3 (create needs no USDT and
// does NOT persist wallet_address); B joins with #8. No pool funder is needed —
// accrual funds the pool atomically, matching Scenario B.
Deno.test("API - OREF-09 influencer-never-joins: referral accrues to Privy wallet without any league activity", async () => {
	const INFLUENCER_WALLET = HARDHAT_7_ADDR; // A's canonical (Privy-simulated) wallet — A never joins/creates
	const CREATOR_WALLET = HARDHAT_3_ADDR; // unrelated league creator (no USDT / no wallet persist)
	const REFEREE_WALLET = HARDHAT_8_ADDR; // B's funded join wallet

	// 1. Influencer A: plain user, never Pro, flip influencer ON (auto-issues a
	//    code). A is assigned a known on-chain wallet via the Privy-simulating dev
	//    seam — A NEVER joins or creates a league.
	const aApi = new apilib.Api(config.BASE_URL);
	const influencerA = await utils.randUser(aApi);
	assert(influencerA !== null && influencerA !== undefined, "influencer A must register");
	await devSetInfluencer(aApi, influencerA!.privy_user_id, true);
	const codeA = await utils.getUserReferralCode(influencerA!.privy_user_id);
	assert(codeA !== null, "influencer ON must auto-issue a referral_code");

		// Privy-fetch simulation: set A's canonical wallet_address WITHOUT any chain
		// activity (no join, no create). This is the path under test.
	await devSetWallet(aApi, INFLUENCER_WALLET);

	// Restore the prod 1:1 wallet↔user invariant so the scheduler's
	// GetByWallet(INFLUENCER_WALLET) resolves unambiguously to THIS A across the
	// suite's accumulated rows (mirrors the accrual scenario; see isolateWalletToUser).
	await utils.isolateWalletToUser(INFLUENCER_WALLET, influencerA!.privy_user_id);

	// 2. Referee B signs up with A's influencer code, then joins a league created by
	//    an UNRELATED user (proves A's referrer wallet was resolved from the canonical
	//    users.wallet_address, NOT from any participation of A's).
	const bApi = new apilib.Api(config.BASE_URL);
	const refereeB = await utils.randUserWithReferrer(bApi, codeA!);
	assert(refereeB !== null && refereeB !== undefined, "referee B must register with A's influencer code");

	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const league = await utils.createLeague(creatorApi, { wallet_address: CREATOR_WALLET });
	utils.assertResponse(league, STATUS_CODE.Created);

	// 3. B joins with the referrer-bearing voucher. The voucher must carry A's
	//    canonical wallet as referrer at the influencer split (5000), proving the
	//    resolution baked the split in from a never-joining influencer.
	// Declare B's ownership of REFEREE_WALLET (#8) — distinct
	// from A's INFLUENCER_WALLET (#7), so this does not trip the self-referral guard.
	await utils.devAddWallets(bApi, [REFEREE_WALLET]);
	// The voucher is issued (the API reads the wallet's on-chain nonce) and
	// submitted (the Gateway consumes it) under one per-wallet lock, as
	// utils.joinLeague does: other files drive this wallet under
	// `deno test --parallel`, and an interleaved voucher is InvalidNonce.
	const { joinResp, voucher, entryFeeAtomic, expected, owedBefore, contractLeagueId } = await utils.withWalletVoucherLock(REFEREE_WALLET, async () => {
		const joinResp = await bApi.joinLeague(league.data!.league_id!, {
			captain: "bitcoin",
			players: ["ethereum", "solana", "cardano", "ripple"],
			reserves: [],
			wallet_address: REFEREE_WALLET,
			entry_code: utils.entryCodeFor(league.data!.league_id!),
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
		const voucher = joinResp.data!.voucher;
		assertEquals(
			(voucher.referrer as string).toLowerCase(),
			INFLUENCER_WALLET.toLowerCase(),
			"join voucher must carry referrer = the never-joining influencer's canonical wallet",
		);
		assertEquals(String(voucher.referralBps), String(INFLUENCER_SPLIT_BPS), "join voucher must carry the influencer split (5000 bps)");

		const entryFeeAtomic = BigInt(voucher.expectedValue);
		const expected = expectedAccrual(entryFeeAtomic, INFLUENCER_SPLIT_BPS);
		assert(expected > 0n, "expected influencer accrual must be > 0");

		// Capture on-chain owed BEFORE this apply — referralClaimable accumulates across
		// runs (persistent chain state), so we assert the DELTA this apply adds.
		const owedBefore = await chain.referralClaimable(INFLUENCER_WALLET);

		// Submit the apply on-chain (approve + applyLeague) from B's wallet, then confirm.
		const contractLeagueId = BigInt(voucher.leagueId);
		await chain.execApplyLeague(voucher, contractLeagueId, utils.getPrivateKey(REFEREE_WALLET));
		return { joinResp, voucher, entryFeeAtomic, expected, owedBefore, contractLeagueId };
	});
	const confirm = await bApi.confirmParticipation(league.data!.league_id!);
	assert(confirm.error === null, `B participation confirmation failed: ${confirm.error}`);

	// 4. The scheduler mirrors ReferralAccrued asynchronously — poll until pending
	//    reflects the chain amount.
	const accrued = await pollPendingAbove(aApi, 0n);
	assertEquals(
		BigInt(accrued.pending_amount),
		expected,
		"mirrored pending must equal the on-chain influencer accrual (ownerFee * 5000 / 10000)",
	);
	assertEquals(accrued.is_influencer, true, "A is an influencer");
	assertEquals(accrued.current_split_bps, Number(INFLUENCER_SPLIT_BPS), "influencer split is 5000 regardless of Pro");
	assertEquals(accrued.referees_count, 1, "A referred exactly one user (B)");

	// Chain truth: this apply added exactly `expected` to A's on-chain owed (delta).
	const owedAfter = await chain.referralClaimable(INFLUENCER_WALLET);
	assertEquals(
		owedAfter - owedBefore,
		expected,
		"on-chain referralClaimable(influencer) must increase by exactly the accrued amount",
	);

	// 5. Claim path: A self-claims on-chain (#7 is ETH-funded for gas). Pending must
	//    drain to claimed. No pool top-up — the Gateway funds _referralPool
	//    atomically from the owner fee as the accrual happens, so the claim is
	//    solvent by construction.
	const pending = BigInt(accrued.pending_amount);
	await chain.claimReferral(utils.getPrivateKey(INFLUENCER_WALLET));

		// On-chain owed drains to 0 immediately under automining.
	const owedAfterClaim = await chain.referralClaimable(INFLUENCER_WALLET);
	assertEquals(owedAfterClaim, 0n, "on-chain referralClaimable(influencer) must be 0 after claim");

	// The scheduler mirrors ReferralClaimed asynchronously — poll for claimed.
	const claimed = await pollClaimedAbove(aApi, 0n);
	assertEquals(BigInt(claimed.claimed_amount), pending, "mirrored claimed must equal the claimed amount");
	assertEquals(claimed.pending_amount, "0", "pending must drain to 0 after the on-chain claim mirrors");
});

// ─── GET /referrals/me/referees zero-state ─────────────────────────────────────
//
// A fresh user who has referred nobody gets 200 with an empty array (never null,
// never 404). Mirrors the zero-state contract for the count endpoint.
Deno.test("API - #134 referees zero-state: user who referred nobody gets empty array", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user !== null && user !== undefined, "fresh user fixture must register cleanly");

	const resp = await api.getReferees();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data, []);
});

// ─── GET /referrals/me/referees populated + ordering + isolation ───────────────
//
// A Pro referrer A whose code is used by two referees (B then C) sees exactly
// those two users in GET /referrals/me/referees, newest-first (created_at DESC),
// with public profile fields round-tripped. A's list is isolated from an
// unrelated referrer D's (proves the query filters on referrer_user_id).
//
// No league join is needed: the referrer_user_id link is set at referee signup
// (randUserWithReferrer → POST /auth/register with referrer_code), independent
// of the on-chain attribution that drives earnings.
Deno.test("API - #134 referees populated: A sees both referees newest-first, isolated from other referrers", async () => {
	// 1. Pro referrer A with an auto-issued code.
	const aApi = new apilib.Api(config.BASE_URL);
	const referrerA = await utils.randUser(aApi);
	assert(referrerA !== null && referrerA !== undefined, "referrer A must register");
	utils.assertResponse(await aApi.becomePro(), STATUS_CODE.OK);
	const codeA = await utils.getUserReferralCode(referrerA!.privy_user_id);
	assert(codeA !== null, "Pro referrer must have an auto-issued referral_code");

	// 2. Two referees sign up with A's code (B first, then C). Distinct
	//    pfp_index values let us assert the public field round-trips.
	const refereeB = await utils.randUserWithReferrer(new apilib.Api(config.BASE_URL), codeA!, 1);
	const refereeC = await utils.randUserWithReferrer(new apilib.Api(config.BASE_URL), codeA!, 2);
	assert(refereeB !== null && refereeC !== null, "both referees must register with A's code");

	// 3. An unrelated Pro referrer D with their own referee — must NOT appear in A's list.
	const dApi = new apilib.Api(config.BASE_URL);
	const referrerD = await utils.randUser(dApi);
	utils.assertResponse(await dApi.becomePro(), STATUS_CODE.OK);
	const codeD = await utils.getUserReferralCode(referrerD!.privy_user_id);
	assert(codeD !== null, "referrer D must have a code");
	await utils.randUserWithReferrer(new apilib.Api(config.BASE_URL), codeD!, 3);

	// 4. A's referees: exactly B and C, public fields intact.
	const resp = await aApi.getReferees();
	utils.assertResponse(resp, STATUS_CODE.OK);
	const referees = resp.data!;
	assertEquals(referees.length, 2, "A referred exactly two users");

	const byId = new Map(referees.map((r) => [r.privy_user_id, r]));
	const gotB = byId.get(refereeB!.privy_user_id);
	const gotC = byId.get(refereeC!.privy_user_id);
	assert(gotB !== undefined, "referee B must be in A's referees");
	assert(gotC !== undefined, "referee C must be in A's referees");
	assertEquals(gotB!.username, refereeB!.username);
	assertEquals(gotC!.username, refereeC!.username);
	assertEquals(gotB!.pfp_index, 1);
	assertEquals(gotC!.pfp_index, 2);
	assert(gotB!.created_at instanceof Date, "created_at must coerce to a Date");

	// 4b. Activity summary: B and C have never joined a league, so xp,
	// leagues_played and total_volume must all read 0 — not be omitted, and
	// not error on the volume batch's map-miss path.
	assertEquals(gotB!.xp, 0, "fresh referee has 0 xp");
	assertEquals(gotB!.leagues_played, 0, "fresh referee has played 0 leagues");
	assertEquals(gotB!.total_volume, 0, "fresh referee with no joins has 0 volume");
	assertEquals(gotC!.xp, 0);
	assertEquals(gotC!.leagues_played, 0);
	assertEquals(gotC!.total_volume, 0);

	// 5. Ordering: newest-first by created_at (C registered after B).
	assert(
		referees[0].created_at.getTime() >= referees[1].created_at.getTime(),
		"referees must be ordered created_at DESC",
	);
});

// ─── GET /auth/referral/verify — pre-registration referral-code check ──────────
//
// The verify endpoint shares checkReferrerCode (api/handlers/referral_verify.go)
// with POST /auth/register, so a valid:true result GUARANTEES registration
// accepts the code, and valid:false `reason`s mirror register's 400 strings
// exactly. These tests cover the standalone behavior AND that parity. Verify is
// PUBLIC (mw.Optional) — callable with no auth so a bad code surfaces before
// Privy login. Most tests below still authenticate (an authed caller is a
// superset of an anonymous one); the anonymous case is covered explicitly.

/** Authenticated-but-unregistered caller (JWT set, no users row) — a superset of the anonymous case. */
async function newAuthedApi(): Promise<apilib.Api> {
	const api = new apilib.Api(config.BASE_URL);
	await createTestUser(api);
	return api;
}

Deno.test("API - verify: active pro referrer's code is valid and echoes the username", async () => {
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	utils.assertResponse(await refApi.becomePro(), STATUS_CODE.OK);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "Pro referrer must have an auto-issued referral_code");

	const resp = await (await newAuthedApi()).verifyReferralCode(code!);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.valid, true);
	assertEquals(resp.data!.reason, null);
	assertEquals(resp.data!.referrer_username, referrer!.username);

	// Parity: a valid:true code is accepted by registration (201).
	const reg = await rawRegisterWithReferrer(new apilib.Api(config.BASE_URL), code!);
	utils.assertResponse(reg, STATUS_CODE.Created);
});

Deno.test("API - verify: influencer code (never pro) is valid", async () => {
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	await devSetInfluencer(refApi, referrer!.privy_user_id, true);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "influencer ON must auto-issue a referral_code");

	const resp = await (await newAuthedApi()).verifyReferralCode(code!);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.valid, true);
	assertEquals(resp.data!.referrer_username, referrer!.username);
});

Deno.test("API - verify: frozen code is invalid with reason referrer_code_frozen (matches register)", async () => {
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	utils.assertResponse(await refApi.becomePro(), STATUS_CODE.OK);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "Pro referrer must have an auto-issued referral_code");
	utils.assertResponse(await refApi.removePro(), STATUS_CODE.OK); // code freezes (REF-04)

	const resp = await (await newAuthedApi()).verifyReferralCode(code!);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.valid, false);
	assertEquals(resp.data!.reason, "referrer_code_frozen");
	assertEquals(resp.data!.referrer_username, null);

	// Parity: register with the same frozen code returns 400 with the same reason.
	const reg = await rawRegisterWithReferrer(new apilib.Api(config.BASE_URL), code!);
	utils.assertResponse(reg, STATUS_CODE.BadRequest);
	assertEquals(reg.error, "referrer_code_frozen");
});

Deno.test("API - verify: codes with no live referrer are refused with a reason", async () => {
	// "23456789" is 8-char Crockford-32 with no I/L/O/U: a valid shape that is
	// astronomically unlikely to exist. The anonymous row proves verify is public,
	// so a bad code surfaces before Privy login and never as a 401.
	const cases: { name: string; anonymous?: boolean; code: string; status: number; reason?: string; error?: string }[] = [
		{ name: "well-shaped, unregistered", code: "23456789", status: STATUS_CODE.OK, reason: "unknown_referrer_code" },
		{ name: "malformed (wrong length)", code: "ABC", status: STATUS_CODE.OK, reason: "invalid_referrer_code" },
		{ name: "blank", code: "", status: STATUS_CODE.BadRequest, error: "code_required" },
		{ name: "anonymous caller", anonymous: true, code: "23456789", status: STATUS_CODE.OK, reason: "unknown_referrer_code" },
	];
	for (const c of cases) {
		const api = c.anonymous ? new apilib.Api(config.BASE_URL) : await newAuthedApi();
		const resp = await api.verifyReferralCode(c.code);
		assertEquals(resp.status, c.status, `${c.name}: status ${resp.status}: ${resp.error}`);
		if (c.error !== undefined) {
			assertEquals(resp.error, c.error, `${c.name}: error`);
			continue;
		}
		assertEquals(resp.data!.valid, false, `${c.name}: valid`);
		assertEquals(resp.data!.reason, c.reason, `${c.name}: reason`);
		assertEquals(resp.data!.referrer_username, null, `${c.name}: referrer_username`);
	}
});

// ─── a referrer added after sign-up (POST /users/self/referrer) ─────────────────
//
// Sign-up is open, so a player can register with no code and add one later.
// The real database is what this exercises: the set-once UPDATE guard and the
// referrer's referee list.
function setReferrer(api: apilib.Api, code: string) {
	return api.request<"BadRequest" | "Conflict" | "NotFound" | "Unauthorized", "OK", { referrer_username: string }>(
		"/users/self/referrer",
		{ method: "POST", body: JSON.stringify({ code }) },
	);
}

function getSelf(api: apilib.Api) {
	return api.request<"Unauthorized" | "NotFound", "OK", apilib.User>("/users/self");
}

Deno.test("API - set referrer: a player with no code adds one once, and the referrer sees them", async () => {
	const refApi = new apilib.Api(config.BASE_URL);
	const referrer = await utils.randUser(refApi);
	assert(referrer !== null && referrer !== undefined, "referrer must register");
	await devSetInfluencer(refApi, referrer!.privy_user_id, true);
	const code = await utils.getUserReferralCode(referrer!.privy_user_id);
	assert(code !== null, "influencer ON must auto-issue a referral_code");

	const playerApi = new apilib.Api(config.BASE_URL);
	const player = await utils.randUser(playerApi);
	assert(player !== null && player !== undefined, "player must register without a code");

	const before = await getSelf(playerApi);
	utils.assertResponse(before, STATUS_CODE.OK);
	assertEquals(before.data!.has_referrer, false);

	const set = await setReferrer(playerApi, code!.toLowerCase());
	utils.assertResponse(set, STATUS_CODE.OK);
	assertEquals(set.data!.referrer_username, referrer!.username);

	const after = await getSelf(playerApi);
	utils.assertResponse(after, STATUS_CODE.OK);
	assertEquals(after.data!.has_referrer, true);

	const referees = await refApi.getReferees();
	utils.assertResponse(referees, STATUS_CODE.OK);
	assert(
		referees.data!.some((r) => r.privy_user_id === player!.privy_user_id),
		"referrer must see the late referee",
	);

	// Set once: a second code, even a valid one, is refused.
	const again = await setReferrer(playerApi, code!);
	utils.assertResponse(again, STATUS_CODE.Conflict);
	assertEquals(again.error, "referrer_already_set");
});

Deno.test("API - set referrer: the caller's own code is refused", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const me = await utils.randUser(api);
	assert(me !== null && me !== undefined, "user must register");
	await devSetInfluencer(api, me!.privy_user_id, true);
	const code = await utils.getUserReferralCode(me!.privy_user_id);
	assert(code !== null, "influencer ON must auto-issue a referral_code");

	const resp = await setReferrer(api, code!);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
	assertEquals(resp.error, "self_referral");
});
