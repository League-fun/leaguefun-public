# LockedIn Backend — Historical Bug Taxonomy

_Empirical audit of git/issue history across `DeDraft/backend` and `DeDraft/api-lib`._
_Compiled 2026-06-05. Sources: 80 closed backend issues, 84 merged backend PRs, 1 closed api-lib issue, 31 merged api-lib PRs, 400-commit git logs._

This document mines the closed/merged history to build a **taxonomy of bugs that actually shipped and got fixed**, so the recurring failure modes can be designed out. Pure feature work is excluded except where it seeded follow-up bug fixes (those are noted as "feature → bug" lineages).

---

## 1. Per-bug classification

Format: **issue/PR — subsystem — root-cause class — mechanism**. Quotes are from the issue/PR bodies.

### Chain-sync / listener / event handlers (the hottest zone)

- **#23 / PR #30 — chain-sync/listener — drop-on-disconnect race + ordering assumption.** `runSubscription` advanced `last_processed_block` after each event across 4 unbuffered `Watch*` channels; Go `select` picks ready cases at random and abigen drops in-flight events on subscription death, so "events at lower blocks could be silently dropped after the cursor had already advanced past them." Fix: advance cursor only in ordered catch-up (`processNewEvents`).
- **#24 / PR #29 — chain-sync/listener — swallowed error.** `handlePlayerApplied` caught *every* `Create()` error and logged `"Participant might already exist"` then returned `nil`, masking FK/NOT-NULL/undefined-column errors. "This swallowed the missing migration that caused #22 for ~18 hours." Fix: distinguish `pgerrcode.UniqueViolation` from all other errors; surface the rest.
- **#38 / PR #157 — chain-sync/voucher — read-after-write (stale-read) on nonce.** Batched scheduled creation reverted with `InvalidNonce()` on the 3rd tier ($50). "read-after-write lag on the EIP-712 voucher nonce": each iteration re-read `_nonces[signer]` via an `eth_call` against `latest`, which lagged the receipt `WaitMined` already returned. Fix: read nonce once, increment a local authoritative counter after `receipt.Status==1`.
- **#82 / PR #94 — chain-sync — ambiguity / idempotency-replay gap.** `handleLeagueCreated` resolved events via `GetLatestUnconsumedByWallet(creator, selector)`, but the scheduler signer is the *only* createLeague caller → ambiguous. "Vector A — restart-replay: WS catch-up replays old events; the handler picks a different unconsumed voucher and inserts a SECOND `leagues` row pointing at the same `contract_league_id`." Caused distribute to retry forever. Fix: scheduler owns the contract↔pending mapping explicitly.
- **#83 / PR #94 — chain-sync — live race.** "Vector B — live race in `scheduleLeague` batch: the scheduler issues the NEXT createLeague voucher before the WS handler has called `MarkConsumed` on the previous one; two unconsumed vouchers coexist … `GetLatestUnconsumedByWallet` arbitrarily picks one and assignments scramble across the batch's events." Symptom: a user's join "timed out, ever since then he hasn't been able to join." Same root cause as #82.
- **#99 / PR #118, #119 — chain-sync/distribution — schema/data drift (missing uniqueness) downstream of #83.** `handlePrizeDistributed: ambiguous contract id 27 (2 candidates …) — event SKIPPED`. Duplicate `contract_league_id` rows (legacy ids 19,25,26,27,28,29,31,34,38) from the #82/#83 root cause. Fix: partial UNIQUE backstop on `contract_league_id` (migration 013) with operator pre-check guard.
- **#110 / PR #118, #124 — chain-sync/claim — ordering / temporal-comparison gap.** `Claimed amount mismatch … event=36160800, db_sum=23750000 — deferring (cursor not advanced)`, wedging catch-up permanently. The D-06 gate compared on-chain `Claimed` to *current* `SUM(unclaimed)` with no temporal context; live WS wrote post-claim `PrizeDistributed` rows before catch-up replayed the historical `Claimed`. Fix: add `block_number` to `league_rewards`; only count rewards at/before the Claimed event's block.
- **#111 / PR #118 — chain-sync — contract/spec assumption (indirect-call).** `handleLeagueCreated … tx selector 765e827f is not createLeague (ddb92b08) — event SKIPPED`. The "recover pending UUID from tx selector" assumed a direct top-level `createLeague` call; an indirect/wrapped call broke selector matching. Indirect face of the #83 root cause.
- **PR #131 → fixed by #132 — chain-sync — wrong staleness heuristic (regression introduced by a fix).** #131's heartbeat flagged the WS stale when chain head advanced >5 blocks past last WS event. "worked accidentally on Hardhat … but is wrong on a real RPC chain where the chain head advances every ~2s regardless of Gateway activity" → forced reconnect every ~12s on the test server. Fix: HTTP-filter probe that asks "are there Gateway events the WS is NOT delivering?".
- **PR #16 — chain-sync — scheduler soft-lock at scale.** "fixed scheduler soft-locking if it has too many transactions (>50k)." (Body terse; pre-issue-tracker era.)
- **#162 / PR #169 — chain-sync/scoring — "latest vs at-time" drift.** `resolveRound` scored every round against the **latest** snapshot via `GetLatestByCoins` instead of the snapshot at/before the round's `match_time`, "making competitive outcomes — and therefore prize standings — non-deterministic with respect to *when* the scheduler happens to run." Fix: `GetClosestAtOrBefore(ctx, coinIDs, matchTime)`, mirroring the end-of-league path. (Same bug shape as #143; see Repeat Offenders.)

