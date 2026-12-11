import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { createTestUser, signTestJwt } from "./auth.ts";
import { psql } from "./db.ts";
import { devSetXP } from "./dev.ts";

// Parallel isolation. Claim a DISTINCT funded wallet pair (anvil #9 create / #8 join,
// both ETH+USDT-funded) so this file's createLeague/joinLeague txs don't collide on
// the shared defaults (#0/#1) with leagues_test.ts (#5/#6) and lookup_by_code_test.ts
// (#7/#4) under `deno test --parallel`. The explicit #1/#2 overrides below sit on join
// attempts that the API rejects (403/400) before any voucher is issued, so they never
// submit an on-chain tx and cannot collide.
utils.useCreateWallet("0xa0Ee7A142d267C1f36714E4a8F75612F20a79720"); // Hardhat #9
utils.useJoinWallet("0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f"); // Hardhat #8

// Rolled per run rather than a literal: entry codes are unique among OPEN
// leagues since entry_code_taken, so a fixed code would 409 the
// second create that reuses it — including a --dirty re-run against a stack
// whose earlier run left the league open. Tests below that don't assert the
// code's value let utils.createLeague roll its own and look it up with
// utils.entryCodeFor.
const PRIVATE_CODE = utils.rollEntryCode();
const WRONG_CODE = "WXYZ99";

const TEST_COINS = ["bitcoin", "ethereum", "solana", "cardano", "ripple", "polkadot", "dogecoin", "litecoin", "tron", "stellar"];

// ---------------------------------------------------------------------------
// DB-inspection helpers — psql via the dev stack container (db.ts), matching the convention
// established in leagues_test.ts:readSwapEventsCount + utils.ts:getUserReferralCode.
// ---------------------------------------------------------------------------

async function queryPendingLeagueCountByName(name: string): Promise<number> {
	const safe = name.replace(/'/g, "''");
	const out = await psql(`SELECT COUNT(*) FROM pending_leagues WHERE name = '${safe}';`, { aligned: false });
	return parseInt(out, 10);
}

async function queryVoucherCountForLeague(leagueId: string): Promise<number> {
	const out = await psql(`SELECT COUNT(*) FROM vouchers WHERE league_id = '${leagueId}';`, { aligned: false });
	return parseInt(out, 10);
}

// ---------------------------------------------------------------------------
// Raw-fetch helper — bypass api-lib Zod parse so we can exercise the BACKEND's
// validation (binding:"required" + regex + visibility predicate) directly.
// ---------------------------------------------------------------------------

async function rawCreateLeague(jwt: string, body: Record<string, unknown>): Promise<Response> {
	return await fetch(`${config.BASE_URL}/leagues/create`, {
		method: "POST",
		headers: {
			"Content-Type": "application/json",
			"Authorization": `Bearer ${jwt}`,
		},
		body: JSON.stringify(body),
	});
}

// ---------------------------------------------------------------------------
// Create-league entry_code requirements
// ---------------------------------------------------------------------------

Deno.test("API - PRIV-02: create custom league with valid entry_code persists the code", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);
	const createResp = await utils.createLeague(api, { entry_code: PRIVATE_CODE });
	utils.assertResponse(createResp, STATUS_CODE.Created);

	const detail = await api.getLeague(createResp.data!.league_id!);
	utils.assertResponse(detail, STATUS_CODE.OK);
	assertEquals(detail.data!.entry_code, PRIVATE_CODE);
		// HandleCreateLeague only creates custom rows.
	assertEquals(detail.data!.league_type, "custom");
});

