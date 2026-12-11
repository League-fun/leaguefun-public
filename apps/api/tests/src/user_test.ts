import { STATUS_CODE } from "@std/http/status";
import { assertEquals } from "@std/assert";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { createTestUser } from "./auth.ts";

Deno.test("API - Invalid POST /auth/register, existing user", async () => {
	const api = new apilib.Api(config.BASE_URL);
	const username = `test-user-${crypto.randomUUID()}`;

	await createTestUser(api);

	let resp = await api.register(username, 0);
	utils.assertResponse(resp, STATUS_CODE.Created);

	resp = await api.register(username, 0);
	utils.assertResponse(resp, STATUS_CODE.Conflict);
});

// A Privy token alone is not a user: only a users row is.
Deno.test("API - user routes return 401 without auth or without a users row", async () => {
	const username = `test-user-${crypto.randomUUID()}`;
	const cases: { name: string; privyOnly: boolean; call: (api: apilib.Api) => Promise<{ status: number; error: string | null }> }[] = [
		{ name: "register, no auth header", privyOnly: false, call: (api) => api.register(username, 0) },
		{ name: "become_pro, no auth header", privyOnly: false, call: (api) => api.becomePro() },
		{ name: "become_pro, no users row", privyOnly: true, call: (api) => api.becomePro() },
		{ name: "remove_pro, no auth header", privyOnly: false, call: (api) => api.removePro() },
		{ name: "remove_pro, no users row", privyOnly: true, call: (api) => api.removePro() },
	];
	for (const c of cases) {
		const api = new apilib.Api(config.BASE_URL);
		if (c.privyOnly) await createTestUser(api);
		const resp = await c.call(api);
		assertEquals(resp.status, STATUS_CODE.Unauthorized, `${c.name}: status ${resp.status}: ${resp.error}`);
	}
});
