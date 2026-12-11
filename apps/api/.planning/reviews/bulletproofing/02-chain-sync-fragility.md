# Chain-Sync / Event-Listener Fragility Audit

Scope: `scheduler/sync.go`, `scheduler/main.go`, `scheduler/leagues.go`,
`scheduler/distribution.go`, `scheduler/prizepool.go`, `pkg/pgnotify/listener.go`,
`pkg/gateway/`, `pkg/store/gorm/{league,reward,gateway,pro_purchase}.go`, and
`leaguefun-web3/contracts/Gateway.sol` (read-only). All findings cite file:line.

Classification legend:
- **[BUG]** confirmed latent bug (wrong under a realistic scenario)
- **[FRAGILE]** currently safe but rests on an unenforced invariant
- **[STYLE]** cosmetic / non-load-bearing

---

## 1. CONCURRENCY MODEL

### Goroutines / tickers (all spawned from `main` → `routines`, `scheduler/main.go`)

| # | Goroutine / ticker | Source | Shared state touched | Serialization |
|---|---|---|---|---|
| G0 | `main` → `routines` event loop | main.go:149, :61 | tickers | single-threaded select |
| G1 | `syncBlockchainEvents` (WS sync) | main.go:147 | DB (leagues, participants, rewards, vouchers, pro), `chain_sync_state` cursor, `seenViaWS` map | **single goroutine** drains all 5 event channels in one `select` (sync.go:193) → event handlers are serialized w.r.t. each other |
| G2 | league ticker (1h) → `scheduleLeague` | main.go:63 | DB pending/leagues/vouchers, on-chain nonce, `signerMu` | `signerMu` only around `CreateLeague` (leagues.go:253) |
| G3 | snapshot ticker (10m) → `runSnapshot` → `snapshotActiveLeagues` (spawns its own goroutine) | main.go:67,39 | DB snapshots, matchmaking; `snapshotBusy` chan(1) | `snapshotBusy` bounds to 1 concurrent run |
| G4 | completion ticker (10m) → `go buildLeaderboards` | main.go:70 | DB leaderboards; `distributeLeague` → `signerMu` | **NOT** bounded — every tick spawns a fresh goroutine (see F-9) |
| G5 | `reconcilePrizePools` | main.go:145 | `prize_pool` column (SetPrizePool, absolute write) | runs once, **before** G1 starts |
| G6 | pgnotify `run` loop | NewListener (api side) | pgx conn, subs map | `connMu` + `mu` |
| G7 | dev API (optional) | main.go:136 | DB | only if `DEV_API` |

### Shared mutable state & what guards it
- **`chain_sync_state` cursor** (singleton row, `gateway.go:139`, `WHERE id = true`):
  written ONLY by `processNewEvents` (catch-up) at sync.go:502 (reset→0) and
  sync.go:627 (chunk end). **The live WS path NEVER advances it** (see F-1).
- **`seenViaWS` map** (sync.go:190): touched only by G1 — no lock needed, correct.
- **`signerMu`** (distribution.go:26): serializes `auth`/nonce txs across G2/G4.
  Held only around the `.CreateLeague`/`.Distribute` call, NOT around the nonce
  read or `WaitMined` (see F-7, F-9).
- **`prize_pool`**: G5 does absolute `SetPrizePool`; G1 does atomic
  `CreditPrizePool` (`prize_pool::numeric + x`, league.go:328). G5 finishes
  before G1 starts so no overlap at startup — but see F-8.

**Key structural fact:** because G1 drains all five WS channels in a single
`select`, the five event handlers cannot run concurrently *with each other*.
Handlers are NOT serialized against G2/G4/G5 (which also mutate leagues/rewards).
The `handleClaimed` comment "D-09: runSubscription serializes events" (sync.go:1336)
is true only *within* G1.

---

## 2. EVENT-INGESTION LIFECYCLE

Chain → ingestion has two parallel paths that BOTH call the same handlers:

1. **Catch-up / backfill** (`processNewEvents`, sync.go:473): HTTP `Filter*` from
   `cursor+1` → head, in 49k-block chunks (sync.go:511). After each chunk's five
   event types are handled, advances the cursor to `chunkEnd` (sync.go:627). Runs
   at the top of every `runSubscription` (sync.go:78) i.e. on every reconnect, and
   from the dev `POST /sync` endpoint.
2. **Live WS** (`runSubscription`, sync.go:76): five `Watch*` subscriptions, each
   started with `Start: &startBlock` where `startBlock = cursor` (sync.go:89) — an
   intentional **overlap** with the catch-up range to bridge the gap between the
   catch-up head-snapshot and subscription establishment.

