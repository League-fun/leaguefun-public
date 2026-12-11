---
slug: confirmation-timeout-408
status: resolved
trigger: 408 confirmation-timeout flakiness in the deno API integration suite
created: 2026-06-06
updated: 2026-06-06
---

# Debug Session: confirmation-timeout-408

## Symptoms

- **Expected:** `deno task api` (run from `backend/tests`) passes 159/0 reliably, regardless of how long the Docker stack has been up or how many prior runs have accumulated state.
- **Actual:** Intermittently returns `408` with body `"timed out waiting for participation confirmation"` or `"timed out waiting for league confirmation"`. Failures land on league-CREATION and participation-CONFIRMATION tests. The failing SET MOVES between runs (non-deterministic). These are timeouts, not wrong-value assertions.
- **Error messages:** `408` / `timed out waiting for participation confirmation`; `timed out waiting for league confirmation`. Concrete example failer: `API - Phase 1 contract_id disambiguation: /teams/me/confirm self-heals on legacy duplicate` (`tests/src/contract_id_disambiguation_test.ts:74`) → `Expected /teams/me/confirm to return 200; got status=408`.
- **Timeline:** Not a regression. Identical merged code (PRs #191–#194, main HEAD ~583c017) passes 159/0 on a fresh stack. Pre-existing flakiness, never traced to a specific change.
- **Reproduction:** Triggered by BOTH (a) high parallel load (deno runs test files concurrently) AND (b) a long-lived / dirty stack (up ~25 min, after several back-to-back runs) — the same test even failed in isolation on a dirty stack. A fresh `./restart-everything.sh` then `deno task api` → clean 159/0 in ~48s; scheduler suite 6/0 in ~15s. So the bug scales with accumulated DB/chain state and load, not with code.

## Confirmation pipeline (the path under suspicion)

Client submits tx → contract emits event → scheduler ingests on-chain event → writes DB row + `pg_notify` → API await endpoint (blocking on Postgres LISTEN/NOTIFY) returns 200, or 408 on timeout.

- API await endpoints: `api/handlers/leagues.go` — `HandleAwaitLeagueConfirm` (~:347), `HandleAwaitParticipationConfirm` (~:506). FIND the timeout value + HOW they wait (pure NOTIFY vs NOTIFY + DB-poll fallback).
- pg LISTEN/NOTIFY bridge: `pkg/pgnotify/`.
- Scheduler ingestion: `scheduler/sync.go` — WS subscription + catch-up polling; `handlePlayerApplied` (~:1145, marker-LAST), `handleLeagueCreated`; `processOnce` exactly-once envelope over the `contract_events` inbox. `createOneTier` (scheduler/leagues.go) owns the pending→leagues write + fires `Notify(ctx, "league_confirmed", ...)`.
- `scheduler/main.go`: tick cadence + `guardedRunner`. `signerMu` (scheduler/distribution.go:26) serializes every signed tx.
- Gate: `GATEWAY_CONFIRMATION_BLOCKS` (prod 5, dev 0 in gitignored `backend/config/config.env`). Reorg gate + reconciliation from bulletproofing #178–#183.

## Prime suspects (initial, unranked)

1. **notify-before-listen race** — NOTIFY fired before the await endpoint establishes LISTEN → lost → falls to timeout. THE likely bug if there's no DB-poll fallback.
2. **Widening catch-up block-scan** — as hardhat chain height grows, sync re-scans a growing block range per tick / cursor not advancing → slower ingestion on a dirty stack (explains state sensitivity).
3. **signerMu serialization backlog** — under parallel league/join load, Nth confirmation latency > the await window.
4. **Hardhat mining cadence** — automine vs interval mining; confirmation can't happen until a block mines.
5. **Reorg / confirmation-blocks gate** — ingestion waiting on block height that only advances on new txs.

Goal: ROOT-CAUSE fix that holds under load + dirty state. Raising a timeout is a last resort and must be justified.

## Environment / guardrails

- Run `./restart-everything.sh` from `backend/`; deno tasks from `backend/tests`. New integration tests must be named `API - …` or `Scheduler - …`.
- One Docker stack at a time (compose project `backend`, fixed container names) — check `docker compose ls`. Local overlay `compose.local.yaml` adds hardhat + deploy.
- DB: `docker compose exec -T db psql -U root -d root` (POSTGRES_USER=root).
- Don't trust a RED `deno task api` without a fresh restart first — a dirty stack produces false reds.
- Do NOT regress: exactly-once `contract_events` inbox, #38 voucher-nonce sequencing, reorg gate, handlePlayerApplied marker-LAST.
- `leaguefun-web3/` READ-ONLY. Test server `ssh dedraft` read-only without explicit go-ahead.

## Evidence

- timestamp: 2026-06-06T00:00:00Z
  file: pkg/pgnotify/listener.go
  finding: >
    The pgnotify Listener uses a single dedicated pgx.Conn. Under Docker load,
    this connection can drop. The reconnect() function waited a fixed 2s BEFORE
    its first reconnect attempt (time.After(retryInterval) in the first loop
    iteration). Any pg_notify fired during that 2s+ reconnect window is
    permanently lost — there is no DB-poll fallback in the await endpoints to
    recover from a missed notification.

- timestamp: 2026-06-06T00:00:00Z
  file: api/handlers/leagues.go
  finding: >
    HandleAwaitLeagueConfirm and HandleAwaitParticipationConfirm used a pure
    sub.Wait(ctx) with no DB-poll fallback. A missed notification (e.g. fired
    during pgnotify reconnect) left the await window running for the full 30s
    before returning 408, even though the data was already committed in the DB.
    No polling mechanism existed to detect the confirmed state independently of
    the notification.

## Eliminated

- notify-before-listen race (suspect 1): ELIMINATED. The code calls Subscribe()
  BEFORE the DB read in both await handlers. If notify fires after Subscribe but
  before GetByID, the sub.ready channel is already closed and the early-return
  DB check catches it. If notify fires before Subscribe, GetByID would return
  the confirmed row directly. This race is correctly handled.

- signerMu serialization backlog (suspect 3): ELIMINATED for the root cause.
  signerMu serializes tx broadcasts but ConfirmFromPending + Notify run after
  WaitMined returns — they are fast DB operations. Under dirty state a single
  isolated test also failed, ruling out pure serialization backlog.

- Widening catch-up block-scan (suspect 2): CONTRIBUTING FACTOR but not the
  root cause. Longer catch-up means longer startup lag, but once the WS
  subscription is active, events are processed promptly. The dirty-stack
  isolation failure points to the pgnotify connection drop as the direct cause.

- Hardhat mining cadence (suspect 4): ELIMINATED. Hardhat automines; every tx
  mines in the same block it is submitted. No mining delay.

- Reorg gate (suspect 5): ELIMINATED. GATEWAY_CONFIRMATION_BLOCKS=0 in dev;
  the gate is disabled. No block-depth waiting occurs.

## Current Focus

- hypothesis: CONFIRMED + FIXED + STRESS-VALIDATED (incl. parallel burst). The
  decisive fix is the PERIODIC CATCH-UP SWEEP (see Cause 1 / change E): it decouples
  confirmation correctness from WS delivery entirely. Sequential AND single-suite
  parallel (`deno task api-parallel`) are now fully green; 34 single-parallel runs
  with ZERO real-pipeline confirmation timeouts.
- test: see Resolution; full Go suite passes with -race; under parallel burst the
  sweep advances the cursor 15→435 (a ~100-block/~80-event burst) in ~19ms per
  heartbeat, so any WS-dropped event is confirmed within ~3s regardless.
- next_action: (none — ship as PR)

## UPDATE: parallel-burst investigation (user asked to try harder to break it)

The user ran the suite under `--parallel` (`deno task api-parallel`), which is a far
harder burst than sequential and DID still reproduce confirmation timeouts after the
first scheduler fix (cursor-bound + probe + buffers). Root cause of the parallel
residual: even with bounded/cheap reconnects, confirmation still DEPENDED on the WS
subscription delivering the event (or the 10s probe noticing a miss + reconnecting).
Under heavy parallel burst the WS drops bursts of events and the 10s probe + reconnect
recovery occasionally exceeded the 30s await.

The fix that closed it: a PERIODIC INCREMENTAL CATCH-UP SWEEP (change E below) that
runs `processNewEvents` every heartbeat (~3s), making confirmation independent of WS
reliability. After it: 34 single-`api-parallel` runs, 0 real-pipeline timeouts.

Two confounders discovered while stress-testing (NOT product bugs):
- VoucherExpired storms: hammering the stack mines thousands of blocks fast, drifting
  Hardhat's block.timestamp ~1h ahead of wall clock → EIP-712 vouchers expire on
  arrival. Artifact of test pollution; restart clears it.
- 2-concurrent-suite collisions: running TWO `deno task api-parallel` processes at
  once makes two instances of `contract_id_disambiguation_test.ts` collide on its
  FIXED UUIDs/CID and its global DROP/CREATE of `leagues_contract_league_id_key`.
  Every confirmation-timeout under 2-concurrent was that one test (5/5). It passes
  under one suite process (sequential or single-parallel). Test-harness artifact, not
  a product bug — running two full suite processes against one stack is not a real
  scenario.

## Validation of the first fix (pgnotify + await poll) — INSUFFICIENT

The agent's fix (pgnotify immediate-reconnect + hybrid NOTIFY/DB-poll in the await
handlers) was applied, built, and validated on the live stack:

- Baseline repro on the DIRTY old-code stack (34 min up): 12 failed, all "timed
  out waiting for {league,participation} confirmation" (6m36s). Solid repro.
- Rebuilt with the fix; run 1 on fresh stack: 159/0 (31s). Runs 2-4 (re-dirtying):
  FAILED again, still 408 "timed out waiting for participation confirmation"
  (e.g. contract_id_disambiguation self-heal test).

WHY it was insufficient: the await DB-poll only helps if the row is COMMITTED but
the notification was lost. The poll re-queries league_participants every 2s for
30s and STILL 408s → the row genuinely is not written for the full 30s. So the
confirmation is not happening at the scheduler at all during the stall. This
RULES OUT "missed pg_notify" as the dominant cause and points at scheduler
ingestion. (The pgnotify/await changes are still kept as harmless defense-in-depth.)

## Root Cause v2 (CONFIRMED by logs + DB state)

Two compounding defects in the scheduler's WS event pipeline (scheduler/sync.go):

1. WS SUBSCRIPTION SILENTLY MISSES EVENTS UNDER BURST LOAD. Event channels are
   UNBUFFERED (sync.go:97 `make(chan ...)`) and handlers run synchronously in the
   select loop; handleLeagueCreated takes a slow RPC "fallback recovered pending"
   path for every test league (mapping not pre-committed in the dev-API test
   path). Slow synchronous handling backpressures the go-ethereum subscription and
   events get dropped. Evidence: `probe: WS missed LeagueCreated at block 563 ...
   — forcing reconnect`.

