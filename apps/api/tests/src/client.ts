/**
  * client.ts — the suite's API client: `packages/core`'s dependency-free fetch
  * client wrapped in the `@dedraft/api-lib` surface the test files are
  * written against. This file owns the WHOLE diff between the two so the ~20
 * test files stay byte-stable and the suite doubles as the executable contract
 * for packages/core.
 *
 * What the shim translates (core → api-lib):
 *   - Response shape: core returns `{ok,data} | {ok:false,error,status}` and
 *     drops the HTTP status on success; the tests assert exact status codes
 *     (201 create, 202/204 rewards, …). A per-call fetchFn seam captures the
 *     raw status so `ApiResponse.status` is faithful (`createApiClient` is a
 *     cheap closure factory, so one client per call is race-free).
  *   - Long-poll timeouts: core models a 408 on /confirm as a NORMAL outcome
  *     ({confirmed:false} / null). The tests' `assert(confirm.error === null)`
  *     depends on it being an error — so a 408 is folded back into one here.
 *   - GET /leagues/:id/rewards: core collapses 200/202/204 into a RewardState
 *     union; unfolded back into (status, LeagueReward|null).
  *   - `getReferees`: the api-lib models coerce created_at into a Date and
 *     referral_test sorts with .getTime(); re-coerced here.
 *   - `register`: core types the response as AuthProfile{username}, but the
 *     backend actually returns the full UserResponse — re-widened to User.
 *
 * What is NOT in core (by design — core is the app client) and therefore
 * implemented directly on the raw `request` escape hatch:
 *   - POST /leagues/create (league creation isn't part of the app client yet)
 *   - GET /leagues with filters (active / enrollment_status / league_type)
 *   - /dev/* endpoints (become_pro, remove_pro, referrals/influencer, wallet)
 *   - /admin/* endpoints (wallets/unresolved, referrals, users/note)
 *   - the scheduler dev API (MockApi below)
 */

import type { STATUS_CODE } from "@std/http/status";

import {
	type ApiClient,
	type ApiResult,
	createApiClient,
} from "../../../../packages/core/src/api/client.ts";
import type * as core from "../../../../packages/core/src/api/types.ts";

// ─── api-lib response envelope ────────────────────────────────────────────────

export type StatusCodeMap = typeof STATUS_CODE;
export type StatusKey = keyof StatusCodeMap;

export type ApiError<S extends StatusKey> = {
	request_id: string;
	status: StatusCodeMap[S];
	error: string;
	data: null;
};

export type ApiSuccess<S extends StatusKey, T> = {
	request_id: string;
	status: StatusCodeMap[S];
	error: null;
	data: T;
};

/**
 * ApiResponse<E, S, T>: E and S are unions of status-name strings for the
 * error and success statuses ('Conflict', 'OK', …); T is the success data
 * type. Discriminated on `error: null` so `assert(resp.error === null)`
 * narrows to the success arm (the pattern every test file uses).
 */
export type ApiResponse<E extends StatusKey, S extends StatusKey, T> =
	| ApiError<E>
	| ApiSuccess<S, T>;

// ─── Model types (core's wire types, plus what core doesn't carry) ────────────

export type BadgeTier = core.BadgeTier;
export type League = core.League;
export type JoinLeagueRequest = core.JoinLeagueRequest;
export type SwapTeamRequest = core.SwapTeamRequest;
export type UpdateSelfRequest = core.UpdateSelfRequest;
export type StreakResponse = core.StreakStatus;
export type ProPriceResponse = core.ProPrice;
export type InitProPurchaseResponse = core.ProPurchaseInit;
export type VoucherResponse = core.VoucherResponse;
export type SignedVoucher = core.SignedVoucher;
export type LeagueParticipation = core.TeamParticipation;
export type LeagueReward = core.Reward;
export type NextMatch = core.NextMatch;
export type ReferralStatus = core.ReferralStatus;
export type ReferralCodeCheck = core.ReferralCodeCheck;
export type LeaderboardEntry = core.LeaderboardEntry;
export type GlobalLeaderboardResponse = core.GlobalLeaderboard;
export type LeaderboardElem = core.LeagueLeaderboardEntry;
export type Leaderboard = LeaderboardElem[];
export type LeagueID = string;
export type UserID = string;
export type CoinID = string;

