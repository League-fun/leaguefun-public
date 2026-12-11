import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals, assertExists } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { kickOff, readSwapEventsCount } from "./utils.ts";
import { psql } from "./db.ts";

// Parallel isolation. Under `deno test --parallel` each file runs in its own worker;
// this file's many createLeague/joinLeague txs would collide on the shared default
// wallets (#0/#1) with lookup_by_code_test.ts and private_leagues_test.ts. Claim a
// DISTINCT funded pair (anvil #5 create / #6 join, both ETH+USDT-funded) so no two heavy
// files share a create or join wallet. Explicit per-call wallet_address overrides (e.g.
// PCOUNT_WALLETS) still win.
utils.useCreateWallet("0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc"); // Hardhat #5
utils.useJoinWallet("0x976EA74026E726554dB657fA54763abd0C3a0aa9"); // Hardhat #6

const TEST_COINS = ["bitcoin", "ethereum", "solana", "cardano", "ripple", "polkadot", "dogecoin", "litecoin", "tron", "stellar"];

async function readScoringVersion(leagueId: string, userId: string): Promise<number> {
	const output = await psql(
		`SELECT scoring_version FROM league_participants WHERE league_id = '${leagueId}' AND user_id = '${userId}'`,
	);
	const version = parseInt(output, 10);
	assert(!isNaN(version), `Failed to parse scoring_version from output: ${output}`);
	return version;
}

/* reader endpoints tests */

Deno.test("API - Valid GET /leagues lists a new custom league with and without filters", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	// A new manual league is active, enrolling and custom, so every filter keeps it.
	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const cases: { name: string; filter?: Parameters<apilib.Api["getLeagues"]>[0] }[] = [
		{ name: "no filter" },
		{ name: "active", filter: { active: true } },
		{ name: "enrolling", filter: { enrollmentStatus: "enrolling" } },
		{ name: "custom", filter: { leagueType: "custom" } },
	];
	for (const c of cases) {
		const resp = await api.getLeagues(c.filter);
		assertEquals(resp.status, STATUS_CODE.OK, `${c.name}: status ${resp.status}: ${resp.error}`);
		assert(
			resp.data!.some((l: apilib.League) => l.id === leagueId),
			`${c.name}: new league ${leagueId} not found in list\n${JSON.stringify(resp.data)}`
		);
	}
});

Deno.test("API - Valid GET /leagues/{id}", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);
	
	const leagueResp = await utils.createLeague(api);
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const resp = await api.getLeague(leagueResp.data!.league_id!);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.id, leagueResp.data!.league_id!);
});

Deno.test("API - GET /leagues/{id} - supported_coins carry a symbol AND a logo URL", async () => {
	// `supported_coins[].image` is what lets the draft screen show a real logo
	// for a coin the frontend's curated icon set has never heard of — a new
	// listing renders as a tinted ticker circle otherwise. It comes out of the
	// same /coins/markets row (and the same 24h cache) as `symbol`, which is why
	// this asserts both: an entry with a ticker and no logo would mean the two
	// have been split apart again.
	//
	// TEST_COINS are the ten the stubbed CoinGecko pins to the front of its
	// catalog with real asset URLs (scheduler/dev-coingecko.go), and the ten the
	// LIVE service also has artwork for — so this holds on a hermetic stack and
	// on one booted with LF_COINGECKO_KEY alike.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	// Manual mode so the pool is exactly the ten, rather than an auto league's
	// top 200 (whose synthetic padding legitimately has no artwork).
	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const resp = await api.getLeague(leagueResp.data!.league_id!);
	utils.assertResponse(resp, STATUS_CODE.OK);

	const coins = resp.data!.supported_coins;
	assertEquals(coins.length, TEST_COINS.length);
	for (const coin of coins) {
		assert(
			typeof coin.image === "string" && coin.image.length > 0,
			`supported_coins entry ${coin.id} has no image URL: ${JSON.stringify(coin)}`,
		);
		assert(
			typeof coin.symbol === "string" && coin.symbol.length > 0,
			`supported_coins entry ${coin.id} has no symbol: ${JSON.stringify(coin)}`,
		);
	}
});

