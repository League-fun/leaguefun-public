import { STATUS_CODE } from "@std/http/status";
import { assert, assertEquals } from "@std/assert";

import * as apilib from "./client.ts";
import { createTestUser } from "./auth.ts";
import * as chain from "./chain.ts";
import * as config from "./config.ts";
import { psql } from "./db.ts";

/** Map of well-known anvil wallet address → private key. */
const WALLET_KEYS: Record<string, string> = {
	"0xf39fd6e51aad88f6f4ce6ab8827279cfffb92266": config.WALLET_0_KEY,
	"0x70997970c51812dc3a010c7d01b50e0d17dc79c8": config.WALLET_1_KEY,
	"0x3c44cdddb6a900fa2b585dd299e03d12fa4293bc": config.WALLET_2_KEY,
	"0x90f79bf6eb2c4f870365e785982e1f101e93b906": config.WALLET_3_KEY,
	// Wallets #4-#9: USDT-funded via wallets.json; used by test files that need
	// a dedicated wallet set to avoid cross-file nonce collisions under --parallel.
	"0x15d34aaf54267db7d7c367839aaf71a00a2c6a65": config.WALLET_4_KEY,
	"0x9965507d1a55bcc2695c58ba16fb37d819b0a4dc": config.WALLET_5_KEY,
	"0x976ea74026e726554db657fa54763abd0c3a0aa9": config.WALLET_6_KEY,
	"0x14dc79964da2c08b23698b3d3cc7ca32193d9955": config.WALLET_7_KEY,
	"0x23618e81e3f5cdf7f54c3d65f7fbc0abf5b21e8f": config.WALLET_8_KEY,
	"0xa0ee7a142d267c1f36714e4a8f75612f20a79720": config.WALLET_9_KEY,
		// Wallet #10: ETH-only (not USDT-funded).
		// Used exclusively by global_leaderboard_test.ts for all on-chain txs.
	"0xbcd4042de499d14e55001ccbb24a551f3b954096": config.WALLET_10_KEY,
	// Wallets #11-#13: unfunded — zero ETH, zero USDT.
	// Keys kept here so getPrivateKey() works if ever needed, but these wallets
	// MUST NOT be used for on-chain txs (tx will fail with insufficient funds).
	"0x71be63f3384f5fb98995898a86b02fb2426c5788": config.WALLET_11_KEY,
	"0xfabb0ac9d68b0b445fb7357272ff202c5651694a": config.WALLET_12_KEY,
	"0x1cbd3b2770909d4e10f157cabc84c7264073c9ec": config.WALLET_13_KEY,
};

export function getPrivateKey(walletAddress: string): string {
	const key = WALLET_KEYS[walletAddress.toLowerCase()];
	if (!key) throw new Error(`No private key known for wallet ${walletAddress}`);
	return key;
}

// ─── File-scoped default create/join wallets (parallel isolation) ─────────────
// Under `deno test --parallel`, each test FILE runs in its own worker with
// isolated module state. If the default createLeague/joinLeague helpers
// hardcoded one wallet pair, the heavy create/join files (leagues_test,
// lookup_by_code_test, private_leagues_test) would collide on the SAME
// wallet's nonce inside chain.sendTx, failing creates/joins and timing out the
// confirm long-poll.
//
// These module-level defaults let each heavy file claim a DISTINCT wallet pair at
// the top of the file via useCreateWallet()/useJoinWallet(). Because each file is
// its own worker, mutating these does not leak across files. Explicit per-call
// `wallet_address` overrides still win (they are spread last in the payload), so
// multi-user-join tests that pass their own wallets are unaffected.
let defaultCreateWallet = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266"; // Hardhat #0
let defaultJoinWallet = "0x70997970C51812dc3A010C7d01b50e0d17dc79C8"; // Hardhat #1

/** Override this file's default createLeague wallet (must be ETH-funded). */
export function useCreateWallet(addr: string) {
	defaultCreateWallet = addr;
}