**Checkpoint / cursor:** single `last_processed_block` row. Advanced only by path
(1). Path (2) advances *nothing* persistent — it relies on idempotency.

**Delivery guarantee:** **at-least-once** (not exactly-once). The startBlock overlap
plus the reconnect-replays-from-cursor design *guarantees replays*. Every handler is
therefore required to be idempotent. Idempotency layers per event:

- **LeagueCreated**: `GetByContractID` short-circuit (sync.go:663) + `ConfirmFromPending`
  ON CONFLICT(id) DO NOTHING (league.go:243) + name UNIQUE caught as replay (sync.go:722).
- **PlayerApplied**: `LeagueParticipant.Create` UNIQUE(league,user) → replay branch
  (sync.go:958); prize-pool credit gated to the FRESH (non-conflict) branch (sync.go:971).
- **PrizeDistributed**: `ExistsByLeagueID` pre-check (sync.go:1117) + UNIQUE(league,user)
  backstop in CreateBulk.
- **Claimed**: `WHERE claimed=false` natural filter + sum/exists disambiguation (sync.go:1294).
- **ProBought**: `GetByTxHash` pre-check (sync.go:1419) + UNIQUE(tx_hash) in ConfirmFromPending.

---

## 3. CHAIN-REORG HANDLING

**There is no finality / confirmation-depth wait anywhere.** Events are processed at
the block they first appear in. `probeBufferBlocks = 10` (sync.go:179) is explicitly
NOT a finality buffer — its only purpose is to keep the *probe* from false-flagging
in-flight WS deliveries as "missed" (sync.go:179 comment, :349). The cursor and all
handlers act on 0-confirmation events.

Consequences (see F-3): if a block containing a `PlayerApplied`/`PrizeDistributed`/
`Claimed`/`ProBought` is reorged out after processing:
- The DB row (participant / reward / pro purchase / prize-pool credit) is already
  committed and is **never reverted** — no handler ever deletes a confirmed row on
  the basis of a vanished event.
- The cursor (advanced in catch-up) has moved past the reorged height, so catch-up
  won't re-examine it either.
- For money events this means the DB can credit a participation or mark a reward
  claimed that no longer exists on chain. The only partial backstop is
  `reconcilePrizePools` (startup-only, prize_pool column only — NOT participants,
  NOT rewards, NOT claims). On the local Hardhat / fast-finality test chains this is
  invisible; on a real reorg-prone L2 it is a live correctness gap.

---

## 4. FRAGILITY POINTS

### F-1 [BUG/FRAGILE — HIGH]: live WS path never advances the cursor; correctness depends entirely on catch-up re-running
- **Where:** cursor written only at sync.go:502, :627 (both inside `processNewEvents`).
  Live handlers (sync.go:241-307) advance only the in-memory `seenViaWS` map.
- **Invariant relied on:** "every block the live WS processes will later be re-scanned
  by a catch-up pass that advances the cursor, and all handlers are idempotent."
- **Failure scenario:** Suppose the WS subscription stays up for a long time and the
  scheduler is then killed (crash / deploy) WITHOUT a clean reconnect. On restart,
  catch-up runs from `cursor+1`. The cursor only reflects the *last completed catch-up
  chunk*, so the entire live-processed range is re-scanned — fine *because* handlers
  are idempotent. So this is "fragile but currently safe" **only as long as every
  handler is perfectly idempotent**. Several handlers have non-idempotent side effects
  that ride along (F-2, F-4, F-6), turning the replay from a no-op into a double-action.
  Also: because the cursor can lag the live head by up to the probe/reconnect cadence,
  a permanent failure that wedges catch-up (F-5) silently stops cursor progress while
  the WS keeps "working", so monitoring on cursor-lag would not fire.
- **Hardening:** advance the persisted cursor from the live path too (e.g. to
  `ev.Raw.BlockNumber - safetyDepth` after each successfully handled event, monotonic
  max), so the checkpoint reflects real progress and shrinks the replay window. Pair
  with a per-event processed-log table (see F-2) for true exactly-once.

