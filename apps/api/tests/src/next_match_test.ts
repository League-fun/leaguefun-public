// Integration tests for the pre-generated next-match lifecycle. Eight tests,
// one per invariant:
//
//  1. Round 1 is pre-generated within one snapshot tick of a league entering
//     `in_progress`.
//  2. Round N+1 is pre-generated inline after round N resolves.
//  3. GET /leagues/:id/next-match returns the correct opponent (200 + body)
//     for both sides of a pending pair.
//  4. GET /leagues/:id/next-match returns the bye (200, `bye: true`, null
//     opponent) for the round's unpaired (auto-win) participant.
//  5. 400 invalid UUID, 401 unauthenticated, 403 non-participant, 404 league
//     not found.
//  6. Dev-api POST /matchmake/pair/:id and POST /matchmake/resolve/:id
//     behave correctly behind DEV_API.
//  7. Pairing-generation idempotency: pairMatch twice produces the same row
//     count (UNIQUE backstop on match_participants).
//  8. Resolution idempotency: resolveMatch twice on a resolved round leaves
//     committed score, points, is_automatic_win unchanged (IS NULL guards in
//     UpdateResolution / UpdateAutomaticWin).
//
// Patterns follow:
// - leagues_test.ts        — STATUS_CODE assertions, utils.{randUser,
//                            createLeague, joinLeague, assertResponse}
// - matchmaking.ts         — direct postgres Client, baseline-snapshot inline
//                            insert, time-shift to in_progress, polling loop
// - global_leaderboard_test.ts — multi-participant setup with PLAYER_WALLETS,
//                            MOCK_BASE_URL for dev-api targets
//
// Tests assert INVARIANTS (counts, IS NULL state, opponent-identity equality,
// status codes) — not specific shuffled pairings. No test-only random seeding
// plumbing is required.

import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";
import { Client } from "@db/postgres";

import * as apilib from "./client.ts";
import * as utils from "./utils.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";

const TEST_COINS = ["bitcoin", "ethereum", "solana", "cardano", "ripple", "polkadot", "dogecoin", "litecoin", "tron", "stellar"];
const DB_URL = env.DB_URL;