### Voucher / EIP-712 / money-math

- **#164.1 / PR #175 — voucher — integer truncation.** `big.Int.Int64()` on chainId in the EIP-712 domain "wraps for large chainIds, breaking the domain separator (voucher + claim verifier)." `pkg/gateway/voucher.go:195`, `eip712_claim.go:80`.
- **#164.2 / PR #176 — money-math — float/precision in money math + drift between two code paths.** Two divergent entry-fee→atomic conversions: on-chain voucher used a lossy `float64`/`big.Float` path, payout preview used pure `big.Int`; preview "drifted from reality by the EUR/token rate." Fix: source the net on-chain prize pool and split by bps exactly as `Gateway.distribute()`.
- **#164.3 / PR #175 — voucher — swallowed error / nil-value mishandling.** `fmt.Sscanf(voucher.Nonce, "%d", …)` ignored its error; "a non-numeric nonce silently persists as 0 and later replays with the wrong nonce → tx revert." Same ignored-`Sscanf` pattern at `leagues.go:212,238` (#166.6).
- **#164.4 / PR #175 — voucher — swallowed error (idempotency/replay window).** `ConfirmFromPending` swallowed voucher-consume `rowsAffected == 0`, "masking a digest mismatch that promotes a league while leaving the voucher unconsumed (replay window)."
- **#164.7 / PR (distribution) — payouts — float rounding / off-by-one.** "Hamilton residual loop can leave `sum < 10000` → panic" from float rounding in `pkg/distribution/distribution.go`.
- **#41 / PR #51, #95 / PR #114 — distribution — spec/degeneracy + false-positive log.** #41 "Fix distribution function" (power-law α=0.65). #95: `WARN: power-law degenerate for n=1 w=1 (W*floor_bps=10527 > 10000)` flooded logs (4,000+ lines). Not a real degeneracy: "With `W == N`, `N*FloorBps(N) ≈ 10527` is mathematically always > 10000 — not a degenerate input, just an unachievable floor." Output was already correct; fix removed the misleading WARN.
- **#82 / PR #94 — payouts — gas/spec.** "distribute always fails … insufficient gas … wallet has 0.0016 ETH and it asks for 0.0023 ETH." Resolved via the #94 mapping fix + distribute `Active` pre-check (stop retrying against on-chain `Completed`).
- **#152 / PR #153 — payouts/PRO purchase — idempotency / missing cleanup (no expiry).** "A user who … fails or abandons the on-chain `buyPRO` tx is permanently soft-blocked: every subsequent init returns 409." `pending_pro_purchases` rows only deleted on a `ProBought` event; a failed tx "produces no event, so the row sits forever." Fix: make init idempotent for the same user.
- **#164.5 / PR #176 — money-math/audit — stale-value persistence.** `ConfirmFromPending` persisted `pending.Amount` (init-time quote) "not `ev.Amount` (actual on-chain value transferred)" into the ProBought audit row.
- **#164.6 / PR #176 — payments — missing atomicity.** Badge award non-atomic with pro_purchase confirmation: "A failed badge write after the committed purchase is never retried (the `ExistsByTxHash` idempotency pre-check short-circuits). The paying user keeps USDT debited but never gets PRO." Fix: replay-safe badge award.

### LP / XP scoring & leaderboard