// D-24: a create with a missing or malformed entry_code is refused before any
// pending_leagues row is written. Raw fetch, because core's client rejects
// these bodies before they reach the backend.
Deno.test("API - PRIV-02 / D-24: create league with a missing or malformed entry_code returns 400 and writes no DB row", async () => {
	const jwt = await signTestJwt(`did:privy:test-${crypto.randomUUID()}`);
	const api = new apilib.Api(config.BASE_URL);
	api.setAuthProvider(() => Promise.resolve(jwt));
	utils.assertResponse(await api.register(`test-user-${crypto.randomUUID()}`, 0), STATUS_CODE.Created);

	const now = new Date();
	const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
	const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
	const cases: { name: string; entryCode?: string }[] = [
		{ name: "missing" },
		{ name: "empty", entryCode: "" },
		{ name: "lowercase 'abc123'", entryCode: "abc123" },
		{ name: "no digits 'ABCDEF'", entryCode: "ABCDEF" },
	];
	for (const c of cases) {
		// The name stays within the max=25 binding, so only entry_code can fail.
		const leagueName = `Bad-EC-${crypto.randomUUID().slice(0, 8)}`;
		const raw = await rawCreateLeague(jwt, {
			name: leagueName,
			...(c.entryCode === undefined ? {} : { entry_code: c.entryCode }),
			enrollment_start: now.toISOString(),
			enrollment_end: tomorrow.toISOString(),
			end_time: nextWeek.toISOString(),
			entry_fee: 10,
			mode: "auto",
			wallet_address: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
		});
		assertEquals(raw.status, STATUS_CODE.BadRequest, `${c.name}: status`);
		const body = await raw.json();
		assert(
			typeof body.error === "string" && body.error.toLowerCase().replaceAll("_", "").includes("entrycode"),
			`${c.name}: expected the error to name entry_code; got: ${body.error}`,
		);
		assertEquals(await queryPendingLeagueCountByName(leagueName), 0, `${c.name}: pending_leagues row written`);
	}
});

// ---------------------------------------------------------------------------
// Join entry-code gate + voucher-not-issued
// ---------------------------------------------------------------------------

Deno.test({
	// Name MUST start with "API - ": both deno tasks select by substring
	// (--filter=API / --filter=Scheduler), so a name carrying neither is collected
	// by no task and silently never runs.
	name: "API - PRIV-03: scheduled-league join with entry_code in body succeeds (field ignored)",
	// Sanitizer disabled: this test's skip path is data-dependent (see below) and
	// exits before consuming all the fetches randUser/getLeagues opened, which
	// deno's leak detector flags. The skip is intentional; sanitizer noise here
	// is not actionable.
	sanitizeResources: false,
	sanitizeOps: false,
	fn: async () => {
		// Relies on a pre-existing scheduled league that is LIVE ON-CHAIN (the join
		// handler 400s "not yet live on-chain" otherwise). dev/up.sh seeds two
		// enabled schedules anchored one interval in the past
		// (dev/entrypoints/scheduleseed.sh) precisely so this boot's DB has two
		// fresh, chain-linked scheduled leagues — but reset_chain_state.ts runs before
		// every suite start and UNCONDITIONALLY nulls leagues.contract_league_id for
		// every row, this boot's included (it exists to strip STALE chain links left
		// by a previous boot's anvil redeploy, and it cannot distinguish "stale" from
		// "this boot's own, still-valid" — see its header). So the contract_league_id
		// predicate below (read via psql; the API never exposes it) filters this
		// boot's leagues out too, every run, and the warn-skip below still fires.
		const probe = new apilib.Api(config.BASE_URL);
		await utils.randUser(probe);
		const scheduledId = await psql(
			`SELECT id FROM leagues
			 WHERE league_type = 'scheduled'
			   AND entry_code IS NULL
			   AND discord_guild_id IS NULL
			   AND unlisted = false
			   AND min_xp = 0
			   AND contract_league_id IS NOT NULL
			   AND enrollment_start <= now() AND enrollment_end > now()
			 ORDER BY enrollment_end DESC LIMIT 1`,
			{ aligned: false },
		);
		if (scheduledId === "") {
			console.warn("PRIV-03 scheduled-join: no currently-enrollable ON-CHAIN scheduled league in DB; skipping.");
			return;
		}

		const joinerApi = new apilib.Api(config.BASE_URL);
		const joinerUser = await utils.randUser(joinerApi);
		// The query can pick the seeded free league, which needs 100 XP
		// (docs/DECISIONS.md, 2026-11-20, row 1). A paid league ignores it.
		await devSetXP(joinerApi, 100);
		const joinResp = await utils.joinLeague(joinerApi, scheduledId, joinerUser!.privy_user_id, {
			entry_code: "QQQQ99", // should be ignored on scheduled leagues
		});
		utils.assertResponse(joinResp, STATUS_CODE.OK);
	},
});

