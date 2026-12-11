import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";
import { Client } from "@db/postgres";

import * as apilib from "./client.ts";
import * as chain from "./chain.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";
import * as utils from "./utils.ts";

/**
 * Up/Down direction per coin (docs/DECISIONS.md, 2026-09-06).
 *
 * Every coin on a team runs Up (long) or Down (short). `short_coins` names the
 * Down ones; everything else is Up. A Down coin scores (baseline - current) /
 * baseline, so a coin that falls earns. The direction is chosen at draft time
 * and is fixed for the whole league — a swap moves a coin between the bench and
 * the starters and never changes what it bets on.
 *
 * Four things this suite is the only place that can prove, because each needs
 * the API, the scheduler and postgres to agree:
 *
 *  1. the direction decides a real match and the standings that follow it;
 *  2. a coin that is not on the team is a 400, and writes no row;
 *  3. a viewer who does not own the team never sees a BENCH coin in the set;
 *  4. a swap after pairing leaves the stored set alone and carries the promoted
 *     coin's direction onto the pending match row, where the coin still scores
 *     in that direction.
 *
 * ─── Wallet isolation ────────────────────────────────────────────────────────
 * This file owns anvil accounts #12 and #13, which no other test file
 * transacts from (`utils.ts`'s wallet map is the register). They sit outside
 * the ten accounts `script/DeployLocal.s.sol` seeds, so they start with no ETH
 * — `ensureEthBalance` provisions gas below. They need no payment token: every
 * league here is free (`entry_fee: 0`), and the Gateway's applyLeague skips the
 * ERC-20 transfer when expectedValue is 0.
 *
 * The Gateway enforces a strict per-address voucher nonce, so borrowing a
 * shared wallet is what makes two files fail each other under `--parallel`.
 */

/**
 * ─── Coin isolation ──────────────────────────────────────────────────────────
 * `coin_snapshots` is GLOBAL, not per league, and the live leaderboard reads
 * each coin's LATEST row. Under `deno test --parallel` every other file writes
 * prices for the ten standard test coins at its own "now", so a standings
 * assertion built on bitcoin's latest price is a race against whichever file
 * injected bitcoin last.
 *
 * So the three coins whose DIRECTION this file bets on come from the
 * CoinGecko fixture's synthetic padding (`fixture-coin-NNN`,
 * scheduler/dev-coingecko.go), which no other file names. The other seven are
 * identical on both teams and Up on both, so their prices cancel out of every
 * A-versus-B comparison below whoever writes them.
 */
const CAPTAIN = "fixture-coin-101";
const SHORT_PLAYER = "fixture-coin-102";
const BENCH_COIN = "fixture-coin-103";

const TEST_COINS = [
	CAPTAIN,
	SHORT_PLAYER,
	"solana",
	"cardano",
	"ripple",
	"polkadot",
	BENCH_COIN,
	"litecoin",
	"tron",
	"stellar",
];

const DB_URL = env.DB_URL;

/** anvil #12 and #13 — see the wallet-isolation note above. */
const WALLET_A = "0xfabb0ac9d68b0b445fb7357272ff202c5651694a";
const WALLET_B = "0x1cbd3b2770909d4e10f157cabc84c7264073c9ec";

await chain.ensureEthBalance(WALLET_A);
await chain.ensureEthBalance(WALLET_B);

utils.useCreateWallet(WALLET_A);
utils.useJoinWallet(WALLET_A);

/**
 * The fixture price every stubbed CoinGecko response quotes
 * (`fixturePriceUSD` in scheduler/dev-coingecko.go, mirrored by
 * reset_chain_state.ts's seed). Baselines below use it deliberately: the
 * scheduler's own 10-minute tick writes this value into coin_snapshots, so a
 * run that outlives a tick still reads a coin that did not move as "did not
 * move" rather than as a jump away from an invented baseline.
 */
const FIXTURE_PRICE = 1000.0;

const MATCHMAKING_INTERVAL_HOURS = config.MATCHMAKING_INTERVAL_HOURS;

/**
 * Round 1's match_time lands 5 minutes in the PAST: past resolveRound's
 * 2-minute settle, and past the window in which the scheduler's 1-minute
 * boundary runner pins a price or resolves the round itself
 * (scheduler/boundary.go). Mirrors next_match_test.ts.
 */
