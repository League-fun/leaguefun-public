# API Handlers Simplification & Safety-of-Change Audit

Scope: everything under `backend/api/` (handlers, middleware, routing, main, api/models). Non-test source read in full.

Goal: cut redundancy and accidental complexity; make adding/modifying an endpoint **harder to get wrong**. No behavior changes recommended — these are refactors that preserve current responses.

The codebase is already in good shape: `parseLeagueID`, `authUserID`, `resolveViewer`, `buildLeagueResponse`, `formatAtomicAsDecimal`, `persistVoucher`, `toUserResponse` are existing shared helpers, and `ShouldBindJSON` + the Gin double-write hazard are well-understood and documented. The findings below are mostly about **finishing** consolidation that was started but not applied everywhere, and about a couple of drift-prone implicit invariants.

Findings are ordered by payoff (highest first).

---

## 1. League-existence visibility gate (`GetByID → IsErrNotFound → 404`) is hand-rolled in 6 handlers

**Files:**
- `api/handlers/leagues.go:231-239` (HandleGetLeague)
- `api/handlers/participation.go:217-224` (HandleGetTeam)
- `api/handlers/participation.go:340-347` (HandleSwapTeam)
- `api/handlers/participation.go:528-536` (HandleLeaderboard, anon sentinel)
- `api/handlers/next_match.go:64-72` (HandleGetNextMatch)
- `api/handlers/rewards.go:51-59` (HandleGetReward)

**Category:** duplication / risky-implicit-invariant

The exact same block — `League().GetByID(ctx, leagueID, viewer)` then `if IsErrNotFound → 404 "League not found"; else → c.Error` — is re-implemented six times. This is the **D-09/D-13 visibility cascade**, the single most security-sensitive invariant in the API (an outsider must get 404, never 403/500, on a private league). It is enforced *by convention in every handler*. A new league-scoped endpoint that forgets it, or maps the not-found to 403, silently leaks league existence.

**Suggested simplification:** add a helper alongside `parseLeagueID`:
```go
// fetchVisibleLeague parses :league_id, resolves the viewer, fetches with the
// visibility predicate, and writes 400/404/5xx on failure. Returns ok=false when
// the caller must return immediately.
func (app *App) fetchVisibleLeague(c *gin.Context) (models.League, bool)
```
Most call sites collapse from ~12 lines to 3. HandleJoinLeague (passes `nil`, deliberately bypasses the predicate — see leagues.go:557-562) and the await-confirm long-poll keep their bespoke logic, but the 6 straightforward readers all route through one audited choke point. Add a doc comment making "always use this for league-scoped reads" the rule.

**Risk:** LOW (mechanical; behavior identical). **Payoff:** HIGH (centralizes the privacy invariant; new endpoints inherit it for free).

---

## 2. `LeagueResponse` is assembled by hand in 4 places; `buildLeagueResponse` already exists but is used once

**File:** `api/handlers/leagues.go:167-180, 257-271, 345-359, 463-479`

**Category:** duplication

The 11-field `apimodels.LeagueResponse` struct literal — including the `enrichSupportedCoins` + `superSubsFor` calls — is written out four times (HandleGetLeagues list loop, HandleGetLeague, HandleGetLeagueByEntryCode, and `buildLeagueResponse`). Only three fields vary across sites: `EntryCode` (forced nil in the by-code path), `Joined`, and `ParticipantCount`. Adding a field to the wire format today means editing 4 places; missing one produces a silently inconsistent response shape between list and detail endpoints.

**Suggested simplification:** make `buildLeagueResponse` the single constructor and have all four call sites use it (the by-code path can null the `EntryCode` on the returned struct; `Joined`/`ParticipantCount` are already its parameters or trivially settable). The list loop calls it per element.

**Risk:** LOW. **Payoff:** HIGH (one place to evolve the league wire shape; kills shape-drift between list/detail/by-code).

---

## 3. Voucher replay-response construction duplicated between join and create

**File:** `api/handlers/leagues.go:650-664` (HandleJoinLeague replay) and `api/handlers/leagues.go:893-909` (HandleCreateLeague replay)

**Category:** duplication / risky-implicit-invariant