export interface User extends core.User {}
/**
  * Runtime placeholder for the zod-schema argument some call sites pass to
  * `request<…>(path, init, apilib.User)`. The shim does no response validation
  * (the Go handlers are the schema authority), so the value is accepted and
  * ignored.
 */
export const User: unknown = undefined;

/** api-lib's Referee coerces created_at to Date; referral_test sorts on it. */
export interface Referee {
	privy_user_id: string;
	username: string;
	pfp_index: number;
	created_at: Date;
		/** RefereeResponse's activity summary. */
	xp: number;
	leagues_played: number;
	total_volume: number;
}

/** POST /leagues/create body. Not part of core's app-client surface. */
export interface CreateLeagueRequest {
	name: string;
		/** ^[A-Z]{4}[0-9]{2}$ — required on create (D-24). */
	entry_code: string;
	enrollment_start: Date | string;
	enrollment_end: Date | string;
		// start_time is intentionally absent: the server derives
		// start_time = enrollment_end.
	end_time: Date | string;
	/** CENTS (2dp minor units). */
	entry_fee: number;
	mode: "auto" | "manual";
	coins?: string[];
	super_subs?: boolean;
	wallet_address: string;
	/** Dev stack only: create a legacy Base league, for the legacy claim path. */
	dev_legacy_settlement?: boolean;
}

/** Scheduler dev API POST /snapshots/mock element. */
export interface CoinSnapshot {
	time: Date | string;
	coin: string;
	value: number;
}

// Notifications — discriminated union with typed payloads (api-lib shape; core
// deliberately types payload as `unknown` and narrows at its UI edge).
export interface NotifLeagueCompletedPayload {
	league_id: string;
	league_name: string;
	final_rank: number;
	total_participants: number;
	payout_usdt: string;
	lp_earned: number;
}
export interface NotifReferralSignupPayload {
	referee_user_id: string;
	referee_username: string;
	amount_earned_usdt: string;
}
export interface NotifBadgePromotionPayload {
	tier: BadgeTier;
}
export type NotifBadgesLostPayload = Record<PropertyKey, never>;

interface NotificationBase {
	id: string;
	created_at: string;
	read_at: string | null;
}
export type Notification =
	| (NotificationBase & { type: "league_completed"; payload: NotifLeagueCompletedPayload })
	| (NotificationBase & { type: "referral_signup"; payload: NotifReferralSignupPayload })
	| (NotificationBase & { type: "badge_promotion"; payload: NotifBadgePromotionPayload })
	| (NotificationBase & { type: "badges_lost"; payload: NotifBadgesLostPayload });

// Admin surface (GET /admin/wallets/unresolved, /admin/referrals, users/note).
export type WalletResolutionBucket =
	| "never_attempted"
	| "no_embedded_wallet"
	| "privy_http_error"
	| "privy_rate_limited"
	| "privy_unreachable"
	| "privy_decode_error"
	| "privy_unconfigured";

export interface UnresolvedWalletRow {
	privy_user_id: string;
	attempts: number;
	last_attempt_at: string | null;
	bucket: WalletResolutionBucket;
}

export interface UnresolvedWalletsResponse {
	total: number;
	buckets: Record<string, number>;
	stuck: number;
	stuck_attempts: number;
	entries: UnresolvedWalletRow[];
}

/** One row of GET /admin/referrals. Only the fields the tests read are pinned. */
export interface AdminReferrerRow {
	user_id: string;
	username: string;
	note: string;
	[key: string]: unknown;
}

// ─── Envelope constructors ────────────────────────────────────────────────────

function ok<E extends StatusKey, S extends StatusKey, T>(
	status: number,
	data: T,
): ApiResponse<E, S, T> {
	return { request_id: "", status, error: null, data } as ApiSuccess<S, T>;
}

function fail<E extends StatusKey, S extends StatusKey, T>(
	status: number,
	error: string,
): ApiResponse<E, S, T> {
	return { request_id: "", status, error, data: null } as ApiError<E>;
}

// ─── Raw request base (the api-lib TypedApi escape hatch, sans zod) ──────────

class RawApi {
	protected baseUrl: string;

	constructor(baseUrl: string) {
		this.baseUrl = baseUrl;
	}