- **#35 / PR (LP) — scoring — spec violation.** "Right now only the match points are calculated. The LP earned should instead be match points + team strength rounded to 1bps." Feature-correctness gap; later compounded by #102.
- **#102 / PR #109 — leaderboard — drift between two code paths ("post-league correct, live endpoint wrong").** Live `GET /leagues/:id/leaderboard` returned raw match-points (0/0.5/1.0) under `points` and "never computed `calculateScore` for the crypto portfolio contribution." Post-league path was already correct. "Users end up with 0.5-multiple LPs." Fix: extract `CalculateScore` to `pkg/leaderboard`, compute LP live.
- **#121 / PR #129 — scoring — incorrect clamp (spec violation).** LP was clamped `>=0`; "you CAN have negative LP in a league." Fix: remove clamp from `LPEarnedFromLeague` (XP keeps the clamp).
- **#122/#123 / PR #126 — leaderboard — drift between rank basis and displayed value.** Two users sharing a rank but different LP. "rank was assigned from raw `total_points`, but the user-facing `lp` scalar (introduced in #102) also includes crypto strength. Tied points + different strength = same rank, different displayed LP." Fix: rank by LP at both call sites.
- **#117 / PR #125 — scoring — division-by-zero → NaN / nil-value mishandling.** `GET /leagues/{id}/teams/me` 500 `json: unsupported value: NaN`. When `GetClosestAtOrBefore` finds no snapshot at/before `StartTime`, baseline returns zero-value `CoinSnapshot{CoinValue:0}` and `(cur-0)/0 = NaN`; PG stores it, `encoding/json` rejects it. Fix: `coinGain` short-circuits base==0 → 0; API sanitises NaN/±Inf.
- **#140 / PR #149 — scoring — symptom of #144.** "Seeing negative LP in recent leaderboards." Investigating it uncovered the badge-multiplier root cause (#144/#143/#141).
- **#144 / PR #149 — scoring — contract violation (multiplier on wrong quantity).** "`LPEarnedFromLeague` multiplies *signed* LP by the badge multiplier, amplifying negative LP and polluting stored `lp_earned`/`global_lp`." Fix: LP is pure (`points + strength·100`); multiplier moved to LP→XP conversion `global_lp += max(lp_earned,0)·mult`, applied **after** the zero-clamp.
- **#141 / PR #149 — scoring — double-application.** `xp_earned` "then double-applies" the multiplier already baked into LP by #144. Same fix.
- **#143 / PR #149 — leaderboard — "shown vs actual" drift on finalized data.** "`GET /leagues/:id/leaderboard` has no finalized branch: it recomputes LP, rank and payouts from current prices for ended leagues, so finalized standings drift with the market and contradict the persisted result." Fix: add a finalized branch serving frozen standings.
- **#163.1 / PR #175 — scoring — zero-value mishandling.** `lpGained := max(LpEarned,0)*Multiplier`; a zero-value `Multiplier` "silently zeroes earned global LP" for every user in the league. Contract enforced only by convention. Fix: treat `Multiplier==0` as `1.0` inside `FinalizeLeague`.
- **#163.2 / PR #175 — scoring/snapshot — zero/absent-price mishandling.** Coins CoinGecko omits "get no row and silently score 0; a coin returned at price 0 becomes a 0 baseline / −100% gain." Fix: diff returned IDs vs requested; skip/log/retry `price <= 0`.
- **#34 / PR #59 — scoring — exploit (baseline anchoring).** Pump-then-promote: moving a Reserve coin into Captain/Players mid-league credited "the coin's full league-since-baseline % change — including the pump that happened while the coin was sitting on the bench." Fix: per-slot segment-sum re-anchoring baseline at swap moment (scoring_version 2). _(Note: the V2 swap path later spawned #163.3, see below — feature → bug.)_
- **#145 / PR #150 — matchmaking/scoring — dead-code spec violation + off-balance.** "Bye recipient is the random shuffle-drop, not the lowest cumulative scorer; D-06 selection is dead code (always one unpaired)." A bye is worth a full point, so "a player could top the match-points tally just by sitting out." Fix: `lowestScorerIndex`, random tiebreak among equal-lowest.

### Concurrency / atomicity (cross-cutting)

- **#163.3 / PR #175 — API/scoring — lost-update race (missing atomicity).** Concurrent swaps for the same `(league_id, user_id)`: "both read the same `SwapEvents`, each appends, and the later `Update` overwrites the earlier — losing a swap event, which corrupts that user's V2 score." Self-inflicted (double-click/multi-tab). Fix: tx + `SELECT … FOR UPDATE` / optimistic guard / atomic jsonb append.
- **#166.2 / PR #175 — matchmaking — self-concurrency race.** "`matchmakeAll` can run concurrently with itself — overlapping ticks can produce a partially-formed round with mixed pairings." Fix: serialize + wrap a round's pair creation in one tx.
- **#167.6 / PR #175 — pgnotify — shutdown data race.** "`Close()` reads `l.conn` while `run()`/reconnect mutate it without `l.mu` — a race with a possible nil deref during shutdown." Fix: snapshot `conn` under lock; lock the swap.
- **#142 / PR #147 — referrals — TOCTOU.** Referral-join 500. Among causes: referrer `ForeignKeyViolation` when "referrer row deleted between the `GetUserByCode` pre-check and the INSERT — TOCTOU." Fix: map to 400 `unknown_referrer_code`.

