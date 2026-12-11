// Paid-PRO badge purchase path.
//
// End-to-end flow under test:
//
//   1. Deployer (anvil #0, admin) seeds the contract's _proPrice via
//      setProPrice — the local Gateway starts with _proPrice == 0, so the
//      GET /pro/price endpoint returns 503 pro_purchase_not_configured until
//      this seed runs.
//   2. User registers, calls POST /pro/purchase/init to bind their Privy
//      identity to a buyer wallet (writes pending_pro_purchases).
//   3. The same wallet approves the Gateway, then calls buyPRO.
//   4. The scheduler observes ProBought, confirms pending -> pro_purchases,
//      and awards the PRO badge via ClaimBadgeAtomicWithReferralCode.
//
// The chain is shared across tests in the same restart, so PRO-01
// (which seeds the price) and the cases that depend on _proPrice > 0 must
// either run first or assume the seed already happened. PRO-02 documents
// the assertion for the no-seed window.

import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as chain from "./chain.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

// 100 USDC at 6 decimals.
const PRO_PRICE = 100_000_000n;

// anvil #9 — buyer wallet used by PRO-03/04. Isolated from leagues_test.ts
// (which uses #1) and global_leaderboard_test.ts (which creates with #3 and
// joins with #10-#12) to prevent Gateway nonce collisions under --parallel.
// Wallet #9 is USDT-funded by the deploy script.
const BUYER_WALLET   = "0xa0Ee7A142d267C1f36714E4a8F75612F20a79720"; // Hardhat #9
// anvil #2 — used by PRO-05 to exercise the no-pending-row branch.
// PRO-05 only calls injectProBought (a mock API call, not a chain tx), so
// wallet #2's on-chain nonce is never touched and no collision occurs.
const ORPHAN_WALLET  = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC"; // Hardhat #2

async function psqlScalar(query: string): Promise<string> {
	return await psql(query);
}

async function injectProBought(body: { wallet: string; amount: string; tx_hash: string; block_number?: number }): Promise<Response> {
	return await fetch(`${config.MOCK_BASE_URL}/sync/pro-bought`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify(body),
	});
}

// Long-poll getStreak until claimed_badge=="pro" or timeout. The scheduler's
// ProBought subscription + ConfirmFromPending + ClaimBadgeAtomic chain is
// async; in practice it lands in <1s locally, but tests need a bounded
// wait. 15s mirrors the existing confirmParticipation budget.
async function pollUntilPro(api: apilib.Api, timeoutMs = 15_000): Promise<boolean> {
	const start = Date.now();
	while (Date.now() - start < timeoutMs) {
		const resp = await api.getStreak();
		if (resp.error === null && resp.data?.claimed_badge === "pro") {
			return true;
		}
		await new Promise((r) => setTimeout(r, 250));
	}
	return false;
}

// ─── PRO-01 — GET /pro/price after admin seeds the contract ─────────────────
//
// Seeds the contract's _proPrice via setProPrice (admin = anvil #0 = the
// deployer) and verifies the public endpoint surfaces it.
//
// All later tests assume _proPrice > 0 in the same chain session.
Deno.test("API - paid PRO 01: setProPrice + GET /pro/price returns configured price", async () => {
	await chain.execSetProPrice(PRO_PRICE, config.WALLET_0_KEY);

	const api = new apilib.Api(config.BASE_URL);
	const resp = await api.getProPrice();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.price, PRO_PRICE.toString());
	assertEquals(resp.data!.token_decimals, 6);
	assertEquals(resp.data!.price_decimal, "100.000000");
});

