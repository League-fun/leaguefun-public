# LP/XP Drift-Seam & Contract-Enforcement Audit

Read-only audit. Focus: places where LP, XP, score/strength, rank, payout,
prize pool, entry-fee→token conversion, badge multiplier, and power-law bps are
computed/rendered in more than one path, and contract invariants that nothing
enforces.

Scope walked: `pkg/leaderboard/{score,leaderboard,coins}.go`,
`pkg/distribution/{distribution,winners}.go`, `pkg/badges/badges.go`,
`scheduler/{leaderboard,matchmaker,distribution,prizepool,sync}.go`,
`api/handlers/{participation,leaderboard,users,rewards}.go`,
`pkg/store/gorm/leaderboard.go`, `pkg/notifications/notifications.go`,
`api/models/models.go`, `api-lib/src/models.ts`.

---

## A. Seam table — {value, paths, status, risk, evidence}

| # | Value | Paths | Status | Risk | Evidence |
|---|-------|-------|--------|------|----------|
| 1 | **strength** (portfolio) | matchmaker resolveRound; scheduler buildLeagueLeaderboard; API HandleLeaderboard live | **UNIFIED** — single `CalculateScore` (v1/v2 dispatch) | low | `pkg/leaderboard/score.go:30`; called at `scheduler/matchmaker.go:379-380`, via `ParticipantLP` `pkg/leaderboard/leaderboard.go:85` |
| 2 | **per-league LP** (lp_earned) | scheduler final (end snaps) vs API live (current snaps) | **UNIFIED** — both go through `ParticipantLP`→`LPEarnedFromLeague`; only the `comparison` snapshot source differs | low | `scheduler/leaderboard.go:128`, `api/handlers/participation.go:641`, `pkg/leaderboard/leaderboard.go:47,79` |
| 3 | **power-law bps** | scheduler distribute (pre-tx); sync handlePrizeDistributed (post-event); API live preview; API finalized preview | **UNIFIED** — all four call `distribution.ComputePowerLawBps` | low | `scheduler/distribution.go:80`, `scheduler/sync.go:1160`, `api/handlers/participation.go:672,716` |
| 4 | **winner cutoff W** | ComputePowerLawBps; FinalizeLeague leagues_won/lost | **UNIFIED** — `distribution.WinnerCutoff` (D-15) | low | `pkg/distribution/winners.go:18`, `pkg/store/gorm/leaderboard.go:60,96` |
| 5 | **LP→XP conversion** (clamp + badge mult) | only `FinalizeLeague` writes global_lp | **UNIFIED — single writer**; clamp `max(LP,0)` and `*Multiplier` applied in exactly one place; multiplier computed in scheduler and stashed on transient `row.Multiplier` | **MED** (see contract C-1: multiplier is a *transient* field carried scheduler→repo with no compile-time guarantee it was set; a 0 silently means "no XP" — guarded at runtime by `mult==0→1.0` but that masks a genuine "forgot to set" bug) | write: `pkg/store/gorm/leaderboard.go:76-111`; mult set: `scheduler/leaderboard.go:122-129` |
| 6 | **rank ordering basis** | scheduler `rankByLP` (by LpEarned); API live `assignCompetitionRanks` (by lp); both consume sort-by-LP | **UNIFIED in basis (LP), DUPLICATED in implementation** — two independent competition-rank routines | **MED** — same algorithm coded twice; a future tie-break tweak in one is invisible to the other. They already differ subtly: `rankByLP` re-sorts rows in place; live path sorts then derives ranks via a separate fn. No shared helper, no cross-test pinning equality. | `scheduler/leaderboard.go:231` vs `api/handlers/participation.go:758` |
| 7 | **expected payout (preview)** vs **on-chain actual** | API preview = `payoutPreview` (pool×bps/10000, big.Int); on-chain = `Gateway.distribute` then `ev.Amounts[i]` stored verbatim | **3-WAY, intended to agree by construction** but NOT identical math: preview truncates per-row (`p.Quo(p,10000)`); contract does its own rounding; stored reward = on-chain amount (authoritative). Preview ≈ actual within a few atomic units. | **MED** — divergence is bounded but real and unasserted; the `entry-fee fallback` branch (`payoutPreview` when prize_pool=="0") does NOT apply the EUR→token rate, so a not-yet-backfilled league shows a *different* preview than it will pay. | `api/handlers/participation.go:830-854`, fallback `:838`; on-chain store `scheduler/sync.go:1206` |
| 8 | **prize pool** | leagues.prize_pool (running sum of PlayerApplied contributions) vs on-chain getLeague().prizepool | **RECONCILED at startup only** — `reconcilePrizePools` overwrites DB from chain once per boot + for ongoing leagues; steady-state relies on event-sync increments staying correct | **MED** — between boots, DB pool can drift from chain if a credit is missed/duplicated; only a restart heals it. No periodic re-reconcile, no invariant check that running-sum == chain. | `scheduler/prizepool.go:28-69`; consumed `api/handlers/participation.go:831` |
| 9 | **entry-fee→token conversion** | join-time EUR→token rate baked into PlayerApplied.prizePoolContribution (→prize_pool); preview fallback assumes 1 cent→0.01 token | **SEAM (documented)** — the fallback path ignores the exchange rate | low-MED | `api/handlers/participation.go:782,826-828` (`computePayoutsAtomic` uses raw entryFeeCents) |
| 10 | **badge multiplier** | `badges.MultiplierFor` everywhere (FinalizeLeague via row.Multiplier; global leaderboard badge_bonus; toUserResponse implicitly) | **UNIFIED** — one mapping table | low | `pkg/badges/badges.go:43`; used `scheduler/leaderboard.go:126`, `api/handlers/leaderboard.go:100` |
| 11 | **XP / lifetime accumulator (xp_earned)** | global leaderboard `xp_earned = max(global_lp,0)`; user profile `global_lp` raw | **CONSISTENT but two field names for ~same thing** — `xp_earned` clamps, `global_lp` does not; global_lp is non-negative by construction (only `max(LP,0)*mult` ever added) so they're always equal in practice | low (latent: if a negative ever lands in global_lp via a non-FinalizeLeague writer, the two diverge) | `api/handlers/leaderboard.go:101`, `api/handlers/users.go:41` |
| 12 | **final_rank / lp_earned / payout in notification** | `league_completed` notification payload | **UNIFIED** — reads persisted `lb.Rank`, `lb.LpEarned`, and on-chain `ev.Amounts` — same authoritative sources as the finalized leaderboard | low | `scheduler/sync.go:1249-1252` |
| 13 | **match points→LP entry point** | "only place that converts points into LP" | **UNIFIED** — `LPEarnedFromLeague` is the sole converter | low (prose-only contract, see C-2) | `pkg/leaderboard/leaderboard.go:45-47` |

