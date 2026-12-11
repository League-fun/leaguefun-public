/**
 * gateway_config_test.ts — GET /gateway/config over the wire.
 *
 * The Go tests in api/handlers cover the handler against a fake
 * `&gateway.Client{Address: …}`. What they cannot cover is the wiring: that
 * api/main.go registers the route at all, and hands the handler the Gateway
 * address and chain id pkg/config actually parsed. That is what this file
 * asserts, against the running stack.
 *
 * What it does NOT prove is the middleware chain. A 200 here rules out an
 * AUTH gate (the last case sends deliberate junk in Authorization and still
 * expects 200), but `mw.Optional()` or `rl.PerIP()` would be invisible to it —
 * an optional-auth middleware populates a caller this handler ignores, and a
 * per-IP limiter does not trip at three requests. The middleware-free
 * registration is a real decision; it is checked by reading main.go, not here.
 *
 * The last test is the endpoint's whole claim: a client holding ONLY the
 * response can rebuild `applyLeague`'s calldata shape. It rebuilds the selector
 * from `voucher_fields` and compares it against the one ethers derives from
 * this suite's own GATEWAY_ABI — the ABI the money-path tests really transact
 * with. That makes it an independent oracle: the Go test derives its expected
 * selector from the same package it is testing, this one does not.
 */

import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";
import { ethers } from "ethers";

import { GATEWAY_ABI } from "./chain.ts";
import * as env from "./env.ts";

interface VoucherField {
	name: string;
	type: string;
}

interface GatewayConfig {
	gateway_address: string;
	chain_id: number;
	voucher_version: string;
	voucher_fields: VoucherField[];
}

/** Fetch with no Authorization header at all — the endpoint is public. */
async function getConfig(): Promise<{ status: number; body: string }> {
	const res = await fetch(`${env.API_BASE_URL}/gateway/config`);
	return { status: res.status, body: await res.text() };
}

Deno.test("API - GET /gateway/config - public, no auth header", async () => {
	const { status, body } = await getConfig();

	assertEquals(status, STATUS_CODE.OK, `body: ${body}`);

	const cfg: GatewayConfig = JSON.parse(body);
	assertEquals(
		cfg.gateway_address.toLowerCase(),
		env.GATEWAY_ADDRESS.toLowerCase(),
		"backend must report the Gateway this stack deployed",
	);
	assertEquals(cfg.chain_id, env.CHAIN_ID);
	assert(cfg.voucher_version.length > 0, "voucher_version must not be empty");
});

Deno.test("API - GET /gateway/config - descriptor rebuilds applyLeague's selector", async () => {
	const { body } = await getConfig();
	const cfg: GatewayConfig = JSON.parse(body);

	assert(cfg.voucher_fields.length > 0, "voucher_fields must not be empty");
	assertEquals(
		cfg.voucher_fields[cfg.voucher_fields.length - 1].name,
		"signature",
		"signature is the last member of the Solidity struct",
	);

	// Build the tuple from the response alone — no Gateway ABI consulted.
	const tuple = `(${cfg.voucher_fields.map((f) => f.type).join(",")})`;

	for (const [fn, signature] of [
		["applyLeague", `applyLeague(uint256,${tuple})`],
		["createLeague", `createLeague(${tuple})`],
	] as const) {
		const fromDescriptor = ethers.id(signature).slice(0, 10);
		const fromAbi = new ethers.Interface(GATEWAY_ABI).getFunction(fn)?.selector;

		assertEquals(
			fromDescriptor,
			fromAbi,
			`a client encoding ${fn} from GET /gateway/config would build calldata the ` +
				`Gateway rejects (descriptor ${fromDescriptor}, ABI ${fromAbi})`,
		);
	}
});

Deno.test("API - GET /gateway/config - junk credentials do not gate it", async () => {
	// Proves there is no AUTH middleware in front: an authenticated route would
	// answer 401 to a malformed bearer rather than serving the body. Says nothing
	// about mw.Optional() or a rate limiter — see the header note.
	const res = await fetch(`${env.API_BASE_URL}/gateway/config`, {
		headers: { Authorization: "Bearer not-a-real-token" },
	});
	const body = await res.text();

	assertEquals(res.status, STATUS_CODE.OK, `body: ${body}`);
	assert(body.includes('"voucher_fields"'), `body: ${body}`);
});