	/**
	 	 * api-lib semantics, hardened: any JSON body carrying an `error` key is the
	 	 * error arm regardless of HTTP status, AND any non-2xx is the error arm
	 	 * even when the body carries no `error` key.
	 	 *
	 	 * Keying only off the body would let a non-2xx with an empty body surface
	 	 * as a SUCCESS with `data: null` — exactly how a failed dev-API call
	 	 * (scheduler snapshot / matchmake) could let a test sail on against state
	 	 * that was never created. `_schema` swallows zod-schema arguments.
	 */
	public async request<E extends StatusKey, S extends StatusKey, T>(
		path: string,
		options: RequestInit = {},
		_schema?: unknown,
	): Promise<ApiResponse<E, S, T>> {
		const headers = new Headers(options.headers);
		if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");

		const response = await fetch(`${this.baseUrl}${path}`, { ...options, headers });
		const text = await response.text();
		let json: unknown = null;
		try {
			json = text ? JSON.parse(text) : null;
		} catch {
			json = null; // non-JSON body (e.g. a proxy error page) → treated as empty
		}
		const requestId = response.headers.get("X-Request-ID") ?? "";

		const bodyError = json !== null && typeof json === "object"
			? (json as { error?: unknown }).error
			: undefined;

		if (bodyError !== undefined) {
			// The dev API attaches the underlying cause as `details`; fold it into
			// the message so a failing fixture names its own root cause.
			const detail = json !== null && typeof json === "object"
				? (json as { details?: unknown }).details
				: undefined;
			const base = typeof bodyError === "string" ? bodyError : String(bodyError);
			return {
				request_id: requestId,
				status: response.status,
				error: detail === undefined ? base : `${base} (${JSON.stringify(detail)})`,
				data: null,
			} as ApiError<E>;
		}

		if (!response.ok) {
			// Non-2xx with no error key — never silently a success (see above).
			return {
				request_id: requestId,
				status: response.status,
				error: `HTTP ${response.status}${text ? `: ${text.slice(0, 200)}` : " (empty body)"}`,
				data: null,
			} as ApiError<E>;
		}

		return {
			request_id: requestId,
			status: response.status,
			error: null,
			data: json as T,
		} as ApiSuccess<S, T>;
	}
}

// ─── Api — the authenticated client the test files construct ─────────────────

export class Api extends RawApi {
	private authProvider: (() => string | Promise<string>) | null = null;

	/** e.g. `api.setAuthProvider(() => signTestJwt(userId))`. */
	setAuthProvider(provider: () => string | Promise<string>) {
		this.authProvider = provider;
	}

	clearAuth() {
		this.authProvider = null;
	}

	public override async request<E extends StatusKey, S extends StatusKey, T>(
		path: string,
		options: RequestInit = {},
		schema?: unknown,
	): Promise<ApiResponse<E, S, T>> {
		const headers = new Headers(options.headers);
		if (this.authProvider) {
			const token = await this.authProvider();
			if (token) headers.set("Authorization", `Bearer ${token}`);
		}
		options.headers = headers;
		return super.request(path, options, schema);
	}

	/**
	 * Run one core-client call with a status-capturing fetch seam. A fresh
	 * client per call keeps the captured status race-free under Promise.all.
	 */
	private async viaCore<R>(
		fn: (c: ApiClient) => Promise<ApiResult<R>>,
	): Promise<{ httpStatus: number; result: ApiResult<R> }> {
		let httpStatus = 0;
		const client = createApiClient({
			baseUrl: this.baseUrl,
			getAuthToken: async () => (this.authProvider ? await this.authProvider() : null),
			fetchFn: async (input, init) => {
				const resp = await fetch(input, init);
				httpStatus = resp.status;
				return resp;
			},
		});
		const result = await fn(client);
		return { httpStatus, result };
	}

	/* ── users ────────────────────────────────────────────────────────────── */

	async register(username: string, pfp_index: number, referrer_code?: string) {
		const body: core.RegisterRequest = { username, pfp_index };
		if (referrer_code !== undefined) body.referrer_code = referrer_code;
		const { httpStatus, result } = await this.viaCore((c) => c.register(body));
		if (!result.ok) {
			return fail<"BadRequest" | "InternalServerError" | "Conflict" | "Unauthorized", "Created", User>(
				result.status,
				result.error,
			);
		}
		// The backend returns the FULL UserResponse on 201 (handlers/auth.go
		// toUserResponse); core's AuthProfile is a narrow typing of that body.
		return ok<"BadRequest" | "InternalServerError" | "Conflict" | "Unauthorized", "Created", User>(
			httpStatus,
			result.data as unknown as User,
		);
	}

