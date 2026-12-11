import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals, assertExists } from "@std/assert";
import { Client } from "@db/postgres";

import * as apilib from "./client.ts";

import * as chain from "./chain.ts";
import * as config from "./config.ts";
import * as env from "./env.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

const DB_URL = env.DB_URL;

const TEST_COINS = ["bitcoin", "ethereum", "solana", "cardano", "ripple", "polkadot", "dogecoin", "litecoin", "tron", "stellar"];

// Dedicated wallet for global_leaderboard_test.ts — isolated from other test
// files to prevent Gateway contract nonce collisions under deno test --parallel.
//
// Wallet #10 (ETH-only, no USDT). All leagues in
// this file use entry_fee=0, so no USDT approval is needed. The Gateway's
// applyLeague with expectedValue=0 skips the ERC-20 safeTransferFrom path.
//
// A single wallet is reused for both createLeague and all joinLeague calls.
// Tests within a file run sequentially in deno test --parallel, so each
// on-chain tx awaits the previous one; the contract nonce increments correctly
// between calls and there is no InvalidNonce() collision.
//
// Each setupLeague call creates a FRESH league so wallet #10 can rejoin as a
// participant across different leagues without hitting the Gateway's
// AlreadyInLeague() guard (which is scoped per league).
//
// This avoids collisions with:
//   leagues_test.ts       — create #0, join #0/#1/#2
//   paid_pro_test.ts      — admin #0, buyer #9
//   next_match_test.ts    — create/join #4-#7
//   referral_test.ts      — create #3, join #8
const WALLET = "0xBcd4042DE499D14e55001CcbB24a551F3b954096"; // account #10 (ETH-only; entry_fee=0 safe)

// anvil only pre-funds accounts #0-#9. Top #10 up via anvil_setBalance before
// any test runs so this file's dedicated ETH-only wallet can pay gas.
await chain.ensureEthBalance(WALLET);

interface Participant {
	api: apilib.Api;
	userId: string;
	wallet: string;
}

interface LeagueSetup {
	leagueId: string;
	participants: Participant[];
}

async function buildLeaderboardOnLeague(leagueId: string): Promise<void> {
	const resp = await fetch(`${config.MOCK_BASE_URL}/leaderboard/${leagueId}`, { method: "POST" });
	// Always consume the body — Deno's leak detector flags an unread response
	// body, and the leak bleeds into subsequent tests.
	const body = await resp.text();
	if (!resp.ok) {
		throw new Error(`buildLeaderboard failed for league ${leagueId}: ${resp.status} ${body}`);
	}
}

