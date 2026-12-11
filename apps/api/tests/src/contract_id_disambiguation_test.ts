// End-to-end reproduction of the duplicate-contract-id join-confirm failure
// against the local stack.
//
// Scenario (two leagues rows sharing one contract id):
//   1. Two leagues rows share the same contract_league_id — the duplicate
//      state handleLeagueCreated refuses to compound but cannot retroactively
//      clean.
//   2. A user's pending_league_participants row points at the LOSER row
//      (the one a bare gorm.First would NOT return — the row with the higher
//      UUID, since gorm.First picks lowest-PK without an explicit ORDER BY).
//   3. A synthetic PlayerApplied event arrives via the dev-api
//      /sync/player-applied route (the user notionally just submitted their
//      apply tx on-chain).
//   4. The test long-polls GET /leagues/:loserId/teams/me/confirm — which
//      would 408 if handlePlayerApplied resolved to the winner row, found no
//      pending participation, and never fired the pg_notify the long-poll
//      needs.
//   5. With the self-healing branch, handlePlayerApplied iterates
//      ListByContractID candidates, finds the wallet's pending row on the
//      LOSER, promotes it, and fires pg_notify with the loser's UUID. The
//      long-poll resolves to 200.
//
// Robustness:
//   - The test owns a UUID prefix (`tag`) and scopes ALL cleanup to rows
//     created with that prefix. It does not depend on a clean DB.
//   - setup() runs cleanup() first to handle restart-after-failure; teardown()
//     runs unconditionally via try/finally.
//   - All DB writes go through the postgres Deno client (the pattern used by
//     next_match_test.ts).

import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";
import { Client } from "@db/postgres";

import * as apilib from "./client.ts";

import * as config from "./config.ts";
import * as env from "./env.ts";
import * as utils from "./utils.ts";

const DB_URL = env.DB_URL;

// Synthetic on-chain contract id. Chosen high enough to be unambiguously
// outside the range of any legitimate locally-deployed Gateway league (local
// re-deploys reset counters; production is in the low hundreds). The test
// cleans up by this CID at start AND end, so a partial previous run cannot
// poison subsequent runs.
const CID = 99999;

// Helper: synthetically inject a PlayerApplied event into the scheduler's
// in-process handlePlayerApplied via the dev-api route.
// Gated by DEV_API=true on the scheduler side; the local docker-compose
// stack sets this by default for the scheduler container.
async function injectPlayerApplied(wallet: string, contractLeagueID: number, txHash: string): Promise<void> {
	const resp = await fetch(`${config.MOCK_BASE_URL}/sync/player-applied`, {
		method: "POST",
		headers: { "Content-Type": "application/json" },
		body: JSON.stringify({
			wallet,
			contract_league_id: contractLeagueID,
			tx_hash: txHash,
		}),
	});
	const bodyText = await resp.text();
	assert(
		resp.status === 200,
		`dev-api injection failed: status=${resp.status} body=${bodyText}`,
	);
}