	/** Dev-only (DEV_API): set claimed_badge=pro on the caller. Not in core. */
	async becomePro() {
		return await this.request<
			"InternalServerError" | "NotFound" | "Unauthorized",
			"OK",
			Record<PropertyKey, never>
		>("/dev/user/become_pro", { method: "POST" });
	}

	/** Dev-only (DEV_API): clear claimed_badge on the caller. Not in core. */
	async removePro() {
		return await this.request<
			"InternalServerError" | "NotFound" | "Unauthorized",
			"OK",
			Record<PropertyKey, never>
		>("/dev/user/remove_pro", { method: "POST" });
	}

	/** The web dashboard's list: core's getLeagues, with ended=joined and coins=map. */
	async getDashboardLeagues() {
		const { httpStatus, result } = await this.viaCore((c) => c.getLeagues());
		if (!result.ok) return fail<"InternalServerError" | "BadRequest", "OK", League[]>(result.status, result.error);
		return ok<"InternalServerError" | "BadRequest", "OK", League[]>(httpStatus, result.data);
	}

	async getStreak() {
		const { httpStatus, result } = await this.viaCore((c) => c.getStreak());
		if (!result.ok) return fail<"InternalServerError" | "Unauthorized", "OK", StreakResponse>(result.status, result.error);
		return ok<"InternalServerError" | "Unauthorized", "OK", StreakResponse>(httpStatus, result.data);
	}

	async claimBadge(tier: BadgeTier) {
		const { httpStatus, result } = await this.viaCore((c) => c.claimBadge(tier));
		if (!result.ok) return fail<"BadRequest" | "InternalServerError" | "Unauthorized", "OK", StreakResponse>(result.status, result.error);
		return ok<"BadRequest" | "InternalServerError" | "Unauthorized", "OK", StreakResponse>(httpStatus, result.data);
	}