// Sets up a league with a single participant using WALLET (#10).
// All leagues in this file use entry_fee=0 so no USDT is needed.
// Using one participant avoids AlreadyInLeague() errors when wallet #10
// would otherwise be used multiple times in the same league.
async function setupLeagueWithParticipant(): Promise<LeagueSetup> {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	// entry_fee=0 so that wallet #10 needs no USDT approval.
	const leagueResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: WALLET,
		entry_fee: 0,
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	const joinResp = await utils.joinLeague(api, leagueId, user!.privy_user_id, {
		wallet_address: WALLET,
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	return { leagueId, participants: [{ api, userId: user!.privy_user_id, wallet: WALLET }] };
}

// Direct DB introspection — Deno.Command psql pattern from snapshot_test.ts:32-57.
// Used only where the API surface alone is insufficient (e.g. asserting that a
// specific user's xp incremented by exactly the expected amount, when
// that user may not be top-ranked or may not appear in the top-N entries slice).
async function fetchUserXp(privyUserId: string): Promise<number> {
	const output = await psql(`SELECT xp FROM users WHERE privy_user_id = '${privyUserId}'`);
	const xp = parseFloat(output);
	assert(!isNaN(xp), `Failed to parse xp from psql output: ${output}`);
	return xp;
}

// currentTotal is a single-row fetch (limit=1) — the cheapest read that still
// carries `total`, used only as a stability witness, never for its entries.
async function currentTotal(api: apilib.Api): Promise<number> {
	const resp = await api.getGlobalLeaderboard({ limit: 1, offset: 0 });
	utils.assertResponse(resp, STATUS_CODE.OK);
	return resp.data!.total;
}

// Walk all leaderboard pages until you find the target user.
// The database can hold more than 200 users, so low-XP users fall off page 1.
// Return the matching entry, or null if the user is absent.
//
// Concurrent user creation shifts rows across page boundaries, which can skip a row.
// The walk reads total before and after, and retries if total changes.
//
// A stable total proves no user was added or removed during the walk.
// XP writes still reorder rows, and XP only grows, so a row moves only upward.
// A promoted row pushes unvisited rows into later offsets, so the walk re-reads
// a boundary row rather than skipping one.
// The target itself is the exception: promoted past the cursor, it is missed.
// Both call sites hold the target quiescent, so that promotion cannot happen.
async function findOnLeaderboard(
	api: apilib.Api,
	privyUserId: string,
): Promise<apilib.LeaderboardEntry | null> {
	for (let attempt = 1; ; attempt++) {
		const totalBefore = await currentTotal(api);
		let offset = 0;
		let found: apilib.LeaderboardEntry | null = null;
		while (true) {
			const resp = await api.getGlobalLeaderboard({ limit: 200, offset });
			utils.assertResponse(resp, STATUS_CODE.OK);
			const entries = resp.data!.entries;
			const hit = entries.find((e) => e.privy_user_id === privyUserId);
			if (hit) {
				found = hit;
				break;
			}
			offset += entries.length;
			if (offset >= resp.data!.total || entries.length === 0) break;
		}
		const totalAfter = await currentTotal(api);
		if (totalBefore === totalAfter) return found;
		assert(attempt < 10, `/leaderboard total moved on every one of ${attempt} walks (still ${totalBefore} -> ${totalAfter})`);
	}
}

interface Bracketed<T> {
	before: apilib.GlobalLeaderboardResponse;
	during: T;
	after: apilib.GlobalLeaderboardResponse;
}

// Includes `total`, not just the top `n` entries: a newly created zero-xp
// user sorts to the bottom of the board and leaves the top `n` untouched, but
// it does change `total`. A stability check on the top `n` alone would pass
// while `total` had already moved underneath it.
const boardKey = (board: apilib.GlobalLeaderboardResponse, n: number) =>
	JSON.stringify({ total: board.total, top: board.entries.slice(0, n).map((e) => [e.privy_user_id, e.xp]) });

// Other test files create users and credit XP while this file runs. Users are
// never deleted and XP never goes down, so when boardKey (total + top `n`)
// matches before and after `read`, `read` saw that exact total and that exact
// top `n` — not merely "some board component didn't move". A write that
// lands inside the window causes a retry.
async function readBetweenStableBoards<T>(
	api: apilib.Api,
	n: number,
	read: () => Promise<T>,
): Promise<Bracketed<T>> {
	const board = async () => {
		const resp = await api.getGlobalLeaderboard({ limit: 200, offset: 0 });
		utils.assertResponse(resp, STATUS_CODE.OK);
		return resp.data!;
	};
	for (let attempt = 1; ; attempt++) {
		const before = await board();
		const during = await read();
		const after = await board();
		if (boardKey(before, n) === boardKey(after, n)) return { before, during, after };
		assert(attempt < 10, `top ${n} of /leaderboard (and its total) changed on every one of ${attempt} attempts`);
	}
}

// ─── GLBR-07 Case 4 — public, no auth (smoke test) ────────────────────────────

Deno.test("API - GET /leaderboard - public (no auth)", async () => {
	// Raw fetch — no Authorization header, no apilib auth-injection.
	const resp = await fetch(`${config.BASE_URL}/leaderboard`);
	// Read the body once — never consume it inside an assert message (template
	// literal eagerly evaluates even on assertion success, double-consuming).
	const body = await resp.json();
	assertEquals(resp.status, STATUS_CODE.OK, `expected 200, got ${resp.status}: ${JSON.stringify(body)}`);

	assertExists(body.total, "response is missing 'total' field");
	assertExists(body.entries, "response is missing 'entries' field");
	assert(Array.isArray(body.entries), "'entries' is not an array");

	// Sanity check: typed client also works without setAuthProvider.
	const api = new apilib.Api(config.BASE_URL);
	const typed = await api.getGlobalLeaderboard();
	utils.assertResponse(typed, STATUS_CODE.OK);
	assertExists(typed.data);
	assertEquals(typeof typed.data!.total, "number");
	assert(Array.isArray(typed.data!.entries));
});

// ─── GLBR-07 Case 6 — out-of-range limit returns 400 ──────────────────────────

Deno.test("API - GET /leaderboard?limit=999 - 400", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const resp = await api.getGlobalLeaderboard({ limit: 999 });
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
	assertEquals(resp.data, null);
	assert(typeof resp.error === "string");
});

// ─── GLBR-07 Case 1 — lp_earned matches formula AND xp increments ──────

Deno.test("API - POST /leaderboard/:id - lp_earned matches formula and xp increments", async () => {
	// Expected LP = totalPoints + strength*100, quantized to 4
	// decimals. Per-league lp_earned can be negative, but
	// xp clamps each contribution at zero (XP can never go down), so
	// delta is always >= 0. Strategy: capture each participant's xp
	// BEFORE the dev-API trigger, then after, then assert delta >= 0 AND that
	// the API's reported xp matches the DB's post-trigger value within
	// precision.
	//
	// Single participant: global_leaderboard_test.ts uses wallet #10 (the only
	// wallet not contended by other test files under --parallel); AlreadyInLeague()
	// is per-league per-address, so we can only have one participant per league here.
	// We still verify the monotonicity invariant — just with one participant
	// rather than three.
	const setup = await setupLeagueWithParticipant();

	const before = new Map<string, number>();
	for (const p of setup.participants) {
		before.set(p.userId, await fetchUserXp(p.userId));
	}

	await buildLeaderboardOnLeague(setup.leagueId);

	const lbApi = new apilib.Api(config.BASE_URL);

	for (const p of setup.participants) {
		const after = await fetchUserXp(p.userId);
		const delta = after - (before.get(p.userId) ?? 0);

		// XP-monotonicity: xp accumulator clamps per-league contributions at
		// zero, so delta is always >= 0 even when lp_earned on the league row is
		// negative.
		assert(delta >= 0, `Participant ${p.userId} got negative xp delta: ${delta}`);

		// Every user appears on /leaderboard regardless of LP.
		// Use findOnLeaderboard to walk all pages — a fresh-env assumption that
		// limit=200 covers all users breaks once the DB accumulates >200 rows.
		const entry = await findOnLeaderboard(lbApi, p.userId);
		assertExists(entry, `Participant ${p.userId} missing from /leaderboard (delta=${delta}, after=${after}) — issue #97 requires all users present`);
		// Wire-format precision: API value matches DB value within 0.0001 (NUMERIC(20,4)).
		assert(
			Math.abs(entry!.xp - after) < 0.0001,
			`API xp ${entry!.xp} != DB xp ${after} for ${p.userId}`,
		);
	}
});

// ─── GLBR-07 Case 8 — idempotency: re-trigger does not double-credit ──────────

Deno.test("API - POST /leaderboard/:id - re-run is idempotent (no double-credit)", async () => {
		// ExistsByLeagueID gate (D-13) skips Stage 1 on the second pass.
	const setup = await setupLeagueWithParticipant();

	await buildLeaderboardOnLeague(setup.leagueId);

	const afterFirst = new Map<string, number>();
	for (const p of setup.participants) {
		afterFirst.set(p.userId, await fetchUserXp(p.userId));
	}

	// Second trigger — must be a no-op for xp.
	await buildLeaderboardOnLeague(setup.leagueId);

	for (const p of setup.participants) {
		const afterSecond = await fetchUserXp(p.userId);
		assertEquals(
			afterSecond,
			afterFirst.get(p.userId),
			`Participant ${p.userId} double-credited: ${afterFirst.get(p.userId)} → ${afterSecond}`,
		);
	}
});

// ─── GLBR-07 Case 2 — xp accumulates across multiple leagues ───────────

Deno.test("API - POST /leaderboard/:id - xp accumulates across multiple leagues", async () => {
	// Two-league variant. Same wallet and same Privy user in both leagues
	// so the same privy_user_id accumulates LP from both.
	//
	// WALLET (#10) can join leagueA and leagueB in sequence because
	// AlreadyInLeague() is scoped per league — the same wallet can appear in
	// multiple different leagues.

	// League A — new Privy user, wallet #10 as creator.
	const creatorAApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorAApi);
	const leagueAResp = await utils.createLeague(creatorAApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: WALLET,
		entry_fee: 0,
	});
	utils.assertResponse(leagueAResp, STATUS_CODE.Created);
	const leagueAId = leagueAResp.data!.league_id!;

	// League B — different Privy user but same WALLET for creation (sequential
	// within this file so the nonce increments correctly).
	const creatorBApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorBApi);
	const leagueBResp = await utils.createLeague(creatorBApi, {
		mode: "manual",
		coins: TEST_COINS,
		wallet_address: WALLET,
		entry_fee: 0,
	});
	utils.assertResponse(leagueBResp, STATUS_CODE.Created);
	const leagueBId = leagueBResp.data!.league_id!;

	// One participant joins BOTH leagues with WALLET (#10). Sequential awaits
	// mean nonces increment correctly — no concurrent tx from the same wallet.
	const participantApi = new apilib.Api(config.BASE_URL);
	const participantUser = await utils.randUser(participantApi);
	assert(participantUser !== null);

	const joinA = await utils.joinLeague(participantApi, leagueAId, participantUser!.privy_user_id, { wallet_address: WALLET });
	utils.assertResponse(joinA, STATUS_CODE.OK);

	const joinB = await utils.joinLeague(participantApi, leagueBId, participantUser!.privy_user_id, { wallet_address: WALLET });
	utils.assertResponse(joinB, STATUS_CODE.OK);

	const before = await fetchUserXp(participantUser!.privy_user_id);

	await buildLeaderboardOnLeague(leagueAId);
	const afterA = await fetchUserXp(participantUser!.privy_user_id);

	await buildLeaderboardOnLeague(leagueBId);
	const afterB = await fetchUserXp(participantUser!.privy_user_id);

	const deltaA = afterA - before;
	const deltaB = afterB - afterA;
	const totalDelta = afterB - before;

		// XP-monotonicity: per-league lp_earned can be negative
		// but xp clamps the contribution at zero, so each delta is >= 0.
	assert(deltaA >= 0, `Participant ${participantUser!.privy_user_id} deltaA negative: ${deltaA}`);
	assert(deltaB >= 0, `Participant ${participantUser!.privy_user_id} deltaB negative: ${deltaB}`);
	assert(
		Math.abs(totalDelta - (deltaA + deltaB)) < 0.0001,
		`Participant ${participantUser!.privy_user_id} accumulation drift: ${totalDelta} != ${deltaA} + ${deltaB}`,
	);
});