/** Override this file's default joinLeague wallet (must be ETH+USDT-funded). */
export function useJoinWallet(addr: string) {
	defaultJoinWallet = addr;
}

// ─── Cross-worker per-wallet voucher lock ─────────────────────────────────────
//
// The Gateway contract enforces a STRICT per-address voucher nonce
// (`voucher.nonce != _nonces[msg.sender]` → revert InvalidNonce).
// The backend assigns each voucher's nonce by reading the wallet's CURRENT on-chain
// nonce at issue time (pkg/gateway/voucher.go GetNonce). So the issue→submit pair
// must be atomic per wallet: if two callers issue a voucher for the same wallet
// before either submits, both get the same nonce and the second tx reverts with
// InvalidNonce, the event never fires, and the confirm long-poll times out.
//
// Under `deno test --parallel` each FILE is a separate OS process, so an in-process
// mutex cannot serialise callers across files, and there are fewer ETH-funded
// anvil wallets (#0-#10) than concurrent on-chain test files — sharing is
// unavoidable. We therefore serialise the issue→submit critical section PER WALLET
// across all workers with an atomic-mkdir advisory lock under a shared tmp dir
// (all workers run on the same host, so the path is process-shared; mkdir is atomic
// on POSIX). Stale locks from a crashed worker are reclaimed after a timeout so a
// dead worker can never wedge the suite. Per-file dedicated wallets (useCreateWallet
// / useJoinWallet) keep lock contention low; the lock guarantees correctness when
// files still share a wallet (e.g. next_match's #4-#7 vs the heavy files).
const VOUCHER_LOCK_ROOT = `${Deno.env.get("TMPDIR") ?? "/tmp"}/leaguefun-voucher-locks`;
const VOUCHER_LOCK_STALE_MS = 30_000;
const VOUCHER_LOCK_POLL_MS = 5;

// EXPORTED because referral_test.ts issues and submits three vouchers through
// the raw client rather than joinLeague() above, and every one of those must
// hold this lock too. One that does not reverts InvalidNonce at gas estimation
// on wallet #8, which private_leagues_test.ts also drives.
export async function withWalletVoucherLock<T>(address: string, fn: () => Promise<T>): Promise<T> {
	const lockDir = `${VOUCHER_LOCK_ROOT}/${address.toLowerCase()}.lock`;
	try {
		await Deno.mkdir(VOUCHER_LOCK_ROOT, { recursive: true });
	} catch (_e) { /* already exists */ }

	// Acquire.
	for (;;) {
		try {
			await Deno.mkdir(lockDir); // atomic: exactly one holder succeeds
			try {
				await Deno.writeTextFile(`${lockDir}/ts`, String(Date.now()));
			} catch (_e) { /* best-effort stale marker */ }
			break;
		} catch (err) {
			if (!(err instanceof Deno.errors.AlreadyExists)) throw err;
			// Held elsewhere — reclaim if stale (holder crashed), else wait.
			try {
				const ts = Number(await Deno.readTextFile(`${lockDir}/ts`));
				if (Date.now() - ts > VOUCHER_LOCK_STALE_MS) {
					await Deno.remove(lockDir, { recursive: true }).catch(() => {});
					continue;
				}
			} catch (_e) { /* ts not yet written — just wait */ }
			await new Promise((r) =>
				setTimeout(r, VOUCHER_LOCK_POLL_MS + Math.floor(Math.random() * VOUCHER_LOCK_POLL_MS))
			);
		}
	}

	// Critical section — with a HEARTBEAT. `ts` used to be written once, so
	// VOUCHER_LOCK_STALE_MS was a hard ceiling on how long fn() may run; the
	// sections referral_test.ts wraps (an HTTP join, two RPC reads, an
	// approve + applyLeague pair with receipt waits) can exceed 30s on a loaded
	// machine, and a waiter would then have reclaimed a LIVE lock — both
	// vouchers sharing a nonce, the second reverting InvalidNonce, and the
	// holder's cleanup removing the new holder's lock. Refreshing the marker
	// every few seconds keeps "stale" meaning "the holder is gone", which is
	// all it means.
	const heartbeat = setInterval(() => {
		Deno.writeTextFile(`${lockDir}/ts`, String(Date.now())).catch(() => {});
	}, VOUCHER_LOCK_STALE_MS / 6);
	try {
		return await fn();
	} finally {
		clearInterval(heartbeat);
		await Deno.remove(lockDir, { recursive: true }).catch(() => {});
	}
}