	async redeemProCode(code: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.redeemProCode(code));
		if (!result.ok) {
			return fail<"BadRequest" | "Conflict" | "NotFound" | "Unauthorized", "OK", core.ProCodeRedeemed>(result.status, result.error);
		}
		return ok<"BadRequest" | "Conflict" | "NotFound" | "Unauthorized", "OK", core.ProCodeRedeemed>(httpStatus, result.data);
	}

	async getProPrice() {
		const { httpStatus, result } = await this.viaCore((c) => c.getProPrice());
		if (!result.ok) return fail<"InternalServerError" | "ServiceUnavailable", "OK", ProPriceResponse>(result.status, result.error);
		return ok<"InternalServerError" | "ServiceUnavailable", "OK", ProPriceResponse>(httpStatus, result.data);
	}

	async initProPurchase(walletAddress: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.initProPurchase(walletAddress));
		if (!result.ok) {
			return fail<"BadRequest" | "Conflict" | "InternalServerError" | "ServiceUnavailable" | "Unauthorized", "OK", InitProPurchaseResponse>(
				result.status,
				result.error,
			);
		}
		return ok<"BadRequest" | "Conflict" | "InternalServerError" | "ServiceUnavailable" | "Unauthorized", "OK", InitProPurchaseResponse>(
			httpStatus,
			result.data,
		);
	}

	async getUser(id: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getUser(id));
		if (!result.ok) return fail<"InternalServerError" | "NotFound" | "Unauthorized", "OK", User>(result.status, result.error);
		return ok<"InternalServerError" | "NotFound" | "Unauthorized", "OK", User>(httpStatus, result.data as User);
	}

	async updateSelf(partial: UpdateSelfRequest) {
		const { httpStatus, result } = await this.viaCore((c) => c.updateSelf(partial));
		if (!result.ok) return fail<"BadRequest" | "InternalServerError" | "Unauthorized", "OK", User>(result.status, result.error);
		return ok<"BadRequest" | "InternalServerError" | "Unauthorized", "OK", User>(httpStatus, result.data as User);
	}

	/* ── leagues ──────────────────────────────────────────────────────────── */

	/**
	 * Core's getLeagues() sends the dashboard's fixed params, so the filtered
	 * array variant goes through the raw escape hatch.
	 */
	async getLeagues(filter: { active?: boolean; enrollmentStatus?: string; leagueType?: string } = {}) {
		const params = new URLSearchParams();
		if (filter.active !== undefined) params.append("active", String(filter.active));
		if (filter.enrollmentStatus !== undefined) params.append("enrollment_status", filter.enrollmentStatus);
		if (filter.leagueType !== undefined) params.append("league_type", filter.leagueType);
		return await this.request<"InternalServerError" | "BadRequest", "OK", League[]>(
			`/leagues?${params.toString()}`,
			{ method: "GET" },
		);
	}

	async getLeague(id: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getLeague(id));
		if (!result.ok) return fail<"InternalServerError" | "BadRequest" | "NotFound", "OK", League>(result.status, result.error);
		return ok<"InternalServerError" | "BadRequest" | "NotFound", "OK", League>(httpStatus, result.data);
	}

	async revealLeague(id: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.revealLeague(id));
		if (!result.ok) {
			return fail<"InternalServerError" | "BadRequest" | "NotFound" | "Forbidden" | "Conflict" | "Unauthorized", "NoContent", null>(
				result.status,
				result.error,
			);
		}
		return ok<"InternalServerError" | "BadRequest" | "NotFound" | "Forbidden" | "Conflict" | "Unauthorized", "NoContent", null>(
			httpStatus,
			result.data,
		);
	}

	async getLeagueByCode(code: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getLeagueByCode(code));
		if (!result.ok) {
			return fail<"InternalServerError" | "BadRequest" | "NotFound" | "Conflict" | "Unauthorized", "OK", League>(
				result.status,
				result.error,
			);
		}
		return ok<"InternalServerError" | "BadRequest" | "NotFound" | "Conflict" | "Unauthorized", "OK", League>(
			httpStatus,
			result.data,
		);
	}

	/** POST /leagues/create — not in core's app-client surface (see header). */
	async createLeague(payload: CreateLeagueRequest) {
		return await this.request<
			"InternalServerError" | "ServiceUnavailable" | "BadRequest" | "Conflict" | "Unauthorized",
			"Created",
			VoucherResponse
		>("/leagues/create", { method: "POST", body: JSON.stringify(payload) });
	}

	async joinLeague(id: string, payload: JoinLeagueRequest) {
		const { httpStatus, result } = await this.viaCore((c) => c.joinLeague(id, payload));
		if (!result.ok) {
			return fail<"InternalServerError" | "BadRequest" | "NotFound" | "Conflict" | "Unauthorized", "OK", VoucherResponse>(
				result.status,
				result.error,
			);
		}
		// A Base league's voucher, legacy or Merkle; chain.execApplyLeague sends
		// either. packages/solana/stack covers the Solana voucher.
		return ok<"InternalServerError" | "BadRequest" | "NotFound" | "Conflict" | "Unauthorized", "OK", VoucherResponse>(
			httpStatus,
			result.data as VoucherResponse,
		);
	}

	/* ── participation ────────────────────────────────────────────────────── */

	async getMyTeam(leagueId: string) {
				// Wire path: /leagues/:id/teams/me.
		const { httpStatus, result } = await this.viaCore((c) => c.getTeam(leagueId, "me"));
		if (!result.ok) {
			return fail<"InternalServerError" | "BadRequest" | "Unauthorized" | "NotFound", "OK", LeagueParticipation>(
				result.status,
				result.error,
			);
		}
		return ok<"InternalServerError" | "BadRequest" | "Unauthorized" | "NotFound", "OK", LeagueParticipation>(
			httpStatus,
			result.data,
		);
	}

	async getTeam(leagueId: string, userId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getTeam(leagueId, userId));
		if (!result.ok) return fail<"InternalServerError" | "BadRequest" | "Unauthorized", "OK", LeagueParticipation>(result.status, result.error);
		return ok<"InternalServerError" | "BadRequest" | "Unauthorized", "OK", LeagueParticipation>(httpStatus, result.data);
	}

	/**
	 * Long-poll until the created league is confirmed on-chain and promoted.
	 * Core treats the 408 timeout as a normal `null` outcome; the tests treat
	 * it as a failure (`assert(confirm.error === null)`), so fold it back.
	 */
	async confirmLeague(leagueId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.confirmLeague(leagueId));
		if (!result.ok) return fail<"InternalServerError" | "BadRequest" | "RequestTimeout", "OK", League>(result.status, result.error);
		if (httpStatus === 408 || result.data === null) {
			return fail<"InternalServerError" | "BadRequest" | "RequestTimeout", "OK", League>(408, "league confirmation long-poll timed out (408)");
		}
		return ok<"InternalServerError" | "BadRequest" | "RequestTimeout", "OK", League>(httpStatus, result.data);
	}

	/** Same 408-folding as confirmLeague, for the participation long-poll. */
	async confirmParticipation(leagueId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.confirmParticipation(leagueId));
		if (!result.ok) {
			return fail<"InternalServerError" | "BadRequest" | "Unauthorized" | "RequestTimeout", "OK", Record<PropertyKey, never>>(
				result.status,
				result.error,
			);
		}
		if (!result.data.confirmed) {
			return fail<"InternalServerError" | "BadRequest" | "Unauthorized" | "RequestTimeout", "OK", Record<PropertyKey, never>>(
				408,
				"participation confirmation long-poll timed out (408)",
			);
		}
		return ok<"InternalServerError" | "BadRequest" | "Unauthorized" | "RequestTimeout", "OK", Record<PropertyKey, never>>(
			httpStatus,
			{} as Record<PropertyKey, never>,
		);
	}

	async swapTeam(leagueId: string, payload: SwapTeamRequest) {
		const { httpStatus, result } = await this.viaCore((c) => c.swapTeam(leagueId, payload));
		if (!result.ok) {
			return fail<"InternalServerError" | "BadRequest" | "Unauthorized" | "NotFound" | "ServiceUnavailable", "OK", { message: string }>(
				result.status,
				result.error,
			);
		}
		// Core discards the {message} body; no test reads it.
		return ok<"InternalServerError" | "BadRequest" | "Unauthorized" | "NotFound" | "ServiceUnavailable", "OK", { message: string }>(
			httpStatus,
			{ message: "" },
		);
	}

	/* ── leaderboards / rewards / matches ─────────────────────────────────── */

	async getLeaderboard(leagueId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getLeagueLeaderboard(leagueId));
		if (!result.ok) return fail<"InternalServerError" | "BadRequest" | "NotFound", "OK", Leaderboard>(result.status, result.error);
		return ok<"InternalServerError" | "BadRequest" | "NotFound", "OK", Leaderboard>(httpStatus, result.data);
	}

	async getGlobalLeaderboard(opts: { limit?: number; offset?: number } = {}) {
		const { httpStatus, result } = await this.viaCore((c) => c.getGlobalLeaderboard(opts));
		if (!result.ok) return fail<"BadRequest" | "InternalServerError", "OK", GlobalLeaderboardResponse>(result.status, result.error);
		return ok<"BadRequest" | "InternalServerError", "OK", GlobalLeaderboardResponse>(httpStatus, result.data);
	}

	/** Unfolds core's RewardState back into (status, LeagueReward | null). */
	async getLeagueReward(leagueId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getLeagueReward(leagueId));
		if (!result.ok) {
			return fail<
				"NotFound" | "Forbidden" | "Unauthorized" | "BadRequest" | "InternalServerError",
				"OK" | "Accepted" | "NoContent",
				LeagueReward | null
			>(result.status, result.error);
		}
		const data = result.data.kind === "reward" ? result.data.reward : null;
		return ok<
			"NotFound" | "Forbidden" | "Unauthorized" | "BadRequest" | "InternalServerError",
			"OK" | "Accepted" | "NoContent",
			LeagueReward | null
		>(httpStatus, data);
	}

	async getNextMatch(leagueId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.getNextMatch(leagueId));
		if (!result.ok) {
			return fail<
				"NotFound" | "Forbidden" | "Unauthorized" | "BadRequest" | "InternalServerError",
				"OK" | "NoContent",
				NextMatch | null
			>(result.status, result.error);
		}
		return ok<
			"NotFound" | "Forbidden" | "Unauthorized" | "BadRequest" | "InternalServerError",
			"OK" | "NoContent",
			NextMatch | null
		>(httpStatus, result.data);
	}

	/* ── referrals / notifications ────────────────────────────────────────── */

	async getReferralStatus() {
		const { httpStatus, result } = await this.viaCore((c) => c.getReferralStatus());
		if (!result.ok) return fail<"Unauthorized" | "InternalServerError", "OK", ReferralStatus>(result.status, result.error);
		return ok<"Unauthorized" | "InternalServerError", "OK", ReferralStatus>(httpStatus, result.data);
	}

	async verifyReferralCode(code: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.verifyReferralCode(code));
		if (!result.ok) return fail<"BadRequest" | "InternalServerError", "OK", ReferralCodeCheck>(result.status, result.error);
		return ok<"BadRequest" | "InternalServerError", "OK", ReferralCodeCheck>(httpStatus, result.data);
	}

	async getReferees() {
		const { httpStatus, result } = await this.viaCore((c) => c.listReferees());
		if (!result.ok) return fail<"Unauthorized" | "InternalServerError", "OK", Referee[]>(result.status, result.error);
				// api-lib models coerce created_at → Date; referral_test sorts on it.
		const referees: Referee[] = result.data.map((r) => ({ ...r, created_at: new Date(r.created_at) }));
		return ok<"Unauthorized" | "InternalServerError", "OK", Referee[]>(httpStatus, referees);
	}

	async getNotifications(opts: { includeRead?: boolean } = {}) {
		const { httpStatus, result } = await this.viaCore((c) => c.listNotifications({ includeRead: opts.includeRead }));
		if (!result.ok) return fail<"BadRequest" | "Unauthorized" | "InternalServerError", "OK", Notification[]>(result.status, result.error);
		return ok<"BadRequest" | "Unauthorized" | "InternalServerError", "OK", Notification[]>(
			httpStatus,
			result.data as unknown as Notification[],
		);
	}

	async markNotificationRead(notificationId: string) {
		const { httpStatus, result } = await this.viaCore((c) => c.markNotificationRead(notificationId));
		if (!result.ok) {
			return fail<"BadRequest" | "Unauthorized" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
				result.status,
				result.error,
			);
		}
		return ok<"BadRequest" | "Unauthorized" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			httpStatus,
			{} as Record<PropertyKey, never>,
		);
	}

	/* ── admin (bearer = admin key; never part of core's app surface) ─────── */

	async getUnresolvedWallets(opts: { limit?: number; offset?: number } = {}) {
		const params = new URLSearchParams();
		if (opts.limit !== undefined) params.append("limit", String(opts.limit));
		if (opts.offset !== undefined) params.append("offset", String(opts.offset));
		const query = params.toString();
		return await this.request<
			"BadRequest" | "Unauthorized" | "InternalServerError",
			"OK",
			UnresolvedWalletsResponse
		>(query ? `/admin/wallets/unresolved?${query}` : "/admin/wallets/unresolved", { method: "GET" });
	}

	async listReferralAdmin() {
		return await this.request<"BadRequest" | "Unauthorized" | "InternalServerError", "OK", AdminReferrerRow[]>(
			"/admin/referrals",
			{ method: "GET" },
		);
	}

	async setUserNote(userId: string, note: string) {
		return await this.request<
			"BadRequest" | "Unauthorized" | "NotFound" | "InternalServerError",
			"OK",
			AdminReferrerRow
		>("/admin/users/note", { method: "POST", body: JSON.stringify({ user_id: userId, note }) });
	}
}

