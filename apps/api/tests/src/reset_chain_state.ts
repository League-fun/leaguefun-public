/**
 * reset_chain_state.ts — pre-suite guard, run once by `deno task e2e` BEFORE
 * the tests start (never from test files: with parallel workers it would race
 * against in-flight runs).
 *
  * Why this exists: dev/up.sh keeps the
 * postgres container across boots but restarts anvil + redeploys the Gateway
 * fresh, so the chain's league counter resets to 1 while the DB still holds
 * leagues rows with contract_league_id 1..N from previous boots. When a new
 * on-chain league is created, handleLeagueCreated finds the STALE row mapped
  * to that contract id, concludes "mapping exists", no-ops — and the creating
  * test's confirm long-poll times out.
 *
 * The guard:
 *   1. Verifies the whole stack is actually up (api, scheduler dev API, anvil,
 *      gateway bytecode, postgres) and fails fast with an actionable message.
 *   1b. Verifies the CoinGecko fixture the stack was pointed at actually
 *      answers, carries a full top-200, and contains all ten test coins.
 *      Without it, auto-mode league create 503s and ~6 tests fail in a way
 *      that looks like a code regression. Unstubbed, this only WARNS — the
 *      suite still runs, but it is borrowing a third party's rate limit and
 *      the log should say so before the failures do.
 *   2. Unlinks EVERY existing leagues row from the chain
 *      (contract_league_id and native_league_reference = NULL;
 *      a fresh chain reuses the native references a stale row still holds). At suite start no test is in flight, so
 *      every existing mapping refers to some prior run; a prior boot's ids
 *      would otherwise shadow this boot's, and even this boot's earlier rows
 *      are safely unlinkable (each test creates its own fresh leagues).
 *      Unlinked rows are simply skipped by the distribute/reconcile ticks.
 *   3. Clears pending_pro_purchases — a leftover in-flight row binds a funded
 *      wallet to a PREVIOUS run's user and turns paid_pro_test's init into a
 *      409 (pending_purchase_exists).
 *   4. Seeds a fresh price snapshot for the suite's ten standard test coins.
 *      swap_snapshot_missing_test.ts deletes every polkadot snapshot to force the
 *      missing-price branch; without a re-seed, the NEXT run's swap tests 503
 *      until a scheduler tick happens to cover polkadot again.
 */

import { ethers } from "ethers";

import { GATEWAY_CONSTANT_PINS } from "./contractConstants.ts";
import { psql } from "./db.ts";
import * as env from "./env.ts";

async function checkHttp(url: string, label: string, init?: RequestInit): Promise<void> {
	try {
		const resp = await fetch(url, init);
		await resp.body?.cancel();
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
	} catch (err) {
		console.error(`✗ ${label} is not healthy at ${url}: ${(err as Error).message}`);
		console.error("  Is the dev stack up? Boot it with: ./dev/up.sh");
		Deno.exit(1);
	}
	console.log(`✓ ${label} healthy (${url})`);
}

/**
 * Confirm the price source the stack was booted against can actually serve the
 * one call that gates league creation: GetTopCoinIDsCached(200), reached from
 * POST /leagues/create in auto mode, whose every error becomes a 503.
 *
 * When dev.coingecko_base_url is set (dev/up.sh does set it), that call is
 * served by apps/api/scheduler/dev-coingecko.go and this is a hard check — a
 * stub that is silently absent or short would fail the suite later, further
  * from the cause. When it is unset the stack is talking to the real CoinGecko
  * and borrowing its rate limit, so say so plainly and continue.
 */
