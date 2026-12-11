import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals, assertExists } from "@std/assert";

import * as apilib from "./client.ts";

import * as chain from "./chain.ts";
import * as config from "./config.ts";
import * as db from "./db.ts";
import * as utils from "./utils.ts";

/**
 * The money OUT, end to end: a paid league is played, distribute() writes the
 * player's prize into the Gateway, the indexer turns `PrizeDistributed` into a
 * league_rewards row, the player calls `claim()`, and the indexer's `Claimed`
 * handler settles the row.
 *
  * `referral_test.ts` exercises `claimReferral()`, which is a DIFFERENT
  * accumulator with a different funding
 * model (the referral pool is credited out of the owner fee at apply time);
 * prize money lands via `distribute()` and is the half a winner actually cares
 * about. A regression here is a player who cannot be paid.
 *
 * ─── Wallet isolation ────────────────────────────────────────────────────────
 * This file owns anvil account **#11**, which no other test file touches.
 * That matters because the Gateway enforces a strict per-address voucher nonce
 * (InvalidNonce), so two files transacting from one wallet under
 * `deno test --parallel` fail each other's creates and joins.
 *
 * #11 is outside the ten accounts `script/DeployLocal.s.sol` seeds, so it
 * starts with neither ETH nor USDC. Both are provisioned below —
 * `anvil_setBalance` for gas and the mock token's unrestricted `mint` for the
 * entry fee. Buying isolation with two setup calls is a far better trade than
  * sharing a contended wallet, which is what the wallet-map comments in
  * `utils.ts` are about.
 */

const TEST_COINS = [
	"bitcoin",
	"ethereum",
	"solana",
	"cardano",
	"ripple",
	"polkadot",
	"dogecoin",
	"litecoin",
	"tron",
	"stellar",
];

const WALLET = "0x71be63f3384f5fb98995898a86b02fb2426c5788"; // anvil #11
const WALLET_KEY = utils.getPrivateKey(WALLET);

/** Entry fee in CENTS, as the API takes it. $5.00. */
const ENTRY_FEE_CENTS = 500;
/** Plenty of headroom over the entry fee, in atomic units (6dp). */
const TOKEN_SEED = 1_000_000_000n; // 1,000 USDC

await chain.ensureEthBalance(WALLET);
await chain.mintPaymentToken(WALLET_KEY, TOKEN_SEED);

utils.useCreateWallet(WALLET);
utils.useJoinWallet(WALLET);

/**
 * Build the league's leaderboard and submit `distribute()` on-chain — the same
 * scheduler dev seam `global_leaderboard_test.ts` and `dev.ts` drive. The HTTP
 * call returns once the DB rows are written; the on-chain distribute and the
 * indexer that follows it are asynchronous, which is what the polls below are
 * for.
 */
async function buildLeaderboardAndDistribute(leagueId: string): Promise<void> {
	const resp = await fetch(`${config.MOCK_BASE_URL}/leaderboard/${leagueId}`, {
		method: "POST",
	});
	// Always consume the body — Deno's leak detector flags an unread response
	// body, and the leak bleeds into subsequent tests.
	const body = await resp.text();
	if (!resp.ok) {
		throw new Error(`distribute failed for league ${leagueId}: ${resp.status} ${body}`);
	}
}

/** Poll the CHAIN until this wallet is owed something, or time out. */
async function pollClaimableAbove(floor: bigint, timeoutMs = 15000): Promise<bigint> {
	const deadline = Date.now() + timeoutMs;
	let owed = await chain.getClaimable(WALLET);
	while (Date.now() < deadline) {
		owed = await chain.getClaimable(WALLET);
		if (owed > floor) return owed;
		await new Promise((r) => setTimeout(r, 150));
	}
	return owed;
}

/** Poll GET /leagues/:id/rewards until it answers 200 with a row, or time out. */
async function pollRewardRow(
	api: apilib.Api,
	leagueId: string,
	timeoutMs = 15000,
): Promise<apilib.LeagueReward | null> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const resp = await api.getLeagueReward(leagueId);
		if (resp.error === null && resp.data !== null) return resp.data;
		await new Promise((r) => setTimeout(r, 150));
	}
	return null;
}

/** Poll the same endpoint until the indexer has marked the row claimed. */
async function pollRewardClaimed(
	api: apilib.Api,
	leagueId: string,
	timeoutMs = 15000,
): Promise<apilib.LeagueReward | null> {
	const deadline = Date.now() + timeoutMs;
	let last: apilib.LeagueReward | null = null;
	while (Date.now() < deadline) {
		const resp = await api.getLeagueReward(leagueId);
		if (resp.error === null && resp.data !== null) {
			last = resp.data;
			if (last.claimed) return last;
		}
		await new Promise((r) => setTimeout(r, 150));
	}
	return last;
}

/**
 * A paid league with this file's wallet as its single participant. One
 * participant is deliberate: `AlreadyInLeague()` is per-league per-address, so
 * a second entry would need a second wallet and a second nonce sequence — and
 * a lone participant still takes rank 1 and the whole payable pool, which is
 * all this test needs to have money to claim.
 */