Both replay branches build a `gateway.SignedVoucher` literal by copying 8 fields out of a persisted `models.Voucher` row (`Caller`, `LeagueID`, `FunctionSelector`, `Nonce`, `Deadline`, `ExpectedValue`, `Digest`, `Signature`), differing only in how `LeagueID` is derived (uint64 contract id vs UUID-as-bigint). Both also re-implement the identical "30s expiry buffer" guard (`Deadline.After(now.Add(30*time.Second))`). This is financial replay logic — a field dropped or transcribed wrong in one site but not the other produces a malformed voucher that reverts on-chain. The 30s constant is a magic number repeated in three spots (join replay, create replay, and the comment in both).

**Suggested simplification:** a helper `voucherFromRow(v models.Voucher, leagueIDStr string) *gateway.SignedVoucher` that does the 8-field copy, plus a named `const voucherReplayBuffer = 30 * time.Second` and a small `func (v models.Voucher) usableAt(now time.Time) bool`. Each replay branch then only computes the `leagueIDStr` and checks `usableAt`.

**Risk:** LOW. **Payoff:** HIGH (single source of truth for the replay voucher shape; the riskiest copy-paste in the file).

---

## 4. Entry-fee → token-amount conversion is inline business logic inside HandleJoinLeague

**File:** `api/handlers/leagues.go:762-806` (and the decimals/exchange-rate fetch at 764-795)

**Category:** oversized-fn / other (HTTP mixed with money math)

HandleJoinLeague is 274 lines. The bottom ~50 lines do pure domain math: resolve token decimals (with a mock/RPC fallback), resolve the EUR→token exchange rate (with a mock/live fallback), then convert `entry_fee` cents to a `*big.Int` token amount via `big.Float`. None of it touches the request/response; it's only here because that's where the voucher is issued. This is the kind of float-to-bigint money code that wants unit tests, which it can't get while embedded in a gin handler.

**Suggested simplification:** extract `func (app *App) computeEntryFeeAtomic(ctx, entryFeeCents uint) (*big.Int, error)` (or a free function taking decimals+rate). The handler keeps only the `c.Error`-wrapping. Pairs naturally with the existing `computePayoutsAtomic`/`payoutsFromPool` money helpers in participation.go — consider co-locating all atomic-amount math in one file.

**Risk:** LOW. **Payoff:** MED-HIGH (testable money math; shrinks the largest handler; clarifies the HTTP/domain boundary).

---

## 5. `c.Set("user_id", ...)` stores `string` but three handlers assert `.(models.UserID)` — safe only because `UserID` is a type *alias*

**Files:**
- `api/middleware/auth.go:66, 50` (`c.Set("user_id", userID)` where `userID` is `string` — `verifyToken` declares a `string` return at auth.go:84)
- `api/handlers/referral.go:122, 396` and `api/handlers/auth.go:21` (`c.MustGet("user_id").(models.UserID)`)
- vs. `api/handlers/request.go:40`, `users.go:70`, `participation.go:203`, `leagues.go:65` which assert `.(string)`

**Category:** risky-implicit-invariant

`pkg/models/models.go:11` defines `type UserID = string` (an **alias**), so `.(string)` and `.(models.UserID)` are the same assertion at runtime and both work today. But the stored type and the asserted type disagree *textually*, and the codebase is inconsistent about which it uses. The day someone "tightens" the model to a defined type (`type UserID string`) — a natural-looking, type-safety-motivated change — the alias guarantee evaporates: middleware stores a `string`, the three `.(models.UserID)` sites panic at runtime, and the four `.(string)` sites keep working. That's a latent landmine that a future "make IDs type-safe" refactor would trip with a 500-on-every-authed-request blast radius.

**Suggested simplification:** pick one. Either (a) make `verifyToken` / `VerifyPrivyAccessToken` flow `models.UserID` through and `c.Set` a `models.UserID`, then standardize all extraction on `authUserID` (which already returns `models.UserID`); or (b) at minimum, route every `user_id` read through `authUserID` / a single typed getter so there is exactly one assertion in the codebase. Delete the raw `c.MustGet("user_id").(models.UserID)` and `c.Get("user_id")` casts in favor of the helper.

**Risk:** LOW (alias makes the change a no-op today). **Payoff:** HIGH (removes a panic-on-refactor trap; one canonical way to read the caller id).