Deno.test("API - GET /leagues - supported_coins carry a logo URL in the list too", async () => {
	// The list endpoint primes the coin-meta cache with ONE batched call and
	// then enriches per league from it (handlers/leagues.go). A primer that
	// warmed only the symbol half would leave the list serving blank logos while
	// the detail endpoint served real ones — the exact drift the shared cache
	// exists to prevent, and invisible without asserting on both endpoints.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const resp = await api.getLeagues();
	utils.assertResponse(resp, STATUS_CODE.OK);

	const found = resp.data!.find((l: apilib.League) => l.id === leagueResp.data!.league_id!);
	assert(found, "newly created league not in list");
	for (const coin of found!.supported_coins) {
		assert(
			coin.image.length > 0,
			`list endpoint served ${coin.id} with no image URL: ${JSON.stringify(coin)}`,
		);
	}

	// The coin map must rebuild the same coins the array shape carries.
	const dashboard = await api.getDashboardLeagues();
	utils.assertResponse(dashboard, STATUS_CODE.OK);
	const mapped = dashboard.data!.find((l: apilib.League) => l.id === found!.id);
	assertExists(mapped, "created league missing from the dashboard list");
	assertEquals(mapped.supported_coins, found!.supported_coins, "coins=map rebuilt different coins");
});