// ─── PRO-03 — happy path: init -> approve -> buyPRO -> ProBought -> badge ───
//
// Full flow with a real on-chain tx. Asserts (a) the streak endpoint shows
// claimed_badge=pro, (b) pro_purchases has a row keyed on the tx_hash, and
// (c) the pending_pro_purchases row was consumed.
Deno.test("API - paid PRO 03: happy path init+approve+buyPRO awards PRO", async () => {
	// Make sure proPrice is seeded (idempotent — setProPrice on the same
	// value is a no-op effect-wise; the contract emits ProPriceUpdated but
	// the backend doesn't subscribe to it today).
	await chain.execSetProPrice(PRO_PRICE, config.WALLET_0_KEY);

	const api  = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user, "user registration failed");

		// Declare ownership of BUYER_WALLET via the dev seam —
		// without this, requireWalletOwnership 403s the init below.
	await utils.devAddWallets(api, [BUYER_WALLET]);

	// 1. Init pending row.
	const init = await api.initProPurchase(BUYER_WALLET);
	utils.assertResponse(init, STATUS_CODE.OK);
	assertEquals(init.data!.amount, PRO_PRICE.toString());
	assertEquals(init.data!.gateway_address.toLowerCase(), chain.GATEWAY_ADDRESS.toLowerCase());
	assertEquals(init.data!.token_address.toLowerCase(),   chain.TOKEN_ADDRESS.toLowerCase());

	// 2. Approve gateway + buyPRO using wallet #9 key.
	await chain.execApprove(chain.GATEWAY_ADDRESS, PRO_PRICE, config.WALLET_9_KEY);
	await chain.execBuyPRO(PRO_PRICE, config.WALLET_9_KEY);

	// 3. Wait for the scheduler's ProBought handler to land.
	const becamePro = await pollUntilPro(api);
	assert(becamePro, "user did not become PRO within timeout");

	// 4. DB invariants.
	const proRows = await psqlScalar(
		`SELECT COUNT(*) FROM pro_purchases WHERE user_id = '${user!.privy_user_id}'`,
	);
	assertEquals(proRows, "1", "expected exactly one pro_purchases row");

	const pendingRows = await psqlScalar(
		`SELECT COUNT(*) FROM pending_pro_purchases WHERE LOWER(wallet_address) = LOWER('${BUYER_WALLET}')`,
	);
	assertEquals(pendingRows, "0", "pending row was not consumed");
});

// ─── PRO-04 — idempotent replay of ProBought ────────────────────────────────
//
// Re-injects the SAME tx_hash via the dev injector. The ExistsByTxHash
// short-circuit should make this a no-op — exactly one pro_purchases row
// for that tx_hash, no error from the handler.
//
// Counts by tx_hash (not wallet_address) so the assertion is isolated to the
// specific transaction written in this run. The chain is shared across
// suite runs without a restart; counting by wallet would accumulate rows from
// prior runs and cause a false failure.
Deno.test("API - paid PRO 04: idempotent replay does not write a second row", async () => {
	// Find the tx_hash of the most recent pro_purchases row for BUYER_WALLET.
	// PRO-03 ran before this in declaration order and wrote that row.
	const txHash = await psqlScalar(
		`SELECT tx_hash FROM pro_purchases WHERE LOWER(wallet_address) = LOWER('${BUYER_WALLET}') ORDER BY purchased_at DESC LIMIT 1`,
	);
	assert(txHash.length > 0, "PRO-03 did not leave a pro_purchases row to replay");

	const resp = await injectProBought({
		wallet:    BUYER_WALLET,
		amount:    PRO_PRICE.toString(),
		tx_hash:   txHash,
	});
	assert(resp.status === 200, `replay injection failed: status=${resp.status}`);
	await resp.body?.cancel();

	// Count by tx_hash — unique per on-chain transaction. The ExistsByTxHash
	// short-circuit must ensure the replay wrote no second row for this hash.
	const proRows = await psqlScalar(
		`SELECT COUNT(*) FROM pro_purchases WHERE tx_hash = '${txHash}'`,
	);
	assertEquals(proRows, "1", "idempotent replay must not insert a second pro_purchases row");
});

// ─── PRO-05 — no pending row: handler logs + returns 200 (livelock guard) ───
//
// Inject ProBought for a wallet that never called /pro/purchase/init.
// handleProBought MUST NOT return an error (would livelock the WS
// subscription) and MUST NOT write a pro_purchases row.
Deno.test("API - paid PRO 05: ProBought without pending row is dropped, not erroring", async () => {
	const fakeTx = "0x" + "ef".repeat(32); // deterministic synthetic hash

	const resp = await injectProBought({
		wallet:    ORPHAN_WALLET,
		amount:    PRO_PRICE.toString(),
		tx_hash:   fakeTx,
	});
	assert(resp.status === 200, `injection should return 200 even with no pending row, got ${resp.status}`);
	await resp.body?.cancel();

	const proRows = await psqlScalar(
		`SELECT COUNT(*) FROM pro_purchases WHERE tx_hash = '${fakeTx}'`,
	);
	assertEquals(proRows, "0", "no pro_purchases row should exist for an orphan event");
});