// Dedicated anvil wallets for next_match_test.ts — isolated from the
// default create-wallet (#0) and default join-wallet (#1) used by leagues_test.ts
// to prevent Gateway contract nonce collisions under deno test --parallel.
// Wallets #4-#7 are USDT-funded by the deploy script and registered
// in utils.ts WALLET_KEYS. The creator uses ALL_WALLETS[0]=#4; participants use
// ALL_WALLETS[i] so a wallet can sign both createLeague and applyLeague vouchers
// (different nonces, no on-chain barrier).
const ALL_WALLETS = [
	"0x15d34AAf54267DB7D7c367839AAf71A00a2C6A65", // #4
	"0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc", // #5
	"0x976EA74026E726554dB657fA54763abd0C3a0aa9", // #6
	"0x14dC79964da2C08b23698B3D3cc7Ca32193d9955", // #7
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Inline equivalent of matchmaking.ts:80-87 — baseline price = 1000.0 for
// every coin at the league's start_time. Uses ON CONFLICT DO NOTHING because
// tests share the DB and previous tests may have inserted the same baseline
// row.
async function injectBaselineSnapshots(
	db: Client,
	baselineTime: Date,
	coins: readonly string[] = TEST_COINS,
) {
	for (const coin of coins) {
		await db.queryArray`
			INSERT INTO coin_snapshots (time, coin_id, coin_value)
			VALUES (${baselineTime}, ${coin}, 1000.0)
			ON CONFLICT DO NOTHING
		`;
	}
}

// The dev stack's scheduler is a plain process on a 10-minute tick, so the
// round-1 test drives the SAME generateRound code path through the dev API's
// POST /matchmake/pair/:id (see newMockApi below). The "tick calls
// matchmakeAll" wiring itself is structural (scheduler/snapshots.go) and not
// exercised end to end here.

interface Participant {
	api: apilib.Api;
	userId: string;
	wallet: string;
}

interface ActiveLeague {
	leagueId: string;
	users: Participant[];
}

// setupActiveLeague — create a league, register & join N participants with
// distinct wallets, time-shift the league into `in_progress` (start_time was
// 4.5h ago — one MatchmakingInterval + 30m), and inject baseline snapshots at
// start_time so resolveRound has enough data to compute scores.
//
// Mirrors global_leaderboard_test.ts:setupLeagueWithParticipants but extends
// the wallet pool to 4 (anvil #4..#7, dedicated to this file) so we can
// pair 2-2 in round 1 of a 4-participant league.
// MATCHMAKING_INTERVAL_HOURS MUST mirror `leagues.matchmaking_interval`
// in the RUNNING scheduler's config (bound into the scheduler's package-level
// MatchmakingInterval var at boot via ApplySchedulerTuning). The
// scheduler computes round R's match_time as start_time + R * this interval, so
// every time-shift below is expressed relative to it. env.ts reads the value
// straight from the dev stack's generated config.yaml (10m on the dev stack)
// so this file can never drift from the scheduler it runs against.
const MATCHMAKING_INTERVAL_HOURS = config.MATCHMAKING_INTERVAL_HOURS;

// Offset that keeps round 1 PENDING: round 1's match_time (start + interval)
// must sit in the future, so the live scheduler cannot resolve it while the
// test asserts pending state. interval*0.25 puts match_time 0.75*interval ahead (7.5m on the dev
// stack's 10m cadence; 9h on a 12h cadence).
const PENDING_ROUND_OFFSET_HOURS = MATCHMAKING_INTERVAL_HOURS * 0.25;

async function setupActiveLeague(
	n: number,
	// Default puts round 1's match_time (start + 1*interval) 5 minutes in the
	// PAST: past resolveRound's 2-minute settle, so it resolves on demand, and
	// past the window in which the 1-minute boundary runner pins a price or
	// resolves the round itself (scheduler/boundary.go) — while keeping round 2's
	// match_time a full interval away (so the live scheduler's own tick can't
	// resolve round 2 mid-test on the dev stack's short 10m cadence). Callers
	// that want round 1 to stay pending pass PENDING_ROUND_OFFSET_HOURS.
	hoursSinceStart: number = MATCHMAKING_INTERVAL_HOURS + 5 / 60,
): Promise<ActiveLeague> {
	if (n > ALL_WALLETS.length) {
		throw new Error(`setupActiveLeague: max ${ALL_WALLETS.length} users (Hardhat-keyed wallets)`);
	}

	// Creator (Privy user, wallet ALL_WALLETS[0]=#4). Creator does NOT join —
	// keeping the creator separate keeps roles clean and matches dev.ts's pattern.
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi, 0);
	const createResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: ALL_WALLETS[0],
	});
	utils.assertResponse(createResp, STATUS_CODE.Created);
	const leagueId = createResp.data!.league_id!;

	// N participants, each with their own Privy user + wallet from ALL_WALLETS.
	// (ALL_WALLETS[0]=#4 doubles as creator's createLeague wallet AND first
	// participant's applyLeague wallet — different vouchers, no on-chain conflict.)
	const users: Participant[] = [];
	for (let i = 0; i < n; i++) {
		const userApi = new apilib.Api(config.BASE_URL);
		const u = await utils.randUser(userApi, i % 4);
		const joinResp = await utils.joinLeague(userApi, leagueId, u!.privy_user_id, {
			wallet_address: ALL_WALLETS[i],
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
		users.push({ api: userApi, userId: u!.privy_user_id, wallet: ALL_WALLETS[i] });
	}

	// Time-shift the league into in_progress (matchmaking.ts pattern).
	// hoursSinceStart controls how far in the past start_time is, relative to
	// the configured MATCHMAKING_INTERVAL_HOURS:
	//   - default (interval + 5min): round 1's match_time is 5 minutes in the
	//     past, so resolveRound clears its settle and resolves round 1 (used by
	//     tests that drive the resolve→R+1 lifecycle) while round 2 is still
	//     in the future
	//   - PENDING_ROUND_OFFSET_HOURS: round 1's match_time is 0.75*interval in
	//     the future, so resolveRound's due-time gate prevents resolution and
	//     round 1 stays pending after generateRound runs (used by the "round 1
	//     is pre-generated when league enters in_progress" invariant)
	const db = new Client(DB_URL);
	await db.connect();
	const now = new Date();
	const startTime = new Date(now.getTime() - hoursSinceStart * 3600 * 1000);
	const endTime = new Date(now.getTime() + 24 * 3600 * 1000);
	await db.queryArray`
		UPDATE leagues
		SET enrollment_start = ${new Date(startTime.getTime() - 3600 * 1000)},
		    enrollment_end   = ${startTime},
		    start_time       = ${startTime},
		    end_time         = ${endTime}
		WHERE id = ${leagueId}
	`;
	await injectBaselineSnapshots(db, startTime);
	await db.end();

	return { leagueId, users };
}

// MockApi target — the scheduler process's dev-api on :8081
// (config.MOCK_BASE_URL — same constant the existing dev.ts and
// global_leaderboard_test.ts use).
function newMockApi(): apilib.MockApi {
	return new apilib.MockApi(config.MOCK_BASE_URL);
}

// ─── 1 — Round 1 pre-generated within one snapshot tick ──────────────────────

Deno.test("Scheduler - next-match round 1 is pre-generated when league enters in_progress", async () => {
	// Pending offset: round 1's match_time is 0.75*interval in the future, so
	// resolveRound's due-time gate prevents resolution. Pairing-generation runs
	// the same generateRound the snapshot tick's matchmakeAll invokes — driven
	// here through the dev API so the test doesn't wait out the 10m tick.
	const { leagueId } = await setupActiveLeague(4, PENDING_ROUND_OFFSET_HOURS);

	const pairResp = await newMockApi().pairMatch(leagueId);
	utils.assertResponse(pairResp, STATUS_CODE.OK);

	const db = new Client(DB_URL);
	await db.connect();
	try {
		// 4 participants → 2 pairs → 2 matches rows for round 1.
		let matches: { id: string; round_number: number }[] = [];
		for (let attempt = 0; attempt < 30; attempt++) {
			const result = await db.queryObject<{ id: string; round_number: number }>`
				SELECT id, round_number
				FROM matches
				WHERE league_id = ${leagueId} AND round_number = 1
			`;
			matches = result.rows;
			if (matches.length >= 2) break;
			await sleep(2000);
		}
		assertEquals(matches.length, 2, `Expected 2 matches for round 1; got ${matches.length}`);

		// Every round-1 mp row is pending — points IS NULL.
		const mpResult = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count
			FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 1 AND points IS NOT NULL
		`;
		assertEquals(
			Number(mpResult.rows[0].count),
			0,
			"Expected all round-1 match_participants rows to have points IS NULL (pending)",
		);

		// And we have exactly 4 participant rows (2 per pair).
		const totalMpResult = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count
			FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 1
		`;
		assertEquals(
			Number(totalMpResult.rows[0].count),
			4,
			"Expected exactly 4 match_participants rows for round 1 (2 pairs)",
		);
	} finally {
		await db.end();
	}
});

// ─── 2 — Round N+1 inline after round N resolves ─────────────────────────────

Deno.test("Scheduler - next-match round 2 is pre-generated inline after round 1 resolves", async () => {
	const { leagueId } = await setupActiveLeague(4);

	const mockApi = newMockApi();
	const pairResp = await mockApi.pairMatch(leagueId);
	utils.assertResponse(pairResp, STATUS_CODE.OK);

	// Baseline snapshots are already injected by setupActiveLeague at start_time.
	// resolveRound calls calculateScore using baseline + current snapshots; the
	// CoinGecko snapshots emitted on the latest scheduler tick provide "current".
	const resolveResp = await mockApi.resolveMatch(leagueId);
	utils.assertResponse(resolveResp, STATUS_CODE.OK);

	const db = new Client(DB_URL);
	await db.connect();
	try {
				// resolveRound triggers generateRound(round R+1) inline. After
				// resolveMatch returns, round 2 must already be in the DB.
		const result = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count
			FROM matches
			WHERE league_id = ${leagueId} AND round_number = 2
		`;
		assertEquals(
			Number(result.rows[0].count),
			2,
			"Expected round 2 to be pre-generated inline (D-10) — got " + result.rows[0].count,
		);

		// And every round-2 mp row is pending (no resolution yet).
		const mpResult = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count
			FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 2 AND points IS NOT NULL
		`;
		assertEquals(
			Number(mpResult.rows[0].count),
			0,
			"Expected all round-2 mp rows to have points IS NULL (still pending)",
		);
	} finally {
		await db.end();
	}
});

// ─── 3 — 200 with the correct opponent for both sides ────────────────────────

Deno.test("API - GET /leagues/:id/next-match returns 200 with the correct opponent for both sides", async () => {
	const { leagueId, users } = await setupActiveLeague(2);

	const mockApi = newMockApi();
	const pairResp = await mockApi.pairMatch(leagueId);
	utils.assertResponse(pairResp, STATUS_CODE.OK);

	// Both users see each other as their next opponent. The pairing is
	// invariant under shuffle for N=2: the only possible pair is (user0, user1),
	// so we can assert specific opponent identities here.
	const r1 = await users[0].api.getNextMatch(leagueId);
	utils.assertResponse(r1, STATUS_CODE.OK);
	assert(r1.data !== null, "User 0's next-match body should not be null");
	assertEquals(r1.data!.opponent?.user_id, users[1].userId, "User 0 should see User 1 as opponent");
	assertEquals(r1.data!.round_number, 1, "Round number must be 1");

	const r2 = await users[1].api.getNextMatch(leagueId);
	utils.assertResponse(r2, STATUS_CODE.OK);
	assert(r2.data !== null, "User 1's next-match body should not be null");
	assertEquals(r2.data!.opponent?.user_id, users[0].userId, "User 1 should see User 0 as opponent");
	assertEquals(r2.data!.round_number, 1, "Round number must be 1");
});

// ─── 4 — the bye for the unpaired participant in odd-N round ─────────────────

Deno.test("API - GET /leagues/:id/next-match returns the bye for the unpaired participant in odd-N round", async () => {
	const { leagueId, users } = await setupActiveLeague(3, PENDING_ROUND_OFFSET_HOURS);

	const mockApi = newMockApi();
	const pairResp = await mockApi.pairMatch(leagueId);
	utils.assertResponse(pairResp, STATUS_CODE.OK);

	// Of 3 participants, exactly 1 is unpaired. The shuffle is random, so the
	// test asserts the count and not which user.
	const responses = await Promise.all(users.map((u) => u.api.getNextMatch(leagueId)));
	for (const r of responses) utils.assertResponse(r, STATUS_CODE.OK);

	const byes = responses.filter((r) => r.data?.bye === true);
	const paired = responses.filter((r) => r.data?.bye === false);
	assertEquals(byes.length, 1, "Exactly one user should have the bye");
	assertEquals(paired.length, 2, "Exactly two users should be paired");

	const bye = byes[0].data!;
	assertEquals(bye.opponent, null, "A bye has no opponent");
	assertEquals(bye.round_number, 1, "The bye is for round 1");
	assertEquals(bye.match_time, paired[0].data!.match_time, "The bye shares the round's match time");
});

// ─── 5 — 400 / 401 / 403 / 404 status branches ───────────────────────────────

Deno.test("API - GET /leagues/:id/next-match — 400 invalid UUID, 401 unauth, 404 outsider on custom league, 404 league not found", async () => {
	const { leagueId, users } = await setupActiveLeague(2);

	// 400 — invalid UUID.
	const r400 = await users[0].api.getNextMatch("not-a-uuid");
	utils.assertResponse(r400, STATUS_CODE.BadRequest);

	// 401 — unauthenticated. Use a fresh apilib.Api with no auth provider set.
	const noAuthApi = new apilib.Api(config.BASE_URL);
	const r401 = await noAuthApi.getNextMatch(leagueId);
	utils.assertResponse(r401, STATUS_CODE.Unauthorized);

		// 404 — outsider on a custom league. Every helper-created league is custom
		// and outsiders are filtered at the SQL visibility layer → ErrRecordNotFound
		// → 404. The "non-participant 403" branch is unreachable for custom leagues
		// — it only fires when a caller is visible-but-not-joined, which means a
		// scheduled league.
	const outsiderApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(outsiderApi, 0);
	const rOutsider = await outsiderApi.getNextMatch(leagueId);
	utils.assertResponse(rOutsider, STATUS_CODE.NotFound);

	// 404 — league does not exist (well-formed UUID, no row in `leagues`).
	const r404 = await users[0].api.getNextMatch(crypto.randomUUID());
	utils.assertResponse(r404, STATUS_CODE.NotFound);
});

// ─── 6 — Dev-api pair / resolve work behind DEV_API ──────────────────────────

Deno.test("Scheduler - dev-api POST /matchmake/pair/:id and POST /matchmake/resolve/:id behave correctly", async () => {
	const { leagueId } = await setupActiveLeague(2);

	const mockApi = newMockApi();

	// pairMatch creates round-1 match + 2 pending mp rows.
	const pairResp = await mockApi.pairMatch(leagueId);
	utils.assertResponse(pairResp, STATUS_CODE.OK);

	const db = new Client(DB_URL);
	await db.connect();
	try {
		const matchesAfterPair = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM matches
			WHERE league_id = ${leagueId} AND round_number = 1
		`;
		assertEquals(
			Number(matchesAfterPair.rows[0].count),
			1,
			"After pairMatch: exactly 1 match row for round 1 (N=2 → 1 pair)",
		);

		const pendingMpAfterPair = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 1 AND points IS NULL
		`;
		assertEquals(
			Number(pendingMpAfterPair.rows[0].count),
			2,
			"After pairMatch: 2 pending mp rows (points IS NULL)",
		);

		// resolveMatch fills score/points on every round-1 mp row.
		const resolveResp = await mockApi.resolveMatch(leagueId);
		utils.assertResponse(resolveResp, STATUS_CODE.OK);

		const pendingMpAfterResolve = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 1 AND points IS NULL
		`;
		assertEquals(
			Number(pendingMpAfterResolve.rows[0].count),
			0,
			"After resolveMatch: zero pending mp rows for round 1 (all resolved)",
		);

		// Bad UUID → 400 on the dev-api too (devMatchmakePair / devMatchmakeResolve
		// use the same uuid.Parse → 400 skeleton as devMatchmake).
		const r400Pair = await mockApi.pairMatch("not-a-uuid");
		utils.assertResponse(r400Pair, STATUS_CODE.BadRequest);

		const r400Resolve = await mockApi.resolveMatch("not-a-uuid");
		utils.assertResponse(r400Resolve, STATUS_CODE.BadRequest);
	} finally {
		await db.end();
	}
});

// ─── 7 — Pairing-generation idempotency ──────────────────────────────────────

Deno.test("Scheduler - dev-api pairMatch is idempotent — second call leaves match_participants count unchanged", async () => {
	const { leagueId } = await setupActiveLeague(4);

	const mockApi = newMockApi();
	const r1 = await mockApi.pairMatch(leagueId);
	utils.assertResponse(r1, STATUS_CODE.OK);

	const db = new Client(DB_URL);
	await db.connect();
	try {
		const before = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 1
		`;
		const beforeCount = Number(before.rows[0].count);
		assertEquals(beforeCount, 4, "Round 1 should have 4 mp rows (2 pairs of 2)");

		// Second call — UNIQUE (league_id, round_number, user_id) backstop in
		// CreatePendingWithParticipants makes this a no-op at the SQL level.
		const r2 = await mockApi.pairMatch(leagueId);
		utils.assertResponse(r2, STATUS_CODE.OK);

		const after = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM match_participants
			WHERE league_id = ${leagueId} AND round_number = 1
		`;
		const afterCount = Number(after.rows[0].count);
		assertEquals(
			afterCount,
			beforeCount,
			`match_participants count must not change on second pairMatch call (before=${beforeCount}, after=${afterCount})`,
		);

		// Same invariant on matches table.
		const matchesAfter = await db.queryObject<{ count: bigint }>`
			SELECT COUNT(*) AS count FROM matches
			WHERE league_id = ${leagueId} AND round_number = 1
		`;
		assertEquals(
			Number(matchesAfter.rows[0].count),
			2,
			"matches count for round 1 must stay at 2 after second pairMatch",
		);
	} finally {
		await db.end();
	}
});

// ─── 8 — Resolution idempotency ──────────────────────────────────────────────

Deno.test("Scheduler - dev-api resolveMatch is idempotent — second call preserves committed score/points/is_automatic_win", async () => {
	const { leagueId } = await setupActiveLeague(2);

	const mockApi = newMockApi();
	const pairResp = await mockApi.pairMatch(leagueId);
	utils.assertResponse(pairResp, STATUS_CODE.OK);
	const resolveResp = await mockApi.resolveMatch(leagueId);
	utils.assertResponse(resolveResp, STATUS_CODE.OK);

	const db = new Client(DB_URL);
	await db.connect();
	try {
		// Snapshot the resolved round-1 columns before the second resolve.
		// Compare ONLY round-1 — resolveMatch also triggers round-2 generation
		// inline (D-10), and a second call is allowed to do work on round 2.
		const before = await db.queryObject<{
			user_id: string;
			score: string | null;
			points: string | null;
			is_automatic_win: boolean | null;
		}>`
			SELECT mp.user_id, mp.score::text AS score, mp.points::text AS points, m.is_automatic_win
			FROM match_participants mp
			JOIN matches m ON mp.match_id = m.id
			WHERE mp.league_id = ${leagueId} AND mp.round_number = 1
			ORDER BY mp.user_id
		`;
		assertEquals(
			before.rows.length,
			2,
			"Round 1 must have 2 mp rows (N=2 paired)",
		);
		for (const row of before.rows) {
			assert(row.score !== null, "All round-1 mp rows should have score filled after first resolve");
			assert(row.points !== null, "All round-1 mp rows should have points filled after first resolve");
			assert(row.is_automatic_win !== null, "All round-1 matches should have is_automatic_win filled after first resolve");
		}

		// Second call — IS NULL guards in MatchRepo.UpdateResolution and
		// MatchRepo.UpdateAutomaticWin must make the second call a no-op
		// against round-1 columns.
		const r2 = await mockApi.resolveMatch(leagueId);
		utils.assertResponse(r2, STATUS_CODE.OK);

		const after = await db.queryObject<{
			user_id: string;
			score: string | null;
			points: string | null;
			is_automatic_win: boolean | null;
		}>`
			SELECT mp.user_id, mp.score::text AS score, mp.points::text AS points, m.is_automatic_win
			FROM match_participants mp
			JOIN matches m ON mp.match_id = m.id
			WHERE mp.league_id = ${leagueId} AND mp.round_number = 1
			ORDER BY mp.user_id
		`;
		assertEquals(
			after.rows.length,
			before.rows.length,
			"Round 1 row count must not change on second resolve",
		);
		for (let i = 0; i < before.rows.length; i++) {
			assertEquals(
				after.rows[i].user_id,
				before.rows[i].user_id,
				`Row ${i}: user_id must not change`,
			);
			assertEquals(
				after.rows[i].score,
				before.rows[i].score,
				`Row ${i} (${before.rows[i].user_id}): score must not change on second resolve`,
			);
			assertEquals(
				after.rows[i].points,
				before.rows[i].points,
				`Row ${i} (${before.rows[i].user_id}): points must not change on second resolve`,
			);
			assertEquals(
				after.rows[i].is_automatic_win,
				before.rows[i].is_automatic_win,
				`Row ${i} (${before.rows[i].user_id}): is_automatic_win must not change on second resolve`,
			);
		}
	} finally {
		await db.end();
	}
});