Deno.test("API - Invalid GET /leagues/{id} - Not Found", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const randomId = crypto.randomUUID();

	const resp = await api.getLeague(randomId);
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

Deno.test("API - Invalid GET /leagues/{id} - Invalid UUID", async () => {
	const api = new apilib.Api(config.BASE_URL);

	const resp = await api.getLeague("invalid-uuid");
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

Deno.test("API - Invalid GET /leagues/{id}/teams/me - Not Joined", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const leagueResp = await utils.createLeague(api);
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	
	const resp = await api.getMyTeam(leagueResp.data!.league_id!);
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

Deno.test("API - Invalid GET /leagues/{id}/teams/me - No Auth", async () => {
	const api = new apilib.Api(config.BASE_URL);
	// no user set

	const randomId = crypto.randomUUID();

	const resp = await api.getMyTeam(randomId);
	utils.assertResponse(resp, STATUS_CODE.Unauthorized);
});

/* participant_count tests */

// anvil well-known wallets — mirror tests/src/utils.ts WALLET_KEYS so we
// can drive joins from distinct wallets without colliding with the creator.
const PCOUNT_WALLETS = [
	// Dedicated band #5/#6/#3 (all ETH+USDT funded) so the concurrent
	// creator + two distinct joiners don't reuse the shared defaults #0/#1/#2 that
	// other parallel files still create/join from.
	"0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", // #5 — creator
	"0x976EA74026E726554dB657fA54763abd0C3a0aa9", // #6 — joiner A
	"0x90F79bf6EB2c4f870365E785982E1f101E93b906", // #3 — joiner B
];

Deno.test("API - GET /leagues/{id} - participant_count increments after a user joins", async () => {
	// Creator (wallet #0). Creator never joins.
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);

	const leagueResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: PCOUNT_WALLETS[0],
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	// Pre-join: count is 0.
	let resp = await creatorApi.getLeague(leagueId);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.participant_count, 0);
	// The authoritative pool the card reads first; "0" is the fallback state.
	assertEquals(resp.data!.prize_pool, "0");

	// One participant joins from wallet #1.
	const joinerApi = new apilib.Api(config.BASE_URL);
	const joiner = await utils.randUser(joinerApi);
	const joinResp = await utils.joinLeague(joinerApi, leagueId, joiner!.privy_user_id, {
		wallet_address: PCOUNT_WALLETS[1],
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	// Post-join: count is 1.
	resp = await creatorApi.getLeague(leagueId);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.participant_count, 1);
});

Deno.test("API - GET /leagues - participant_count reflects multiple joiners (bulk path)", async () => {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);

	const leagueResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: PCOUNT_WALLETS[0],
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	// A league with no participant row still reads 0 on the bulk path.
	const before = await creatorApi.getLeagues();
	utils.assertResponse(before, STATUS_CODE.OK);
	const fresh = before.data!.find((l: apilib.League) => l.id === leagueId);
	assert(fresh, `League not in list`);
	assertEquals(fresh!.participant_count, 0);

	// Two participants from distinct wallets.
	for (let i = 1; i <= 2; i++) {
		const userApi = new apilib.Api(config.BASE_URL);
		const u = await utils.randUser(userApi);
		const joinResp = await utils.joinLeague(userApi, leagueId, u!.privy_user_id, {
			wallet_address: PCOUNT_WALLETS[i],
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
	}

	// Bulk endpoint must return count = 2 for our league.
	const resp = await creatorApi.getLeagues();
	utils.assertResponse(resp, STATUS_CODE.OK);
	const found = resp.data!.find((l: apilib.League) => l.id === leagueId);
	assert(found, `League not in list`);
	assertEquals(found!.participant_count, 2);
});

/* writer endpoints tests */

Deno.test("API - Valid POST /leagues/create - Manual Mode", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_three_hours = new Date(now.getTime() + 1000 * 60 * 60 * 3);

	const payload: apilib.CreateLeagueRequest = {
		name: `m-${crypto.randomUUID().slice(0, 22)}`,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_one_hour,
		end_time: plus_three_hours,
		entry_fee: 10,
		mode: "manual",
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		coins: TEST_COINS
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const resp = await api.createLeague(payload);
	utils.assertResponse(resp, STATUS_CODE.Created);
});

Deno.test("API - Valid POST /leagues/create - Auto Mode", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_three_hours = new Date(now.getTime() + 1000 * 60 * 60 * 24);

	const payload: apilib.CreateLeagueRequest = {
		name: `a-${crypto.randomUUID().slice(0, 22)}`,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_one_hour,
		end_time: plus_three_hours,
		entry_fee: 5,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "auto"
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const resp = await api.createLeague(payload);
	utils.assertResponse(resp, STATUS_CODE.Created);
});

Deno.test("API - Invalid POST /leagues/create - End time before start time", async () => {
		// League start == enrollment_end (server derives start_time =
		// enrollment_end). "end before start" now means end_time < enrollment_end.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_two_hours = new Date(now.getTime() + 1000 * 60 * 60 * 2);

	const payload: apilib.CreateLeagueRequest = {
		name: `inv-${crypto.randomUUID().slice(0, 21)}`,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_two_hours,
		end_time: plus_one_hour,
		entry_fee: 10,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "auto"
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const resp = await api.createLeague(payload);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

Deno.test("API - Invalid POST /leagues/create - Enrollment start after enrollment end", async () => {
		// start_time is always == enrollment_end, so "enrollment end after start"
		// is structurally impossible. A still-invalid case instead:
		// enrollment_start AFTER enrollment_end violates enrollment_start <
		// enrollment_end (DB CHECK + handler validation).
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_two_hours = new Date(now.getTime() + 1000 * 60 * 60 * 2);
	const plus_three_hours = new Date(now.getTime() + 1000 * 60 * 60 * 3);

	const payload: apilib.CreateLeagueRequest = {
		name: `inv-${crypto.randomUUID().slice(0, 21)}`,
		entry_code: "ABCD12",
		enrollment_start: plus_two_hours,
		enrollment_end: plus_one_hour,
		end_time: plus_three_hours,
		entry_fee: 10,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "auto"
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const resp = await api.createLeague(payload);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

Deno.test("API - Invalid POST /leagues/create - Manual mode without coins", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_three_hours = new Date(now.getTime() + 1000 * 60 * 60 * 24);

	const payload: apilib.CreateLeagueRequest = {
		name: `inv-${crypto.randomUUID().slice(0, 21)}`,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_one_hour,
		end_time: plus_three_hours,
		entry_fee: 10,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "manual"
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const resp = await api.createLeague(payload);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

Deno.test("API - Invalid POST /leagues/create - Auto mode with coins", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_three_hours = new Date(now.getTime() + 1000 * 60 * 60 * 24);

	const payload: apilib.CreateLeagueRequest = {
		name: `inv-${crypto.randomUUID().slice(0, 21)}`,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_one_hour,
		end_time: plus_three_hours,
		entry_fee: 10,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "auto",
		coins: ["bitcoin"]
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const resp = await api.createLeague(payload);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

Deno.test("API - Valid POST /leagues/create - Idempotent retry returns same voucher", async () => {
	// Same name + same wallet, no on-chain submission between calls → server returns
	// the same voucher (replay branch). Lets a client recover from a lost first response.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const name = `dup-${crypto.randomUUID().slice(0, 21)}`;
	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_one_day = new Date(now.getTime() + 1000 * 60 * 60 * 24);

	const payload: apilib.CreateLeagueRequest = {
		name: name,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_one_hour,
		end_time: plus_one_day,
		entry_fee: 10,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "auto"
	};

		// Declare ownership of the wallet this direct createLeague call uses.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const first = await api.createLeague(payload);
	utils.assertResponse(first, STATUS_CODE.Created);

	// devAddWallets is idempotent (additive union) — re-declaring before the
	// replay call is harmless and keeps this call site self-declared too.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const second = await api.createLeague(payload);
	utils.assertResponse(second, STATUS_CODE.OK);

	assertEquals(
		second.data!.voucher.digest,
		first.data!.voucher.digest,
		"Replay must return the same voucher digest"
	);
	assertEquals(
		second.data!.voucher.signature,
		first.data!.voucher.signature,
		"Replay must return the same voucher signature"
	);
	assertEquals(
		second.data!.league_id,
		first.data!.league_id,
		"Replay must reference the same pending league UUID"
	);
});

Deno.test("API - Invalid POST /leagues/create - Duplicate name from different wallet", async () => {
	// Same user, second wallet, name already pending → 409.
	// Ownership is decided by pending_leagues.creator_user_id, so this passes
	// the ownership check and stops at the voucher lookup, which is wallet-scoped.
	// Either way the answer is "wait, don't create a second one". A DIFFERENT
	// user hitting the same name is rejected earlier, by the ownership check.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const name = `dup-${crypto.randomUUID().slice(0, 21)}`;
	const now = new Date();
	const plus_one_hour = new Date(now.getTime() + 1000 * 60 * 60);
	const plus_one_day = new Date(now.getTime() + 1000 * 60 * 60 * 24);

	const payload: apilib.CreateLeagueRequest = {
		name: name,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: plus_one_hour,
		end_time: plus_one_day,
		entry_fee: 10,
		wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		mode: "auto"
	};

		// This SAME user (api) creates twice from TWO different
		// wallets — declare ownership of both before the respective calls.
	await utils.devAddWallets(api, [payload.wallet_address]);
	const first = await api.createLeague(payload);
	utils.assertResponse(first, STATUS_CODE.Created);

	const otherWallet = { ...payload, wallet_address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8" };
	await utils.devAddWallets(api, [otherWallet.wallet_address]);
	const second = await api.createLeague(otherWallet);
	utils.assertResponse(second, STATUS_CODE.Conflict);
});

Deno.test("API - Invalid POST /leagues/create - Duplicate name after league confirmed", async () => {
	// Once the league has been promoted from pending_leagues to leagues (chain tx
	// submitted + scheduler confirmed), the existsInMain branch fires before replay
	// is ever considered → 409 regardless of wallet.
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const name = `cfm-${crypto.randomUUID().slice(0, 21)}`;
	const first = await utils.createLeague(api, { name: name });
	utils.assertResponse(first, STATUS_CODE.Created);

	const now = new Date();
	const secondWallet = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
	// This direct call uses a DIFFERENT wallet than the utils.createLeague call
	// above (which auto-seeded this file's dedicated #5 creator wallet, not #0)
	// — declare it before use.
	await utils.devAddWallets(api, [secondWallet]);
	const second = await api.createLeague({
		name: name,
		entry_code: "ABCD12",
		enrollment_start: now,
		enrollment_end: new Date(now.getTime() + 1000 * 60 * 60),
		end_time: new Date(now.getTime() + 1000 * 60 * 60 * 24),
		entry_fee: 10,
		wallet_address: secondWallet,
		mode: "auto"
	});
	utils.assertResponse(second, STATUS_CODE.Conflict);
});

/* participation tests */

Deno.test("API - Valid POST /leagues/{id}/join - Standard User", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	// create manual league to ensure we know supported coins
	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const payload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};

	const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, payload);
	utils.assertResponse(resp, STATUS_CODE.OK);
});

Deno.test("API - Valid POST /leagues/{id}/join - Premium User with Reserves", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	await api.becomePro();

	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS,
		super_subs: true, // issue #103: custom league must opt in for reserves to be allowed
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const payload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};

	const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, payload);
	utils.assertResponse(resp, STATUS_CODE.OK);
});

Deno.test("API - Invalid POST /leagues/{id}/join - Already Joined", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const payload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};

	// the first join should succeed
	let resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, payload);
	utils.assertResponse(resp, STATUS_CODE.OK);
 
	// the second one shouldn't
	resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, payload);
	utils.assertResponse(resp, STATUS_CODE.Conflict);
});

Deno.test("API - Invalid POST /leagues/{id}/join - Enrollment Closed", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const now = new Date();
	const futureCalc = new Date(now.getTime() + 1000000);

	const leagueResp = await utils.createLeague(api, {
		enrollment_start: futureCalc,
		enrollment_end: new Date(futureCalc.getTime() + 1000),
		end_time: new Date(futureCalc.getTime() + 3000),
		mode: "manual",
		coins: TEST_COINS
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const payload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};

	const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, payload);
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

// validateJoinTeam has no Go unit test, so these rows are its only proof.
Deno.test("API - Invalid POST /leagues/{id}/join - team validation returns 400", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	// (not premium; the league leaves super_subs off)

	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const cases: { name: string; team: Pick<apilib.JoinLeagueRequest, "captain" | "players" | "reserves"> }[] = [
		{
			name: "standard user with reserves",
			team: { captain: "bitcoin", players: ["ethereum", "solana", "cardano", "ripple"], reserves: ["polkadot"] },
		},
		{
			name: "unsupported coin",
			team: { captain: "bitcoin", players: ["ethereum", "cardano", "ripple", "shiba_inu"], reserves: [] },
		},
		{
			name: "duplicate coin",
			team: { captain: "bitcoin", players: ["bitcoin", "solana", "cardano", "ripple"], reserves: [] },
		},
		{
			name: "not enough coins",
			team: { captain: "bitcoin", players: ["ethereum", "solana"], reserves: [] },
		},
	];
	for (const c of cases) {
		const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, {
			...c.team,
			wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
		});
		assertEquals(resp.status, STATUS_CODE.BadRequest, `${c.name}: status ${resp.status}: ${resp.error}`);
	}
});

Deno.test("API - Valid POST /leagues/{id}/teams/me/swap - Premium User", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	await api.becomePro();

		// Reserves require super_subs=true on custom leagues.
	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS, super_subs: true });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};

	const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, joinPayload);
	utils.assertResponse(resp, STATUS_CODE.OK);

	// swap ethereum (player) with polkadot (reserve)
	const swapPayload: apilib.SwapTeamRequest = {
		captain: "bitcoin",
		players: ["polkadot", "solana", "cardano", "ripple"],
		reserves: ["ethereum", "dogecoin", "litecoin"]
	};

	const swapResp = await api.swapTeam(leagueResp.data!.league_id!, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	// verify change
	const team = await api.getMyTeam(leagueResp.data!.league_id!);
	assert(team.data!.players.includes("polkadot"));
	assert(team.data!.reserves!.includes("ethereum"));
});