// ─── PRO-06 — same-user duplicate init is idempotent -> 200 ──────────────────
//
// A user whose first buyPRO tx failed or was abandoned (e.g. not enough USDC)
// must be able to retry. The SECOND initProPurchase by the SAME user reuses
// the existing pending row and returns 200 with the same contract surface —
// NOT 409.
Deno.test("API - paid PRO 06: same-user duplicate init is idempotent (200, reuses pending row)", async () => {
	await chain.execSetProPrice(PRO_PRICE, config.WALLET_0_KEY);

	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	// initProPurchase is a pure API call — no chain tx — so wallet #3's on-chain
	// nonce is untouched and there is no collision with global_leaderboard_test.ts
	// which uses #3 for createLeague.
	const HARDHAT_3 = "0x90F79bf6EB2c4f870365E785982E1f101E93b906";
		// Declare ownership of HARDHAT_3 via the dev seam — without
		// this, requireWalletOwnership 403s both inits below.
	await utils.devAddWallets(api, [HARDHAT_3]);
	const first = await api.initProPurchase(HARDHAT_3);
	utils.assertResponse(first, STATUS_CODE.OK);

	// Second init with the SAME wallet + SAME user -> 200, identical surface.
	// devAddWallets is idempotent (additive union) — re-declaring is harmless.
	await utils.devAddWallets(api, [HARDHAT_3]);
	const second = await api.initProPurchase(HARDHAT_3);
	utils.assertResponse(second, STATUS_CODE.OK);
	assertEquals(second.data!.amount, first.data!.amount);
	assertEquals(second.data!.gateway_address, first.data!.gateway_address);
	assertEquals(second.data!.token_address, first.data!.token_address);

	// Exactly one pending row — the retry reused it, did not duplicate it.
	const pendingRows = await psqlScalar(
		`SELECT COUNT(*) FROM pending_pro_purchases WHERE LOWER(wallet_address) = LOWER('${HARDHAT_3}')`,
	);
	assertEquals(pendingRows, "1", "same-user retry must reuse the single pending row, not create a second");

	// Cleanup so subsequent test runs against the same stack don't trip on
	// the leftover pending row. The DB is wiped by restart-everything between
	// full test runs, but within one run we don't want to leak this state.
	await psqlScalar(
		`DELETE FROM pending_pro_purchases WHERE LOWER(wallet_address) = LOWER('${HARDHAT_3}')`,
	);
});

// ─── PRO-07 — different user, same wallet -> 409 (attribution guard) ─────────
//
// The wallet→user binding must stay 1:1 while a purchase is in flight. The
// same-user idempotency from PRO-06 must NOT leak across users: if a DIFFERENT
// user inits against a wallet that already has a pending row owned by someone
// else, keep 409 — reusing it would mis-attribute the eventual ProBought event.
Deno.test("API - paid PRO 07: different-user init on a bound wallet returns 409", async () => {
	await chain.execSetProPrice(PRO_PRICE, config.WALLET_0_KEY);

	const apiA = new apilib.Api(config.BASE_URL);
	await utils.randUser(apiA);
	const apiB = new apilib.Api(config.BASE_URL);
	await utils.randUser(apiB);

		// anvil #4 — pure API call, no chain tx, on-chain nonce untouched.
	const HARDHAT_4 = "0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65";

	// Seed HARDHAT_4 for BOTH A and B: two users may legitimately hold the same
	// address (no unique constraint on users.wallet_address) — that's exactly what
	// this test proves via the 409 below. If only A were seeded, B would get 403
	// wallet_not_owned instead and this would no longer test the 409 path at all.
	await utils.devAddWallets(apiA, [HARDHAT_4]);
	await utils.devAddWallets(apiB, [HARDHAT_4]);

	const a = await apiA.initProPurchase(HARDHAT_4);
	utils.assertResponse(a, STATUS_CODE.OK);

	// User B inits the SAME wallet -> 409 (it's bound to A's in-flight purchase).
	const b = await apiB.initProPurchase(HARDHAT_4);
	assertEquals(b.status, STATUS_CODE.Conflict);
	assertEquals(b.error, "pending_purchase_exists");

	await psqlScalar(
		`DELETE FROM pending_pro_purchases WHERE LOWER(wallet_address) = LOWER('${HARDHAT_4}')`,
	);
});