/**
 * Declare the AUTHENTICATED caller's Privy embedded-wallet set via the dev seam
  * POST /dev/user/wallets. This is the dev-mode stand-in for "Privy
 * says this user owns these addresses" — MockResolver holds no set otherwise, so
 * without this every join/create/pro-purchase is refused with 403 wallet_not_owned.
 * Additive (union) and idempotent; the server invalidates the membership cache, so
 * the very next request sees the new set.
 */
export async function devAddWallets(api: apilib.Api, walletAddresses: string[]) {
	const resp = await api.request<
		"BadRequest" | "InternalServerError" | "ServiceUnavailable" | "Unauthorized",
		"OK",
		{ wallet_addresses: string[] }
	>(
		"/dev/user/wallets",
		{
			method: "POST",
			body: JSON.stringify({ wallet_addresses: walletAddresses }),
		},
	);
	assertResponse(resp, STATUS_CODE.OK);
}

/**
 * Register a fresh synthetic user and wire `api` to sign as them.
 *
 * `username` defaults to a UUID, which is what every test wants — they assert
 * on behaviour, not on names, and a random one cannot collide. It is
 * overridable for `playseed.ts`, whose whole purpose is a local stack that
 * LOOKS like a real lobby: `test-user-3f2a…` in the standings is exactly the
 * thing that seed exists to stop. (users.username carries no unique index, so
 * a caller-supplied name can repeat safely.)
 */
export async function randUser(
	api: apilib.Api,
	pfp_index: number = 0,
	username: string = `test-user-${crypto.randomUUID()}`,
) {
	await createTestUser(api);
	const resp = await api.register(username, pfp_index);

	assert(resp.error === null, `POST /auth/register error: ${resp.error!}`);

	return resp.data;
}

// Fallback entry_code for leagues this helper did not create (scheduled
// leagues ignore the field entirely). Each created league rolls its own code,
// because HandleCreateLeague refuses a code any open league already holds
// (entry_code_taken); `entryCodes` remembers it so joinLeague (and tests
// joining through the raw api client — use `entryCodeFor`) can still supply
// the right one without threading it by hand.
const DEFAULT_ENTRY_CODE = "ABCD12";

const entryCodes = new Map<string, string>();

/** The entry code createLeague rolled for this league, or the fallback. */
export function entryCodeFor(leagueId: string): string {
	return entryCodes.get(leagueId) ?? DEFAULT_ENTRY_CODE;
}

// The API's own shape: ^[A-Z]{4}[0-9]{2}$. Random rather than a counter on
// purpose — the suite runs with --parallel, and separate worker processes
// starting the same counter at zero would collide deterministically.
export function rollEntryCode(): string {
	const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
	let code = "";
	for (let i = 0; i < 4; i++) {
		code += letters[Math.floor(Math.random() * letters.length)];
	}
	return code + String(Math.floor(Math.random() * 100)).padStart(2, "0");
}