Deno.test("API - Valid POST /leagues/{id}/teams/me/swap - Standard User", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	// (not premium)

	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};

	const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, joinPayload);
	utils.assertResponse(resp, STATUS_CODE.OK);

	const swapPayload: apilib.SwapTeamRequest = {
		captain: "bitcoin",
		players: ["ripple", "ethereum", "solana", "cardano"], // just reordering
		reserves: []
	};

	const swapResp = await api.swapTeam(leagueResp.data!.league_id!, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	// verify reorder applied
	const team = await api.getMyTeam(leagueResp.data!.league_id!);
	assert(team.data!.players[0] === "ripple");
});

Deno.test("API - Invalid POST /leagues/{id}/teams/me/swap - New coins not in team", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	await api.becomePro();

		// Reserves require super_subs=true on custom leagues.
	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS, super_subs: true });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, joinPayload);

	// swap in a coin not in the team
	const swapPayload: apilib.SwapTeamRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"], 
		reserves: ["polkadot", "dogecoin", "shiba_inu"] // shiba_inu not in original team
	};

	const swapResp = await api.swapTeam(leagueResp.data!.league_id!, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.BadRequest);
});

/* per-league leaderboard endpoint */

// The leaderboard route is mw.Optional() + visibility-filtered via
// resolveViewer: a member or creator of a private custom league can load its
// leaderboard (200), while anonymous callers and authenticated non-members still
// 404. Hardcoding the anonymous sentinel would 404 every caller — including the
// league's own creator — hiding private-league leaderboards from the very
// people entitled to see them.
Deno.test("API - GET /leagues/{id}/leaderboard - visible to creator, 404 to non-members (private custom league)", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const leagueResp = await utils.createLeague(api);
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	// Creator (matches creator_user_id) can see the leaderboard.
	const creatorResp = await api.getLeaderboard(leagueId);
	utils.assertResponse(creatorResp, STATUS_CODE.OK);

	// A different authenticated user who is not a member still 404s — auth alone
	// does not grant visibility into someone else's private league.
	const outsider = new apilib.Api(config.BASE_URL);
	await utils.randUser(outsider);
	const outsiderResp = await outsider.getLeaderboard(leagueId);
	utils.assertResponse(outsiderResp, STATUS_CODE.NotFound);
});