---

## B. Unenforced-contract table — {contract, where stated, what catches a violation today, suggested guard}

| ID | Contract (invariant asserted in prose) | Where stated | Caught today by | Suggested guard |
|----|----------------------------------------|--------------|-----------------|-----------------|
| C-1 | "callers MUST populate `row.Multiplier`; a zero/unset Multiplier would zero out XP" | `pkg/store/gorm/leaderboard.go:22-23,76-79` | Runtime softening only: `mult==0→1.0`. This *masks* a real "forgot to set multiplier" bug (a genuinely-intended 0 is impossible since min badge mult is 1.0, so any 0 is always a programmer error — yet it's silently coerced, not flagged). | Since multiplier is never legitimately 0, treat 0 as programmer error: either keep the coerce AND log a WARN, or add a scheduler-side unit test asserting every row built in `buildLeagueLeaderboard` has Multiplier≥1.0. Best: make Multiplier a required constructor arg rather than a settable struct field. |
| C-2 | "This function is the only place that converts per-league points into LP. No other code path may bypass it (D-01, GLBR-02)." | `pkg/leaderboard/leaderboard.go:45-46` | Nothing. Pure prose. A future handler could inline `points + strength*100`. | Add a grep/CI lint or an architecture test forbidding `*100` LP math outside `pkg/leaderboard`; or a unit test that any new LP producer routes through `ParticipantLP`. |
| C-3 | "WinnerCutoff … Single source of truth — DO NOT duplicate this cutoff math anywhere else (D-15)." | `pkg/distribution/winners.go:15-17` | Nothing structural; only the comment. | Cheap to keep honest: an arch test asserting `ceil(0.30*N)` / `(3*n+9)/10` literal appears in exactly one file. |
| C-4 | rank basis "must follow LP everywhere it's assigned" (#122) | `scheduler/leaderboard.go:220-230`, `api/handlers/participation.go:645-656` | Two separate unit tests (`TestAssignCompetitionRanks_*`) cover the API fn; `rankByLP` has its own; **no test pins the two implementations equal** on the same input. | Extract one shared `competitionRanks([]float64) []int` (or have `rankByLP` call it) — collapses seam #6 and makes the #122 invariant a single code path. |
| C-5 | preview payout "equals the eventual on-chain allocation" (#164) | `api/handlers/participation.go:816-821` | `TestPayoutsFromPool`, `TestPayoutPreview_UsesPersistedPool` cover preview math in isolation; nothing asserts preview == `ev.Amounts` sum/rows from a real distribute. The fallback branch's rate-drift is explicitly *un*covered. | Integration assertion (deno) that for a finalized league, `expected_payout_usdt` per row == `league_rewards.amount_usdt` (within ≤ N atomic units). |
| C-6 | prize_pool DB "== Gateway.getLeague().prizepool" | `scheduler/prizepool.go:12-13`, `api/handlers/participation.go:817-819` | Startup reconcile only; no steady-state check, no constraint. | Periodic (e.g. completion-tick) re-reconcile for ongoing leagues, or a scheduler log/metric when running-sum credit != chain on a getLeague spot-check. |
| C-7 | global_lp "monotonically non-decreasing / never lose XP" (#121) | `pkg/leaderboard/leaderboard.go:38-43`, `pkg/store/gorm/leaderboard.go:18-21` | Only the `max(LP,0)*mult` clamp in the single writer. **No DB CHECK** (`schema.sql:21` has `NOT NULL DEFAULT 0` but no `>= 0` and no monotonic trigger). Any future writer that decrements global_lp breaks it silently. | Add `CHECK (global_lp >= 0)` on users.global_lp (cheap, catches negative writers); the monotonic property still needs the single-writer discipline but the clamp + CHECK covers the dangerous half. |
| C-8 | bps sum==10000, losers==0, winners≥floor | `pkg/distribution/distribution.go:61-65,252-272` | **ENFORCED** — runtime panics + regression tests. (Good — model for the others.) | none (exemplar) |
| C-9 | "badge_bonus must NOT scale xp_earned (would double-apply)" | `api/handlers/leaderboard.go:88-99`, mirrored in api-lib comment | Nothing; prose in two repos. A refactor could re-multiply. | Unit test: for a user with a non-1.0 badge, `xp_earned == max(global_lp,0)` exactly (not `*badge_bonus`). |

---

## C. api-lib (Zod) ↔ backend (Go JSON) schema mismatches

Compared `api-lib/src/models.ts` against `api/models/models.go` +
`pkg/notifications/notifications.go` field-by-field.

**Concrete mismatches / risks found:**

1. **`League.entry_code` — type over-constraint (LOW, latent).**
   Backend: `EntryCode *string` (`api/models/models.go:23`) — emits `null`
   for scheduled leagues (`scheduler/leagues.go:185`) or an arbitrary string for
   custom leagues; the handler does NOT validate the stored code against the
   `^[A-Z]{4}[0-9]{2}$` shape on the *response* path.
   api-lib: `z.string().regex(/^[A-Z]{4}[0-9]{2}$/).nullable()`
   (`models.ts:25`). `null` parses fine. But if any custom-league `entry_code`
   ever fails to match that regex (e.g. legacy/imported data, or a future
   admin-set code), `League.parse()` THROWS on an otherwise-valid response. The
   regex is an *input* constraint (it is correctly on `CreateLeagueRequest`) being
   reused as an *output* validator. → Recommend `entry_code: z.string().nullable()`
   on the response `League` schema (drop the regex), or guarantee server-side that
   the column always matches.

2. **`User.global_rank` — `z.number().int().positive()` (LOW).**
   Backend always sends ≥1 (`users.go:88-93`, #97 every user ranked), so OK
   today. But `positive()` will THROW if a future zero/`-1` sentinel ever ships
   (e.g. an unranked/anon user). Tighter than the backend's own contract
   (backend type is plain `int`). Acceptable but brittle — note it.

3. **No api-lib type for `UserResponse.total_volume` overflow (LOW).**
   Backend `TotalVolume uint64` (`models.go:48`); api-lib
   `total_volume: z.number().int().nonnegative()`. uint64 > 2^53 loses precision
   as a JS number. In practice entry-fee cents won't approach 2^53, so latent
   only — flag for awareness, same class as the documented atomic-string rule
   (the codebase already stringifies *atomic* amounts for exactly this reason;
   total_volume is the one numeric money-ish field that isn't stringified).

**Verified consistent (no drift):**
- `LeaderboardElem` (`lp`/`rank`/`expected_payout_usdt`/`_decimal`) ↔ Go
  `LeaderboardElem` — field names, types, both strings for payouts. ✔
- `LeaderboardEntry` (`global_lp`,`badge_bonus`,`xp_earned`,`win_rate` nullable,
  no `global_rank`) ↔ Go. ✔
- `LeagueReward` (`claimed_at`/`claimed_tx_hash` nullable) ↔ Go `RewardResponse`. ✔
- `Match`/`MatchEnemy` (no `time` on enemy; `score` float64, `points` float32;
  `enemy` nullable) ↔ Go `ApiMatch`/`ApiMatchEnemy`. ✔
- `NotifLeagueCompletedPayload` (`final_rank`,`payout_usdt` string,`lp_earned`
  number) ↔ Go `LeagueCompletedPayload`. ✔ (note: `lp_earned` is the PURE signed
  per-league value — Zod `z.number()` correctly allows negatives; the
  `final_rank: nonnegative()` is fine since rank≥1.)
- `User.win_rate`, `claimed_at`, `status` nullability ↔ Go pointers. ✔

---

## D. Ranked summary of remaining seams (worst first)

1. **Rank-computation duplication (seam #6 / C-4)** — `rankByLP` vs
   `assignCompetitionRanks` are the same competition-rank algorithm coded twice
   on two sides of the wire, with no test pinning them equal. This is *exactly*
   the #122 failure class. Highest-value fix: one shared helper.
2. **Transient `row.Multiplier` contract (seam #5 / C-1)** — XP correctness
   depends on a struct field being set by a different package; the `0→1.0`
   runtime coercion hides "forgot to set" bugs. No type-level or test guard.
3. **Preview vs on-chain payout (seam #7 / C-5)** + **fallback ignores FX rate
   (seam #9)** — bounded but unasserted divergence; the prize_pool=="0" fallback
   can show a payout the user won't receive.
4. **prize_pool drift (seam #8 / C-6)** — only self-heals on reboot; no
   steady-state reconcile or invariant check.
5. **global_lp has no `>= 0` DB CHECK (C-7)** — the "never lose XP" invariant
   rests entirely on a single Go writer; one stray UPDATE breaks it silently.

The **strength → LP → bps → cutoff → multiplier** core is genuinely unified
(single helpers, cited above) — the prior issues (#102/#122/#144/#164/#168)
collapsed those dual paths successfully. The *remaining* exposure is (a) the one
duplicated rank routine, (b) prose-only "single source"/"only place"/"must
populate" contracts with no test/constraint behind them, and (c) the two latent
api-lib over-constraints (`entry_code` regex, `global_rank` positive) that can
throw on valid backend responses.