const RESOLVABLE_ROUND_OFFSET_HOURS = MATCHMAKING_INTERVAL_HOURS + 5 / 60;

/**
 * Round 1's match_time lands 0.75 of an interval in the FUTURE, so the live
 * scheduler cannot resolve the round while a test asserts pending state.
 */
const PENDING_ROUND_OFFSET_HOURS = MATCHMAKING_INTERVAL_HOURS * 0.25;

interface DirectionPlayer {
	api: apilib.Api;
	userId: string;
	wallet: string;
}

interface DirectionLeague {
	leagueId: string;
	startTime: Date;
	matchTime: Date;
	a: DirectionPlayer;
	b: DirectionPlayer;
}

/** The Down set on any team-bearing response; `[]` when the server sends none. */
function shortCoinsOf(row: { short_coins?: string[] } | null | undefined): string[] {
	return row?.short_coins ?? [];
}

/** Write one price per coin at `at`. ON CONFLICT keeps a shared DB safe. */
async function injectPrices(db: Client, at: Date, prices: Record<string, number>) {
	for (const [coin, value] of Object.entries(prices)) {
		await db.queryArray`
			INSERT INTO coin_snapshots (time, coin_id, coin_value)
			VALUES (${at}, ${coin}, ${value})
			ON CONFLICT DO NOTHING
		`;
	}
}

/** Every test coin at the fixture price. */
function flatPrices(overrides: Record<string, number> = {}): Record<string, number> {
	const out: Record<string, number> = {};
	for (const coin of TEST_COINS) out[coin] = FIXTURE_PRICE;
	return { ...out, ...overrides };
}

/**
 * A free custom league with two joined players, time-shifted into `in_progress`
 * with a baseline at start_time.
 *
 * A and B draft the SAME five starters. That is the whole design of this file:
 * with identical teams, every difference in score, points, rank and LP has
 * exactly one cause left, which is the direction.
 */
async function setupDirectionLeague(opts: {
	hoursSinceStart: number;
	superSubs?: boolean;
	reserves?: string[];
	shortCoinsA?: string[];
	shortCoinsB?: string[];
}): Promise<DirectionLeague> {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const createResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		entry_fee: 0,
		super_subs: opts.superSubs ?? false,
		wallet_address: WALLET_A,
	});
	utils.assertResponse(createResp, STATUS_CODE.Created);
	const leagueId = createResp.data!.league_id!;

	const players = [SHORT_PLAYER, "solana", "cardano", "ripple"];
	const join = async (wallet: string, shortCoins: string[]): Promise<DirectionPlayer> => {
		const api = new apilib.Api(config.BASE_URL);
		const user = await utils.randUser(api);
		const resp = await utils.joinLeague(api, leagueId, user!.privy_user_id, {
			captain: CAPTAIN,
			players,
			reserves: opts.reserves ?? [],
			short_coins: shortCoins,
			wallet_address: wallet,
		});
		utils.assertResponse(resp, STATUS_CODE.OK);
		return { api, userId: user!.privy_user_id, wallet };
	};

	const a = await join(WALLET_A, opts.shortCoinsA ?? []);
	const b = await join(WALLET_B, opts.shortCoinsB ?? []);

	// Time-shift into in_progress and seed the league baseline (next_match_test.ts
	// pattern). Round R's match_time is start_time + R * the configured interval.
	const now = new Date();
	const startTime = new Date(now.getTime() - opts.hoursSinceStart * 3600 * 1000);
	const matchTime = new Date(startTime.getTime() + MATCHMAKING_INTERVAL_HOURS * 3600 * 1000);
	const endTime = new Date(now.getTime() + 24 * 3600 * 1000);

	const db = new Client(DB_URL);
	await db.connect();
	try {
		await db.queryArray`
			UPDATE leagues
			SET enrollment_start = ${new Date(startTime.getTime() - 3600 * 1000)},
			    enrollment_end   = ${startTime},
			    start_time       = ${startTime},
			    end_time         = ${endTime}
			WHERE id = ${leagueId}
		`;
		await injectPrices(db, startTime, flatPrices());
	} finally {
		await db.end();
	}

	return { leagueId, startTime, matchTime, a, b };
}

function newMockApi(): apilib.MockApi {
	return new apilib.MockApi(config.MOCK_BASE_URL);
}