### Robustness / external I/O (scheduler & CoinGecko)

- **#166.1 / PR #175 — scheduler — missing length-check → panic.** `PrizeDistributed` indexes `Amounts[]` by `Players[]` index "without a length check; mismatched slice lengths panic the unrecovered sync goroutine."
- **#166.3 / PR #175 — scheduler — blocking tick (head-of-line).** "Snapshot tick runs synchronously inside the select loop … a slow snapshot blocks the league/completion ticks (dropped, not queued)." Fix: dispatch with `go` + non-blocking overlap guard.
- **#166.4 / PR #175 — scheduler — swallowed DB error in comparator.** Ambiguous-PlayerApplied comparator swallows DB errors; "zero-value `CreatedAt` on error corrupts the earliest-row tie-break."
- **#166.5 / PR #175 — scheduler — zero-time fall-through.** `scheduleEnrollment` "falls through on `ErrRecordNotFound` … relies on zero-time arithmetic coincidence." Fix: explicit cold-start branch.
- **#166.6 / PR #175 — scheduler — orphan-mined-tx on rollback.** "Broadcast-error rollback can orphan a mined tx — deleting pending/voucher on a timeout breaks confirm linkage if the tx later mines." Fix: only roll back on errors proving the tx was never broadcast.
- **#166.7–9 / PR #175 — coingecko — no timeout / no 429 handling / no paging-exhaustion break.** "No HTTP timeout; `fetchCoins` ignores context — a stalled connection wedges the snapshot cron forever." "A single rate-limited page fails the whole snapshot batch." `GetTopCoins` keeps paging after exhaustion. Fixes: `http.Client{Timeout}` + context, 429/`Retry-After` backoff, break on short page.

### API handlers / schema / config

- **#135 / PR #137 — API handlers — nil/not-found mishandling.** `GET /leagues` 500 `record not found` for "a valid Privy JWT but no `users` row." `mw.Optional()` admits such callers; handler then did `GetByPrivyID` → `ErrRecordNotFound` → 500. Fix: `resolveViewer` maps no-row to the anonymous sentinel.
- **#154 / PR #159 — config/API — config drift + error mis-mapping.** Intermittent 500s: `tls error: server refused TLS connection`. (1) No `sslmode` in DSN → pgx defaults to `prefer`, attempts TLS, no-TLS server refuses. (2) "Error middleware mapped every error to 500/ERROR, including client-cancellation `context.Canceled`." Fixes: configurable `POSTGRES_SSLMODE` (default `disable`); map `context.Canceled` off 500.
- **#117/#125, #135/#137, #154/#159 — recurring:** a normal DB/auth edge (no row / NaN / client-cancel) reaches `c.Error(err)` and the errors middleware turns it into a blanket 500. (See Repeat Offenders.)
- **#73 / PR #79 — API/matchmaking — unbounded growth + ineffective UNIQUE backstop.** `/leagues/{id}/teams/me` "returned every match the matchmaker had ever scheduled" ("hundreds"). Root cause: `matchmakeAll` called `newRoundNumber` returning `latest+1` unconditionally, so "the `(league_id, round_number, user_id)` UNIQUE backstop never fired" → ~144 phantom rounds/user/24h. Fix: `nextRoundForLeague` refuses to generate when latest round still pending or past `end_time`; API bounds response to past + single next.
- **#45/#85 / PR #53, #89 — API/leaderboard — guard then re-open (spec churn).** #45 blocked leaderboard before start; #85 reactivated during enrollment for participant listing. (Spec evolution, not a defect per se.)
- **#49/#34/#59 / PR #50 — API — over-broad gate + incomplete validation.** Premium-only swap gate removed (#49); fix also "closes a hole where coins could be moved between `players` and `reserves` without the set-equality check noticing" (hardcoded `len(reserves)!=3` → `len==len`).
- **#9 — API — inconsistent DB access path.** "register still uses pgx to check if the user already exists" (drift from the GORM migration in PR #5).
- **#139 / PR #148 — badges — missing state reset (stale flag with side effects).** Streak demotion emitted `badges_lost` but "never cleared `users.claimed_badge`, so a user could show `badge=pro streak=0`." Not cosmetic: "`claimed_badge` drives the LP/XP badge multiplier, so a stale `pro` badge kept granting a boost." Fix: `ClearClaimedBadge` on demotion.
- **#155 / PR #160 — referrals — stale-state exploit.** Referral code must freeze when pro is lost. "Prod only demoted lapsed pros lazily (on `GET /users/self/streak`), so a user could" keep a working code. Fix: signup blocks a frozen code; eager demotion. Lineage from #139's lazy-demotion model.
- **#54 / PR #55 — scoring — spec scoping.** "XP shouldn't be earned by playing in custom leagues." Skip LP/XP for custom leagues.

