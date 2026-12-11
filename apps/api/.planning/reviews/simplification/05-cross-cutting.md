# Cross-Cutting Maintainability & Change-Safety Audit

Scope: whole-system drift surfaces across `backend/` (Go API + scheduler + pkg + SQL) and `api-lib/` (TS Zod client). Angle: the same fact encoded in multiple places that can silently drift — the dominant historical bug class here. READ-ONLY; no files changed.

Findings ordered by payoff (how much the fix shrinks future bug-surface). Each: locations, category, fix, risk, payoff.

---

## 1. `^[A-Z]{4}[0-9]{2}$` entry-code regex hard-coded in 6+ places across 3 layers

The single fact "what a valid entry code looks like" is re-typed in Go, TS, and SQL with no shared definition. Any change (e.g. allowing 3 digits) requires editing all of them in lockstep or codes silently mismatch between client validation, server validation, and the DB CHECK.

Locations:
- `backend/api/handlers/leagues.go:29` — `entryCodeRegex = regexp.MustCompile(\`^[A-Z]{4}[0-9]{2}$\`)`
- `backend/api/handlers/leagues.go:302` and `:841` — the regex re-spelled inside two error-message strings (`"entry_code must match ^[A-Z]{4}[0-9]{2}$"`)
- `api-lib/src/models.ts:25`, `:134`, `:153` — three separate `z.string().regex(/^[A-Z]{4}[0-9]{2}$/)` declarations
- `api-lib/src/index.ts:372` — regex re-spelled in a doc comment
- `backend/db/schema.sql:81` and `:106` — `CHECK (entry_code ... ~ '^[A-Z]{4}[0-9]{2}$')` on **both** `leagues` and `pending_leagues`
- `backend/db/migrations/010_private_leagues_entry_code.sql:76`, `:88`

Category: duplicated-constant
Fix: Go side — export one `const EntryCodePattern` (e.g. in `pkg/models` or a small `pkg/leagueid`) and build the error string from it. TS side — one exported `const ENTRY_CODE_RE` reused by all three schemas. SQL can't import, so add a parity unit test that asserts the Go pattern equals the literal embedded in `schema.sql` (read the file, regex it out). Reduces 8 spellings → 2 + a guard.
Risk: LOW. Payoff: HIGH.

---

## 2. `leagues` and `pending_leagues` are verbatim-twin tables (every column + all 4 CHECKs duplicated)

The two-table pending/confirmed pattern duplicates the entire column list and **all four** CHECK constraints between the two tables. A schema change to one (new column, relaxed time ordering, name-length bump) that misses the other produces a row that can exist pending but not confirmed (or vice-versa) — a latent promotion failure.

Locations (identical pairs):
- Columns `enrollment_start/end`, `start_time`, `end_time`, `entry_fee`, `supported_coins`, `league_type`, `super_subs`, `wave_id` — `schema.sql:51-58` (leagues) vs `:94-102` (pending_leagues)
- `CHECK (enrollment_start < enrollment_end AND enrollment_end <= start_time AND start_time < end_time)` — `:80` vs `:105`
- `entry_code_format` CHECK — `:81` vs `:106`
- `custom_must_have_entry_code` CHECK — `:82` vs `:107`
- `custom_name_max_25` CHECK — `:86` vs `:110`
- Go mirrors the twin shape too: `models.League` (`pkg/models/models.go:68`) vs `models.PendingLeague` (`:111`).

Category: schema-drift
Fix: Can't fully DRY raw DDL, but: (a) define the time-ordering + format CHECKs **once** as named `DOMAIN`s or a shared `CHECK` via a reusable constraint snippet/SQL function so both tables reference one definition; (b) add a schema-parity test that diffs the column set + constraint set of the two tables and fails on divergence. At minimum, a comment cross-link + a test.
Risk: LOW (test-only) to MED (domains). Payoff: HIGH.

---

## 3. API response DTOs ↔ TS Zod schemas: parallel hand-maintained shapes, zero compile-time link

Every API response row shape is encoded twice — once as a Go struct in `api/models/models.go` with `json:"..."` tags, once as a `z.object({...})` in `api-lib/src/models.ts` — and they must match field-name-for-field-name by convention only. A renamed/added/removed field on the Go side that isn't mirrored breaks the client at runtime (Zod parse throws), not at build. This is the broadest schema-drift surface in the system.

