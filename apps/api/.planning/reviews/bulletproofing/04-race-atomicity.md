# Race Conditions & Atomicity Audit — backend

Read-only analysis. Date: 2026-06-05. Model: Opus 4.8.

## 1. Tooling results

### Race detector — `go test -race ./...`
**PASS, clean.** No data races reported by any package.

```
ok  github.com/DeDraft/backend/api/handlers      1.017s
ok  github.com/DeDraft/backend/api/middleware    1.022s
ok  github.com/DeDraft/backend/pkg/badges        1.016s
ok  github.com/DeDraft/backend/pkg/config        1.014s
ok  github.com/DeDraft/backend/pkg/distribution  1.081s
ok  github.com/DeDraft/backend/pkg/gateway       1.020s
ok  github.com/DeDraft/backend/pkg/leaderboard   1.018s
ok  github.com/DeDraft/backend/pkg/referral      1.036s
ok  github.com/DeDraft/backend/pkg/treasury      1.015s
ok  github.com/DeDraft/backend/scheduler         1.026s
```
Caveat: race detector only catches in-memory Go races on code paths the tests
exercise. It does **not** see DB-level TOCTOU / cross-process races — those are
covered by inspection below.

### `go vet ./...`
**Clean (exit 0).**

### `staticcheck ./...` (installed successfully, offline build OK)
Only **style** findings, no correctness/concurrency issues:
- `leagues.go`, `snapshots.go`, `sync.go`: ST1005 (capitalized/punctuated error
  strings).
- `sync.go:54,57`: ST1018 Unicode control chars in log string literals (the ⚠️
  emoji bytes).
None concurrency-related.

## 2. Concurrency inventory

### Goroutines
| Site | Spawn | Lifetime / guard |
|---|---|---|
| `scheduler/main.go:147` | `go syncBlockchainEvents(...)` | one long-lived goroutine; owns ALL on-chain event → DB writes. **Single-threaded by design** (the linchpin of most atomicity safety below). |
| `scheduler/main.go:42` | `go func(){ snapshotActiveLeagues }` | guarded by `snapshotBusy chan struct{} ,1` — at most one in flight; extra ticks skipped. Good. |
| `scheduler/main.go:59,70` | `go buildLeaderboards(...)` | **NO busy-guard** (unlike snapshots). Initial run + every 10-min completion tick. Two can overlap. See Finding M-1. |
| `scheduler/main.go:136` | `go runDevApi(...)` | dev-only, gated on `cfg.DevAPI`. |
| API server | Gin — one goroutine per HTTP request | fully concurrent; DB is the only shared state. |

### Sync primitives
- `scheduler/distribution.go:26` `signerMu sync.Mutex` — serializes every
  scheduler tx that uses the shared `*bind.TransactOpts` (nonce safety).
  Held at `distribution.go:134` and `leagues.go:253`. **Correct** — prevents the
  "Nonce too low" double-submit between completion-tick distribute and
  league-tick createLeague.
- `pkg/coingecko/coingecko.go:44,46,48` — `topCoinsMu`, `validCoinsMu`,
  `symbolsMu` (RWMutex) guard the cached coin lists. Standard cache pattern.
- `pkg/pgnotify/listener.go:28,36` — `mu` guards `subs` map, `connMu` guards the
  pg connection. `ready chan` for startup signaling.
- `pkg/treasury/client.go:73` `txMu` — serializes treasury client txs (same
  nonce-safety pattern as signerMu).

### Channels / tickers
- `scheduler/main.go`: `leagueTicker` (1h), `snapshotTicker` (10m),
  `completionTicker` (10m), `snapshotBusy` (semaphore chan).
- `scheduler/sync.go`: event channels (`leagueCh`, `playerCh`, `prizeCh`,
  `claimCh`, `proCh`) + `heartbeat`/`probe` tickers — all consumed by the single
  `runSubscription` select loop.
- `seenViaWS map[eventKey]struct{}` (sync.go:190) — local to one
  `runSubscription` call, touched only by its own select loop. Not shared. Safe.

### Package-level mutable vars
- `signerMu` (mutex, fine).
- `errClaimedAmountMismatch`, `errClaimDomain` — sentinel errors, immutable.
No other package-level mutable shared state found.

## 3. DB atomicity review

