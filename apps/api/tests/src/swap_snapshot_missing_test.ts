import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";
import * as config from "./config.ts";
import * as utils from "./utils.ts";
import { kickOff, readSwapEventsCount } from "./utils.ts";
import { psql } from "./db.ts";

// This file runs alone, after the parallel batch (src/e2e_run.ts). It deletes
// every polkadot snapshot, and snapshot_test.ts writes polkadot snapshots, so
// in parallel a snapshot could land between the delete and the swap. The
// delete would also break any parallel swap that moves polkadot.

const TEST_COINS = ["bitcoin", "ethereum", "solana", "cardano", "ripple", "polkadot", "dogecoin", "litecoin", "tron", "stellar"];

Deno.test("API - POST /leagues/{id}/teams/me/swap returns 503 + writes nothing when snapshot missing", async () => {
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

	// Pre-flight: confirm zero events.
	const eventsBefore = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsBefore, 0, "fresh participation should have no swap events");
	await kickOff(leagueId);

	// Force the missing-snapshot condition: delete every snapshot for `polkadot`
	// so when the handler tries to fetch its swap-moment price, the lookup
	// returns a partial map missing this coin → 503 path. Tests run against a
	// disposable test DB; this manipulation is safe.
	await psql("DELETE FROM coin_snapshots WHERE coin_id = 'polkadot'", { tuplesOnly: false });

	// Attempt swap that promotes polkadot (Reserve, no snapshot) into players[0].
	// Handler must call GetClosestAtOrBefore with [ethereum, polkadot] (outgoing+incoming),
	// see polkadot is missing, return 503 BEFORE any UPDATE.
	const swapPayload: apilib.SwapTeamRequest = {
		captain: "bitcoin",
		players: ["polkadot", "solana", "cardano", "ripple"],
		reserves: ["ethereum", "dogecoin", "litecoin"],
	};
	const swapResp = await api.swapTeam(leagueId, swapPayload);
	utils.assertResponse(swapResp, STATUS_CODE.ServiceUnavailable);

	// Critical atomicity assertion: zero events were written. If the handler
	// partially executed (event append THEN snapshot guard), the count would
	// be > 0. The 503 path runs BEFORE any state mutation.
	const eventsAfter = await readSwapEventsCount(leagueId, user!.privy_user_id);
	assertEquals(eventsAfter, 0, "503 path must NOT write swap events (atomic failure)");

	// Sanity: the participation row's Captain/Players/Reserves are also unchanged.
	const teamResp = await api.getMyTeam(leagueId);
	utils.assertResponse(teamResp, STATUS_CODE.OK);
	assertEquals(teamResp.data!.captain, "bitcoin", "captain must be unchanged on 503");
	assert(!teamResp.data!.players!.includes("polkadot"), "polkadot must NOT be in players on 503");

	// Restore a polkadot snapshot so the deletion above cannot poison ANY
	// later polkadot-moving swap — in this run (filtered subsets reorder
	// files) or the next one (the dev DB persists across runs; the scheduler
	// only re-snapshots polkadot when some active league carries it, which is
	// not guaranteed). reset_chain_state.ts seeds the same baseline at suite
	// start as a second line of defense.
	await psql(
		"INSERT INTO coin_snapshots (time, coin_id, coin_value) VALUES (now(), 'polkadot', 1000.0) ON CONFLICT DO NOTHING",
		{ tuplesOnly: false },
	);
});