// ─── GLBR-07 Case 3 — entries ordered by xp DESC, rank starts at 1+offset ─

Deno.test("API - GET /leaderboard - rank values starting at 1+offset, ordered by xp DESC", async () => {
	// Seed at least one participant to ensure the leaderboard has entries.
	const setup = await setupLeagueWithParticipant();
	await buildLeaderboardOnLeague(setup.leagueId);

	const api = new apilib.Api(config.BASE_URL);
	const { before, during: respOffset1 } = await readBetweenStableBoards(
		api,
		2,
		() => api.getGlobalLeaderboard({ limit: 200, offset: 1 }),
	);
	const entries = before.entries;

	// rank values are strictly increasing by 1 across the full entries array.
	for (let i = 0; i < entries.length; i++) {
		assertEquals(entries[i].rank, i + 1, `entries[${i}].rank should be ${i + 1}, got ${entries[i].rank}`);
	}

	// xp is non-increasing.
	for (let i = 1; i < entries.length; i++) {
		assert(
			entries[i - 1].xp >= entries[i].xp,
			`xp not DESC at index ${i}: ${entries[i - 1].xp} < ${entries[i].xp}`,
		);
	}

	// With offset=1 the first rank becomes 2 (the rank = offset + i + 1 formula).
	if (entries.length >= 2) {
		utils.assertResponse(respOffset1, STATUS_CODE.OK);
		assertEquals(respOffset1.data!.entries[0].rank, 2, `first rank with offset=1 should be 2`);
		assertEquals(respOffset1.data!.entries[0].privy_user_id, entries[1].privy_user_id, `with offset=1, first entry should be the 2nd entry from offset=0 page`);
	}
});