Deno.test("API - GET /leagues/{id}/leaderboard - 404 for unknown league", async () => {
	const api = new apilib.Api(config.BASE_URL);

	const resp = await api.getLeaderboard(crypto.randomUUID());
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

Deno.test("API - GET /leagues/{id}/leaderboard - 400 for invalid UUID", async () => {
	const api = new apilib.Api(config.BASE_URL);

	const resp = await api.getLeaderboard("not-a-uuid");
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
});

/* swap-event persistence integration tests */

Deno.test("API - POST /leagues/{id}/teams/me/swap appends to swap_events JSONB", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	await api.becomePro();

		// Reserves require super_subs=true on custom leagues.
	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS, super_subs: true });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

		// Confirm new participations are written with scoring_version=2.
	const versionAfterJoin = await readScoringVersion(leagueId, user!.privy_user_id);
	assertEquals(versionAfterJoin, 2, "newly-confirmed participations must be scoring_version=2");

	// Pre-swap: zero events.
	const eventsBefore = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsBefore, 0, "fresh participation should have no swap events");
	await kickOff(leagueId);

	// Swap: promote polkadot (Reserve) into the players[0] slot, drop ethereum to reserves.
	const swapPayload: apilib.SwapTeamRequest = {
		captain: "bitcoin",
		players: ["polkadot", "solana", "cardano", "ripple"],
		reserves: ["ethereum", "dogecoin", "litecoin"],
	};
	const swapResp = await api.swapTeam(leagueId, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	// Post-swap: exactly one event (one slot changed: players[0]).
	const eventsAfter = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsAfter, 1, "one slot transition must produce exactly one swap event");
});