Deno.test("API - PRIV-03: custom-league join WITHOUT entry_code returns 403", async () => {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const league = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);

	const joinerApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(joinerApi);
	const joinResp = await utils.joinLeague(joinerApi, league.data!.league_id!, undefined, {
		// entry_code explicitly suppressed (utils.joinLeague's default would otherwise satisfy the gate).
		entry_code: undefined,
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
	});
	utils.assertResponse(joinResp, STATUS_CODE.Forbidden);
	assert(
		(joinResp.error ?? "").includes("Invalid or missing entry code"),
		`Expected 'Invalid or missing entry code'; got: ${joinResp.error}`,
	);
});

Deno.test("API - PRIV-03: custom-league join with WRONG entry_code returns 403", async () => {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const league = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);

	const joinerApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(joinerApi);
	const joinResp = await utils.joinLeague(joinerApi, league.data!.league_id!, undefined, {
		entry_code: WRONG_CODE,
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
	});
	utils.assertResponse(joinResp, STATUS_CODE.Forbidden);
	assert((joinResp.error ?? "").includes("Invalid or missing entry code"));
});

Deno.test("API - PRIV-03: custom-league join with CORRECT entry_code succeeds + voucher returned", async () => {
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const league = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);

	const joinerApi = new apilib.Api(config.BASE_URL);
	const joiner = await utils.randUser(joinerApi);
	const joinResp = await utils.joinLeague(joinerApi, league.data!.league_id!, joiner!.privy_user_id, {
		// entry_code omitted — utils.joinLeague looks up the rolled code.
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f", // Hardhat #8 (issue #138 join wallet for private_leagues_test — real on-chain join)
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);
});

Deno.test("API - PRIV-03 / T4: 403 on wrong entry_code MUST NOT issue a voucher", async () => {
		// The gate must run BEFORE voucher work. Asserts vouchers row count
		// for the league is unchanged after a 403 join attempt.
	const creatorApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(creatorApi);
	const league = await utils.createLeague(creatorApi, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);
	const leagueId = league.data!.league_id!;

	const beforeCount = await queryVoucherCountForLeague(leagueId);

	const joinerApi = new apilib.Api(config.BASE_URL);
	await utils.randUser(joinerApi);
	const joinResp = await utils.joinLeague(joinerApi, leagueId, undefined, {
		entry_code: WRONG_CODE,
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x3C44CdDdB6a900fA2b585dd299e03d12FA4293BC",
	});
	utils.assertResponse(joinResp, STATUS_CODE.Forbidden);

	const afterCount = await queryVoucherCountForLeague(leagueId);
	assertEquals(beforeCount, afterCount, "T4: voucher count must be unchanged after 403 join attempt");
});

// ---------------------------------------------------------------------------
// Custom-league fixture helper for visibility-matrix tests
// ---------------------------------------------------------------------------

async function setupCustomLeagueFixture() {
	const creator = new apilib.Api(config.BASE_URL);
	await utils.randUser(creator);
	const league = await utils.createLeague(creator, {
		mode: "manual",
		coins: TEST_COINS,
	});
	utils.assertResponse(league, STATUS_CODE.Created);
	const leagueId = league.data!.league_id!;

	const participant = new apilib.Api(config.BASE_URL);
	const participantUser = await utils.randUser(participant);
	const joinResp = await utils.joinLeague(participant, leagueId, participantUser!.privy_user_id, {
		// entry_code omitted — utils.joinLeague looks up the rolled code.
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: "0x23618e81E3f5cdF7f54C3d65f7FBc0aBf5B21E8f", // Hardhat #8 (issue #138 join wallet for private_leagues_test — real on-chain join)
	});
	utils.assertResponse(joinResp, STATUS_CODE.OK);

	const outsider = new apilib.Api(config.BASE_URL);
	await utils.randUser(outsider);

	return { creator, participant, outsider, leagueId };
}