async function checkCoinGecko(): Promise<void> {
	if (!env.COINGECKO_STUBBED) {
		console.warn(
			"⚠ CoinGecko is NOT stubbed: this stack calls the real API, so the suite inherits its " +
				"rate limit and consecutive runs can fail with 'Failed to fetch top coins from CoinGecko'. " +
				"Boot with ./dev/up.sh (which sets dev.coingecko_base_url) for a hermetic run.",
		);
		return;
	}

	const url = `${env.COINGECKO_BASE_URL}/coins/markets?vs_currency=usd&per_page=250&page=1`;
	let catalog: Array<{ id: string }>;
	try {
		const resp = await fetch(url);
		if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
		catalog = await resp.json() as Array<{ id: string }>;
	} catch (err) {
		console.error(`✗ CoinGecko stub is not answering at ${url}: ${(err as Error).message}`);
		console.error("  config.yaml sets dev.coingecko_base_url, so EVERY price and coin-validation call");
		console.error("  goes there — auto-mode league create 503s until it answers. Re-run ./dev/up.sh");
		Deno.exit(1);
	}

	// Auto mode asks for the top 200; a shorter catalog mints leagues with
	// fewer supported coins than the tests expect rather than failing loudly.
	if (catalog.length < 200) {
		console.error(`✗ CoinGecko stub returned only ${catalog.length} coins; auto-mode leagues need a top-200`);
		Deno.exit(1);
	}
	const served = new Set(catalog.map((c) => c.id));
	const missing = env.TEST_COINS.filter((id) => !served.has(id));
	if (missing.length > 0) {
		console.error(`✗ CoinGecko stub is missing test coins the suite drafts with: ${missing.join(", ")}`);
		console.error("  They must be pinned to the front of the catalog in scheduler/dev-coingecko.go");
		Deno.exit(1);
	}
	console.log(
		`✓ CoinGecko stubbed (${env.COINGECKO_BASE_URL}) — ${catalog.length} coins, all ${env.TEST_COINS.length} test coins present`,
	);
}

async function rpc(method: string, params: unknown[]): Promise<unknown> {
	const resp = await fetch(env.RPC_URL, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
	});
	const json = await resp.json() as { result?: unknown; error?: { message: string } };
	if (json.error) throw new Error(`RPC ${method}: ${json.error.message}`);
	return json.result;
}

// 1. Readiness.
await checkHttp(`${env.API_BASE_URL}/healthz`, "api");
await checkHttp(`${env.SCHED_DEV_API_URL}/healthz`, "scheduler dev API");
await checkCoinGecko();
try {
	await rpc("eth_blockNumber", []);
	console.log(`✓ anvil healthy (${env.RPC_URL})`);
	const code = await rpc("eth_getCode", [env.GATEWAY_ADDRESS, "latest"]) as string;
	if (!code || code === "0x") {
		console.error(`✗ Gateway ${env.GATEWAY_ADDRESS} has no bytecode on ${env.RPC_URL} — deployments/local.json is stale. Re-run ./dev/up.sh`);
		Deno.exit(1);
	}
	console.log(`✓ gateway bytecode present (${env.GATEWAY_ADDRESS})`);
} catch (err) {
	console.error(`✗ anvil is not reachable at ${env.RPC_URL}: ${(err as Error).message}`);
	console.error("  Is the dev stack up? Boot it with: ./dev/up.sh");
	Deno.exit(1);
}
try {
	await psql("SELECT 1");
	console.log(`✓ postgres healthy (container ${env.DB_CONTAINER})`);
} catch (err) {
	console.error(`✗ postgres (docker exec ${env.DB_CONTAINER} psql) failed: ${(err as Error).message}`);
	Deno.exit(1);
}