Deno.test("API - POST /leagues/{id}/teams/me/swap captain↔player redesignation writes 2 events", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	await api.becomePro();

		// Reserves require super_subs=true on custom leagues.
	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS, super_subs: true });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	await kickOff(leagueId);

	// Swap captain (bitcoin) with players[0] (ethereum) — same coin set, just role rotation.
	const swapPayload: apilib.SwapTeamRequest = {
		captain: "ethereum",
		players: ["bitcoin", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
	};
	const swapResp = await api.swapTeam(leagueId, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.OK);

		// Two slots transitioned: captain and players[0].
	const eventsAfter = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsAfter, 2, "captain redesignation must write 2 events (captain + players[0])");
});

Deno.test("API - POST /leagues/{id}/teams/me/swap captain↔player works WITHOUT a bench (reserves: [])", async () => {
	// docs/DECISIONS.md, 2026-09-06: a player with no PRO and no bench can still
	// hand the armband to a starter. The reserve count must still match, so the
	// payload carries an empty array, which is what the web client sends.
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	await kickOff(leagueId);

	const swapPayload: apilib.SwapTeamRequest = {
		captain: "solana",
		players: ["ethereum", "bitcoin", "cardano", "ripple"],
		reserves: [],
	};
	const swapResp = await api.swapTeam(leagueId, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	const eventsAfter = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsAfter, 2, "a benchless captain change must write 2 events (captain + players[1])");

	const teamResp = await api.getMyTeam(leagueId);
	utils.assertResponse(teamResp, STATUS_CODE.OK);
	assertEquals(teamResp.data!.captain, "solana");
});