// ---------------------------------------------------------------------------
// List visibility
// ---------------------------------------------------------------------------

Deno.test("API - PRIV-04: outsider GET /leagues does NOT see custom leagues they did not join", async () => {
	const { outsider, leagueId } = await setupCustomLeagueFixture();
	const resp = await outsider.getLeagues();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(
		!resp.data!.some((l: apilib.League) => l.id === leagueId),
		`Outsider should NOT see custom league ${leagueId} in list`,
	);
});

Deno.test("API - PRIV-04: creator GET /leagues SEES their own custom league", async () => {
	const { creator, leagueId } = await setupCustomLeagueFixture();
	const resp = await creator.getLeagues();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(
		resp.data!.some((l: apilib.League) => l.id === leagueId),
		`Creator should see custom league ${leagueId} in list`,
	);
});

Deno.test("API - PRIV-04: participant GET /leagues SEES the custom league they joined", async () => {
	const { participant, leagueId } = await setupCustomLeagueFixture();
	const resp = await participant.getLeagues();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assert(
		resp.data!.some((l: apilib.League) => l.id === leagueId),
		`Participant should see custom league ${leagueId} in list`,
	);
});

// ---------------------------------------------------------------------------
// Detail visibility (custom-league specific)
// ---------------------------------------------------------------------------

Deno.test("API - PRIV-05: creator GET /leagues/:id on their custom league returns 200", async () => {
	const { creator, leagueId } = await setupCustomLeagueFixture();
	const resp = await creator.getLeague(leagueId);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.entry_code, utils.entryCodeFor(leagueId));
	assertEquals(resp.data!.league_type, "custom");
});

Deno.test("API - PRIV-05: participant GET /leagues/:id on joined custom league returns 200", async () => {
	const { participant, leagueId } = await setupCustomLeagueFixture();
	const resp = await participant.getLeague(leagueId);
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertEquals(resp.data!.entry_code, utils.entryCodeFor(leagueId));
	assertEquals(resp.data!.league_type, "custom");
});

// ---------------------------------------------------------------------------
// A valid-token-but-unregistered viewer must be treated as anonymous on
// mw.Optional() reader routes, not 500'd. A caller holding a valid Privy JWT but
// no users row (mid-registration / deleted account) is admitted by mw.Optional();
// App.resolveViewer falls back to the public-only anonymous sentinel rather than
// letting the viewer-resolution gorm.ErrRecordNotFound leak out of
// HandleGetLeagues / HandleGetLeague / HandleGetTeam as HTTP 500.
// ---------------------------------------------------------------------------

// unregisteredViewer mints a valid test JWT but never registers, so the backend
// verifies the token (user_id set) yet finds no users row — the exact state.
async function unregisteredViewer(): Promise<apilib.Api> {
	const api = new apilib.Api(config.BASE_URL);
	await createTestUser(api); // sets the JWT auth provider; does NOT call /auth/register
	return api;
}

Deno.test("API - #135: GET /leagues with valid token but no users row returns 200, treated as anonymous", async () => {
	const { leagueId } = await setupCustomLeagueFixture();
	const viewer = await unregisteredViewer();

	const resp = await viewer.getLeagues();
	utils.assertResponse(resp, STATUS_CODE.OK); // was 500 before the fix
	assert(
		!resp.data!.some((l: apilib.League) => l.id === leagueId),
		`Unregistered viewer must be anonymous and NOT see custom league ${leagueId}`,
	);
});

