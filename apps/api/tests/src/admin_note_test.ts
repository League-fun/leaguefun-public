import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import * as env from "./env.ts";

// Admin key configured in config/secrets.yaml (admin_keys: "test:<key>") for the
// local stack. RequireAdmin() matches the bearer against that map.
const ADMIN_KEY = env.ADMIN_KEY;

/** An Api whose bearer is the admin key (independent of Privy JWT auth). */
function adminApi(): apilib.Api {
	const api = new apilib.Api(config.BASE_URL);
	api.setAuthProvider(() => ADMIN_KEY);
	return api;
}

/** Find a referrer row by exact username in the admin referrers list. */
async function referrerRow(admin: apilib.Api, username: string) {
	const resp = await admin.listReferralAdmin();
	utils.assertResponse(resp, STATUS_CODE.OK);
	return resp.data!.find((r) => r.username === username) ?? null;
}

// A pro user is auto-issued a referral_code, so they appear in GET /admin/referrals
// — the only read path for the admin note (folded into the referrers list).
async function makeReferrer(): Promise<{ username: string; userId: string }> {
	const api = new apilib.Api(config.BASE_URL);
	const user = await utils.randUser(api);
	assert(user !== null && user !== undefined, "referrer must register");
	utils.assertResponse(await api.becomePro(), STATUS_CODE.OK);
	return { username: user!.username, userId: user!.privy_user_id };
}

Deno.test("API - admin note: set, read on referrers list, then clear", async () => {
	const admin = adminApi();
	const { username, userId } = await makeReferrer();

	// Fresh referrer starts with an empty (never null) note.
	const before = await referrerRow(admin, username);
	assert(before !== null, "new pro referrer must appear in /admin/referrals");
	assertEquals(before!.note, "", "note defaults to empty string");
	assertEquals(before!.user_id, userId, "the row carries the id its actions target");

	// Set the note.
	const set = await admin.setUserNote(userId, "vip - handle with care");
	utils.assertResponse(set, STATUS_CODE.OK);
	assertEquals(set.data!.username, username);
	assertEquals(set.data!.note, "vip - handle with care");

	// It shows up inline on the referrers list (no per-user fetch).
	const withNote = await referrerRow(admin, username);
	assertEquals(withNote!.note, "vip - handle with care");

	// Clearing = empty string (never null).
	const cleared = await admin.setUserNote(userId, "");
	utils.assertResponse(cleared, STATUS_CODE.OK);
	assertEquals(cleared.data!.note, "");

	const afterClear = await referrerRow(admin, username);
	assertEquals(afterClear!.note, "", "note is cleared back to empty string");
});

Deno.test("API - admin note: 404 for unknown user id", async () => {
	const admin = adminApi();
	const resp = await admin.setUserNote(`did:privy:nope-${crypto.randomUUID()}`, "x");
	utils.assertResponse(resp, STATUS_CODE.NotFound);
});

Deno.test("API - admin note: 401 without the admin key", async () => {
	// No auth provider set → no bearer → RequireAdmin rejects.
	const anon = new apilib.Api(config.BASE_URL);
	const resp = await anon.setUserNote("whoever", "x");
	utils.assertResponse(resp, STATUS_CODE.Unauthorized);
});