---

## 6. JoinLeague reserves-validation is a 30-line nested branch that re-encodes the issue-#103 regime in prose

**File:** `api/handlers/leagues.go:682-735` (reserves regime + team-coin validation)

**Category:** oversized-fn / risky-implicit-invariant

The reserves rule (custom+superSubs ⇒ exactly 3; custom+!superSubs ⇒ 0; scheduled ⇒ legacy PRO-only) is a pure function of `(isCustom, superSubs, isPro, len(reserves))` but lives as a nested if/else inside the handler, interleaved with team-coin support/uniqueness checks. It returns `gin.H` 400s inline. The "validate all coins supported" + "validate coins unique" blocks are also generic team-shape checks that recur conceptually in HandleSwapTeam's mutate callback (participation.go:362-395, same "sets must match / no duplicates" idea, different framing).

**Suggested simplification:** extract `validateReserves(isCustom, superSubs, isPro bool, n int) error` (pure, unit-testable, returns the exact message) and `validateTeamCoins(supported, team []models.CoinID) error`. Handler maps the returned error to a 400. Mirrors the existing `profile_validation.go` `Validate*` convention. This turns the most spec-laden part of the join flow into testable pure functions.

**Risk:** LOW-MED (must preserve exact error strings the api-lib/tests expect). **Payoff:** MED-HIGH (the #103 invariant becomes one tested function instead of prose-in-a-handler).

---

## 7. No shared error-response helper; `c.JSON(status, gin.H{"error": msg})` appears 103 times with ad-hoc magic strings

**Files:** all handlers (103 occurrences)

**Category:** naming / inconsistent-error-handling

Error codes are bare string literals scattered everywhere. Two notable inconsistencies in *style*:
- Human-prose messages ("League not found", "Enrollment has ended") in the league/team handlers vs. machine `snake_case` codes ("invalid_wallet_address", "nothing_to_claim", "treasury_insufficient_balance") in the referral/pro/badge handlers. Both conventions are deliberate per their respective specs, but a new endpoint author has no signal which to use.
- The literal `"League not found"` is written 10 times; `"Not a participant of this league"` twice; `"Invalid wallet address"` / `"invalid_wallet_address"` exist in *both* casings across files.

**Suggested simplification:** a thin `respondError(c, status, code string)` (or `apiErr(...)` constants for the reused machine codes) won't eliminate the prose/snake split (that's intentional) but should at least (a) define `const` for the repeated machine codes consumed by api-lib so a typo can't silently change the contract, and (b) give one obvious function so new handlers don't reinvent `gin.H{"error": ...}`. Keep it minimal — this is the lowest-confidence finding; don't over-abstract intentional per-domain message styles.

**Risk:** LOW. **Payoff:** MED (typo-proofs the api-lib-consumed error codes; gives a discoverable convention).

---

## 8. Wallet-address hex validation (`common.IsHexAddress → 400`) repeated across 4 handlers with two different error strings

**Files:**
- `api/handlers/leagues.go:677-680` and `845-848` ("Invalid wallet address")
- `api/handlers/pro.go:87-90` ("invalid_wallet_address")
- `api/handlers/referral.go:130-133` ("invalid_wallet_address")

**Category:** duplication / inconsistent-error-handling

The same `if !common.IsHexAddress(addr) { 400 }` guard appears four times, and the league handlers use a *different* error string ("Invalid wallet address") than the pro/referral handlers ("invalid_wallet_address") for the identical condition. A client can't rely on one code.

**Suggested simplification:** `func validWalletAddr(c *gin.Context, addr string) bool` writing the canonical 400 — or fold into the error-code constants from finding #7. At minimum, unify the two error strings (note: changing the league one is technically a wire change, so confirm with the api-lib contract first; if it must differ, document *why* near both sites).

**Risk:** LOW (pure dedup) / MED if unifying the user-facing string. **Payoff:** MED.

---

## 9. `derefFloat64` / `derefFloat32` are near-identical; NaN/Inf sanitisation duplicated

**File:** `api/handlers/participation.go:29-52`

**Category:** duplication

Two functions differing only in float width, each re-implementing the NaN/±Inf→0 guard. Minor.