Worst-offender pairs (large, frequently-edited shapes):
- `LeaderboardEntry` (`api/models/models.go:205`) ↔ `LeaderboardEntry` (`models.ts:238`) — includes `badge_bonus`, `xp_earned`, `global_lp`, all hand-aligned
- `UserResponse` (`models.go:37`) ↔ `User` (`models.ts:78`)
- `LeagueResponse` (`models.go:21`) ↔ `League` (`models.ts:22`)
- `RewardResponse` (`models.go:170`) ↔ `LeagueReward` (`models.ts:206`)
- Referral status/claim shapes ↔ `models.ts:282/337` (these are built ad-hoc with `gin.H{...}` maps in `handlers/referral.go:316,371`, so there isn't even a Go struct to anchor them — pure stringly-typed JSON)

Category: schema-drift
Fix: Highest-leverage: generate the Zod schemas from the Go DTOs (or vice-versa) — e.g. emit JSON Schema from `api/models` and codegen Zod, run in CI. Cheaper interim: a contract test in the deno suite that hits each endpoint and `.parse()`s the real response (several already do this implicitly — extend to every shape). Stop hand-building referral responses with `gin.H`; give them real structs so there's a single anchor.
Risk: MED. Payoff: HIGH.

---

## 4. The 5% owner fee (`500` bps) lives in three independent constants, none reads the contract

The on-chain `OWNER_FEE_BPS = 500` is the source of truth (the binding even exposes it — `gateway.go` ABI has an `OWNER_FEE_BPS` getter), but the backend re-declares `500` twice under two different names and never reads the on-chain value. If the contract is upgraded with a different fee, both Go constants drift silently and payouts/credits miscompute.

Locations:
- `backend/pkg/distribution/distribution.go:14` — `const ProtocolFeeBps = 500`
- `backend/pkg/referral/split.go:27` — `const OwnerFeeBps = 500` (same number, different name, different package, for the same fact)
- On-chain getter `OWNER_FEE_BPS` present in the ABI at `backend/pkg/gateway/gateway.go:53` (never called)
- Consumed at `api/handlers/participation.go:779` (`10000-distribution.ProtocolFeeBps`) and `scheduler/sync.go:1251` (`referral.OwnerFeeBps`)
- Test pins exist only for `OwnerFeeBps` (`pkg/referral/split_test.go:115`); **`ProtocolFeeBps` has no parity test** (confirmed: no `_test.go` references it).

Category: duplicated-constant + test-gap
Fix: Collapse to one constant (`ProtocolFeeBps == OwnerFeeBps` always — they ARE the same fee). `pkg/referral` is deliberately stdlib-only, so it can't import `pkg/distribution`; either move the canonical const to a tiny leaf package both import, or keep two but add a single test asserting `distribution.ProtocolFeeBps == referral.OwnerFeeBps == <expected>`. Bonus: a startup/integration assertion that the on-chain `OWNER_FEE_BPS` equals the compiled constant catches a contract upgrade.
Risk: LOW. Payoff: MED-HIGH (money math).

---

## 5. Competition-ranking implemented twice — only one path uses the centralized helper

`pkg/leaderboard.CompetitionRanks` was introduced to make persisted (scheduler) and live (API) ranks agree (#122). But the scheduler's `computeLeaderboard` **reimplements the same 1/2/2/4 tie-rank loop inline** instead of calling it, so there are still two copies of the ranking rule.

Locations:
- `backend/pkg/leaderboard/leaderboard.go:100` — `CompetitionRanks` (the canonical helper)
- `backend/scheduler/leaderboard.go:242` — `rankByLP` correctly calls `CompetitionRanks` ✓
- `backend/scheduler/leaderboard.go:203-216` — `computeLeaderboard` hand-rolls the identical "when points drop, rank = i+1" loop ✗ (the path that ranks by `totalPoints` rather than LP)
- `api/handlers/participation.go:665` also calls `CompetitionRanks` ✓

Category: convention-invariant
Fix: Replace the inline loop in `computeLeaderboard` with a `CompetitionRanks(points)` call (extract the `[]float64` of points first, exactly as `rankByLP` does). One ranking rule, one implementation.
Risk: LOW. Payoff: MED.

---

## 6. Wallet-address normalization done ad-hoc at every call site; no canonical form

There is no single "normalize a wallet address" function. Storage is raw `TEXT` (mixed-case possible), some indexes use `LOWER(...)`, and comparison code sprinkles `strings.ToLower` at 6+ sites. Whether two addresses are "equal" depends on whether the particular call site remembered to lowercase both sides — a classic silent-mismatch bug (payout/credit lookups keyed by address).

Locations:
- Ad-hoc `strings.ToLower` on addresses: `scheduler/distribution.go:77`, `scheduler/sync.go:1357,1390,1407,1471,1485`
- Index relies on `LOWER()`: `schema.sql:258` (`league_rewards`), `:316` (`pending_pro_purchases`) — but the columns themselves store un-normalized text
- Write-side validation uses `common.IsHexAddress` + `common.HexToAddress` but does **not** consistently persist a canonical (lowercased or EIP-55-checksummed) form: `handlers/leagues.go:677,799,917,1034`, `handlers/referral.go:130,149`, `handlers/pro.go:87`
- Two error-string styles for the same failure: `"invalid_wallet_address"` (pro.go:88, referral.go:131) vs `"Invalid wallet address"` (leagues.go:678,846)

Category: convention-invariant
Fix: Introduce one helper (e.g. `models.NormalizeWallet(string) (string, bool)` returning lowercased hex + validity) used at **every** write boundary, and store the normalized form. Then map lookups and DB comparisons need no per-site `ToLower`, and the `LOWER()` indexes become redundant. Standardize the error code on one spelling.
Risk: MED (touches stored data; needs a backfill migration to lowercase existing rows). Payoff: MED-HIGH.

---

## 7. League lifecycle status is stringly-typed / structural; "pending|active|completed" is not an enum

Unlike `NotificationType` (a proper Go type with named constants) and `BadgeTier`, the league lifecycle has no enum. State is derived implicitly from (a) which table the row lives in (`pending_leagues` vs `leagues`) and (b) time comparisons against `enrollment_*/start_time/end_time`. The `status` field that does surface is bare: `schema.sql:19` is `users.status TEXT` (not even leagues); TS exposes `status: z.string().nullable()` (`models.ts:84,127`). There is no single place that answers "what phase is this league in," so phase logic is re-derived from timestamps in multiple files.

Locations:
- TS `status: z.string()` — `models.ts:84`, `:127`
- Time-derived phase logic scattered across `scheduler/leagues.go`, `api/handlers/leagues.go` (e.g. `filterActive` query param at `leagues.go:100`), `pkg/store/gorm/league.go:312` (enrollment-window SQL)

Category: convention-invariant
Fix: Define `type LeaguePhase string` with `Pending/Enrolling/Active/Completed` constants and one `func PhaseOf(league, now) LeaguePhase`. Have both API and scheduler call it instead of re-deriving from timestamps. Mirror the enum in TS as a `z.enum`. Makes the illegal/ambiguous state harder to express.
Risk: MED. Payoff: MED.

---

## 8. `entry_fee` unit ambiguity: stored as "cents of euros" but converted as if it maps 1:1 to USDT atomic units

`leagues.entry_fee` is documented as "cents of euros" (`schema.sql:55`, `api/models/models.go:46`), yet the payout math treats it as cents of the **payment token** (USDT): `entry_fee_atomic = entryFeeCents * 10^decimals / 100` (`participation.go:759,770-775`). A euro and a USDT are not the same unit; if the platform ever prices in euros but settles in USDT this silently mis-sizes the pool, and today the "euro" label is just misleading. One fact (the entry-fee unit) is described two contradictory ways.

Locations:
- `backend/db/schema.sql:55` — `entry_fee INT ... -- this is expressed in cents of euros`
- `backend/api/models/models.go:46` — `// sum of leagues.entry_fee (cents of euros)`
- `backend/api/handlers/participation.go:759,770,817` — converts `entryFeeCents` straight into token atomic units via `* 10^decimals / 100`

Category: convention-invariant (unit-of-measure)
Fix: Decide and document the canonical unit once (almost certainly "cents of the payment token / USDT") and fix the misleading "euros" comments, OR if euros are real, introduce an explicit FX step instead of the implicit 1:1. Either way, centralize the cents→atomic conversion (already partly done in `computePayoutsAtomic`) and name it so the unit is unambiguous.
Risk: LOW (likely comment + naming) / HIGH if a real FX gap exists. Payoff: MED.

---

## 9. `scoring_version` magic value `2` and the version-gate split across files

The "current scoring version" (2) is written as a literal where new rows are created, while the dispatch threshold lives in the scoring function — two places encode the v2 cutover with no shared constant.

Locations:
- `backend/scheduler/sync.go:1166` — `ScoringVersion: 2` (literal, sets new participations)
- `backend/pkg/leaderboard/score.go:31` — `if p.ScoringVersion >= 2` (dispatch)
- DB default still `1`: `schema.sql:132`, `models.go:143`, migration `006`

Category: duplicated-constant
Fix: One `const CurrentScoringVersion = 2` in `pkg/leaderboard`, referenced by both the writer and the gate. Makes the next bump a one-line change with a clear blast radius.
Risk: LOW. Payoff: LOW-MED.

---

## 10. Per-service log-timezone config duplicated (`LOG_TZ` / "Europe/Rome")

The log-display timezone loader is copy-pasted between the API and the scheduler — the comment even says so. Low-stakes, but it's a literal duplication that the codebase itself flags.

Locations:
- `backend/api/middleware/errors.go:28-39` (`loadLogLocation`, default `"Europe/Rome"`)
- `backend/scheduler/logtime.go:11-20` (same loader, comment: "mirroring api/middleware/errors.go")

Category: duplicated-constant
Fix: Move `loadLogLocation` + the default into a shared `pkg/` (e.g. `pkg/logtime`), import from both.
Risk: LOW. Payoff: LOW.

---

## Navigation assessment (where logic lives)

Overall the layering is **fairly disciplined**: pure business logic is well-factored into leaf packages (`pkg/distribution`, `pkg/leaderboard`, `pkg/badges`, `pkg/referral`, `pkg/notifications`) that import little beyond stdlib + models, HTTP lives in `api/handlers`, storage in `pkg/store/gorm`. A new dev can usually find the rule. Three rough spots:

1. **`scheduler/sync.go` is a 1778-line god-file** (`backend/scheduler/sync.go`) holding the WS subscription, the confirmation/reorg gate, the probe/backfill loop, and **all six** event handlers (`handleLeagueCreated`, `handlePlayerApplied`, `handlePrizeDistributed`, `handleClaimed`, `handleProBought`, plus recovery helpers). This is the single hardest file to navigate and the one where most money-affecting logic concentrates. Split by concern: `gate.go` (confirmation gate), `subscribe.go` (WS loop + probe), one file per event handler. Risk LOW, Payoff MED.

2. **`api/handlers/leagues.go` is 1052 lines** mixing 10+ HTTP handlers with response-builder helpers (`buildLeagueResponse`, `enrichSupportedCoins`) and voucher persistence. Splitting read handlers vs join/create vs helpers would help. Risk LOW, Payoff LOW-MED.

3. **Two parallel `models` packages** (`pkg/models` = DB rows, `api/models` = API DTOs) with similarly-named types (`League`/`LeagueResponse`, `Notification`/`NotificationResponse`) — easy to import the wrong one. The split is justified, but the naming collision is a papercut; consistent `...Row` vs `...Response` suffixing would disambiguate at a glance.

---

## Error-handling assessment

- **pg-unique → 409 is a repeated inline pattern, not a helper.** `errors.As(err, &pgErr) && pgErr.Code == pgerrcode.UniqueViolation` is hand-written at `handlers/leagues.go:748,1020`, `pro.go` (CheckViolation variant), `store/gorm/user.go:68,342`, `store/gorm/referral.go:79,153`. A shared `store.IsUniqueViolation(err)` / `store.IsCheckViolation(err, name)` predicate would remove the repetition and the risk of one site checking the wrong code. Category error-handling, Risk LOW, Payoff MED.
- **Two error-message vocabularies** coexist: machine codes (`"self_referral"`, `"pending_purchase_exists"`, `"invalid_wallet_address"`) vs human sentences (`"League not found"`, `"Invalid wallet address"`, `"You have already joined this league"`). Same concept (invalid wallet) appears in both styles. Pick one convention (machine codes for the client to switch on) and standardize. Category error-handling, Risk LOW, Payoff MED.
- **The middleware safety net is solid** (`api/middleware/errors.go`): genuine 500s are collapsed to a generic message, 499/504 distinguished, body capped. The scheduler's "log via `fmt.Printf` and continue to avoid livelock" vs API's structured `slog` is an intentional, documented divergence — fine, not a finding.

---

## Test safety-net assessment

- **No orphaned/never-run deno tests.** All 164 `Deno.test(...)` names are prefixed `API -` or `Scheduler -`, so `--filter` runs every one. (The earlier-looking "unprefixed" names — `ECDSA`, `wallet`, `deadline`, `Voucher Test` — are `name:` object properties in EIP-712 type defs, not test names.) This historical concern is currently clean; the only residual risk is a *new* test author forgetting the prefix.
- **`ProtocolFeeBps` has no parity test** while its twin `OwnerFeeBps` does (`split_test.go:115`) — see Finding 4. A change to the protocol fee would pass CI.
- **No parity test ties the Go entry-code regex / the two SQL CHECKs / the TS regex together** (Finding 1) — they can drift undetected by any test.
- **No schema-parity test** between `leagues` and `pending_leagues` (Finding 2), nor between Go DTOs and TS Zod (Finding 3) — the three biggest drift surfaces are exactly the ones with no automated guard.
- Strong spots worth preserving: `pkg/distribution`, `pkg/leaderboard`, `pkg/badges`, `pkg/referral` all have focused unit tests; the deno suite has good negative-path coverage on leagues/join/referral/leaderboard.