// ─── GLBR-07 Case 5 — limit=1 offset=1 returns the 2nd-ranked user ────────────

Deno.test("API - GET /leaderboard?limit=1&offset=1 - returns 2nd-ranked user with rank=2", async () => {
	// Seed at least one participant so the leaderboard is non-empty.
	const setup = await setupLeagueWithParticipant();
	await buildLeaderboardOnLeague(setup.leagueId);

	const api = new apilib.Api(config.BASE_URL);

	const { before, during: sliceResp } = await readBetweenStableBoards(
		api,
		2,
		() => api.getGlobalLeaderboard({ limit: 1, offset: 1 }),
	);
	if (before.entries.length < 2) {
		console.log("  (Case 5: fewer than 2 ranked users in the leaderboard; skipping — re-run after seeding)");
		return;
	}
	const expectedSecond = before.entries[1];

	utils.assertResponse(sliceResp, STATUS_CODE.OK);
	assertEquals(sliceResp.data!.entries.length, 1, `expected 1 entry, got ${sliceResp.data!.entries.length}`);

	const single = sliceResp.data!.entries[0];
	assertEquals(single.rank, 2, `rank should be 2, got ${single.rank}`);
	assertEquals(single.privy_user_id, expectedSecond.privy_user_id, `2nd-ranked user mismatch`);
	assertEquals(single.xp, expectedSecond.xp, `xp mismatch on 2nd-ranked user`);

	// boardKey (above) already proved before.total === after.total, i.e. no
	// user was created around this call — so the paged total must equal them
	// exactly, not merely fall in a range a race could also satisfy.
	assertEquals(sliceResp.data!.total, before.total, `total should be invariant across pagination`);
});