// 2 + 3. Reconcile DB ↔ fresh chain.
const unlinked = await psql(
	"WITH u AS (UPDATE leagues SET contract_league_id = NULL, native_league_reference = NULL " +
		"WHERE contract_league_id IS NOT NULL OR native_league_reference IS NOT NULL RETURNING 1) SELECT count(*) FROM u",
);
// PARK EVERY USER THAT EXISTS BEFORE THIS SUITE STARTS. The browser suite runs
// first on the same boot (dev/e2e-all.sh) and its sign-ins register users bound to
// anvil accounts — #1 among them, which is this suite's default join wallet.
// store/gorm.GetByWallet is first-binder-wins, so a chain event this suite expects
// mirrored onto ITS user would resolve to the browser suite's user instead. The
// same parking `utils.isolateWalletToUser` uses — a unique synthetic address per
// row, never NULL, so a queued resolution cannot hand the wallet back — applied
// once, to everyone here before a single test registers. Nothing that exists at
// this point holds chain state this suite reads.
const parked = await psql(
	"WITH p AS (UPDATE users SET wallet_address = '0xdead' || substr(md5(privy_user_id), 1, 32) || '0000' " +
		"WHERE wallet_address IS NULL OR wallet_address NOT LIKE '0xdead%' RETURNING 1) SELECT count(*) FROM p",
);
console.log(`✓ parked ${parked.trim()} pre-existing user wallet binding(s) (first-binder-wins now favours this run)`);
const cleared = await psql(
	"WITH d AS (DELETE FROM pending_pro_purchases RETURNING 1) SELECT count(*) FROM d",
);
console.log(`✓ unlinked ${unlinked.trim()} stale league↔chain mapping(s), cleared ${cleared.trim()} pending PRO purchase(s)`);

// 4. Seed a fresh snapshot for the ten standard test coins (see header). The
// list lives in env.ts because the stub pins the same ten to the front of its
// catalog, and 1b above cross-checks the two.
//
// 1000.0 is not arbitrary: it is fixturePriceUSD in scheduler/dev-coingecko.go,
// pinned against this line by TestFixturePricesAreConstantAndMatchTheSeed. The
// scheduler's 10-minute snapshot tick writes the stub's price into this same
// table, so seeding a DIFFERENT value would make every league's score drift
// the moment a run outlives one tick.
await psql(
	`INSERT INTO coin_snapshots (time, coin_id, coin_value) VALUES ` +
		env.TEST_COINS.map((c) => `(now(), '${c}', 1000.0)`).join(", ") +
		` ON CONFLICT DO NOTHING`,
	{ tuplesOnly: false },
);
console.log(`✓ seeded fresh snapshots for ${env.TEST_COINS.length} test coins`);
// 5. Pin the suite's mirrored Gateway constants against the DEPLOYED proxy.
//
// contractConstants.ts holds the suite's copy of OWNER_FEE_BPS / TOTAL_BPS /
// MAX_REFERRAL_BPS. Every referral assertion computes its expected accrual from
// them, so a drifted mirror does not fail — it agrees with itself and asserts
// the wrong number, which is the one failure shape the suite cannot report.
//
// Read off the proxy rather than out of Gateway.sol: the source is what the
// repo intends, the proxy is what these tests actually transact against, and on
// a stale local deployment those differ. That is also why it runs here and not
// as a test — a mismatch invalidates every referral scenario at once, so it
// should stop the suite rather than fail inside it.
for (const { getter, expected } of GATEWAY_CONSTANT_PINS) {
	const selector = ethers.id(`${getter}()`).slice(0, 10);
	let raw: string;
	try {
		raw = await rpc("eth_call", [{ to: env.GATEWAY_ADDRESS, data: selector }, "latest"]) as string;
	} catch (err) {
		console.error(`✗ could not read Gateway.${getter}(): ${(err as Error).message}`);
		Deno.exit(1);
	}
	if (!raw || raw === "0x") {
		console.error(`✗ Gateway.${getter}() returned no data. The proxy at ${env.GATEWAY_ADDRESS} does not expose it — deployments/local.json may be stale. Re-run ./dev/up.sh`);
		Deno.exit(1);
	}
	const onChain = BigInt(raw);
	if (onChain !== expected) {
		console.error(`✗ Gateway.${getter}() = ${onChain}, but the suite mirrors ${expected} (src/contractConstants.ts).`);
		console.error("  Referral expectations are computed from the mirror, so the suite would assert the wrong amount rather than fail.");
		console.error("  Update contractConstants.ts to match the contract — and check the Go and Solidity mirrors too (pkg/gateway/constants_conformance_test.go, test/invariant/).");
		Deno.exit(1);
	}
}
console.log(`✓ ${GATEWAY_CONSTANT_PINS.length} Gateway constants match the deployed proxy`);

console.log("Stack ready — starting suite.");