### Schema / migration drift (deploy-time)

- **PR #90 (reverts #80) — migration drift "code ahead, DB behind".** Test server 500 on every `GET /leagues`: `column "entry_code" does not exist (SQLSTATE 42703)`. "Migration `009_private_leagues_entry_code.sql` was never applied to the dedraft Postgres … Direction of drift is 'code ahead, DB behind.'" Resolved by reverting the feature.
- **PR #92 — migration — CHECK rejects historical rows.** Migration 008 (name max 25, #64) "failed because existing rows have names longer than 25 chars." Fix: `NOT VALID` grandfathering. Also resolved a **duplicate `009_*` prefix collision** between two independently-merged migrations.
- **PR #93 — migration — same pattern.** Migration 010 entry_code format CHECK "violated by some row" — legacy `referral_code` values. Same `NOT VALID` grandfathering fix.
- **#43 — ops/script — stale db user.** "fix reset-db.sh, it uses old lockedin db user" (drift from the #14 user rename).
- **#133 / PR #158 — ops/timezone — clock display drift.** "compose service time is like 2 hours behind on test server." Fix: render API + scheduler log timestamps in local time.

### api-lib (TS/Deno) schema drift

- **api-lib #31 / PR #32 — api-lib schemas — bidirectional contract drift + throwing parse.** "`MatchEnemy` required a `time` field the backend never sends" (parse threw "for **any user who has played a real (paired) match**", breaking the team view), and "`Match` omitted `time`" the backend does send. Fix: align fields; PR #33 then replaced throwing `schema.parse` with `safeParse` so "a version-skew/unexpected response returns a structured `schema_mismatch` error instead of crashing the caller."
- **api-lib #21, #23, #27 — api-lib schemas — follow-the-backend churn.** #23 rename `points`→`lp` (companion to #102), #21 tighten `global_rank` to `int().positive()` (companion to #97), #27 doc LP-can-be-negative (companion to #121). These are reactive companions; each backend wire change forces a schema edit.

### Reverts / partial-feature contamination (process bugs)

- **PR #74 (reverts #69) — branch-base error.** "`feat/user-total-volume` was branched off `feat/referral-program` instead of `main`, so when #69 merged it dragged the entire referral feature history into main as 28 unintended commits." The partial referral feature (no claim endpoint) "let users earn credits with no way to redeem them." Restored cleanly in PR #75.
- **PR #88/#90, api-lib #15 — spec-direction error then revert.** #84/#80 made private leagues discoverable; #86 clarified the opposite intent. Reverted; re-shipped additively as lookup-by-entry-code (#91).

---

## 2. Aggregate tables

### 2a. Subsystem × bug count (ranked, hottest first)

| Rank | Subsystem | Count | Issues/PRs |
|---|---|---|---|
| 1 | **Chain-sync / listener / event handlers** | **11** | #16, #23, #24, #38, #82, #83, #99, #110, #111, #131→#132, #162 |
| 2 | **LP/XP scoring & leaderboard** | **11** | #35, #102, #117, #121, #122/#123, #140, #143, #144, #141, #163.1, #163.2, #145, #34 |
| 3 | **Voucher / EIP-712 / money-math / distribution** | **9** | #41, #82(gas), #95, #152, #164.1–.7 |
| 4 | **Scheduler robustness / external I/O** | **8** | #166.1, .3–.9 (CoinGecko ×3) |
| 5 | **API handlers (500-mapping, visibility, growth)** | **7** | #9, #45/#85, #49, #73, #135, #154, #117 |
| 6 | **Schema / migrations / ops drift** | **6** | #43, #90, #92, #93, #133, (#9 path drift) |
| 7 | **Concurrency / atomicity (cross-cutting)** | **4** | #163.3, #166.2, #167.6, #142(TOCTOU) |
| 8 | **Referrals** | **3** | #142, #155, #74(partial-feature) |
| 9 | **Badges / streaks** | **2** | #139, #155 |
| 10 | **api-lib schemas** | **2** | #31/#32(+#33), #21/#23/#27 |
| 11 | **pgnotify** | **1** | #167.6 |
| 12 | **GORM repo edge cases** | **5 sub-findings** | #167.1–.5 (latent) |