**Suggested simplification:** with generics, `func safeFloat[T ~float32 | ~float64](p *T) T`. Or leave it — the duplication is tiny and the functions are well-documented. Listed for completeness.

**Risk:** LOW. **Payoff:** LOW.

---

## 10. `buildMatchesFromResolved` and `buildMatchFromNextPending` duplicate the enemy-hydration shape

**File:** `api/handlers/participation.go:57-147`

**Category:** duplication

Both build an `ApiMatch` from a self-participant + optionally an opponent, hydrating the opponent username via `GetByPrivyID` and filling the same `ApiMatchEnemy` fields. The auto-win short-circuit and the "no opponent" path repeat. They differ because one source is `[]models.Match` (needs `GetParticipants`) and the other is a pre-joined `NextPendingMatch`, but the *output assembly* is identical.

**Suggested simplification:** extract `func makeEnemy(ctx, opponent participantRow) (*ApiMatchEnemy, error)` and a `func makeSelfMatch(self, matchTime) ApiMatch` that both callers share. Reduces the surface where the match wire shape can drift.

**Risk:** LOW-MED (the two sources have slightly different participant types). **Payoff:** MED.

---

## 11. `onPremiumGained` is a documented no-op kept as a future hook

**File:** `api/handlers/referral.go:41-44`

**Category:** dead-code (intentional)

`onPremiumGained` does `_ = ctx; _ = userID` and returns. It's called from `claimBadge` and `HandleDevBecomePro`. The extensive comment (referral.go:25-40) explains it's a deliberate Phase-2 D-05/D-16 seam for the future paid-pro path.

**Assessment:** This is *intentional* essential-seam, not accidental dead code — leave it. Flagged only so a future "remove dead code" sweep doesn't delete it without reading the rationale. No action recommended. (Listed to distinguish it explicitly from genuine dead code, of which I found none.)

**Risk:** n/a. **Payoff:** n/a (do not remove).

---

## Cross-cutting observations (no single line; informational)

- **Empty-slice-vs-null discipline is consistent and correct** (`make([]T, 0, n)` everywhere a `[]` must not serialize as `null`). This is a load-bearing convention; if findings #2/#10 are applied, preserve it.
- **`ShouldBindJSON` (not `BindJSON`) + the Gin double-write hazard** is understood and applied uniformly; `auth.go:35-41` documents the rationale. No regressions found. A `bindJSON(c, &v) bool` helper could make it impossible for a new handler to reach for the wrong one — minor safety win, optional.
- **pg unique-violation → 409 handling is consistent** where it matters (leagues.go:747-756, 1019-1028, auth.go:124-128 for FK) via `errors.As(&pgconn.PgError)` + `pgerrcode`. The pro/referral paths use typed store sentinels (`store.ErrProPurchasePendingExists`, `store.ErrNothingToClaim`) instead — a *cleaner* pattern. Consider migrating the league handlers' raw `pgconn.PgError` checks behind store sentinels too, so handlers never import `pgerrcode`/`pgconn` directly (keeps the DB-driver detail out of the HTTP layer). MED payoff, LOW-MED risk.
- **No dead code, unused params, or unreachable branches found** beyond the intentional `onPremiumGained` seam and the documented-defensive `!ok` branches behind `mw.Authenticated()` (those are cheap and self-documenting; keep them).

---

## Recommended sequencing (highest leverage first)

1. **#1 visibility-gate helper** + **#2 single LeagueResponse builder** — together they centralize the two most-copied, most-drift-prone pieces of the league surface and make new league endpoints safe-by-default.
2. **#3 voucher replay helper** + **#4 entry-fee math extraction** — de-risk the financial copy-paste and make money math testable.
3. **#5 user_id type unification** — cheap now, removes a panic-on-refactor landmine.
4. **#6 reserves/team validation extraction** — turns the #103 spec into tested pure functions.
5. **#7/#8 error-code constants** — typo-proof the api-lib contract; low effort.
6. **#10 match-assembly dedup**, **#9 deref generic** — nice-to-haves.

All recommendations are behavior-preserving refactors. The single highest-value change for "hard to introduce bugs when adding an endpoint" is **#1**: it makes the privacy 404-cascade a helper a new endpoint *calls* rather than an invariant a new endpoint *must remember to re-implement*.