### Properly transactional (GOOD patterns — do not regress)
| Op | File:line | Mechanism |
|---|---|---|
| `League.ConfirmFromPending` | league.go:200 | full tx: idempotency pre-check → read pending → `INSERT … ON CONFLICT(id) DO NOTHING` (re-reads winner on RowsAffected==0) → delete pending → consume voucher. Defends concurrent writers under READ COMMITTED. |
| `ProPurchase.ConfirmFromPending` | pro_purchase.go:79 | full tx: `SELECT … FOR UPDATE` pending row → INSERT (UNIQUE(tx_hash) backstop, idempotent on violation) → delete pending. |
| `FinalizeLeague` | leaderboard.go:47 | full tx: bulk-insert leaderboard rows + per-user `global_lp/leagues_won/leagues_lost` increments via SQL `Expr`. Atomic. |
| `RecordCreditAndIncrementPending` | referral.go:134 | full tx: INSERT credit (UNIQUE(league_id,referee) → ErrCreditAlreadyRecorded) + `referral_earnings_pending += amount`. |
| `ClaimBadgeAtomic[WithReferralCode]` | user.go:203 / 284 | full tx: `SELECT … FOR UPDATE` user → decide under lock → write badge (+ referral code gen). |
| `ClaimWithLock` | referral.go:256 | `SELECT … FOR UPDATE` held across broadcast+WaitMined+UPDATE — single-flight claim drain. |
| `UpdateTeamAtomic` | league_participant.go:77 | `SELECT … FOR UPDATE` → mutate → write. |
| `CreditPrizePool` | league.go:328 | single atomic `UPDATE … prize_pool = (prize_pool::numeric + ?)::text` — no read-modify-write in Go; concurrent credits cannot lose updates. |
| `MarkClaimedByWallet` | reward.go:97 | single `UPDATE … WHERE claimed=false` — idempotent sweep. |

### NOT wrapped in a transaction (the suspects)

**`promotePlayerApplied`** (sync.go:934) — the pending→confirmed participant
promotion runs THREE separate ops, NOT in one tx:
1. `LeagueParticipant().Create(...)` (sync.go:956)
2. `League().CreditPrizePool(...)` (sync.go:971)
3. `PendingLeagueParticipant().Delete(...)` (sync.go:975)

This is the classic check-then-act / partial-failure shape. Analysis: see H-1.

## 4. Ranked findings

### H-1 — `promotePlayerApplied` 3-step promotion is non-transactional (HIGH severity surface, but currently SAFE-by-serialization + idempotent)
- **File:** `scheduler/sync.go:956–977`.
- **Racing/failure modes considered:**
  - *Concurrent interleaving:* the only writer of these rows is
    `syncBlockchainEvents`, a **single** goroutine; catch-up (`processNewEvents`,
    sync.go:78) runs at the start of the SAME goroutine before the select-loop
    drain, so live + catch-up never overlap. No scheduler ticker path touches
    participants/prize_pool. → no concurrent interleaving exists today.
  - *Partial failure (the real exposure):* if the process dies AFTER Create but
    BEFORE Delete pending, the event replays on restart. Create then hits
    `UNIQUE(league_id,user_id)` (PK of `league_participants`, schema.sql:126) →
    caught as `pgerrcode.UniqueViolation` → treated as idempotent replay
    (sync.go:958), and the `else` branch (CreditPrizePool + Delete) is **skipped**.
    The leftover pending row is then re-deleted on the *next* replay only if it
    reaches the success branch — but it never will, because Create always
    violates now. **Consequence:** an orphan `pending_league_participants` row
    can persist. It is harmless to money (participant + on-chain pool are
    correct) and the next startup `reconcilePrizePools` re-syncs `prize_pool`
    from chain. So: **no money bug**, but DB cruft.
  - *CreditPrizePool double-count on replay:* gated correctly — credit only runs
    in the fresh-insert `else` branch (sync.go:963-973), never on the
    UNIQUE-violation replay path. Display pool cannot double-count; on-chain pool
    is authoritative regardless.
- **Classification:** **theoretical / safe-by-constraint + single-goroutine.**
  The `UNIQUE(league_id,user_id)` PK is the load-bearing safety net. The
  non-atomicity is real but not currently exploitable for money loss. If a
  future change ever adds a SECOND writer of these rows (e.g. an API-side
  confirm, or parallelizing the event loop), this immediately becomes a genuine
  double-credit / lost-credit bug. **Recommend** wrapping steps 1-3 in one tx
  for defense-in-depth and to drop the orphan-pending cruft.

### M-1 — `buildLeaderboards` has no overlap guard (snapshots do)
- **File:** `scheduler/main.go:59` & `:70` (`go buildLeaderboards`), vs
  `snapshotBusy` semaphore at `:38-49` that protects snapshots.
- **Interleaving:** if one `buildLeaderboards` pass runs longer than the 10-min
  completion tick (many ended leagues, slow `distribute()` WaitMined), the next
  tick spawns a second concurrent goroutine. Both iterate the same ended-league
  list and call `buildLeagueLeaderboard`, whose Stage-1 gate is a check-then-act:
  `ExistsByLeagueID==false` (leaderboard.go:49) → `FinalizeLeague`.