export async function createLeague(api: apilib.Api, overrides: Partial<apilib.CreateLeagueRequest> = {}) {
	const now = new Date();
	const tomorrow = new Date(now.getTime() + 24 * 60 * 60 * 1000);
	const nextWeek = new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);

	const payload: apilib.CreateLeagueRequest = {
				// Custom league name ≤ 25 chars. `t-` + 22 UUID chars = 24.
		name: `t-${crypto.randomUUID().slice(0, 22)}`,
		entry_code: rollEntryCode(), // D-24: required on create; unique per league since entry_code_taken.
		enrollment_start: now,
		enrollment_end: tomorrow,
		end_time: nextWeek,
		entry_fee: 10,
		mode: "auto",
		wallet_address: defaultCreateWallet, // Hardhat #0 unless useCreateWallet() overrode it (issue #138)
		...overrides,
	};

	// Declare ownership of the wallet we're about to create with, via the dev seam —
	// without this, requireWalletOwnership 403s every create. Outside the voucher
	// lock so the held section stays short.
	await devAddWallets(api, [payload.wallet_address]);

	// Hold the per-wallet voucher lock across BOTH the voucher issue
	// (api.createLeague reads the wallet's on-chain nonce) AND the on-chain submit
	// (execCreateLeague consumes it), so a concurrent worker on the same wallet
	// cannot interleave and trigger InvalidNonce. The confirm long-poll is
	// read-only and runs outside the lock to keep the held section short.
	const resp = await withWalletVoucherLock(payload.wallet_address, async () => {
		const r = await api.createLeague(payload);
		if (r.error === null && r.data?.voucher) {
			await chain.execCreateLeague(r.data.voucher, getPrivateKey(payload.wallet_address));
		}
		return r;
	});

	if (resp.error === null && resp.data?.league_id) {
		// Remember which code this league got, so joins can look it up.
		entryCodes.set(resp.data.league_id, payload.entry_code!);
	}

	if (resp.error === null && resp.data?.voucher) {
		// Long-poll until the scheduler has promoted the pending league.
		const confirm = await api.confirmLeague(resp.data.league_id!);
		assert(confirm.error === null, `League confirmation failed: ${confirm.error}`);
	}

	return resp;
}

export async function joinLeague(api: apilib.Api, leagueId: string, _userId?: string, overrides: Partial<apilib.JoinLeagueRequest> = {}) {
	const payload: apilib.JoinLeagueRequest = {
		captain: "bitcoin",
		players: ["ethereum", "solana", "cardano", "ripple"],
		reserves: [],
		wallet_address: defaultJoinWallet, // Hardhat #1 unless useJoinWallet() overrode it (issue #138)
		entry_code: entryCodeFor(leagueId), // the code createLeague rolled; scheduled leagues ignore it.
		...overrides,
	};

	// Declare ownership of the wallet we're about to join with, via the dev seam —
	// without this, requireWalletOwnership 403s every join. Outside the voucher
	// lock so the held section stays short.
	await devAddWallets(api, [payload.wallet_address!]);

	// Same per-wallet voucher lock as createLeague — the applyLeague
	// voucher's nonce is read at issue time and consumed at submit time, so both
	// must be atomic per wallet to avoid InvalidNonce under --parallel.
	const resp = await withWalletVoucherLock(payload.wallet_address!, async () => {
		const r = await api.joinLeague(leagueId, payload);
		if (r.error === null && r.data?.voucher) {
			const contractLeagueId = BigInt(r.data.voucher.leagueId);
			await chain.execApplyLeague(r.data.voucher, contractLeagueId, getPrivateKey(payload.wallet_address!));
		}
		return r;
	});

	if (resp.error === null && resp.data?.voucher) {
		// Long-poll until the scheduler has promoted the pending participation.
		const confirm = await api.confirmParticipation(leagueId);
		assert(confirm.error === null, `Participation confirmation failed: ${confirm.error}`);
	}

	return resp;
}

export function assertResponse(
	resp: apilib.ApiResponse<apilib.StatusKey, apilib.StatusKey, unknown>,
	expected_status: number
) {
	assertEquals(resp.status, expected_status, `Status ${resp.status}: ${resp.error}`);
}