### F-2 [BUG — HIGH]: PlayerApplied side-effects ride on the participant INSERT but several are NOT covered by that idempotency gate
- **Where:** `promotePlayerApplied`, sync.go:934-1075.
- **Contract quoted (sync.go:964):** "FRESH confirmation … credit the league's running
  prize_pool … Gated here so a replayed PlayerApplied … never double-credits." Correct
  for the prize-pool credit (it's inside the `else` / fresh branch).
- **But:** `MaybeEmitBadgeTransitions` (sync.go:990) and the **referral attribution**
  block (sync.go:994-1066) run **unconditionally after the if/else**, i.e. they ALSO run
  on the UNIQUE-violation replay path (sync.go:958). The code claims these are individually
  idempotent (badge via `last_notified_streak` anchor; referral via
  `ErrCreditAlreadyRecorded`, sync.go:1051). So double-execution is *absorbed* — but the
  safety is now spread across THREE independent idempotency mechanisms (participant UNIQUE,
  streak anchor, credit UNIQUE) that must all hold simultaneously. If a future change adds
  a non-idempotent side-effect in this tail (or the credit UNIQUE key ever changes), a
  replay double-credits referral money. **Currently safe, structurally a money-bug waiting
  to happen.** The prize-pool credit being best-effort (logs + continues, sync.go:971-973)
  also means a transient DB failure there silently undercounts the displayed pool until the
  *next process restart* runs `reconcilePrizePools` — there is no per-tick re-sync.

### F-3 [BUG — HIGH on reorg-prone chains]: zero-confirmation processing, no finality wait, no reorg rollback
- **Where:** entire pipeline; `probeBufferBlocks=10` (sync.go:179) is NOT finality.
- **Invariant violated:** handlers assume an emitted event is permanent.
- **Failure:** a reorg that drops a `Claimed` (after `MarkClaimedByWallet`) leaves rewards
  marked claimed with a tx_hash that no longer exists → user can re-claim on chain but DB
  shows claimed (or vice-versa for a dropped PlayerApplied → ghost participant). No code
  path reverses a confirmed write on event disappearance.
- **Hardening:** introduce a confirmation-depth gate (process events only `head - N`
  blocks deep), and/or store `block_hash` alongside events and reconcile against canonical
  chain on reconnect. At minimum, document the chain's finality assumption.

### F-4 [FRAGILE — MED]: catch-up Claimed "permanent mismatch" branch advances cursor past an unsettled money event
- **Where:** sync.go:578-608 (catch-up) and sync.go:275-296 (live).
- **Contract quoted (sync.go:36):** "Callers must treat this as … MUST NOT advance the
  chain sync cursor past the event's block." The *transient* branch honors this
  (`return nil`, cursor not advanced, sync.go:604). The **permanent** branch deliberately
  `continue`s and lets the chunk's cursor advance (sync.go:599), trading a livelock
  (issue #110) for permanent silent under-settlement: that wallet's Claimed is forever
  skipped and `league_rewards` never get marked claimed. Detection rests on a single ERROR
  log line (sync.go:597) requiring manual reconciliation. "Permanent" is decided by
  `HasParticipationInDuplicateContract` (league.go:170) — a heuristic that returns true for
  ANY wallet participating in *any* duplicate-contract league, not necessarily the league
  this Claimed pertains to. A wallet that legitimately participated in one duplicate league
  AND has a genuine transient mismatch elsewhere would be mis-classified as permanent and
  have its real claim silently dropped. **Soundness depends on the 9 legacy duplicate ids
  being the only duplicates ever** — not enforced.

### F-5 [FRAGILE — MED]: a single permanently-failing handler in catch-up wedges the cursor for ALL events
- **Where:** chunk loop sync.go:513; cursor advance is the LAST step (sync.go:627) and only
  reached if every handler in the chunk returns nil. `handlePrizeDistributed` empty-leaderboard
  returns a hard error (sync.go:1157) by design to surface drift, and PrizeDistributed
  "no participant row" returns error (sync.go:1194), and `handleLeagueCreated`'s
  `GetByContractID` non-NotFound error propagates (sync.go:678).
- **Failure:** any one such error aborts `processNewEvents`, so the cursor never advances
  past that chunk, AND on the next reconnect catch-up re-runs from the same `cursor+1` and
  re-hits the same failing event → the *whole* 5s reconnect loop livelocks, blocking
  ingestion of every later event behind it (head-of-line blocking on a single bad event).
  The empty-leaderboard case (sync.go:1146) is explicitly chosen to livelock ("livelock is
  acceptable here", sync.go:1154) — but it blocks unrelated downstream events too, not just
  the offending league.
- **Hardening:** per-event dead-letter / skip-after-N with the cursor still advancing for
  unaffected events; decouple per-event-type cursors or a processed-events table so one bad
  event can't stall the stream.

### F-6 [FRAGILE — MED]: handleLeagueCreated "both recovery paths exhausted" silently drops a LeagueCreated and returns nil
- **Where:** sync.go:704-712. Comment: "Better to lose this one event and let an operator
  notice the ERROR log line." A dropped LeagueCreated means the pending league is never
  promoted → users can never join it, and because the cursor advances in catch-up (no error
  returned), it is never retried. The recovery depends on calldata-parse (sync.go:766
  selector check) OR creator-topic voucher lookup (sync.go:698). For scheduler-batch leagues
  the scheduler-side ConfirmFromPending (leagues.go:322) normally wins first, so the handler
  no-ops — but if that scheduler write failed (leagues.go:328 logs + continue) AND both
  fallbacks fail (e.g. voucher row missing), the league is orphaned with no automatic retry.

### F-7 [BUG — MED]: scheduleLeague reads nonce outside signerMu and holds the lock only around CreateLeague, not WaitMined
- **Where:** nonce read at leagues.go:151 (no lock); `signerMu` held only sync.go-style
  around `.CreateLeague` (leagues.go:253-255); `WaitMined` at leagues.go:273 runs UNLOCKED.
  Inside the fee-tier loop the local `nonce` is incremented only after WaitMined (leagues.go:290).
- **Failure:** `signerMu` serializes the *broadcast call* but releases before WaitMined.
  If G4's `distributeLeague` acquires `signerMu` between this tier's broadcast and the next
  tier (while this goroutine is in WaitMined), it reads the chain nonce via its own path —
  distribute uses `auth` with go-ethereum's internal pending-nonce management, not the local
  counter — so the two nonce-management schemes (leagues.go's local counter vs distribute's
  implicit `auth` nonce) can collide. The `signerMu` comment (distribution.go:19) claims it
  prevents exactly this, but because leagues.go drives nonce from a *local* counter seeded
  once (leagues.go:151) while distribute relies on the bind layer, a distribute interleaved
  mid-batch can desync the local counter from chain reality → later tier reverts InvalidNonce.
  Mitigated in practice because both run on 10m/1h ticks that rarely align, but it is a real
  race, not prevented by the mutex as documented.

### F-8 [FRAGILE — LOW]: reconcilePrizePools (absolute SetPrizePool) vs live CreditPrizePool (relative)
- **Where:** prizepool.go:62 absolute overwrite; league.go:328 atomic relative add.
  G5 runs once before G1 (main.go:145 before :147) so no concurrent overlap at startup.
  But `reconcilePrizePools` reads on-chain pool while in-flight PlayerApplied events may not
  yet be in DB — comment acknowledges (prizepool.go:18). Since it runs before the WS resumes,
  any event mined during the reconcile window is later re-credited by catch-up's CreditPrizePool
  on TOP of the already-correct on-chain absolute value → potential double-count of the display
  pool until the *next* restart reconcile. On-chain remains authoritative (sync.go:970), display
  drifts. Low severity (display-only), but the absolute-then-relative ordering is unsound by
  construction.

### F-9 [FRAGILE — MED]: completion ticker spawns unbounded goroutines
- **Where:** main.go:59, :70 `go buildLeaderboards(...)`. Unlike snapshot (bounded by
  `snapshotBusy` chan(1), main.go:38), the completion tick has NO concurrency guard. If
  `buildLeaderboards` (which calls `distributeLeague` → `WaitMined`, synchronous on-chain)
  takes >10m, a second goroutine stacks. Both contend on `signerMu` and may both pass the
  rewardsExist gate before either inserts, then both call distribute → second reverts
  LeagueNotActive (caught by the CODE-04 pre-check at distribution.go:127, so currently
  absorbed) — but the unbounded spawn is the same anti-pattern #166 fixed for snapshots and
  is one slow-RPC incident away from goroutine pile-up.

### F-10 [FRAGILE — MED]: ambiguous contract_league_id self-heal (handlePlayerApplied) soundness
- **Where:** sync.go:845-916. The branch picks the candidate league where the wallet has a
  matching `pending_league_participants` row. **Sound** when each duplicate league row has
  distinct pending rows. The multi-match tiebreak (sync.go:887-914) picks earliest `CreatedAt`
  — arbitrary but logged. The **zero-match** branch returns nil (sync.go:884) and SKIPS — if
  the pending row was legitimately already promoted+deleted this is correct; but if the
  PlayerApplied arrives for a duplicate league via a path that never wrote a pending row
  (external join), the participation is silently dropped with no retry (cursor advances).
  `handlePrizeDistributed` has NO equivalent heal (sync.go:1095-1111): it refuses outright and
  loud-skips, so any duplicate-affected league can never have rewards written — a permanent
  manual-reconciliation hole, consistent with the documented "9 legacy ids / Phase 2 cleanup"
  but unbounded if new duplicates ever form (nothing prevents a future duplicate: GetByContractID
  only *detects* ≥2, it does not prevent the 2nd insert — ConfirmFromPending keys on pendingID/id
  UNIQUE, not on contract_league_id UNIQUE).

### F-11 [STYLE/FRAGILE — LOW]: heartbeat 2s timeout < 3s interval; probe 10s timeout < 60s — fine. But probe RPC error only logs+continues (sync.go:212), so a probe that ALWAYS errors gives zero missed-event protection while looking healthy via heartbeat.

### F-12 [FRAGILE — LOW]: chain-went-backwards reset to 0 (sync.go:499-505) re-scans from genesis and re-runs every handler. Safe only because handlers are idempotent; on a real chain a transient stale `eth_blockNumber` (RPC behind a load balancer returning an older node) would trigger a full genesis re-scan storm. No hysteresis / multi-sample confirmation before resetting.

---

## 5. PRIORITIZED TOP FINDINGS

### HIGH
1. **F-3 — no finality/reorg handling, zero-conf money writes.** Participant/reward/claim/
   pro rows are committed at 0 confirmations and never reverted on reorg. On any reorg-prone
   chain this silently corrupts settlement. *Harden:* confirmation-depth gate + block_hash
   reconciliation. (file: sync.go:179, whole handler set.)
2. **F-1 — live WS path never persists the cursor.** Correctness rests entirely on
   catch-up re-running + universal handler idempotency; the checkpoint can lag the real head
   indefinitely, defeating cursor-lag monitoring and widening replay windows. *Harden:*
   advance a monotonic persisted cursor from the live path + processed-events table for true
   exactly-once. (sync.go:502/627 only.)
3. **F-2 — PlayerApplied tail side-effects (badge, referral money) execute on the replay
   path** and are only saved by 3 independent idempotency keys all holding at once; prize-pool
   credit failure silently undercounts until next process restart. Real money, fragile guard.
   (sync.go:964-1066.)

### MED
4. **F-5 — head-of-line blocking:** one permanently-failing event in a catch-up chunk wedges
   the cursor and livelocks the 5s reconnect loop for ALL later events. (sync.go:513/627, :1157.)
5. **F-4 — "permanent claim mismatch" advances cursor past an unsettled Claimed**, dropping a
   money event on a heuristic (`HasParticipationInDuplicateContract`) that can mis-classify.
   (sync.go:578-608, league.go:170.)
6. **F-7 — signerMu does not actually prevent the nonce race it documents:** lock released
   before WaitMined; leagues.go's local nonce counter vs distribute's bind-managed nonce can
   desync on interleave. (leagues.go:151/253/273, distribution.go:19.)
7. **F-10 — duplicate contract_league_id is detected but never prevented;** PrizeDistributed
   on any duplicate league is permanently unsettleable. Nothing stops new duplicates forming.
   (sync.go:1095, league.go:127/197.)
8. **F-9 — unbounded `go buildLeaderboards` per completion tick.** (main.go:59/70.)
9. **F-6 — handleLeagueCreated drops a LeagueCreated permanently when both recoveries fail;**
   no retry, league un-joinable. (sync.go:704-712.)

### LOW
10. **F-8 — absolute-then-relative prize_pool reconcile** can double-count display pool. (prizepool.go:62 vs league.go:328.)
11. **F-12 — chain-backwards → reset-to-0** has no anti-flap; one stale RPC reading triggers genesis re-scan. (sync.go:499.)
12. **F-11 — probe RPC errors only log+continue;** a persistently-failing probe yields zero missed-event coverage while heartbeat reports healthy. (sync.go:212.)

---

## NOTES / CURRENTLY-SAFE OBSERVATIONS
- Single-goroutine drain (sync.go:193) genuinely serializes the 5 handlers — the
  "concurrent writer" defensive branches (sync.go:1337) are unreachable *within* G1, correct.
- The Players[]/Amounts[] length guard (sync.go:1174) and partial-reward refusal
  (sync.go:1194) are good defensive code.
- `seenViaWS` pruning (sync.go:450) is best-effort and memory-bounded — fine.
- pgnotify reconnect loop (listener.go:142-180) correctly re-issues LISTEN; NOTIFY is
  fire-and-forget and advisory (long-poll confirm), so a missed NOTIFY only causes a 408,
  not data loss — acceptable.
- Idempotency on ProBought is the strongest of the five (tx_hash pre-check + UNIQUE +
  re-affirm-on-replay, sync.go:1419-1468).