async function setupPaidLeague(): Promise<{ api: apilib.Api; leagueId: string; userId: string }> {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const leagueResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: WALLET,
		entry_fee: ENTRY_FEE_CENTS,
		// distribute() and claim() serve legacy leagues only, which live leagues
		// still are; the dev stack can still create one.
		dev_legacy_settlement: true,
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, {
		wallet_address: WALLET,
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	return { api, leagueId, userId: user!.privy_user_id };
}

// ─── The money out ───────────────────────────────────────────────────────────

Deno.test("API - prize claim: distribute -> reward row -> claim() -> row settled", async () => {
	const before = await chain.getClaimable(WALLET);

	const { api, leagueId } = await setupPaidLeague();
	await buildLeaderboardAndDistribute(leagueId);

	// 1. The chain is the source of truth for what is owed.
	const owed = await pollClaimableAbove(before);
	assert(
		owed > before,
		`distribute() credited nothing on-chain: getClaimable stayed at ${before}`,
	);

	// 2. The indexer turns PrizeDistributed into a league_rewards row. Until it
	//    does, the endpoint answers 202 (pending) — never a wrong number.
	const row = await pollRewardRow(api, leagueId);
	assertExists(row, "no reward row appeared for the winner after distribute()");
	assertEquals(row!.claimed, false, "a freshly distributed reward must not read as claimed");
	assertEquals(row!.claimed_at, null);
	assertEquals(row!.claimed_tx_hash, null);

	// The row's amount is the on-chain credit, atomic units both sides. (Equal
	// rather than "close": this is money, and a rounding drift between the
	// contract and the API row is exactly the bug worth failing on.)
	assertEquals(
		BigInt(row!.amount_usdt),
		owed - before,
		"the API's reward row disagrees with the Gateway about the amount",
	);

	// 3. The claim itself — the transaction the app sends.
	await chain.claim(WALLET_KEY);

	// The accumulator is drained all-or-nothing; there is no partial claim.
	assertEquals(
		await chain.getClaimable(WALLET),
		0n,
		"claim() left a balance behind — it must drain the whole accumulator",
	);

	// 4. The indexer's Claimed handler settles the row.
	const settled = await pollRewardClaimed(api, leagueId);
	assertExists(settled, "reward row vanished after the claim");
	assertEquals(settled!.claimed, true, "the reward row was never marked claimed");
	assertExists(settled!.claimed_at, "a claimed reward must carry claimed_at");
	assertExists(settled!.claimed_tx_hash, "a claimed reward must carry its tx hash");
	assert(
		settled!.claimed_tx_hash!.startsWith("0x"),
		`claimed_tx_hash is not a hash: ${settled!.claimed_tx_hash}`,
	);

	// 5. A second claim cannot happen. This is the assumption the app's
	//    preflight rests on: core's `runClaim` reads `getClaimable()` and
	//    refuses with `nothing_to_claim` rather than sending — which is a
	//    courtesy unless the contract really would reject the send. It does.
	//
	//    Asserted here rather than in its own Deno.test so it does not depend
	//    on this test having run first to drain the balance.
	let secondClaimReverted = false;
	try {
		await chain.claim(WALLET_KEY);
	} catch {
		secondClaimReverted = true;
	}
	assert(
		secondClaimReverted,
		"claim() on a drained accumulator must revert (NothingToClaim), not succeed",
	);
});

// ─── The winners reveal ──────────────────────────────────────────────────────

/**
 * The reveal hides a finished league on every device, so the API holds it.
 * It reuses this file's paid league setup because a join needs a wallet that
 * no other file uses. The league ends by SQL: waiting for a real end is a week.
 */
Deno.test("API - reveal: recorded once, for a participant of an ended league", async () => {
	const { api, leagueId } = await setupPaidLeague();
	const stampQuery = `SELECT revealed_at FROM league_participants WHERE league_id = '${leagueId}'`;

	const fresh = await api.getLeague(leagueId);
	utils.assertResponse(fresh, STATUS_CODE.OK);
	assertEquals(fresh.data!.revealed, false, "a joined league must not start revealed");

	// A running league has no result to reveal.
	utils.assertResponse(await api.revealLeague(leagueId), STATUS_CODE.Conflict);
	assertEquals(await db.psql(stampQuery), "", "a refused reveal wrote revealed_at");

	// The league is private, so an outsider does not learn that it exists.
	const outsider = new apilib.Api(config.BASE_URL);
	await utils.randUser(outsider);
	utils.assertResponse(await outsider.revealLeague(leagueId), STATUS_CODE.NotFound);

	await db.psql(
		`UPDATE leagues SET enrollment_start = now() - interval '3 hours', enrollment_end = now() - interval '2 hours', start_time = now() - interval '2 hours', end_time = now() - interval '1 hour' WHERE id = '${leagueId}'`,
	);

	utils.assertResponse(await api.revealLeague(leagueId), STATUS_CODE.NoContent);
	const stamp = await db.psql(stampQuery);
	assert(stamp !== "", "the reveal wrote no revealed_at");

	// The card and the notification both open the reveal, so a repeat is normal.
	utils.assertResponse(await api.revealLeague(leagueId), STATUS_CODE.NoContent);
	assertEquals(await db.psql(stampQuery), stamp, "a repeat reveal moved revealed_at");

	const detail = await api.getLeague(leagueId);
	assertEquals(detail.data!.revealed, true, "GET /leagues/:id does not report the reveal");
	const list = await api.getLeagues();
	assertEquals(
		list.data!.find((league) => league.id === leagueId)?.revealed,
		true,
		"GET /leagues does not report the reveal",
	);
	const dashboard = await api.getDashboardLeagues();
	utils.assertResponse(dashboard, STATUS_CODE.OK);
	assert(
		dashboard.data!.some((league) => league.id === leagueId),
		"ended=joined dropped an ended league the viewer joined",
	);
});