(Money-math findings #164.x and code-review clusters #163/#166/#167 are counted at sub-finding granularity where they are independent defects.)

### 2b. Root-cause class × count (ranked, most recurrent first)

| Rank | Root-cause class | Count | Examples |
|---|---|---|---|
| 1 | **Drift between two code paths / "shown vs actual"** | **8** | #102, #122, #143, #162, #164.2, #9, #131→#132, api-lib #31 |
| 2 | **Swallowed error / silent absorb** | **7** | #24, #164.3, #164.4, #166.4, #163.1, #163.2, #95(false WARN) |
| 3 | **Race condition (incl. lost-update / read-after-write)** | **7** | #23, #38, #83, #163.3, #166.2, #167.6, #142(TOCTOU) |
| 4 | **Contract/spec violation (behavior ≠ stated requirement)** | **7** | #35, #121, #144, #141, #145, #54, #155 |
| 5 | **nil / zero-value mishandling** | **6** | #117(NaN), #135, #163.1, #163.2, #166.5, #167.2 |
| 6 | **Idempotency / replay gap** | **5** | #24, #82, #152, #164.4, #164.6 |
| 7 | **Schema / migration drift** | **5** | #90, #92, #93, #43, #9 |
| 8 | **Missing atomicity (multi-step not transactional)** | **4** | #163.3, #164.6, #166.2, #142 |
| 9 | **Ordering / temporal-comparison assumption** | **4** | #23, #110, #162, #143 |
| 10 | **Missing validation / length-check / bound** | **4** | #73, #166.1, #49, #64/#92 |
| 11 | **Float/precision in money math + off-by-one rounding** | **3** | #164.2, #164.7, #95 |
| 12 | **Error mis-mapping (normal edge → blanket 500)** | **3** | #117, #135, #154 |
| 13 | **Stale-flag-with-side-effects** | **2** | #139, #155 |
| 14 | **Integer truncation** | **1** | #164.1 (chainId) |
| 15 | **Process: wrong branch base / wrong spec direction** | **2** | #74, #84/#88 |

_Reorg/chain-reorg handling: **no dedicated bug found.** The closest is the catch-up/ordering family (#23, #110); a true block-reorg rollback path is not evidenced in history — flagged as an unaudited gap, not a fixed bug._

### 2c. Top ~10 hotspot files / functions (referenced repeatedly in fixes)

| # | File / function | Issues/PRs touching it | Theme |
|---|---|---|---|
| 1 | **`scheduler/sync.go`** (`handlePlayerApplied`, `handleLeagueCreated`, `handlePrizeDistributed`, `handleClaimed`, `ConfirmFromPending`, `runSubscription`) | #23, #24, #82, #83, #99, #110, #111, #164.4, #164.5, #164.6, #166.1, #166.4 | Event ingestion = the single hottest file |
| 2 | **`scheduler/matchmaker.go`** (`resolveRound`, `matchmakeAll`, `generateRound`, `calculateScore`) | #73, #145, #162, #166.2, #102(extracted from), #34 | Round scoring + pairing |
| 3 | **`pkg/leaderboard` / `score.go` / `LPEarnedFromLeague` / `CalculateScore`** | #102, #117, #121, #122, #144, #141, #149 | LP/XP math |
| 4 | **`scheduler/leaderboard.go`** (`FinalizeLeague`, end-of-league scoring, `rankByLP`) | #143, #144, #126, #163.1, #162(reference pattern) | Finalization |
| 5 | **`api/handlers/leagues.go`** (voucher persist, `GetByPrivyID`, visibility) | #135, #164.2, #164.3, #84/#88, #42 | Visibility + voucher persistence |
| 6 | **`api/handlers/participation.go`** (`HandleLeaderboard`, swap, `derefFloat`) | #102, #117, #122, #126, #163.3 | Live leaderboard + swap |
| 7 | **`pkg/gateway/voucher.go` / `eip712_claim.go`** (nonce, chainId, `resolveNonce`) | #38, #164.1, #164.3, PR #170(dedup) | Voucher signing |
| 8 | **`pkg/distribution/distribution.go`** (`ComputePowerLawBps`, Hamilton residual) | #41, #95, #164.7 | Payout math |
| 9 | **`db/migrations/*`** (008, 009-collision, 010, 013, 014) | #64/#92, #80/#90, #93, #99/#118, #110/#124 | Migration drift + grandfathering |
| 10 | **`pkg/coingecko/coingecko.go`** (`fetchCoins`, `GetTopCoins`) | #166.7, #166.8, #166.9, #163.2 | External I/O hardening |
| 11 (tie) | **`api/middleware` errors-mapping** + `mw.Optional()` | #135, #154, #117 | Normal-edge → 500 |
| 12 (tie) | **`api-lib/src/models.ts`** | api-lib #31/#32, #21, #23, #27, #19, #26 | Schema drift mirror |

---

## 3. Focus: the three suspected hot zones

### (a) Blockchain sync / listener & anything touching chain events

The densest and highest-severity cluster. **11 distinct bugs**, several "critical" by the reporter, several wedging the catch-up cursor in production.

- **#23 (PR #30)** — live cursor advanced across 4 random-select channels + abigen drops in-flight events on disconnect → lower-block events permanently lost. **Ordering + drop-on-disconnect race.**
- **#24 (PR #29)** — `handlePlayerApplied` swallowed all `Create` errors as "might already exist"; **hid a missing migration for ~18h.**
- **#82/#83/#99/#110/#111 — one root cause, five faces.** `GetLatestUnconsumedByWallet(signer, selector)` is ambiguous because the scheduler signer is the only createLeague caller. PR #94 fixed the mapping (scheduler owns contract↔pending); PR #118/#119/#124 cleaned up the duplicate-`contract_league_id` data damage (#99), the claim temporal-comparison wedge (#110), and the indirect-call selector face (#111). This is the **single biggest recurring root cause in the whole history** (5 issues + 4 PRs + 2 migrations).
- **#38 (PR #157)** — batched create reverted `InvalidNonce()` on tier 3: **read-after-write lag** on the EIP-712 nonce read against `latest`. Fixed with an authoritative local counter.
- **#131→#132** — a *fix* (WS staleness heartbeat) was itself a bug: a Hardhat-only heuristic that misfired on real RPC. Replaced with an HTTP-filter probe.
- **#162 (PR #169)** — `resolveRound` scored against latest snapshot, not round `match_time` → outcomes depend on **when** the scheduler runs. (Same shape as #143; see Repeat Offenders.)
- **#16** — scheduler soft-locked above ~50k txs (early scale bug).

Pattern: the listener has **two code paths (live WS + catch-up)** and almost every bug lives in their seam — cursor advance, voucher consumption ordering, event↔pending resolution, temporal comparisons. Bulletproofing priority #1.

### (b) LP / XP scoring

**11 bugs**, mostly correctness, several user-reported ("LP doesn't move", "negative LP", "two users same rank different LP").

- **#35** — LP must be match points + strength (spec).
- **#102 (PR #109)** — live endpoint returned raw match points only; **post-league path was already correct → classic two-path drift.** Symptom: only 0/0.5/1.0 LP values.
- **#121 (PR #129)** — wrong `>=0` clamp on LP (XP keeps it).
- **#122/#123 (PR #126)** — rank computed from match points but display showed LP → tie-with-different-LP.
- **#144 + #141 + #143 (PR #149)** — badge multiplier applied to **signed** LP (amplifying losses), then double-applied to `xp_earned`; finalized boards recomputed live. One coupled fix: LP pure, multiplier only at LP→XP after the zero-clamp, finalized branch frozen. **#140 was the symptom that surfaced this whole cluster.**
- **#117 (PR #125)** — zero baseline → NaN → 500.
- **#163.1** — zero-value `Multiplier` silently zeroes everyone's XP (contract-by-convention).
- **#163.2** — absent/zero CoinGecko price silently scores 0 / −100%.
- **#145 (PR #150)** — bye not given to lowest scorer (worth a full point → standings distortion).
- **#34 (PR #59)** — pump-then-promote swap exploit; fixed with segment-sum baseline re-anchoring (scoring_version 2 — which then seeded the #163.3 swap lost-update).

Pattern: **the "true" LP formula and the badge multiplier each have multiple implementation sites** (live preview, finalization, XP accumulation, api-lib display) that repeatedly drifted. PR #177 (`ParticipantLP` shared wiring) and PR #170 are the consolidation responses. Bulletproofing priority #2.

### (c) Race conditions

**7 races** spanning chain-sync, API, scheduler, pgnotify:

- **#23** — select/channel ordering + drop-on-disconnect (chain-sync).
- **#83** — two unconsumed createLeague vouchers coexisting in a batch (live race).
- **#38** — voucher-nonce read-after-write lag (stale read).
- **#163.3** — concurrent swaps lost-update on `SwapEvents` (non-atomic read-modify-write; corrupts the user's own V2 score).
- **#166.2** — `matchmakeAll` overlapping itself → partially-formed rounds with mixed pairings.
- **#167.6** — pgnotify `Close()` vs `run()`/reconnect unsynchronized `conn` → data race + possible nil deref on shutdown.
- **#142** — TOCTOU between `GetUserByCode` pre-check and referral INSERT.

Pattern: **multi-step DB operations that aren't wrapped in a transaction**, and **read-then-write against shared state without a lock or `FOR UPDATE`**. The fixes that landed (tx + `SELECT … FOR UPDATE`, overlap guards, mutex-protected conn) are the templates to apply everywhere. Bulletproofing priority #3.

---

## 4. Repeat offenders (patterns that recurred 2+ times — prime bulletproofing targets)

1. **Ambiguous event→pending resolution in the scheduler (★ worst).** `GetLatestUnconsumedByWallet(signer, selector)` is ambiguous because the signer is the sole caller. Surfaced as **#82, #83, #99, #110, #111** (+ migrations 013/014). **Target:** make the scheduler the explicit owner of the contract↔pending mapping (done in #94) and add a UNIQUE constraint on `contract_league_id` (done in #118) — verify no remaining lookups rely on "latest unconsumed by wallet".

2. **"Latest snapshot vs at-time snapshot" drift in scoring.** The same mistake (`GetLatestByCoins` where `GetClosestAtOrBefore(t)` is required) hit **#162** (round scoring) and the conceptual twin **#143** (finalized board recomputed live). **Target:** every scoring read must pin to an explicit time; ban `GetLatestByCoins` from any path that can run after the window it scores.

3. **Two-implementation LP/XP formula drift.** Live vs post-league vs XP-accumulation vs api-lib display repeatedly diverged: **#102, #122, #144, #141, #143**. **Target:** single shared `ParticipantLP`/`CalculateScore` (PR #177/#170) is the right move — enforce that no handler re-derives the formula.

4. **Swallowed errors masquerading as benign replay.** `handlePlayerApplied` (#24), `ConfirmFromPending` rowsAffected==0 (#164.4), ambiguous comparator (#166.4), `Sscanf` nonce (#164.3, #166.6), zero-Multiplier (#163.1), absent price (#163.2). **Target:** ban bare `if err != nil { log; return nil }`; require `errors.As` discrimination of `UniqueViolation` from everything else (the #29 pattern) everywhere a Create/Update can fail "idempotently".

5. **Normal edge → blanket HTTP 500.** No-`users`-row viewer (#135), NaN score (#117), client-cancellation (#154). **Target:** an error-classification layer in the errors middleware — not-found → 404, client-cancel → 499/504, sanitize NaN/±Inf — so DB/auth/transport edges never render as a server outage.

6. **Migration CHECK constraints that reject historical rows on deploy.** **#92** (name max 25) and **#93** (entry_code format) both failed on the test server and both fixed with `NOT VALID` grandfathering; **#90** was the "code ahead, DB behind" extreme (revert). **Target:** every new CHECK on an existing column ships `NOT VALID`; CI must diff deployed schema vs migrations before deploy. Also enforce a migration-prefix linter (the duplicate `009_*` collision).

7. **Stale flag with downstream side effects, kept alive by lazy demotion.** `claimed_badge` not cleared on streak loss (#139) and the referral-code freeze (#155) both stem from **lazy, read-triggered pro demotion**. **Target:** make demotion eager (scheduler-driven) and ensure every derived flag (badge multiplier, referral activity) is recomputed from a single source of truth, not a cached column.

8. **Idempotency/replay & "no event ⇒ row never cleaned up".** `pending_pro_purchases` never clears on abandoned tx (#152); pending participant rows not deleted on the swallowed-error path (#24); replay window on unconsumed voucher (#164.4). **Target:** every pending/confirmed pair needs an expiry/cancel path that does not depend on a chain event firing, plus idempotent same-user retry.

9. **Non-atomic read-modify-write / overlapping work.** Swap lost-update (#163.3), `matchmakeAll` self-overlap (#166.2), pgnotify conn race (#167.6). **Target:** standard recipe — tx + `SELECT … FOR UPDATE` or optimistic version column for RMW; `TryLock`/overlap guard for every ticker handler.

10. **api-lib schema drift from backend wire changes + throwing parse.** #31/#32 (bidirectional Match drift, throwing `parse` crashed core read path) plus the steady stream of companion edits (#21/#23/#27/#19/#26). **Target:** `safeParse` everywhere (done in #33) so version skew degrades to `schema_mismatch`; consider generating Zod schemas from the Go structs to kill manual drift.

---

## 5. Caveats / ambiguities

- Several early items (#16, #23, #38, #82) have **empty issue bodies**; their root cause is reconstructed from the fixing PR. #82's gas symptom ("asks for 0.0023 ETH") was never separately root-caused beyond being resolved by the #94 mapping fix + `Active` pre-check; the literal gas-estimation anomaly is not independently explained in the record.
- **#122 and #123 are duplicates** (identical bodies) — counted once.
- The #163/#166/#167 clusters come from a single 2026-06-04 multi-agent code review; many sub-findings are **latent** (current callers happen to be safe) rather than observed-in-prod failures. They are included because they are real fixed defects and they reinforce the recurring classes, but severity ≠ the user-reported chain-sync/scoring bugs.
- **No chain-reorg handling bug** appears in history; this is an *unaudited area*, not a clean bill of health. The listener's safety today rests on ordered catch-up, not on reorg rollback.
- Feature→bug lineages worth noting: #58 private leagues → #80/#84 wrong direction + migration drift (#90,#93); #34 swap exploit fix (V2) → #163.3 swap lost-update; #87 profile stats → #97 leaderboard-filter bug; #102 LP fix → #122 rank-basis bug.