// Retention test read-back: direct psql query through the dev stack's postgres
// container (db.ts), the shared `docker exec … psql` transport.
export async function getUserReferralCode(privyUserId: string): Promise<string | null> {
	const output = await psql(`SELECT referral_code FROM users WHERE privy_user_id = '${privyUserId}'`);
	// psql -t prints empty string for NULL; an empty result means either NULL or
	// no row matched (caller treats both as "no code yet").
	return output === "" ? null : output;
}

/**
  * Test-only data isolation for the on-chain referral scenarios.
 *
 * The scheduler's handleReferralAccrued resolves the on-chain referrer address
 * back to a user via UserRepo.GetByWallet(addr), which is
 * `WHERE LOWER(wallet_address)=LOWER(?) LIMIT 1` with NO ordering. In PRODUCTION a
 * wallet maps 1:1 to a user so that lookup is unambiguous. In this suite, every
 * scenario creates a FRESH referrer A and seeds A's wallet_address by joining a
  * league with one of the ~10 funded anvil wallets — and the DB ACCUMULATES rows
 * across test runs (reset-db is owned by the orchestrator, not re-run per suite).
  * So a given anvil wallet ends up shared by dozens of stale user records, and
 * GetByWallet returns an ARBITRARY (effectively oldest) one — not the current
 * scenario's A. The accrual then credits the wrong user and A's polled pending
 * stays 0, failing the assertion (and flakily, since the arbitrary row varies).
 *
 * This helper restores the prod 1:1 invariant for the duration of the scenario:
 * it NULLs wallet_address on every OTHER user that currently holds `wallet`,
 * leaving the scenario's A (identified by privyUserId) as the sole holder, so
 * GetByWallet(wallet) resolves unambiguously to A. Uses the same
 * `docker exec … psql` transport (db.ts) as getUserReferralCode (no new client).
 *
 * Call AFTER A's wallet_address is seeded (the throwaway join) and BEFORE the
 * referee's apply is ingested by the scheduler.
 */
export async function isolateWalletToUser(wallet: string, privyUserId: string): Promise<void> {
	// Displaced holders are parked on a UNIQUE SYNTHETIC address, never NULL.
	//
	// NULL was the obvious choice and it is the one thing that does not work,
	// because NULL is exactly the state that makes a user eligible to have the
	// wallet resolved back onto them. Registering enqueues a detached
	// RegistrationRetrySchedule job (~1s → ~4s → ~12s, pkg/walletresolve) whose
	// ResolveNow writes users.wallet_address through SetWalletAddressIfNull —
	// and it does NOT consult IsDue, so the 15-minute backoff does not hold it
	// off. In dev that resolver is the same privy.MockResolver that
	// devAddWallets populates, so the job hands the wallet straight back to the
	// user this call just cleared. GetByWallet then returns the first row under
	// (created_at ASC, privy_user_id ASC) — the id is the tie-break, since
	// created_at can collide — so the displaced user wins on having registered
	// first, and the scheduler mirrors the referral credit to THEM. The
	// scenario's referrer polls for a pending_amount that never grows.
	//
	// It is rare because the job stops at its first successful resolve, so it
	// has normally finished long before. It bites when the 32-worker pool is
	// backed up, which the suite's ~170 back-to-back registrations do cause.
	//
	// A non-NULL placeholder closes it in SQL rather than by timing:
	// SetWalletAddressIfNull's own `WHERE wallet_address IS NULL` guard makes
	// every re-resolution path a no-op for these rows. Derived from the user id
	// so each displaced row gets its OWN address — a shared placeholder would
	// just move the ambiguity onto the placeholder. 0xdead… so nobody mistakes
	// it for a real binding while reading the table.
	//
	// IT PARKS THE NOT-YET-RESOLVED TOO. Displacing only users who currently
	// HOLD the wallet closes exactly half the hole, because `wallet_address IS
	// NULL` means two different things:
	//
	//   1. "cleared"           — this function put it there. Handled above.
	//   2. "not resolved YET"  — the user registered moments ago and its
	//                            RegistrationRetrySchedule job has not fired.
	//
	// A user in state 2 holds nothing, so there is nothing to displace and a
	// holders-only WHERE never matches it. Its queued job then fires and
	// SetWalletAddressIfNull writes the wallet — the guard PASSES, precisely
	// because the row is NULL — and now two users hold it. GetByWallet returns
	// the earlier-created one, the credit mirrors to them, and the scenario's
	// referrer polls a pending_amount that never grows. The production guard
	// cannot help here: it is doing its job correctly on a row that has simply
	// never been resolved.
	//
	// So a NULL row is the only thing a re-resolution can write to: park every
	// one of them except the target, and the wallet cannot move afterwards.
	// Scenarios that need a specific wallet always pass it explicitly (join /
	// create take wallet_address), so nothing here depends on the background
	// resolver to hand one out.
	await psql(
		`UPDATE users SET wallet_address = '0xdead' || substr(md5(privy_user_id), 1, 32) || '0000' ` +
			`WHERE privy_user_id <> '${privyUserId}' ` +
			`AND (LOWER(wallet_address) = LOWER('${wallet}') OR wallet_address IS NULL)`,
		{ tuplesOnly: false },
	);
	// The claim mirror matches league_wallet_address before wallet_address
	// (UserRepo.GetByReferralWallet), so a stale holder of that column would
	// win too, and the column is unique, so the resolver could not store the
	// wallet for this user at all. NULL is safe here, unlike above: the only writer is the referral
	// resolver, and it runs only when that user's referee joins. A placeholder
	// would be worse, because the resolver would send credit to it.
	await psql(
		`UPDATE users SET league_wallet_address = NULL ` +
			`WHERE privy_user_id <> '${privyUserId}' ` +
			`AND LOWER(league_wallet_address) = LOWER('${wallet}')`,
		{ tuplesOnly: false },
	);
}