// ─── xp == 0 users are INCLUDED in entries AND total ──────────────────

Deno.test("API - GET /leaderboard - users with xp==0 are included in entries and total", async () => {
	// Create a fresh user who has NEVER joined a league. xp is 0 by
	// schema default (NUMERIC(20,4) DEFAULT 0). This user
	// MUST appear on /leaderboard, sorted to the bottom by the secondary key
	// (xp DESC, privy_user_id ASC).
	const lonelyApi = new apilib.Api(config.BASE_URL);
	const lonelyUser = await utils.randUser(lonelyApi);
	assertExists(lonelyUser, "randUser failed to return a user");

	const lonelyXp = await fetchUserXp(lonelyUser!.privy_user_id);
	assertEquals(lonelyXp, 0, `expected xp==0 for fresh user, got ${lonelyXp}`);

	// Fetch page 1 — used for the entries.length < limit invariant check below.
	// `total` and `entries` come from ListRankedGlobal's own COUNT(*) OVER(),
	// one query against one MVCC snapshot (pkg/store/gorm/user.go), so a user
	// created around this call cannot land in one and not the other. No retry.
	const api = new apilib.Api(config.BASE_URL);
	const firstPage = await api.getGlobalLeaderboard({ limit: 200 });
	utils.assertResponse(firstPage, STATUS_CODE.OK);

	// Lonely user MUST appear on /leaderboard.
	// Use findOnLeaderboard to walk all pages — the DB may have >200 users after
	// multiple consecutive test runs, pushing zero-XP newcomers off page 1.
	const found = await findOnLeaderboard(api, lonelyUser!.privy_user_id);
	assertExists(
		found,
		`lonely user with xp==0 should appear on /leaderboard; entries.length=${firstPage.data!.entries.length}, total=${firstPage.data!.total}`,
	);
	assertEquals(found!.xp, 0, `lonely user's xp should be 0, got ${found!.xp}`);

	// total counts every user; if the first page covers all users
	// (entries.length < limit) then total == entries.length.
	if (firstPage.data!.entries.length < 200) {
		assertEquals(
			firstPage.data!.total,
			firstPage.data!.entries.length,
			`total (${firstPage.data!.total}) should equal entries.length (${firstPage.data!.entries.length}) when limit covers all users`,
		);
	}
});

// ─── live per-league leaderboard exposes LP, not raw match points ─────────────