Deno.test("API - POST /leagues/{id}/teams/me/swap before kickoff replaces the lineup and writes NO event", async () => {
	// Nothing is scored before StartTime, so the edit is a plain lineup change
	// and every slot scores from the kickoff baseline. An event stamped before
	// kickoff would charge the outgoing coin's pre-league move to the team.
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	// The fixture league starts at enrollment_end, a day ahead: this is pre-kickoff.
	const swapResp = await api.swapTeam(leagueId, {
		captain: "cardano",
		players: ["ethereum", "solana", "bitcoin", "ripple"],
		reserves: [],
	});
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	assertEquals(await readSwapEventsCount(leagueId, user!.privy_user_id), 0, "a pre-kickoff edit must not write a swap event");
	const teamResp = await api.getMyTeam(leagueId);
	utils.assertResponse(teamResp, STATUS_CODE.OK);
	assertEquals(teamResp.data!.captain, "cardano");
	assertEquals(teamResp.data!.players, ["ethereum", "solana", "bitcoin", "ripple"]);
});

Deno.test("API - POST /leagues/{id}/teams/me/swap upgrades a scoring_version 1 row to 2 on its first scored swap", async () => {
	// V1 scoring ignores swap_events. A V1 row that changes captain after
	// kickoff would have the x2 move across the whole league. V2 with no events
	// is the same formula, so the handler upgrades the row as it records.
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	await psql(
		`UPDATE league_participants SET scoring_version = 1 WHERE league_id = '${leagueId}' AND user_id = '${user!.privy_user_id}'`,
		{ tuplesOnly: false },
	);
	assertEquals(await readScoringVersion(leagueId, user!.privy_user_id), 1);
	await kickOff(leagueId);

	const swapResp = await api.swapTeam(leagueId, {
		captain: "ethereum",
		players: ["bitcoin", "solana", "cardano", "ripple"],
		reserves: [],
	});
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	assertEquals(await readScoringVersion(leagueId, user!.privy_user_id), 2, "the first scored swap must move the row to segment scoring");
	assertEquals(await readSwapEventsCount(leagueId, user!.privy_user_id), 2, "captain + players[0] changed");
});

Deno.test("API - POST /leagues/{id}/teams/me/swap upgrades a scoring_version 1 row that already holds events, and drops them", async () => {
	// Version 1 never scored those events; version 2 would walk them as
	// segments. Dropping them and upgrading keeps every point already scored
	// and lets the new events count.
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	const stale = JSON.stringify([{
		slot: "players[1]",
		incoming_coin: "solana",
		incoming_baseline_price: 1,
		outgoing_coin: "solana",
		outgoing_close_price: 1,
		occurred_at: new Date().toISOString(),
	}]);
	await psql(
		`UPDATE league_participants SET scoring_version = 1, swap_events = '${stale}'::jsonb WHERE league_id = '${leagueId}' AND user_id = '${user!.privy_user_id}'`,
		{ tuplesOnly: false },
	);
	await kickOff(leagueId);

	const swapResp = await api.swapTeam(leagueId, {
		captain: "ethereum",
		players: ["bitcoin", "solana", "cardano", "ripple"],
		reserves: [],
	});
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	assertEquals(await readScoringVersion(leagueId, user!.privy_user_id), 2, "the first scored swap moves the row to segment scoring");
	assertEquals(await readSwapEventsCount(leagueId, user!.privy_user_id), 2, "the unscored stale event is dropped; captain and players[0] remain");
});

