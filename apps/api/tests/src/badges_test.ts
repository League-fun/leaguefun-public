import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals, assertExists } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

async function fetchUserClaimedBadge(privyUserId: string): Promise<{ tier: string | null, claimedAtIso: string | null }> {
	const output = await psql(`SELECT claimed_badge, claimed_at FROM users WHERE privy_user_id = '${privyUserId}'`);
	const [tierRaw, claimedAtRaw] = output.split("|").map((s) => s.trim());
	return {
		tier: tierRaw === "" ? null : tierRaw,
		claimedAtIso: claimedAtRaw === "" ? null : claimedAtRaw,
	};
}

// ─── BADGE-01 — initial state ─────────────────────────────────────────────────
//
// Fresh user: streak=0, no earned badges, claimed_badge=null, claimed_at=null.
// Exercises GET /users/self/streak through the api-lib (D-21).
Deno.test("API - GET /users/self/streak - fresh user has zero streak and no badges", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const resp = await api.getStreak();
	utils.assertResponse(resp, STATUS_CODE.OK);
	assertExists(resp.data);
	assertEquals(resp.data.current_streak, 0);
	assertEquals(resp.data.earned_badges, []);
	assertEquals(resp.data.claimed_badge, null);
	assertEquals(resp.data.claimed_at, null);
});

// ─── BADGE-02 — premature claim returns 400 tier_not_earned ──────────────────
//
// Fresh user (streak=0) attempts to claim rookie (threshold=2). Expect a 400
// with the structured error code (D-22). Backend returns the code via the
// "error" field on the api-lib's typed response.
Deno.test("API - POST /users/self/badge/claim - tier_not_earned for streak=0 user", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const resp = await api.claimBadge("rookie");
	utils.assertResponse(resp, STATUS_CODE.BadRequest);
	assertEquals(resp.error, "tier_not_earned");
});

// ─── BADGE-03 — dev becomePro sets claimed_badge=pro ──────────────────────────
//
// Verifies the dev endpoint surfaces the pro tier and the streak endpoint
// reflects the change (D-27/D-28). Also confirms that DEV_API gating works
// in the test env (otherwise this returns 404).
Deno.test("API - dev becomePro then GET streak shows claimed_badge=pro", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const becomeResp = await api.becomePro();
	utils.assertResponse(becomeResp, STATUS_CODE.OK);

	const streakResp = await api.getStreak();
	utils.assertResponse(streakResp, STATUS_CODE.OK);
	assertEquals(streakResp.data!.claimed_badge, "pro");
	assertExists(streakResp.data!.claimed_at, "claimed_at must be set after becomePro");
});

// ─── BADGE-04 — idempotent same-tier claim ────────────────────────────────────
//
// User with claimed=pro calls claimBadge("pro"). Expect 200 success, claimed_at
// UNCHANGED (idempotent semantics: don't refresh the multiplier window).
Deno.test("API - POST /badge/claim - idempotent same-tier claim does not refresh claimed_at", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const becomeResp = await api.becomePro();
	utils.assertResponse(becomeResp, STATUS_CODE.OK);

	const before = await fetchUserClaimedBadge(user!.privy_user_id);
	assertEquals(before.tier, "pro");
	assertExists(before.claimedAtIso);

	// Sleep briefly so any stray write would produce a measurably different timestamp.
	await new Promise((r) => setTimeout(r, 50));

	const claimResp = await api.claimBadge("pro");
	utils.assertResponse(claimResp, STATUS_CODE.OK);

	const after = await fetchUserClaimedBadge(user!.privy_user_id);
	assertEquals(after.tier, "pro");
	assertEquals(after.claimedAtIso, before.claimedAtIso, "claimed_at must NOT update on idempotent same-tier claim");
});

// ─── BADGE-05 — no-downgrade rule ────────────────────────────────────────────
//
// User with claimed=pro attempts to claim rookie. The no-downgrade check fires
// BEFORE the threshold check, so even though the user has streak=0
// (which would normally produce tier_not_earned), the response is the more
// specific downgrade_not_allowed.
Deno.test("API - POST /badge/claim - downgrade_not_allowed when claimed > target", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);

	const becomeResp = await api.becomePro();
	utils.assertResponse(becomeResp, STATUS_CODE.OK);

	const claimResp = await api.claimBadge("rookie");
	utils.assertResponse(claimResp, STATUS_CODE.BadRequest);
	assertEquals(claimResp.error, "downgrade_not_allowed");
});

// ─── BADGE-06 — dev removePro clears the claim ───────────────────────────────
Deno.test("API - dev removePro clears claimed_badge", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	utils.assertResponse(await api.becomePro(), STATUS_CODE.OK);
	assertEquals((await fetchUserClaimedBadge(user!.privy_user_id)).tier, "pro");

	utils.assertResponse(await api.removePro(), STATUS_CODE.OK);
	const after = await fetchUserClaimedBadge(user!.privy_user_id);
	assertEquals(after.tier, null);
	assertEquals(after.claimedAtIso, null);
});

// ─── BADGE-07 — concurrent claim safety (row lock) ───────────────────────────
//
// Two parallel becomePro requests on the same user. The row lock inside
// ClaimBadgeAtomic must serialize them. After both complete, claimed_badge=pro
// and claimed_at is consistent (one of the two writes won; no double-tier
// corruption, no NULL leak).
Deno.test("API - dev becomePro - concurrent requests serialize via row lock (HI-01)", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);

	const [r1, r2] = await Promise.all([api.becomePro(), api.becomePro()]);
	utils.assertResponse(r1, STATUS_CODE.OK);
	utils.assertResponse(r2, STATUS_CODE.OK);

	const after = await fetchUserClaimedBadge(user!.privy_user_id);
	assertEquals(after.tier, "pro", "concurrent becomePro must end with claimed_badge=pro, not corrupted");
	assertExists(after.claimedAtIso, "claimed_at must be set after concurrent becomePro");
});

// ─── BADGE-08 — multiplier wiring at the LP level (not asserted here) ───────
//
// An end-to-end assertion that a pro user's XP exceeds an unbadged user's
// would require driving a league through enough match activity for
// totalPoints + strength*100 to be non-zero; fixture leagues land at LP=0
// regardless of multiplier. The multiplier math is unit-tested in
// pkg/leaderboard/leaderboard_test.go, and the wiring compiles into the
// scheduler binary.