- **Consequence considered (money — `global_lp`/XP double-count):** two
  goroutines could both read Exists==false and both call `FinalizeLeague`. But
  `FinalizeLeague` (leaderboard.go:47) inserts leaderboard rows + bumps
  `global_lp/leagues_won/leagues_lost` **in one tx**, and leaderboard rows carry
  `UNIQUE(league_id,user_id)` (schema.sql:228). The second tx's bulk-insert hits
  the UNIQUE violation → the **entire tx rolls back**, including the global_lp
  increments. → **No double-count of XP/global_lp.** The error surfaces as a log
  line in `buildLeaderboards` (main.go path swallows per-league errors).
- **Stage-2 (distribute):** double on-chain `distribute()` submission is
  prevented by `signerMu` (serializes the txs) + the `Reward().ExistsByLeagueID`
  gate + on-chain idempotency; a duplicate `PrizeDistributed` is absorbed by
  `handlePrizeDistributed`'s ExistsByLeagueID pre-check and
  `UNIQUE(league_id,user_id)` on `league_rewards`.
- **Classification:** **Med — theoretical, safe-by-constraint today.** The
  UNIQUE on leaderboard rows + tx rollback is the safety net. Still worth adding
  a `leaderboardBusy` semaphore mirroring `snapshotBusy` to avoid wasted work,
  redundant `distribute()` attempts, and reliance on rollback for correctness.

### L-1 — API voucher nonce read is live `GetNonce` per request (sequential-replay window, already documented)
- **File:** `pkg/gateway/voucher.go:104` (`resolveNonce` → `GetNonce(nil,caller)`),
  used by `IssueApplyLeagueVoucher` (voucher.go:157) and create-league happy path.
- **Race:** two concurrent join/create requests for the SAME wallet both read the
  same on-chain nonce → two vouchers signed with identical nonce. Only one can
  succeed on-chain (contract enforces monotonic `_nonces[caller]`); the other
  reverts with `InvalidNonce`. The scheduler batch path already avoids this via
  `IssueCreateLeagueVoucherWithNonce` (explicit local nonce tracking). The
  api/handlers/referral.go:142 comment explicitly acknowledges this and calls it
  a known backend-only mitigation gap.
- **Consequence:** no money loss / no double-spend (contract is authoritative) —
  worst case a user's second concurrent action reverts and must retry. The
  voucher `digest` is `UNIQUE` (schema.sql:154) and uses the pending UUID as
  leagueId to avoid digest collisions.
- **Classification:** **Low — theoretical, contract-backstopped.** Same wallet
  rarely issues two in-flight vouchers simultaneously; the contract makes it
  fail-safe, not fail-dangerous.

### L-2 — Join handler check-then-act (Exists → Create pending) — SAFE
- **File:** `api/handlers/leagues.go:624` (Exists) → `:746` (Create) →
  `:748` catches `UNIQUE` violation → 409 "please retry".
- Backstopped by `PRIMARY KEY(league_id,user_id)` on
  `pending_league_participants` (schema.sql:140). Concurrent double-join is
  caught and returned as 409. **Safe-by-constraint, correctly handled.** Same
  pattern at create-league `ExistsByName` → `name UNIQUE` (schema.sql:44/83) and
  pro-purchase `ErrProPurchasePendingExists` (pro.go) +
  `idx_pending_pro_purchases_wallet UNIQUE` (schema.sql:307).

### Claim settlement (`handleClaimed`) — SAFE
- `Sum → verify → MarkClaimedByWallet` (sync.go:1289-1330) is a read-then-write
  but runs on the single sync goroutine (D-09), and the final UPDATE is
  `WHERE claimed=false` so it's idempotent on replay. The block-number filter
  (issue #110) and sum/Exists disambiguation prevent both livelock and
  double-settle. `rowsAffected==0` after a sum>0 is logged as "unreachable".
  Money-correct.

## 5. Good patterns to preserve (regression guards)
- **Single-goroutine event consumer** — all on-chain→DB writes funnel through one
  `syncBlockchainEvents` goroutine; catch-up runs serially before the live drain.
  This is what makes the non-tx `promotePlayerApplied` currently safe. Any move
  to parallelize the event loop MUST first transactionalize H-1.
- **`signerMu` / `txMu`** around shared `TransactOpts` — prevents nonce-collision
  double-submits.
- **Atomic SQL increments** (`CreditPrizePool`, `global_lp += …`,
  `referral_earnings_pending += …`) instead of read-modify-write in Go.
- **`SELECT … FOR UPDATE`** in every ConfirmFromPending / ClaimBadgeAtomic /
  ClaimWithLock / UpdateTeamAtomic.
- **UNIQUE constraints as idempotency backstops** with explicit
  `pgerrcode.UniqueViolation` → treat-as-replay handling everywhere
  (participants, rewards, vouchers, credits, pro_purchases, league name,
  contract_league_id).
- **`snapshotBusy` semaphore** — the model M-1 should copy.