Deno.test("API - Phase 1 contract_id disambiguation: /teams/me/confirm self-heals on legacy duplicate", async () => {
	// Unique per-run tag — every row the test inserts or mutates is filtered
	// by this prefix during teardown. Date.now() suffix is sufficient
	// uniqueness; even back-to-back runs differ by ≥ 1ms because the cleanup
	// after the previous run blocks the next test's setup.
	const tag = `p1-${Date.now()}`;

	// Unique, valid 32-byte tx hash per run. The scheduler's exactly-once inbox
	// (contract_events) dedups by (tx_hash, log_index), so a CONSTANT hash makes
	// every run after the first a no-op skip in handlePlayerApplied — the
	// promotion never happens and the confirm long-poll 408s. A fresh hash each
	// run mirrors production (every on-chain event has a unique tx hash); an
	// invalid-hex literal would collapse to the zero hash and collide across runs.
	const injectTxHash = "0x" + crypto.randomUUID().replaceAll("-", "").padEnd(64, "0");

	// Far-future dates so the scheduler's auto-cleanup / ticker logic never
	// touches these rows. Also satisfies the leagues table's CHECK constraint
	// (enrollment_start < enrollment_end <= start_time < end_time).
	const enrollmentStart = new Date("2099-01-01T00:00:00Z");
	const enrollmentEnd = new Date("2099-01-02T00:00:00Z");
	const startTime = new Date("2099-01-02T00:00:00Z");
	const endTime = new Date("2099-01-03T00:00:00Z");

	// Two fixed sentinel UUIDs scoped under this test's tag. We use fixed
	// values (not crypto.randomUUID()) because we want the LOSER UUID to be
	// LEXICALLY GREATER than the WINNER UUID — that way a bare gorm.First
	// (effective ORDER BY id ASC) would resolve to WINNER. GetByContractID
	// returns ErrAmbiguousContractID for both, and handlePlayerApplied's self-heal
	// resolves to LOSER via the wallet's pending row.
	const winnerID = "11111111-1111-4111-8111-111111111111";
	const loserID = "22222222-2222-4222-8222-222222222222";

	const db = new Client(DB_URL);
	await db.connect();

	const cleanup = async () => {
		// FK cascade order: child rows first (league_participants,
		// pending_league_participants, vouchers), then parent (leagues,
		// pending_leagues). The CASCADE on leagues(id) would handle this
		// for the leagues delete, but cleaning the children explicitly is
		// defensive in case other test runs left orphans.
		await db.queryArray`
			DELETE FROM league_participants
			WHERE league_id IN (SELECT id FROM leagues WHERE name LIKE ${tag + "-%"})
		`;
		await db.queryArray`
			DELETE FROM pending_league_participants
			WHERE league_id IN (SELECT id FROM leagues WHERE name LIKE ${tag + "-%"})
		`;
		await db.queryArray`
			DELETE FROM vouchers
			WHERE league_id IN (SELECT id FROM leagues WHERE name LIKE ${tag + "-%"})
		`;
		// Also wipe ANY rows sharing our synthetic CID — guards against a
		// partial-run failure that left rows under a DIFFERENT tag.
		await db.queryArray`DELETE FROM leagues WHERE name LIKE ${tag + "-%"} OR contract_league_id = ${CID}`;
		await db.queryArray`DELETE FROM pending_leagues WHERE name LIKE ${tag + "-%"}`;
		// Wipe the exactly-once inbox markers this test's dev-injected
		// PlayerApplied events leave behind. The dev /sync/player-applied route
		// builds the event with an empty Raw log, so block_number is always 0 —
		// a value no REAL Gateway event can have (the contract is deployed well
		// past genesis). Without this, the inbox dedups a re-run's injection and
		// handlePlayerApplied skips the promotion → confirm long-poll 408s.
		await db.queryArray`DELETE FROM contract_events WHERE event_name = 'PlayerApplied' AND block_number = 0`;
	};

	await cleanup();

	try {
				// A partial UNIQUE index on leagues.contract_league_id prevents NEW
				// duplicates. This test deliberately fabricates the duplicate state to
				// exercise the self-heal path that runs against pre-existing duplicate
				// ids. Drop the index for the duration of the fixture and recreate it
				// in finally after the duplicates have been deleted.
		await db.queryArray`DROP INDEX IF EXISTS leagues_contract_league_id_key`;

		// --- Setup: 2 leagues rows sharing contract_league_id=CID -------------
		// Both rows have the SAME contract_league_id. The store layer returns
		// ErrAmbiguousContractID for GetByContractID on this id;
		// the self-healing branch in handlePlayerApplied is what resolves it
		// to the correct row via the wallet's pending participation evidence.
		await db.queryArray`
			INSERT INTO leagues
				(id, name, entry_code, enrollment_start, enrollment_end, start_time, end_time,
				 entry_fee, supported_coins, league_type, contract_league_id, deployment_id)
			VALUES
				(${winnerID}, ${tag + "-winner"}, 'ABCD12', ${enrollmentStart}, ${enrollmentEnd},
				 ${startTime}, ${endTime}, 1000, ARRAY['bitcoin','ethereum','solana','cardano']::TEXT[], 'custom', ${CID},
				 (SELECT id FROM chain_deployments WHERE registry_key = 'local-evm')),
				(${loserID},  ${tag + "-loser"},  'ABCD12', ${enrollmentStart}, ${enrollmentEnd},
				 ${startTime}, ${endTime}, 2000, ARRAY['bitcoin','ethereum','solana','cardano']::TEXT[], 'custom', ${CID},
				 (SELECT id FROM chain_deployments WHERE registry_key = 'local-evm'))
		`;

				// --- Setup: a fresh test user + their pending_league_participants
				//            row on the LOSER.
		const api = new apilib.Api(config.BASE_URL);
		const testUser = await utils.randUser(api);
		assert(testUser, "randUser must succeed");
		const userId = testUser.privy_user_id;

		// Use anvil wallet #1's address as the wallet (any address works —
		// this test never submits an on-chain tx; the wallet is just the
		// identity tag the synthetic PlayerApplied event carries).
		const walletAddress = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8";

		await db.queryArray`
			INSERT INTO pending_league_participants
				(league_id, user_id, captain, players, reserves, wallet_address)
			VALUES (
				${loserID}, ${userId},
				'bitcoin',
				ARRAY['ethereum','solana','cardano','ripple']::TEXT[],
				ARRAY[]::TEXT[],
				${walletAddress}
			)
		`;

		// --- Sanity check: pending row exists, no league_participants row yet.
		const pre = await db.queryObject<{ pending: bigint; main: bigint }>`
			SELECT
				(SELECT COUNT(*) FROM pending_league_participants
					WHERE league_id = ${loserID}::uuid AND user_id = ${userId}) AS pending,
				(SELECT COUNT(*) FROM league_participants
					WHERE league_id = ${loserID}::uuid AND user_id = ${userId}) AS main
		`;
		assertEquals(Number(pre.rows[0].pending), 1, "pre-condition: pending row must exist");
		assertEquals(Number(pre.rows[0].main), 0, "pre-condition: no main row yet");

		// --- Action: start the long-poll (it auto-subscribes to pg_notify
		//             "participation_confirmed"), then fire the synthetic
		//             PlayerApplied event a few ms later so the subscriber
		//             is definitely listening when the notify fires.
		const confirmPromise = api.confirmParticipation(loserID);

		await new Promise((r) => setTimeout(r, 250));

		await injectPlayerApplied(walletAddress, CID, injectTxHash);

		const resp = await confirmPromise;
		assertEquals(
			resp.status,
			STATUS_CODE.OK,
			`Expected /teams/me/confirm to return 200 (self-heal succeeded); got status=${resp.status} error=${resp.error}`,
		);

		// --- Post-condition assertions: ---------------------------------------
		// league_participants row exists for the test user on the LOSER league.
		const post = await db.queryObject<{ main: bigint; pending: bigint }>`
			SELECT
				(SELECT COUNT(*) FROM league_participants
					WHERE league_id = ${loserID}::uuid AND user_id = ${userId}) AS main,
				(SELECT COUNT(*) FROM pending_league_participants
					WHERE league_id = ${loserID}::uuid AND user_id = ${userId}) AS pending
		`;
		assertEquals(
			Number(post.rows[0].main),
			1,
			"Expected exactly 1 league_participants row on the LOSER league after self-heal",
		);
		assertEquals(
			Number(post.rows[0].pending),
			0,
			"Expected zero remaining pending_league_participants rows after promotion",
		);

		// And the WINNER row received NO participation — proves the
		// self-heal branch picked the right candidate.
		const winnerCheck = await db.queryObject<{ main: bigint }>`
			SELECT COUNT(*) AS main FROM league_participants
				WHERE league_id = ${winnerID}::uuid AND user_id = ${userId}
		`;
		assertEquals(
			Number(winnerCheck.rows[0].main),
			0,
			"Expected NO league_participants row on the WINNER league — self-heal must resolve to LOSER",
		);
	} finally {
		await cleanup();
				// cleanup() ran first so the duplicate rows are gone; recreating the
				// UNIQUE index now will succeed and restore the production state for
				// subsequent tests.
		await db.queryArray`
			CREATE UNIQUE INDEX IF NOT EXISTS leagues_contract_league_id_key
				ON leagues (contract_league_id) WHERE contract_league_id IS NOT NULL
		`;
		await db.end();
	}
});