// ─── MockApi — the scheduler dev API (:8081, DEV_API-gated) ──────────────────

export class MockApi extends RawApi {
	async mockSnapshots(snapshots: CoinSnapshot[]) {
		return await this.request<"BadRequest" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			"/snapshots/mock",
			{ method: "POST", body: JSON.stringify(snapshots) },
		);
	}

	/** Run a real price snapshot for one league (hits CoinGecko demo tier). */
	async snapshot(leagueId: LeagueID) {
		return await this.request<"BadRequest" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			`/snapshots/run/${leagueId}`,
			{ method: "POST" },
		);
	}

	async matchmake(leagueId: LeagueID) {
		return await this.request<"BadRequest" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			`/matchmake/${leagueId}`,
			{ method: "POST" },
		);
	}

	async pairMatch(leagueId: LeagueID) {
		return await this.request<"BadRequest" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			`/matchmake/pair/${leagueId}`,
			{ method: "POST" },
		);
	}

	async resolveMatch(leagueId: LeagueID) {
		return await this.request<"BadRequest" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			`/matchmake/resolve/${leagueId}`,
			{ method: "POST" },
		);
	}

	/** Run one invite XP sweep now (scheduler/rewardhub.go). */
	async sweepInviteXP() {
		return await this.request<"InternalServerError", "OK", Record<PropertyKey, never>>(
			"/rewards/invite-xp",
			{ method: "POST" },
		);
	}

	async buildLeaderboard(leagueId: LeagueID) {
		return await this.request<"BadRequest" | "NotFound" | "InternalServerError", "OK", Record<PropertyKey, never>>(
			`/leaderboard/${leagueId}`,
			{ method: "POST" },
		);
	}
}