/** One user's match row for a round, straight out of postgres. */
async function fetchMatchRow(
	db: Client,
	leagueId: string,
	userId: string,
	round: number,
): Promise<{ short_coins: string[]; players: string[]; score: string | null; points: string | null }> {
	const result = await db.queryObject<{
		short_coins: string[];
		players: string[];
		score: string | null;
		points: string | null;
	}>`
		SELECT short_coins, players, score::text AS score, points::text AS points
		FROM match_participants
		WHERE league_id = ${leagueId} AND user_id = ${userId} AND round_number = ${round}
	`;
	assertEquals(result.rows.length, 1, `expected exactly one round-${round} row for ${userId}`);
	return result.rows[0];
}

// ─── 1. The direction decides the match and the standings ─────────────────────

Deno.test("API+Scheduler - a Down coin turns a falling price into a won round", async () => {
	// A runs the whole team Up. B runs the captain and one player Down.
	const league = await setupDirectionLeague({
		hoursSinceStart: RESOLVABLE_ROUND_OFFSET_HOURS,
		shortCoinsB: [CAPTAIN, SHORT_PLAYER],
	});

	const db = new Client(DB_URL);
	await db.connect();
	try {
		// The captain falls 20% and one player falls 10% by the round's
		// match_time; every other coin holds. Injected AT match_time, so
		// GetClosestAtOrBefore(match_time) can find nothing nearer.
		await injectPrices(db, league.matchTime, flatPrices({ [CAPTAIN]: 800, [SHORT_PLAYER]: 900 }));

		const mockApi = newMockApi();
		utils.assertResponse(await mockApi.pairMatch(league.leagueId), STATUS_CODE.OK);

		// The rows carry the direction, because every match endpoint serves them
		// verbatim and a card with no set badges every coin Up. Both players
		// are still on the league here, so the SCORE comes from the live
		// participant row, not from this copy.
		const frozenB = await fetchMatchRow(db, league.leagueId, league.b.userId, 1);
		assertEquals(
			[...frozenB.short_coins].sort(),
			[CAPTAIN, SHORT_PLAYER],
			"B's match row must carry the Down set it was paired with",
		);
		const frozenA = await fetchMatchRow(db, league.leagueId, league.a.userId, 1);
		assertEquals(frozenA.short_coins, [], "A runs everything Up, so A's row carries an empty set");

		utils.assertResponse(await mockApi.resolveMatch(league.leagueId), STATUS_CODE.OK);

		const resolvedA = await fetchMatchRow(db, league.leagueId, league.a.userId, 1);
		const resolvedB = await fetchMatchRow(db, league.leagueId, league.b.userId, 1);

		// Resolution rewrites captain, players and the set together. Nobody
		// swapped here, so this does not pin the rewrite itself — that is
		// TestResolveRound_WritesTheDownSetBesideTheResolvedLineup. What it
		// catches is a resolution write that CLEARS the column or sends SQL
		// NULL into it, which no Go test can see.
		assertEquals(
			[...resolvedB.short_coins].sort(),
			[CAPTAIN, SHORT_PLAYER],
			"the resolved row must keep the Down set its score used",
		);
		assertEquals(resolvedA.short_coins, [], "A's resolved row must carry an empty set, not null");

		const scoreA = Number(resolvedA.score);
		const scoreB = Number(resolvedB.score);

		assert(scoreB > 0, `B bet the fall and must score positive; got ${scoreB}`);
		assert(scoreA < 0, `A bet the rise and must score negative; got ${scoreA}`);
		assertEquals(
			Number(resolvedB.points),
			1,
			`B must take the round: B=${scoreB} A=${scoreA}`,
		);
		assertEquals(Number(resolvedA.points), 0, "A must lose the round");

		// The standings follow the round. LP is match points plus portfolio
		// strength, and both terms favour B here — B holds the winning point,
		// and B's Down coins gain from the same fall that costs A.
		const boardResp = await league.b.api.getLeaderboard(league.leagueId);
		utils.assertResponse(boardResp, STATUS_CODE.OK);
		const rows = boardResp.data!;
		const rowB = rows.find((r) => r.id === league.b.userId);
		const rowA = rows.find((r) => r.id === league.a.userId);
		assert(rowB !== undefined && rowA !== undefined, "both players must appear on the board");
		assert(
			rowB!.rank < rowA!.rank,
			`B must outrank A: B rank ${rowB!.rank}, A rank ${rowA!.rank}`,
		);
		assert(
			rowB!.lp > rowA!.lp,
			`B's LP must beat A's: B ${rowB!.lp}, A ${rowA!.lp}`,
		);

		// The board names the directions it ranked by, and never as null.
		assertEquals(
			[...shortCoinsOf(rowB)].sort(),
			[CAPTAIN, SHORT_PLAYER],
			"B's standings row must carry B's Down set",
		);
		assertEquals(shortCoinsOf(rowA), [], "A's standings row must carry an empty set, not null");
	} finally {
		await db.end();
	}
});

