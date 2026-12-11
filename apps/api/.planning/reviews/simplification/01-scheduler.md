# Scheduler simplification & safety-of-change audit

Read-only analysis of `backend/scheduler/` (all non-test `.go` files). Goal:
make future changes safer and the code easier to navigate, **without removing
load-bearing safety machinery**. Many of the large constructs in `sync.go`
(confirmation gate, inbox, livelock avoidance, duplicate-contract self-healing,
the #110 block filter) are ESSENTIAL and are explicitly left alone below.

Findings are ordered by maintainability/bug-resistance payoff (highest first).
Each finding states whether the complexity is ESSENTIAL (leave) or ACCIDENTAL
(simplifiable).

---

## 1. The five catch-up event loops in `processNewEvents` are copy-paste, drift-prone, and the only spot where the Claimed-mismatch policy lives twice

- **File:** `scheduler/sync.go:710-827` (catch-up loops) + `scheduler/sync.go:269-380` (WS `select` cases) + `scheduler/sync.go:544-617` (probe filter loops)
- **Category:** duplication / risky-implicit-invariant
- **Essential or accidental:** ACCIDENTAL (the per-event *handlers* are essential; the *plumbing around them* is duplicated)

**What's duplicated.** The same fact — "the Gateway emits exactly these 6
events and here is how each maps to a handler" — is encoded **three times** in
sync.go, once per ingestion path:

1. `runSubscription`'s `select` (6 `case ev, ok := <-…Ch:` blocks, each:
   nil-check, `logf("Event: …")`, build `eventKey`, `gate.submit`/handle,
   `seenViaWS[k] = struct{}{}`).
2. `processNewEvents`'s chunk loop (5 `Filter…` + `for iter.Next()` blocks,
   each: filter, iterate, `logf("Catch-up: …")`, call handler, `Close()` on
   error and on success).
