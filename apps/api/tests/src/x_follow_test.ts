import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { psql } from "./db.ts";

// The X follow gate on free public leagues, through the dev gate. A player
// passes until POST /dev/user/x-follow says otherwise, so no other file sees
// it. The join's own placement of the gate is the Go handler tests': the
// suite's chain reset leaves no league live, so a join here stops before it.

type XFollow = { status: string; handle: string };

/** A free league with no entry code: "Free Local", seeded by dev/up.sh. */
async function freePublicLeagueId(): Promise<string> {
	const id = await psql(
		"SELECT id FROM leagues WHERE entry_fee = 0 AND entry_code IS NULL AND NOT hidden ORDER BY enrollment_end DESC LIMIT 1;",
		{ aligned: false },
	);
	assert(id !== "", "no free public league — dev/up.sh seeds Free Local");
	return id;
}

async function setStatus(api: apilib.Api, status: string) {
	const resp = await api.request<"BadRequest" | "ServiceUnavailable", "OK", unknown>(
		"/dev/user/x-follow",
		{ method: "POST", body: JSON.stringify({ status }) },
	);
	utils.assertResponse(resp, STATUS_CODE.OK);
}

function getXFollow(api: apilib.Api, leagueId: string) {
	return api.request<"NotFound", "OK", XFollow>(`/leagues/${leagueId}/x-follow`);
}

Deno.test("API - x follow gate: a free public league reports what the gate answers", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);
	const leagueId = await freePublicLeagueId();

	const open = await getXFollow(api, leagueId);
	utils.assertResponse(open, STATUS_CODE.OK);
	assertEquals(open.data?.status, "pass", "an untouched player must pass the dev gate");

	for (const status of ["x_not_linked", "x_not_following", "x_account_not_eligible", "x_check_unavailable", "pass"]) {
		await setStatus(api, status);
		const read = await getXFollow(api, leagueId);
		utils.assertResponse(read, STATUS_CODE.OK);
		assertEquals(read.data, { status, handle: "Leaguedotfun" });
	}
});

Deno.test("API - x follow gate: a paid league is not gated", async () => {
	const api = new apilib.Api(config.BASE_URL);
	await utils.randUser(api);
	const leagueId = await psql(
		"SELECT id FROM leagues WHERE entry_fee > 0 AND entry_code IS NULL AND NOT hidden ORDER BY enrollment_end DESC LIMIT 1;",
		{ aligned: false },
	);
	assert(leagueId !== "", "no paid public league — dev/up.sh seeds Local League");

	await setStatus(api, "x_not_following");
	const read = await getXFollow(api, leagueId);
	utils.assertResponse(read, STATUS_CODE.OK);
	assertEquals(read.data?.status, "pass");
});