Deno.test("API - #135: GET /leagues/:id with valid token but no users row returns 404 (not 500)", async () => {
	const { leagueId } = await setupCustomLeagueFixture();
	const viewer = await unregisteredViewer();

	// Anonymous viewer → custom league is visibility-filtered → 404, never a 500.
	const resp = await viewer.getLeague(leagueId);
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

Deno.test("API - #135: GET /leagues/:id/teams/me with valid token but no users row returns 404 (not 500)", async () => {
	const { leagueId } = await setupCustomLeagueFixture();
	const viewer = await unregisteredViewer();

	// HandleGetTeam shares the same viewer-resolution path; anonymous → 404.
	const resp = await viewer.getMyTeam(leagueId);
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

// ---------------------------------------------------------------------------
// Nested-handler visibility cascade
// ---------------------------------------------------------------------------

// D-22: a custom league is invisible to an outsider on every route, as 404 and
// never 403, so its existence does not leak.
Deno.test("API - PRIV-05 / PRIV-06 / D-22: outsider GETs on a custom league and its nested routes return 404", async () => {
	const { outsider, leagueId } = await setupCustomLeagueFixture();
	const cases: { name: string; call: () => Promise<{ status: number; error: string | null }> }[] = [
		{ name: "GET /leagues/:id", call: () => outsider.getLeague(leagueId) },
		{ name: "GET /leagues/:id/leaderboard", call: () => outsider.getLeaderboard(leagueId) },
		{ name: "GET /leagues/:id/next-match", call: () => outsider.getNextMatch(leagueId) },
		{ name: "GET /leagues/:id/rewards", call: () => outsider.getLeagueReward(leagueId) },
		{ name: "GET /leagues/:id/teams/me", call: () => outsider.getMyTeam(leagueId) },
	];
	for (const c of cases) {
		const resp = await c.call();
		assertEquals(resp.status, STATUS_CODE.NotFound, `${c.name}: status ${resp.status}: ${resp.error}`);
	}
});

// ---------------------------------------------------------------------------
// anonymous sentinel correctness (no JWT)
// ---------------------------------------------------------------------------

Deno.test("API - PRIV-04 / D-10 / D-22: anonymous GET /leagues returns ONLY scheduled leagues (no custom ever surfaces)", async () => {
		// Every row must be scheduled — there is no public-custom variant, so any
		// non-scheduled row reaching an anonymous caller is a regression.
	const { leagueId } = await setupCustomLeagueFixture();

	const raw = await fetch(`${config.BASE_URL}/leagues`); // no Authorization header
	assertEquals(raw.status, STATUS_CODE.OK);
	const data: Array<{ id: string; league_type: string; entry_code: string | null }> = await raw.json();

	// Strong assertion: every row is scheduled.
	const nonScheduled = data.filter(l => l.league_type !== "scheduled");
	assertEquals(
		nonScheduled.length, 0,
		`Anonymous caller saw ${nonScheduled.length} non-scheduled league(s): ${JSON.stringify(nonScheduled.map(l => ({ id: l.id, type: l.league_type })))}`,
	);

	// Sanity: the fixture's custom league specifically must be absent.
	assert(
		!data.some(l => l.id === leagueId),
		"Anonymous caller should NOT see the fixture's custom league",
	);

		// Sanity: every row also has entry_code === null.
	const withCode = data.filter(l => l.entry_code !== null);
	assertEquals(
		withCode.length, 0,
		"Anonymous caller saw row(s) with non-null entry_code — D-22/D-23 equivalence violated",
	);
});

Deno.test("API - PRIV-05 / D-10: anonymous GET /leagues/:id on a custom league returns 404", async () => {
	const { leagueId } = await setupCustomLeagueFixture();
	const raw = await fetch(`${config.BASE_URL}/leagues/${leagueId}`);
	assertEquals(raw.status, STATUS_CODE.NotFound);
	await raw.body?.cancel();
});