3. `probeForMissedEvents`'s window scan (5 near-identical `if iter, err :=
   gwClient.Gateway.Filter…` blocks differing only in event name string).

Adding a 7th Gateway event (or changing the `seenViaWS` key, or the logging
prefix) means editing **three** places in lockstep, and silently missing one
degrades safety (e.g. forget to add the new event to the probe → the probe can
never detect a WS miss for it; forget the catch-up loop → it's never backfilled
on reconnect). That is exactly the "same fact in multiple spots" class the goal
calls out.

**The Claimed-mismatch sentinel policy is also written twice** — `sync.go:332-352`
(WS) and `sync.go:776-805` (catch-up) both implement the
`errClaimedAmountMismatch` → `isPermanentClaimMismatch` → loud-log-or-abort
decision, with subtly different control flow (WS returns `nil`; catch-up either
`continue`s or `return nil` to abort the chunk). Two copies of a money-correctness
decision is the highest-risk drift surface in the file.

**Suggested simplification.**
- For the **probe**: introduce a tiny generic helper. Each block is identical
  except `Filter…` and the event-name string; a closure
  `scanFilter(name string, next func() (eventKey, txHash, ok bool))` collapses
  5 blocks (~75 lines) to 5 one-liners. (abigen iterators don't share an
  interface, so the closure must wrap `iter.Next()/iter.Event.Raw`, but that's
  ~3 lines per event vs ~14 today.)
- For **Claimed mismatch**: extract one
  `classifyClaimedMismatch(ctx, s, ev) (skip bool, permanent bool, err error)`
  used by both the WS handler-closure and the catch-up loop, so the
  transient/permanent decision exists once. The *cursor* behavior still differs
  by call site (WS reconnects, catch-up aborts the chunk) but the *classification*
  is shared.
- For the **WS select vs catch-up**: a full unification is risky (the gate only
  applies to WS; catch-up owns the cursor) — do NOT force these into one. But
  the per-event "log + eventKey + seenViaWS" tail in the select can move into a
  small `recordSeen(ev.Raw)` helper.

- **Risk:** MED. The probe and Claimed-classification extractions are mechanical
  and well covered by `reorggate_test.go`, `sync_test.go`, `probought_test.go`.
  Touching the WS select / catch-up cursor logic is higher risk — recommend
  scoping this finding to (a) probe loops and (b) Claimed-classification only.
- **Payoff:** HIGH. Removes the worst drift surface; makes "add a Gateway event"
  and "change mismatch policy" single-edit operations.

---

## 2. `pendingEvent` construction is repeated verbatim 5× in the WS select loop

- **File:** `scheduler/sync.go:286-298, 306-318, 326-359, 367-379` (+ LeagueCreated at 269-278 which is the odd one out)
- **Category:** duplication / oversized-fn
- **Essential or accidental:** ACCIDENTAL

`runSubscription` is ~300 lines and the bottom half is 5 structurally identical
`gate.submit(ctx, pendingEvent{ key: k, block: …, hash: …, desc: fmt.Sprintf(...),
handle: func(c) error { return handleX(c, s, ev) } }, ev.Raw.Removed)` blocks.
LeagueCreated is gratuitously different (it calls `handleLeagueCreated` directly
without the gate — correct, since league creation isn't a money event — but the
asymmetry isn't signposted and reads like an oversight).

**Suggested simplification.** A helper
`submitGated(g, ctx, ev.Raw, desc, func(c) error { … }) error` that builds the
`eventKey`, the `pendingEvent`, calls `gate.submit`, and records `seenViaWS`
would turn each case body into 2-3 lines. The LeagueCreated case should get an
explicit one-line comment ("not gated — creation is not a money event") so its
asymmetry is intentional-by-documentation, not accidental-looking.

- **Risk:** MED — same goroutine, no concurrency concerns, but it's the live
  money path; lean on `reorggate_test.go` after.
- **Payoff:** MED-HIGH. Shrinks the hottest function substantially and makes the
  "is this event gated?" decision explicit per case.

---

## 3. Five dev-API handlers repeat the same parse-uuid + GetByID + 3-branch error boilerplate

- **File:** `scheduler/dev-api.go:40-186` (`devSnapshot`, `devMatchmake`, `devMatchmakePair`, `devMatchmakeResolve`, `devBuildLeaderboard`)
- **Category:** duplication / naming-navigation
- **Essential or accidental:** ACCIDENTAL

Every one of these five handlers opens with the identical 18-line block: parse
`league_id` param → `uuid.Parse` (400 on fail) → `GetByID(..., nil)` →
`IsErrNotFound` (404) / `c.Error` (500) → then one or two lines of real work.
That's ~90 lines of pure boilerplate; the actual per-handler logic is 1-2 calls.

**Suggested simplification.** A `resolveLeague(c *gin.Context) (models.League, bool)`
helper that does parse+lookup+error-writing and returns `ok=false` having already
written the response. Each handler becomes:
```go
league, ok := app.resolveLeague(c)
if !ok { return }
if err := resolveRound(c.Request.Context(), app.store, league); err != nil { c.Error(err); return }
c.JSON(http.StatusOK, gin.H{})
```
Cuts the file roughly in half and makes the dev endpoints trivially scannable.

- **Risk:** LOW. Dev-only code (`DEV_API` gated), exercised by deno integration
  tests; behavior is mechanical.
- **Payoff:** MED. Low-risk readability win; also removes the chance of one
  handler's error branch drifting from the others.

---

## 4. Two cold-start "next midnight" computations are duplicated in `scheduleEnrollment`

- **File:** `scheduler/leagues.go:53-55` and `scheduler/leagues.go:71-73`
- **Category:** duplication / risky-implicit-invariant
- **Essential or accidental:** ACCIDENTAL

The exact 3-line block
```go
year, month, day := now.Date()
midnight := time.Date(year, month, day+1, 0, 0, 0, 0, now.Location())
return &midnight, nil
```
appears twice — once for the true cold start (no league exists) and once for the
"last league already ended" edge case. Both encode the same business rule
("enrollment starts at next local midnight"). If that rule ever changes (e.g. to
top-of-next-hour) one copy can be missed.

**Suggested simplification.** Extract `nextMidnight(now time.Time) time.Time`
(also independently unit-testable, which the current inline form is not). Note
also the `now.Location()` use here — the rest of the system is UTC-on-disk per
`logtime.go`; worth a one-line comment confirming local-midnight is intended for
enrollment, since it's the one place scheduling math touches `Location()`.

- **Risk:** LOW. Pure function, no store.
- **Payoff:** MED. Single source for a scheduling rule + makes it testable.

---

## 5. `scheduleLeague` is a 250-line function mixing six concerns

- **File:** `scheduler/leagues.go:87-341`
- **Category:** oversized-fn / naming-navigation
- **Essential or accidental:** ACCIDENTAL (every step is essential; the *monolith* is not)

`scheduleLeague` does, inline, in one function body: (1) decide whether to
schedule, (2) key/nonce preflight, (3) coin fetch, (4) wave+index derivation,
(5) per-tier: existence checks, pending insert, voucher issue+persist, tx
broadcast+rollback, WaitMined, receipt-log parse, ConfirmFromPending, pg_notify.
The per-tier body (lines 156-338) is ~180 lines of tightly-sequenced steps with
several `continue`/`return` paths whose correctness depends on the local `nonce`
counter (issue #38) — a reader has to hold the whole thing in their head to know
a given `continue` doesn't skip `nonce.Add`.

**Suggested simplification.** Extract `createOneTier(ctx, deps, name, fee,
enrollmentStart, enrollmentEnd, coinIds, waveID, nonce *big.Int) error` so the
loop body becomes a single call, and the nonce-advance invariant lives in one
place with the success check it guards. Keep the rollback/`continue` semantics
identical — this is a pure decomposition, not a behavior change. The voucher
struct assembly (lines 211-250, built twice: once as `models.Voucher`, once as
`gateway.IGatewayVoucher`, both parsing `authVoucher.Nonce` via `Sscanf`) is its
own extractable sub-step and the double-`Sscanf`-of-the-same-string is itself
mild duplication.

- **Risk:** MED-HIGH. This is the on-chain league-creation path with the #38
  nonce invariant and the #82/#83 self-heal contract. Decompose carefully,
  keep every comment, verify with the deno league-creation suite (mind the known
  load-flakiness — re-verify failures in isolation).
- **Payoff:** HIGH for readability/navigability; the nonce invariant becoming
  locally-obvious is a real bug-resistance gain.

---

## 6. `eventMarker`'s doc comment is orphaned in the middle of `handleProBought`'s doc block

- **File:** `scheduler/sync.go:1645-1680`
- **Category:** dead-code / naming-navigation
- **Essential or accidental:** ACCIDENTAL (pure documentation/layout defect)

The `handleProBought` doc comment runs lines 1645-1667, then **without a blank
line or the function** the `eventMarker` doc comment + `eventMarker` function
body are spliced in (1668-1680), and only *then* does `func handleProBought`
start at 1682. So `handleProBought`'s documented "Flow: 1/2/3 …" is visually
attached to `eventMarker`, and `eventMarker` (used by all four settlement
handlers) is buried where nobody navigating to ProBought expects it. Pure
ordering accident — almost certainly from an edit that inserted `eventMarker`
mid-comment.

**Suggested simplification.** Move `eventMarker` (and its comment) above
`handlePrizeDistributed` (its first user) or to a small "inbox helpers" cluster,
and restore the blank-line/`func` adjacency so the ProBought doc sits on the
ProBought function.

- **Risk:** LOW. Comment + function move, no logic.
- **Payoff:** MED. Removes a genuinely confusing navigation trap in the hottest file.

---

## 7. `MarkProcessed`-inside-`WithTx` inbox pattern is hand-rolled three times

- **File:** `scheduler/sync.go:1446-1462` (PrizeDistributed), `:1580-1592` (Claimed), `:1708-1736` (ProBought)
- **Category:** duplication / risky-implicit-invariant
- **Essential or accidental:** Mostly ESSENTIAL machinery, but the *envelope* is ACCIDENTAL duplication

All three settlement handlers share the same exactly-once envelope:
`s.WithTx(...) { inserted := MarkProcessed(eventMarker(...)); if !inserted {
skip = true; return nil }; <do work> }` then a post-tx `if skipped { log; return
nil }`. The body differs, but the marker-first / inserted-guard / skipped-flag
scaffolding is identical and easy to get subtly wrong (e.g. forgetting the
`!inserted` early return, or checking `skipped` after the wrong error path).

**Suggested simplification.** A helper
`processOnce(ctx, s, ev.Raw, eventName string, work func(tx store.Store) error)
(skipped bool, err error)` that owns the `WithTx` + `MarkProcessed` + inserted
guard. Each handler passes only its `work` closure. This makes the exactly-once
contract a single audited implementation instead of three parallel ones.

NB: `handlePlayerApplied` deliberately uses **marker-LAST** (documented at
`sync.go:1032-1040, 1288-1295`) because of its best-effort tail — that one is
ESSENTIAL and must stay bespoke. The helper covers only the three marker-FIRST
handlers; PlayerApplied opts out by design.

- **Risk:** MED. It's the money path, but the three sites are behaviorally
  identical and well-tested (`sync_test.go`, `probought_test.go`).
- **Payoff:** HIGH. Turns "is the inbox wired correctly?" from a per-handler
  review into a one-function review; makes a whole class of "forgot the inserted
  guard" bug impossible for future events.

---

## 8. `lowestScorerIndex` selection + odd-N parking logic is split across generate/resolve and partially re-derived

- **File:** `scheduler/matchmaker.go:189-199` (generate) and `:421-456` (resolve bye)
- **Category:** risky-implicit-invariant / naming-navigation
- **Essential or accidental:** ESSENTIAL behavior, ACCIDENTAL that the invariant is implicit

The issue-#145 bye rule ("lowest cumulative scorer gets the bye") is enforced in
`generateRound` by parking the chosen participant at the last slice index, and
then *resolveRound* re-discovers the bye recipient by set-difference
(`unpaired`) and *re-runs* `lowestScorerIndex` on it "as a no-op pick for one
element" (comment at 421-426). The correctness of the whole scheme rests on the
implicit invariant "the single unpaired participant at resolve time == the one
generate parked." If a future edit to `generateRound`'s shuffle/pairing breaks
that, `resolveRound` silently picks a *different* bye (its fallback re-selection
masks the desync rather than flagging it). This isn't duplicated code so much as
a duplicated *assumption* with no assertion tying the two halves together.

**Suggested simplification.** This is borderline — the safest improvement is NOT
to refactor the logic but to add an explicit guard in `resolveRound`: when
`len(unpaired) > 1` (the desync signal), log loudly at ERROR before falling back,
so a generate/resolve divergence surfaces instead of being silently absorbed.
Optionally persist the bye choice (a column / flag) so resolve reads it rather
than re-deriving — but that's a schema change, higher risk, likely not worth it.

- **Risk:** LOW for the added ERROR log; MED+ for persisting the choice (schema).
- **Payoff:** MED. Converts a silent-divergence failure mode into a loud one
  (the goal's "make bugs hard to introduce" lens).

---

## 9. The four "busy-guard goroutine launcher" closures in `routines` are identical boilerplate

- **File:** `scheduler/main.go:38-102` (snapshot, completion, reconcile) — plus the inline initial-run calls
- **Category:** duplication
- **Essential or accidental:** ESSENTIAL pattern (the overlap guard is load-bearing, #166), ACCIDENTAL that it's written 3×

`runSnapshot`, `runCompletion`, `runReconcile` are byte-for-byte the same
non-blocking `select { case busy<-…: go func(){ defer …; work() }(); default:
log("…still in progress; skipping") }` shape, differing only in the work call
and the skip message. Adding a fourth periodic task means copy-pasting the guard
a fourth time and hand-editing two strings — easy to get the `defer <-busy`
wrong and leak the slot.

**Suggested simplification.** A small constructor
`func guardedTicker(name string, work func()) func()` returning the run-closure
(it owns its own `chan struct{}` of cap 1 and the standardized skip log). Each
task becomes `runSnapshot := guardedTicker("Snapshot", func(){ snapshotActiveLeagues(s, cgClient) })`.
The select loop and `time.NewTicker` setup stay as-is.

- **Risk:** LOW. Mechanical; the guard semantics are simple and identical.
- **Payoff:** MED. Makes the overlap-protection invariant a single
  impossible-to-misuse helper instead of a copy-paste target.

---

## 10. `snapshotLeague` (dev-only) and `snapshotActiveLeagues` duplicate the coin→CoinSnapshot mapping

- **File:** `scheduler/snapshots.go:22-29` vs `:75-92`
- **Category:** duplication
- **Essential or accidental:** ACCIDENTAL

Both build `[]models.CoinSnapshot` from a `[]coingecko.Coin` with the same
`{Time: now, CoinID: models.CoinID(c.Id), CoinValue: c.Current_price}` mapping.
`snapshotActiveLeagues` adds the #163 non-positive-price guard; `snapshotLeague`
(dev path) does NOT. So the dev `/snapshots/run/:league_id` endpoint can persist
a 0-price snapshot that the production path would skip — a subtle inconsistency
between two code paths that look like they should agree.

**Suggested simplification.** Extract `buildCoinSnapshots(now, coins) []CoinSnapshot`
with the #163 guard inside, and have both callers use it. This also closes the
dev/prod behavior gap (the dev path would gain the guard for free).

- **Risk:** LOW. `snapshotLeague` is dev-only; adding the guard there only makes
  it match prod.
- **Payoff:** MED. Removes duplication AND a latent dev/prod divergence.

---

## 11. Magic numbers / strings worth naming for navigability

- **Files:** several
- **Category:** naming-navigation
- **Essential or accidental:** ACCIDENTAL

Scattered literals that encode load-bearing facts and would benefit from named
constants near `constants.go`:
- `scheduler/matchmaker.go:322` and the doc at `:293` — the **5-minute resolve
  epsilon** (`-5 * time.Minute`) is referenced in three comments as "D-09
  epsilon" but is an inline literal; name it `ResolveEpsilon = 5 * time.Minute`.
- `scheduler/sync.go:708` — `chunkSize = uint64(49_000)` is a local const (fine)
  but the relationship to RPC `eth_getLogs` block-range limits is only in a
  comment; acceptable, low priority.
- `scheduler/sync.go:180-185` — heartbeat/probe constants are already well-named
  and grouped; good as-is (noted as the *positive* example).
- Hardcoded ticker periods in `main.go` (`1*time.Hour`, `10*time.Minute` ×2,
  `30*time.Minute`) are inline; promoting to named consts would make the
  scheduler's cadence legible at a glance and tunable in one place.

- **Risk:** LOW.
- **Payoff:** LOW-MED. Pure legibility; helps a new reader map "what runs how often".

---

## 12. `parseScheduledIndex` is defined and (apparently) unused in the scheduler

- **File:** `scheduler/naming.go:40-53`
- **Category:** dead-code (candidate — verify before removing)
- **Essential or accidental:** ACCIDENTAL if confirmed dead

`scheduledLeagueName` is used (leagues.go:159), and `GetMaxScheduledIndex`
(store side) does the index math in SQL. `parseScheduledIndex` does not appear to
be called from any non-test scheduler file. It may exist only for tests or for
symmetry with `scheduledLeagueName`. **Verify** with a repo-wide search (incl.
api/ and store/) before acting — if it's genuinely only test-referenced or
unreferenced, drop it; if kept deliberately as the Go-side mirror of the Postgres
regex, add a one-line "kept as the Go mirror of GetMaxScheduledIndex's regex"
note so it doesn't read as dead.

- **Risk:** LOW (deletion) — but **confirm usage first**; it's a small function
  and removal is trivially revertible.
- **Payoff:** LOW. Minor; included for completeness.

---

## Explicitly ESSENTIAL — left alone (do NOT "simplify")

For the record, these were reviewed and are deliberately complex; flagging so a
future pass doesn't mistake them for cruft:

- **`confirmationGate` (submit/remove/drain), `sync.go:405-495`** — the F-3 reorg
  gate. The slice-based `pending` + canonical-hash recheck is the safety core.
- **Inbox dedup + marker-LAST vs marker-FIRST split** — the asymmetry between
  `handlePlayerApplied` (marker last, best-effort tail) and the three settlement
  handlers (marker first, in-tx) is intentional and correct; documented inline.
- **Livelock avoidance (`return nil` after loud ERROR logs)** across
  `handleLeagueCreated`, `handlePlayerApplied`, `handlePrizeDistributed`,
  `handleProBought` — returning an error would reconnect-loop the WS. Essential.
- **Duplicate-contract-id self-healing (CODE-02/03), `#110` block filter,
  `isPermanentClaimMismatch`** — recovery machinery for 9 known legacy rows.