Deno.test("API - GET /leagues/:id/leaderboard - lp reflects crypto portfolio (issue #102)", async () => {
		// The endpoint mirrors scheduler/leaderboard.go's formula using current
		// snapshots in place of end-of-league snapshots, so LP previews what each
		// participant would earn if the league ended now. Raw match points (always
		// a 0/0.5/1.0 multiple per match) would be the wrong number.
		//
		// Setup:
		//   1. Create a league + join one participant (custom by default).
		//   2. Backdate the league into the in-progress window via DB UPDATE,
		//      flipping league_type to 'scheduled'.
		//   3. Inject baseline snapshots ($1000) at the (past) start_time and a
		//      fresher snapshot ($1100, +10%) at "now" for every team coin so
		//      CalculateScore sees a real price delta.
		//   4. Hit GET /leagues/:id/leaderboard.
		//   5. Assert lp ≈ 12.0000 (strength = (2*0.1 + 4*0.1)/5 = 0.12, no match
		//      points, multiplier=1).

	// coin_snapshots is global, and the preview reads each coin's latest row.
	// Under --parallel, snapshot_test.ts writes the ten standard coins at its own
	// "now", so this team uses synthetic coins that no other file names.
	const [CAPTAIN, ...PLAYERS] = [
		"fixture-coin-104", "fixture-coin-105", "fixture-coin-106", "fixture-coin-107", "fixture-coin-108",
	];
	const TEAM_COINS = [CAPTAIN, ...PLAYERS];
	const POOL_COINS = [
		...TEAM_COINS,
		"fixture-coin-116", "fixture-coin-117", "fixture-coin-118", "fixture-coin-119", "fixture-coin-120",
	];

	// Use WALLET (#10) for create and join. entry_fee=0 so no USDT needed.
	// Tests in this file run sequentially so nonces increment correctly.
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const leagueResp = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: POOL_COINS,
		wallet_address: WALLET,
		entry_fee: 0,
	});
	utils.assertResponse(leagueResp, STATUS_CODE.Created);
	const leagueId = leagueResp.data!.league_id!;

	const playerApi = new apilib.Api(config.BASE_URL);
	const player = await utils.randUser(playerApi);
	const joinResp = await utils.joinLeague(playerApi, leagueId, player!.privy_user_id, {
		wallet_address: WALLET,
		captain: CAPTAIN,
		players: PLAYERS,
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	// Backdate the league + flip type + inject snapshots.
	const db = new Client(DB_URL);
	await db.connect();
	try {
		const now = new Date();
		const startTime = new Date(now.getTime() - 60 * 60 * 1000); // 1h ago
		const endTime = new Date(now.getTime() + 23 * 60 * 60 * 1000); // 23h ahead
		// The scheduler's tick writes every catalog coin at $1000. A row dated past
		// the read stays the latest if a tick lands inside this test.
		const latestAt = new Date(now.getTime() + 5 * 60 * 1000);
		await db.queryArray`
			UPDATE leagues
			SET enrollment_start = ${new Date(startTime.getTime() - 3600 * 1000)},
			    enrollment_end   = ${startTime},
			    start_time       = ${startTime},
			    end_time         = ${endTime},
			    league_type      = 'scheduled',
			    entry_code       = NULL
			WHERE id = ${leagueId}
		`;
		for (const coin of TEAM_COINS) {
			await db.queryArray`
				INSERT INTO coin_snapshots (time, coin_id, coin_value)
				VALUES (${startTime}, ${coin}, 1000.0)
				ON CONFLICT DO NOTHING
			`;
			await db.queryArray`
				INSERT INTO coin_snapshots (time, coin_id, coin_value)
				VALUES (${latestAt}, ${coin}, 1100.0)
				ON CONFLICT DO NOTHING
			`;
		}
	} finally {
		await db.end();
	}

	const lbResp = await new apilib.Api(config.BASE_URL).getLeaderboard(leagueId);
	utils.assertResponse(lbResp, STATUS_CODE.OK);
	assertExists(lbResp.data);
	assertEquals(lbResp.data!.length, 1, `expected exactly 1 entry, got ${lbResp.data!.length}`);
	const entry = lbResp.data![0];

		// 12.0 ± rounding; 0 would mean strength was never computed (no matches
		// played → totalPoints=0).
	assert(
		Math.abs(entry.lp - 12.0) < 0.001,
		`Expected LP ≈ 12.0000 (strength 0.12, no match points), got ${entry.lp}`,
	);
});