/**
 * Register a fresh test user with a referrer code, mirroring randUser but
  * passing referrer_code in the POST /auth/register body. Uses api.request<>()
  * directly because the typed api.register() method does not expose
  * referrer_code as a parameter.
 *
 * The auth provider (JWT) is set via createTestUser before the register call,
 * matching the same two-step pattern randUser uses.
 */
export async function randUserWithReferrer(
	api: apilib.Api,
	referrerCode: string,
	pfp_index: number = 0,
): Promise<apilib.User | null> {
	const username = `test-user-${crypto.randomUUID()}`;
	await createTestUser(api);
	const resp = await api.request<
		"BadRequest" | "InternalServerError" | "Conflict" | "Unauthorized",
		"Created",
		apilib.User
	>(
		"/auth/register",
		{
			method: "POST",
			body: JSON.stringify({ username, pfp_index, referrer_code: referrerCode }),
		},
		apilib.User,
	);
	assert(resp.error === null, `POST /auth/register (with referrer_code) error: ${resp.error!}`);
	return resp.data;
}

/** The number of swap events on one participation row. */
export async function readSwapEventsCount(leagueId: string, userId: string): Promise<number> {
	const output = await psql(
		`SELECT jsonb_array_length(swap_events) FROM league_participants WHERE league_id = '${leagueId}' AND user_id = '${userId}'`,
	);
	const count = parseInt(output, 10);
	assert(!isNaN(count), `Failed to parse swap_events count from output: ${output}`);
	return count;
}

/**
 * Move a league's kickoff into the past. A custom league starts at its
 * enrollment_end, which the fixture puts a day ahead, and the swap handler
 * records swap events only after kickoff. The `leagues_check` constraint
 * wants enrollment_start < enrollment_end = start_time < end_time, so the
 * enrollment window moves back as a whole.
 */
export async function kickOff(leagueId: string): Promise<void> {
	await psql(
		`UPDATE leagues SET enrollment_start = now() - interval '2 hours', enrollment_end = now() - interval '1 hour', start_time = now() - interval '1 hour' WHERE id = '${leagueId}'`,
		{ tuplesOnly: false },
	);
}