2. RECONNECT CATCH-UP RE-SCANS THE ENTIRE CHAIN AND STALLS LIVE CONFIRMATIONS.
   The catch-up cursor `chain_sync_state.last_processed_block` is only advanced by
   processNewEvents, which runs at startup + on every reconnect. On a healthy
   session with no reconnect it stays FROZEN at its startup value (observed: stuck
   at block 14 while the chain was at block 1070). When the 60s probe finally
   detects a miss and forces a reconnect, processNewEvents re-scans `[15, head]`
   and reprocesses ALL history (observed: 721 catch-up events) BEFORE the live
   select loop resumes draining new events. During that window (plus the probe's
   up-to-60s detection latency) in-flight test confirmations exceed the 30s await
   → 408. The bigger the chain grows (dirtier/longer-lived stack), the longer the
   re-scan — exactly the observed dirty-stack degradation curve.

The await DB-poll can't save these because the row isn't written until catch-up
recovers the missed event — which can be >30s after the join.

## Resolution (APPLIED + VALIDATED)

There were TWO independent root causes producing the same 408 symptom:

### Cause 1 — scheduler WS ingestion (the league-creation 408 STORM)
Under burst load the go-ethereum WS subscription silently drops events; the probe
detected the drop only every 60s and the forced reconnect re-scanned the ENTIRE
chain from a frozen cursor (721 events) before resuming live processing, stalling
every in-flight confirmation. Fix in `scheduler/sync.go`:

- **A. Bound reconnect catch-up.** A probe now advances the catch-up cursor
  (`chain_sync_state.last_processed_block`) to its verified ceiling. Crucially this
  runs on BOTH a clean probe (ceiling = scanned head) AND a missed-event probe
  (ceiling = lowest-missed-block − 1), so the cursor makes forward progress even
  under a sustained burst that never yields a clean pass — closing the feedback
  loop where continuous misses starved the advance and let catch-up regrow. The
  ceiling is capped below the reorg gate's low-water mark (`confirmationGate.
  lowWaterBlock()`) so it never advances past a money event still buffered/
  un-committed — preserving the exactly-once + reorg invariants. `probeForMissed
  Events` was reworked to scan all event types and report the LOWEST missed block.
  Result: cursor now tracks head (was frozen at 14); per-reconnect catch-up fell
  from 721 events to ~14.
- **B. Probe interval 60s → 10s.** A missed PlayerApplied is now detected and
  recovered well within the 30s confirm-await window (affordable because A makes
  the triggered reconnect cheap).
- **C. Buffered WS event channels (unbuffered → 1024).** Gives the select loop
  slack so a slow handler doesn't backpressure the subscription into dropping logs.
- **E. Periodic incremental catch-up sweep (THE decisive fix for parallel burst).**
  The heartbeat (~3s) now also runs `processNewEvents`, an idempotent incremental
  catch-up over `[cursor+1, safeHead]`. This makes confirmation correctness
  INDEPENDENT of WS delivery: even if the live subscription drops a whole burst of
  events, the next sweep confirms them within ~3s (no probe, no reconnect needed).
  The test flow submits its own createLeague/joinLeague txs directly (the scheduler
  never runs scheduleLeague for them), so BOTH league and participation confirmation
  hinge on the WS event reaching the scheduler — which is exactly what the sweep now
  guarantees. Measured: one sweep advanced the cursor 15→435 (~80 events) in ~19ms.
  A-D alone fixed sequential load but parallel burst still timed out occasionally
  until E; with E, 34 single-`api-parallel` runs show 0 real-pipeline timeouts. The
  live WS path remains the sub-second fast path; probe/reconnect remains to refresh a
  degraded connection (now cheap). Sweep errors log + retry next tick (no reconnect).

### Cause 2 — test-data collision with the exactly-once inbox (the lone remaining test)
`contract_id_disambiguation_test.ts` injected its synthetic PlayerApplied with a
CONSTANT `tx_hash` (`"0xphase1testtxhash…"`, which isn't valid hex → `common.
HexToHash` collapses it to the zero hash). The `contract_events` exactly-once inbox
(marker-LAST) deduped it after the first run, so handlePlayerApplied skipped the
promotion on every later run → confirm long-poll 408/504. The inbox behaviour is
CORRECT for production (real tx hashes are unique); the test was at fault. Fix in
the test: unique valid `tx_hash` per run + `cleanup()` deletes the dev-injected
markers (`event_name='PlayerApplied' AND block_number=0`, a value no real Gateway
event has — also repairs already-poisoned stacks).

### D. Kept as defense-in-depth (from the first pass)
`pkg/pgnotify/listener.go` immediate-first-reconnect + `api/handlers/leagues.go`
hybrid NOTIFY+DB-poll await. Harmless and robust; not the dominant cause.

### Validation
- Baseline (old code, dirty stack): 12 failed / 6m36s.
- Sequential `deno task api` after A–D: 25 consecutive green (159/0, ~30s).
- Parallel `deno task api-parallel` after A–D: STILL occasional confirmation
  timeouts under burst → motivated change E (the sweep).
- After E: **34 single-`api-parallel` runs, 0 real-pipeline confirmation timeouts**
  (8s each healthy); sequential 3/3 green; single-parallel 5/5 green on the final
  DEBUG-free build. `go test -race ./...` all pass.
- Remaining failures only under artificial conditions: VoucherExpired from chain-time
  drift (test pollution), and the disambiguation test under TWO concurrent suite
  processes (fixed-ID collision). Neither is a product bug.

- files_changed:
    - scheduler/sync.go (Cause 1: A+B+C+E — E is the periodic catch-up sweep)
    - tests/src/contract_id_disambiguation_test.ts (Cause 2)
    - pkg/pgnotify/listener.go (D, defense-in-depth)
    - api/handlers/leagues.go (D, defense-in-depth)

## Adversarial test battery (2026-06-06, "must not exist in prod")

Beyond the suite, the fix was stress-tested across every production-risk scenario:

1. **Parallel burst** — 50 single-`deno task api-parallel` runs total (34 + a 16-run
   soak): 0 real-pipeline confirmation timeouts.
2. **Hard crash mid-burst** — `docker kill -SIGKILL` the scheduler during a parallel
   burst, twice: both 159/0. Startup catch-up recovers everything within the await.
3. **Production config** — `GATEWAY_CONFIRMATION_BLOCKS=5` (reorg gate ACTIVE) +
   500ms interval mining so gated events reach depth. Sequential 159/0 + parallel
   159/0 ×3, 0 confirmation timeouts. DEFINITIVE no-loss check: on-chain PlayerApplied
   events (inbox) == confirmed league_participants (116 == 116). The sweep commits at
   safeHead=head-5 and the cursor-advance is capped below the gate low-water, so the
   gate + sweep + depth-5 path is correct. (NOTE: with automine OFF, the test CLIENT
   throws "replacement transaction underpriced" nonce errors — a harness artifact of
   mempool queuing, not a pipeline issue; keep automine ON + interval mining.)
4. **RPC/node hang** — `docker pause hardhat` 4s mid-burst, twice: both 159/0, 0
   timeouts. Scheduler detects `RPC unreachable`, reconnects, sweep recovers.
5. **Correctness invariants** (after every burst, incl. post-crash): 0 duplicate
   participants, 0 duplicate contract_ids, 0 inbox dups, 0 stuck confirmed-league-
   without-participation, inbox PlayerApplied count == participant count. The only
   residual pending rows are deliberate test artifacts (dup-/validation tests and
   reverted-tx joins), never on-chain events the scheduler failed to process.

CONFOUNDERS to remember when stress-testing (NOT product bugs): VoucherExpired storms
from chain-time drift after thousands of fast-mined blocks (restart clears); and the
disambiguation test only collides under TWO concurrent suite processes (fixed-ID).