Deno.test("API - POST /leagues/{id}/teams/me/swap no-op (identical team) writes zero events", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	await api.becomePro();

		// Reserves require super_subs=true on custom leagues.
	const leagueResp = await utils.createLeague(api, { mode: "manual", coins: TEST_COINS, super_subs: true });
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const joinPayload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
		wallet_address: "0x976EA74026E726554dB657fA54763abd0C3a0aa9", // Hardhat #6 (issue #138 join wallet for leagues_test)
	};
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, joinPayload);
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	await kickOff(leagueId);

	// Identical-team swap.
	const swapPayload: apilib.SwapTeamRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: ["polkadot", "dogecoin", "litecoin"],
	};
	const swapResp = await api.swapTeam(leagueId, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.OK);

	const eventsAfter = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsAfter, 0, "no-op swap (identical team) must not append events");
});

// ──────────── super_subs join matrix ────────────

// A custom league's super_subs flag, not the player's Pro tier, decides
// whether a join carries reserves (issue #103).
Deno.test("API - super_subs join matrix on custom leagues", async () => {
	const RESERVES = ["polkadot", "dogecoin", "litecoin"];
	const leagues = [
		{
			superSubs: true,
			rows: [
				{ name: "super_subs=true, non-pro, 3 reserves", pro: false, reserves: RESERVES, want: STATUS_CODE.OK },
				{ name: "super_subs=true, non-pro, 0 reserves", pro: false, reserves: [], want: STATUS_CODE.BadRequest },
			],
		},
		{
			superSubs: false,
			rows: [
				{ name: "super_subs=false, pro, reserves", pro: true, reserves: RESERVES, want: STATUS_CODE.BadRequest },
				{ name: "super_subs=false, pro, 0 reserves", pro: true, reserves: [], want: STATUS_CODE.OK },
			],
		},
	];
	for (const l of leagues) {
		const creator = new apilib.Api(config.BASE_URL);
		await utils.randUser(creator);
		const leagueResp = await utils.createLeague(creator, {
			mode: "manual",
			coins: TEST_COINS,
			super_subs: l.superSubs,
		});
		utils.assertResponse(leagueResp, STATUS_CODE.Created);

		for (const row of l.rows) {
			const api = new apilib.Api(config.BASE_URL);
			const user = await utils.randUser(api);
			if (row.pro) utils.assertResponse(await api.becomePro(), STATUS_CODE.OK);
			const resp = await utils.joinLeague(api, leagueResp.data!.league_id!, user!.privy_user_id, {
				reserves: row.reserves,
			});
			assertEquals(resp.status, row.want, `${row.name}: status ${resp.status}: ${resp.error}`);
		}
	}
});

Deno.test("API - super_subs omitted on create → custom league reads back super_subs=false (not null)", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const leagueResp = await utils.createLeague(api, {
		mode: "manual",
		coins: TEST_COINS,
		// super_subs intentionally omitted
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);

	const leagueId = leagueResp.data!.league_id!;
	const detail = await api.getLeague(leagueId);
	utils.assertResponse(detail, STATUS_CODE.OK);
	// Custom league: super_subs is the concrete-boolean side of the union (never null).
	// Null is reserved for scheduled leagues (see the next test).
	assertEquals(typeof detail.data!.super_subs, "boolean");
	assertEquals(detail.data!.super_subs, false);
});

Deno.test({
	name: "API - scheduled league reads back super_subs=null (flag doesn't apply)",
		// Same rationale as the join-gate test: data-dependent skip path leaves fetches open;
		// sanitizer flags those even though the warn-skip is intentional.
	sanitizeResources: false,
	sanitizeOps: false,
	fn: async () => {
		const api = new apilib.Api(config.BASE_URL);
		await utils.randUser(api);

		const list = await api.getLeagues();
		utils.assertResponse(list, STATUS_CODE.OK);

		const scheduled = list.data!.find((l: apilib.League) => l.league_type === "scheduled");
		if (!scheduled) {
			console.warn("super_subs-null: no scheduled league in DB yet (scheduler hasn't ticked); skipping.");
			return;
		}

		// List-path assertion: nullable boolean returns JSON null for scheduled rows.
		assertEquals(scheduled.super_subs, null);

		// Detail-path assertion: same shape on GET /leagues/{id}.
		const detail = await api.getLeague(scheduled.id);
		utils.assertResponse(detail, STATUS_CODE.OK);
		assertEquals(detail.data!.league_type, "scheduled");
		assertEquals(detail.data!.super_subs, null);
	},
});