- **`recoverPendingFromTxWithClient` reflect-based calldata decode + creator
  fallback (#111)** — crash-recovery + wrapped-call path; unavoidable complexity.
- **Two independent gates in `buildLeagueLeaderboard`** (leaderboard-exists vs
  rewards-exist) — the deliberately-removed early-return is what makes the D-09
  distribute-retry work; do not "optimize" it back into one gate.
- **`signerMu`** serialization of all signer txs — prevents nonce-collision reverts.

---

## Suggested execution order (lowest-risk, highest-clarity first)

1. #6 (move `eventMarker` / fix doc splice) — trivial, removes confusion now.
2. #3 (dev-api `resolveLeague` helper) — low risk, big readability win.
3. #10 (`buildCoinSnapshots`) and #4 (`nextMidnight`) — pure-function extracts.
4. #9 (`guardedTicker`) and #11 (named constants) — mechanical.
5. #1-probe + #1-Claimed-classify and #2 (`submitGated`) — medium risk, high payoff;
   do behind the reorg/sync test suite.
6. #7 (`processOnce` inbox helper) — money path; isolate and test hard.
7. #5 (`scheduleLeague` decomposition) — highest risk; do last, on its own branch.
8. #8 (resolve-bye ERROR guard) and #12 (confirm/remove `parseScheduledIndex`) — small.