// ─── 2. A coin that is not on the team is a 400 ───────────────────────────────

Deno.test("API - POST /leagues/:id/join rejects a short_coins entry that is not on the team", async () => {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const createResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		entry_fee: 0,
		wallet_address: WALLET_A,
	});
	utils.assertResponse(createResp, STATUS_CODE.Created);
	const leagueId = createResp.data!.league_id!;

	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	// "stellar" is supported by the league and absent from this team. The
	// rejection lands before any voucher is issued, so nothing goes on-chain.
	const resp = await api.joinLeague(leagueId, {
		captain: CAPTAIN,
		players: [SHORT_PLAYER, "solana", "cardano", "ripple"],
		reserves: [],
		short_coins: ["stellar"],
		wallet_address: WALLET_B,
		entry_code: utils.entryCodeFor(leagueId),
	});
	assertEquals(resp.status, STATUS_CODE.BadRequest, `expected 400, got ${resp.status}: ${resp.error}`);
	assert(
		(resp.error ?? "").includes("short_coins must name coins on the team"),
		`unexpected message: ${resp.error}`,
	);

	// And no pending row survives the rejection.
	const db = new Client(DB_URL);
	await db.connect();
	try {
		const rows = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM pending_league_participants WHERE league_id = ${leagueId}
		`;
		assertEquals(Number(rows.rows[0].count), 0, "a rejected join must leave no pending row");
	} finally {
		await db.end();
	}
});

// ─── 3. A stranger never sees a bench coin in the set ─────────────────────────

Deno.test("API - GET /leagues/:id/teams/:user hides a BENCH Down coin from everyone but the owner", async () => {
	// A super-subs league so both players carry a three-coin bench. B runs the
	// captain Down (a starter) and one RESERVE Down.
	const league = await setupDirectionLeague({
		hoursSinceStart: PENDING_ROUND_OFFSET_HOURS,
		superSubs: true,
		reserves: ["polkadot", BENCH_COIN, "litecoin"],
		shortCoinsB: [CAPTAIN, BENCH_COIN],
	});

	// The owner sees the whole set, bench included.
	const asOwner = await league.b.api.getTeam(league.leagueId, league.b.userId);
	utils.assertResponse(asOwner, STATUS_CODE.OK);
	assertEquals(
		[...shortCoinsOf(asOwner.data)].sort(),
		[CAPTAIN, BENCH_COIN],
		"the owner must see the bench half of their own Down set",
	);

	// A rival sees the starters' half only. The bench coin is on B's bench, and
	// naming it would leak the bench through a second field — the same leak
	// issue #238 closed on `reserves`.
	const asRival = await league.a.api.getTeam(league.leagueId, league.b.userId);
	utils.assertResponse(asRival, STATUS_CODE.OK);
	assertEquals(
		shortCoinsOf(asRival.data),
		[CAPTAIN],
		"a rival must see the starters' Down coins and nothing else",
	);
	assertEquals(asRival.data!.reserves ?? [], [], "a rival must not receive the bench at all");

	// The empty case is `[]` on the wire rather than null: B looks at A, who
	// runs everything Up. (B is a member, so the league is visible. An
	// ANONYMOUS viewer gets a 404 here instead — this is a custom league, and
	// PRIV-06 hides it from everyone outside it, direction or no direction.)
	const asMemberOfUpTeam = await league.b.api.getTeam(league.leagueId, league.a.userId);
	utils.assertResponse(asMemberOfUpTeam, STATUS_CODE.OK);
	assertEquals(
		shortCoinsOf(asMemberOfUpTeam.data),
		[],
		"A runs everything Up, so the set is empty, not null",
	);
	assertEquals(
		asMemberOfUpTeam.data!.short_coins,
		[],
		"the key must be present as an empty array, never omitted or null",
	);

	const anonApi = new apilib.Api(config.BASE_URL);
	const asAnon = await anonApi.getTeam(league.leagueId, league.a.userId);
	assertEquals(asAnon.status, STATUS_CODE.NotFound, "a custom league is invisible to an anonymous viewer");
});

// ─── 4. A swap after pairing moves a direction onto the row, never off a coin ─

Deno.test("API+Scheduler - a Down reserve swapped in after pairing takes its direction onto the pending row", async () => {
	// A and B hold the same team and the same bench. The ONE difference is that
	// B runs the bench coin Down, so every later difference between them has
	// exactly one cause.
	const league = await setupDirectionLeague({
		hoursSinceStart: PENDING_ROUND_OFFSET_HOURS,
		superSubs: true,
		reserves: ["polkadot", BENCH_COIN, "litecoin"],
		shortCoinsB: [BENCH_COIN],
	});

	const db = new Client(DB_URL);
	await db.connect();
	try {
		utils.assertResponse(await newMockApi().pairMatch(league.leagueId), STATUS_CODE.OK);

		// The row is starters-only, so a Down BENCH coin never reaches it.
		const frozenBefore = await fetchMatchRow(db, league.leagueId, league.b.userId, 1);
		assertEquals(
			frozenBefore.short_coins,
			[],
			"a bench coin must not appear on the match row",
		);

		// Put the bench coin ABOVE the league baseline just before the swap, so
		// the segment the swap opens starts high and the fall below is
		// unambiguous.
		await injectPrices(db, new Date(), { [BENCH_COIN]: 1200 });

		// Both players promote the bench coin over ripple. The payload carries
		// no direction: a swap is a permutation of slots, and the direction is
		// fixed for the league.
		const swapped = {
			captain: CAPTAIN,
			players: [SHORT_PLAYER, "solana", "cardano", BENCH_COIN],
			reserves: ["polkadot", "ripple", "litecoin"],
		};
		utils.assertResponse(await league.a.api.swapTeam(league.leagueId, swapped), STATUS_CODE.OK);
		utils.assertResponse(await league.b.api.swapTeam(league.leagueId, swapped), STATUS_CODE.OK);

		// The stored set is untouched by the swap.
		const afterSwap = await league.b.api.getTeam(league.leagueId, league.b.userId);
		utils.assertResponse(afterSwap, STATUS_CODE.OK);
		assertEquals(
			shortCoinsOf(afterSwap.data),
			[BENCH_COIN],
			"a swap must not add, drop or flip a direction",
		);
		assert(
			afterSwap.data!.players.includes(BENCH_COIN),
			"the swap must have promoted the bench coin into the starters",
		);

		// The pending row carries the lineup its card shows, so it follows the
		// team — and the directions follow with it. A promoted Down coin sitting
		// in `players` with `short_coins` left behind draws Up on every card
		// while the team runs it Down.
		const pendingAfter = await fetchMatchRow(db, league.leagueId, league.b.userId, 1);
		assert(
			pendingAfter.players.includes(BENCH_COIN),
			"the pending row must follow the team into the promoted coin's slot",
		);
		assertEquals(
			pendingAfter.short_coins,
			[BENCH_COIN],
			"the promoted coin's direction must follow it onto the pending row",
		);

		// The promoted coin now falls below the price its segment opened at. B
		// is Down on it and A is Up on it, and nothing else about the two teams
		// differs. (A scheduler tick landing in the milliseconds between this
		// write and the read below would reset the coin to the fixture price
		// and tie the two — a 10-minute cadence against a ~50ms window.)
		await injectPrices(db, new Date(), { [BENCH_COIN]: 800 });

		const boardResp = await league.b.api.getLeaderboard(league.leagueId);
		utils.assertResponse(boardResp, STATUS_CODE.OK);
		const rowB = boardResp.data!.find((r) => r.id === league.b.userId);
		const rowA = boardResp.data!.find((r) => r.id === league.a.userId);
		assert(rowB !== undefined && rowA !== undefined, "both players must appear on the board");
		assert(
			rowB!.lp > rowA!.lp,
			`the promoted coin must score in B's direction: B ${rowB!.lp}, A ${rowA!.lp}`,
		);

		// The promoted coin is a starter now, so a rival may see its direction.
		assertEquals(
			shortCoinsOf(rowB),
			[BENCH_COIN],
			"the standings row must name the promoted coin's direction",
		);
	} finally {
		await db.end();
	}
});
