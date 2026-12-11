# Bulletproofing: Authoritative Best Practices → Concrete Recommendations

Research date: 2026-06-05. Scope: Go (Gin/GORM/go-ethereum) backend + scheduler for a Web3
fantasy-sports app; EIP-712 vouchers; USDT (ERC-20) via an upgradeable Solidity Gateway;
PostgreSQL 14. Money correctness is paramount.

The four recurring bug classes this targets:
- **BC1** drift between two code paths / shown-vs-actual
- **BC2** chain-event listener fragility
- **BC3** race conditions / missing DB atomicity
- **BC4** behavior diverging from stated contracts

## Codebase grounding (what already exists — don't re-recommend)

The system is more mature than a greenfield review would assume. Confirmed by reading the source:

- `scheduler/sync.go` already has: WS reconnect with a fresh client per session; HTTP catch-up
  from a durable `chain_sync_state.last_processed_block` cursor; a 3s heartbeat (`eth_blockNumber`)
  to catch dead TCP; a 60s **probe** that HTTP-filters the last 500 blocks and compares against a
  `seenViaWS` set to detect silently-dropped WS events; idempotent handlers keyed on
  `(tx_hash, log_index)` UNIQUE and UNIQUE-violation-as-replay; integer `big.Int` money math with
  documented arithmetic order (REF-08).
- `db/schema.sql` already has: rich CHECK constraints (time ordering, bps ranges, fee ≥ 0,
  no-self-referral), a singleton `chain_sync_state` row, `events`/voucher `UNIQUE(tx_hash, log_index)`
  and `UNIQUE(digest)`, partial UNIQUE on `contract_league_id`.
- `pkg/store/gorm/league.go` `CreditPrizePool` is an atomic `prize_pool = (prize_pool + x)` SQL
  expression (no read-modify-write race); `scheduler/prizepool.go` `reconcilePrizePools` already
  re-syncs the off-chain `prize_pool` mirror from the authoritative on-chain value on startup.
- `scheduler/distribution.go` serializes all signed txs behind `signerMu` (nonce-collision guard).

**The real gaps** the recommendations below target:
1. **No CI at all** — `.github/workflows/` does not exist. `go test -race`, `staticcheck`,
   `go vet`, `govulncheck` run nowhere automatically. This is the single biggest miss.
2. **Confirmation/finality depth = 0** — events are trusted the instant they arrive (or appear in
   the catch-up filter). No N-confirmation buffer; on a reorg the pending→confirmed promotion is
   irreversible. go-ethereum sets `Log.Removed=true` on reorged logs but the handlers ignore it.
3. **`prize_pool` is a `TEXT` off-chain mirror** of an on-chain value — a textbook BC1 dual-source.
   Reconcile exists but runs only at startup; `CreditPrizePool` can drift between reconciles.
4. **Money invariants live only in Go** — "sum(payout bps)=10000", "sum(payouts) ≤ pool",
   "claimed ≤ owed" are not asserted by DB constraints or property tests.
5. **API↔TS-client (Zod) contract is unenforced** — Go JSON shapes and `api-lib` Zod schemas can
   drift silently (BC1/BC4); nothing in CI catches it.

---

## Area 1 — Robust EVM event ingestion (BC2, BC3)

Production indexers converge on the same playbook: **only trust data up to a finality boundary,
key everything idempotently on immutable on-chain coordinates, and reconcile against the chain as
the source of truth.** Subsquid's SDK ships "chain-specific finality & reorg handling … skip custom
rollback logic"; The Graph and Envio "delete entities from orphaned blocks and re-ingest from the
canonical blocks." go-ethereum surfaces reorgs via `types.Log.Removed`.

### Recommendations (prioritized)

**1.1 Introduce a confirmation/finality buffer before pending→confirmed promotion. [HIGH value, MED effort]**
Pattern: split ingestion into two cursors — a *seen* cursor (head) and a *safe* cursor
(`head − N`, or better, the `finalized` block tag via `eth_getBlockByNumber("finalized")`).
Only promote `pending_leagues→leagues` / `pending_*→league_participants` and credit money once the
event's block is ≤ safe cursor. Why it kills BC2/BC4: today a reorg that drops a `PlayerApplied` or
`PrizeDistributed` leaves an irreversible DB promotion and (for prize pool) credited money that
never happened — "behavior diverges from the chain." Polygon PoS now caps reorg depth at 2 blocks
and offers deterministic milestone finality (~5s) via the `finalized` tag, so the buffer is cheap
in latency. Effort is moderate because the cursor and catch-up machinery already exist — add a
second cursor column and gate the handlers.
Sources: https://docs.polygon.technology/pos/concepts/finality/finality ·
https://blog.trailofbits.com/2023/08/23/the-engineers-guide-to-blockchain-finality/ ·
https://docs.sqd.dev/en/home

**1.2 Honor `Log.Removed` (reorg signal) in WS handlers. [HIGH value, LOW effort]**
go-ethereum sets `Removed=true` on logs reverted by a reorg. The abigen-generated event structs
expose `ev.Raw.Removed`. Today every handler ignores it and treats a removed log as a new event.
At minimum, branch on `ev.Raw.Removed` to log loudly + skip the promotion (and, once 1.1 lands, to
undo a not-yet-safe promotion). Why: directly closes the reorg arm of BC2.
Sources: https://pkg.go.dev/github.com/ethereum/go-ethereum#Log (Removed field) ·
https://medium.com/@envio_indexer/indexing-reorgs-326f7b6b13ba

**1.3 Make the catch-up cursor advance per-event-safe, not per-chunk-end. [MED value, MED effort]**
`processNewEvents` writes `last_processed_block = chunkEnd` after a 49k-block chunk. If the process
dies mid-chunk after some handlers committed, the cursor hasn't advanced and those events replay —
fine *because* handlers are idempotent, but it means idempotency is load-bearing for correctness.
Document this explicitly and add a regression test that double-delivers every event type. Combined
with 1.1, advance the *safe* cursor only to `min(chunkEnd, safeHead)`. Why: hardens BC2 against
crash-in-chunk and prevents premature cursor advance past unfinalized blocks.
Source: https://bilinearlabs.io/blog/indexing-blockchain-events/

**1.4 Keep the chain as source of truth for money; make reconcile periodic, not startup-only.
[HIGH value, LOW effort]** `reconcilePrizePools` runs once in `main.go` before the event loop.
`CreditPrizePool` then mutates the mirror live and can drift (missed/duplicated/reorged event,
best-effort failure that only logs). Run the same reconcile on a ticker (e.g. every snapshot tick)
and on every league completion *before* distribution reads the pool. Why: converts BC1 drift from
"persists until next restart" to "self-heals within minutes," and guarantees distribution math runs
against a chain-true pool. Effort is low — the function exists; wire it to a ticker.
Source: https://medium.com/@sylvain.rey.pro/the-silent-data-drift-why-your-blockchain-indexer-is-lying-to-you-d2fcf26e1030

**1.5 Persist `seenViaWS` / probe findings as alertable signals. [MED value, LOW effort]**
The 60s probe already detects "WS missed event X" and forces reconnect — excellent. But a probe
that *keeps* finding the same missed event (RPC filter sees it, WS never will) only logs. Emit a
metric/alert when a probe-detected miss survives ≥2 reconnects, so silent ingestion stalls page a
human instead of hiding in logs. Why: BC2 failures that the existing self-heal can't fix currently
have no escalation path.
Source: https://www.quicknode.com/docs/streams/reorg-handling

---

## Area 2 — Preventing read/write-model & contract drift (BC1, BC4)

Core principle from CQRS/event-sourcing: **one source of truth; every other value is a derived
projection, never an independently-computed duplicate.** Two code paths computing "the same" number
*will* diverge. The fixes: shared pure functions, derived/generated columns, and
contract/golden tests that fail CI when a projection or API shape drifts.

### Recommendations (prioritized)

**2.1 Codegen the api-lib Zod schemas from the Go API (or add a CI contract test). [HIGH value, MED effort]**
Today Go JSON structs and `api-lib` Zod schemas are hand-maintained on both sides of the boundary —
a classic BC1/BC4 generator. Options, best→cheapest: (a) generate an OpenAPI/JSON-Schema spec from
the Go handlers and generate Zod from it, so the spec leads and code can't drift; (b) a CI contract
test that hits real endpoints (or recorded fixtures) and `.parse()`s the body through the actual
api-lib Zod schemas — any added/removed/renamed/renullabled field fails the build. "If the spec
always leads, code can't drift ahead of it."
Sources: https://medium.com/@2nick2patel2/typescript-contract-tests-for-microservices-prevent-drift-with-schemas-in-ci-e1a3d49f886b ·
https://zod.dev/ · https://pactflow.io/go/

**2.2 Single shared pure function per money/score computation; ban second implementations.
[HIGH value, LOW-MED effort]** `pkg/distribution` (power-law bps) and the REF-08 referral split are
already centralized — keep that discipline and audit for any place that re-derives leaderboard
score, prize bps, or fee splits inline instead of calling the canonical function. Add a golden test
that pins the canonical function's output for fixed inputs (so a refactor that changes the number is
caught) and assert the *display* path and the *on-chain submission* path call the *same* function.
Why: BC1 "shown-vs-actual" is almost always two implementations of one formula.
Sources: https://github.com/sebdah/goldie · https://www.cqrs.com/event-driven-architecture/single-source-of-truth/

**2.3 Treat on-chain as authoritative and the DB as a projection for every money field; never
display a locally-computed value the chain disagrees with. [HIGH value, LOW effort]** `prize_pool`
is the live example: the contract holds truth, the `TEXT` column is a cache. Make this explicit in
naming/comments and ensure read endpoints either serve the reconciled mirror or fall back to a live
chain read for money-critical responses (claimable amounts, pool size on a results screen). Why:
hard-codes the BC4 rule "DB is derived, chain is the contract."
Source: https://learn.microsoft.com/en-us/azure/architecture/patterns/cqrs

**2.4 Make illegal states unrepresentable at the type/schema layer. [MED value, LOW-MED effort]**
The pending/confirmed two-table split is already this pattern (a league can't be "active" without a
confirmed row). Extend it: e.g. a `league_rewards` row should be unable to exist without a
`PrizeDistributed` provenance (`tx_hash` NOT NULL once confirmed); a claim can't exceed owed
(Area 4.3). Why: removes whole BC4 categories by construction rather than by test.
Source: https://www.cqrs.com/event-driven-architecture/single-source-of-truth/

**2.5 Golden tests on API JSON bodies for money-bearing endpoints. [MED value, LOW effort]**
Snapshot the exact JSON for `/teams/me`, leaderboard, claimable, pool endpoints. A field rename,
unit change (cents-of-euro vs USDT smallest-units — already a documented Pitfall 1 in the code), or
serialization change fails CI. Why: cheap BC1/BC4 tripwire on the exact bytes the TS client parses.
Source: https://www.gmhafiz.com/blog/transactional-outbox-pattern/ (golden-file pattern) ·
https://github.com/sebdah/goldie

---

## Area 3 — Go concurrency correctness (BC3)

The race detector is the highest-ROI single change. It only finds races on executed code paths, so
it must run under tests that exercise concurrency — which this team has (scheduler + WS goroutine +
ticker goroutines).

### Recommendations (prioritized)

**3.1 Run `go test -race ./...` in CI on every PR. [HIGH value, LOW effort]**
"Including it in your CI/CD pipeline is a non-negotiable best practice." The scheduler runs multiple
ticker goroutines plus the WS goroutine plus `signerMu`-guarded tx submission and a `seenViaWS` map
mutated from the drain loop — exactly the shape where an unguarded shared map or counter races. Why:
directly targets BC3, and finds the bugs the team keeps hitting. Effort: one workflow file.
Sources: https://go.dev/doc/articles/race_detector · https://go.dev/blog/race-detector

**3.2 Audit shared mutable state reachable from >1 goroutine; prefer message-passing or DB arbitration.
[MED value, MED effort]** `seenViaWS`/`pruneSeenViaWS` are currently single-goroutine (the drain
loop) — confirm no future refactor exposes them. For cross-goroutine invariants (nonce, prize pool,
participant uniqueness) push the arbitration into Postgres (Area 4) rather than Go mutexes, which
only protect a single process. Why: the scheduler is one process today, but DB-enforced invariants
survive a second replica; Go locks don't.
Source: https://dev.to/doziestar/golang-thwarting-race-conditions-with-deliberate-design-3910

**3.3 Use `errgroup` with a derived context for fan-out, and propagate the first error. [LOW-MED value, LOW effort]**
Where the scheduler does parallel per-league work, `errgroup.WithContext` gives clean cancellation +
first-error propagation and pairs well with `-race`. Note it does *not* itself prevent data races on
shared state — that's still the detector's job. Why: structurally bounds goroutine lifetimes so
leaked/racing goroutines don't outlive a tick.
Source: https://pkg.go.dev/golang.org/x/sync/errgroup ·
https://gaultier.github.io/blog/a_million_ways_to_data_race_in_go.html

---

## Area 4 — PostgreSQL-level invariant enforcement (BC3, BC4)

Principle: **the DB is the only component all paths share — push every invariant you can into
constraints, and use the DB (not app code) as the concurrency arbiter.** This survives crashes,
concurrent writers, and a future second process; app-level checks don't.

### Recommendations (prioritized)

**4.1 Promote the `events`/`(tx_hash, log_index)` UNIQUE into a true idempotency/inbox key for
*every* event handler. [HIGH value, LOW-MED effort]** The voucher table already has
`UNIQUE(tx_hash, log_index)` and handlers lean on UNIQUE-violation-as-replay. Make this uniform: an
`processed_events(tx_hash, log_index PK, kind, processed_at)` inbox row inserted *in the same
transaction* as each handler's side effects. A duplicate delivery hits the PK and the whole tx is a
no-op. Why: turns "idempotency is load-bearing but ad-hoc per handler" into a single enforced
mechanism — closes BC2/BC3 double-apply (e.g. double prize-pool credit on reconnect replay).
Sources: https://www.npiontko.pro/2025/05/19/outbox-pattern ·
https://www.postgresql.org/docs/current/transaction-iso.html

**4.2 Wrap multi-step handler side effects in one transaction; use `SELECT … FOR UPDATE` (or
`SERIALIZABLE`) for read-modify-write. [HIGH value, MED effort]** `promotePlayerApplied` does
read-pending → insert-participant → credit-pool → delete-pending → notify as separate statements; a
crash or concurrent catch-up/live race between them leaves partial state (the code already documents
fighting this with UNIQUE violations and best-effort logs). Wrap the mutation set in a single GORM
transaction so it's all-or-nothing; for any "read current value then write derived value" use
`FOR UPDATE` on the row or `SERIALIZABLE` isolation with retry. `CreditPrizePool` is already correct
(atomic SQL expression) — that's the template; apply it everywhere. Why: BC3 atomicity gaps vanish
when the unit of work is one tx.
Sources: https://www.postgresql.org/docs/current/explicit-locking.html ·
https://www.postgresql.org/docs/current/transaction-iso.html

**4.3 Add money-invariant CHECK / EXCLUSION / FK constraints. [HIGH value, LOW-MED effort]**
Concrete, enforceable-in-PG14 invariants currently unprotected:
- `league_rewards`: `CHECK (amount_usdt >= 0)`; sum-of-bps = 10000 per league — enforce with a
  trigger or a `distributions` parent row carrying total bps (a single-row CHECK can't sum siblings).
- `users`: `CHECK (referral_earnings_claimed <= referral_earnings_pending + referral_earnings_claimed)`
  i.e. never claim more than earned; `CHECK (referral_earnings_pending >= 0)`.
- Claims: a `claimed_usdt <= owed_usdt` CHECK on whatever row tracks per-wallet claim state.
Why: these are the exact "money diverges from contract" (BC4) failures, and a CHECK makes the bad
write impossible rather than merely tested. Note: cross-row sums need a trigger or a constraint-
carrying aggregate row, not a plain CHECK.
Source: https://www.postgresql.org/docs/current/ddl-constraints.html

**4.4 Use `pg_advisory_xact_lock` to serialize per-league distribution instead of (or alongside)
the process-local `signerMu`. [MED value, LOW effort]** `signerMu` guards nonce collisions within
one process; an advisory lock keyed on `league_id` (or on the signer address) guarantees only one
distribution per league proceeds even across processes/replays, and auto-releases at tx end. Why:
hardens BC3 nonce/double-distribute against a second scheduler instance or a stuck-lock scenario.
Source: https://www.postgresql.org/docs/current/explicit-locking.html#ADVISORY-LOCKS ·
https://flaviodelgrosso.com/blog/postgresql-advisory-locks

**4.5 If/when the outbox→chain path grows, use `FOR UPDATE SKIP LOCKED` for the pending-league /
pending-distribution work queue. [LOW-MED value, LOW effort]** The scheduler currently single-threads
this, but the canonical safe pattern for "claim a pending row to act on" is `SELECT … FOR UPDATE
SKIP LOCKED`, which lets future parallel workers never grab the same row. Why: future-proofs BC3 if
the scheduler is ever scaled out.
Source: https://www.npiontko.pro/2025/05/19/outbox-pattern

---

## Area 5 — Money-math correctness (BC1, BC4)

The team already does the hard part right: integer-only `big.Int`, documented arithmetic order,
USDT smallest-units, NUMERIC(78,0)/BIGINT columns, no floats in money paths. The gaps are
*invariant verification* and *reconciliation*.

### Recommendations (prioritized)

**5.1 Property-based tests for money invariants with `testing/quick` (or gopter). [HIGH value, MED effort]**
Assert over randomized inputs: `sum(ComputePowerLawBps(rows)) == 10000` for any leaderboard;
`sum(payout_amounts) <= prize_pool`; referral `creditUnits <= ownerFee`; no rounding leaks value
(`Σ rounded ≤ pool`). These are the exact arithmetic-order/rounding bugs that look fine in one
hand-written test and break on an adversarial input. Why: catches BC1/BC4 money divergence that
example tests miss; `testing/quick` ships with the stdlib.
Sources: https://pkg.go.dev/testing/quick · https://github.com/leanovate/gopter

**5.2 A reconciliation job that diffs DB-derived money vs on-chain truth and alerts on any nonzero
delta. [HIGH value, MED effort]** Extend the `reconcilePrizePools` idea into a periodic auditor:
for each active/ended league compare DB `prize_pool`, DB `league_rewards` sums, DB referral
earnings against the contract's view; emit a metric and alert on drift. This is the safety net under
*every* other layer — if an event is missed/reorged/double-applied despite Areas 1 & 4, the
reconciler is what notices. Why: the canonical defense against silent BC1 money drift in indexers.
Sources: https://medium.com/@sylvain.rey.pro/the-silent-data-drift-why-your-blockchain-indexer-is-lying-to-you-d2fcf26e1030 ·
https://docs.sqd.dev/en/home

**5.3 Centralize rounding direction and prove it's loss-safe. [MED value, LOW effort]** Integer
division truncates toward zero (`big.Int.Quo`), which for payouts means the pool is never
*over*-distributed (good) but leaves a dust remainder — decide explicitly where dust goes (owner /
first winner / stays in pool) and test that `Σ payouts + dust == pool` exactly. Why: prevents the
"payouts sum to slightly less/more than pool" BC4 surprise and makes the remainder auditable.
Source: https://pkg.go.dev/math/big#Int.Quo

**5.4 Never widen a money type to float for display/serialization. [LOW value, LOW effort]**
Audit JSON serialization: ensure smallest-units big integers go out as strings (as `prize_pool TEXT`
already does), never as JS `number` (loses precision >2^53). Pair with the Area 2.5 golden test on
the exact JSON. Why: a classic shown-vs-actual BC1 at the API boundary.
Source: https://github.com/colinhacks/zod (use `z.string()`/bigint coercion, not `z.number()` for money)

---

## Area 6 — Process & tooling: what actually catches which bug class

Honest mapping of tool → bug class, and where no tool helps.

| Tool | Catches | Bug class | Notes |
|---|---|---|---|
| `go test -race` | unsynchronized shared-memory access on executed paths | **BC3** | Only finds races that actually run — needs concurrency-exercising tests. Highest ROI. |
| `go vet` | suspicious constructs, printf, lock-copy, unreachable | BC3 (some) | Free, fast, already part of golangci-lint. |
| `staticcheck` / `golangci-lint` | nil-deref, dead code, error-handling mistakes, concurrency smells | BC3 (some), correctness | Low false positives; "correctness & simplicity, not security." |
| `govulncheck` | known CVEs in deps actually called | supply chain | Cheap, Go-team maintained. |
| `gosec` | hardcoded creds, weak crypto, SQLi sinks | security | Useful given EIP-712 signing keys + SQL. |
| **golden/contract tests** | API JSON drift, Zod↔Go mismatch | **BC1, BC4** | Only thing that catches the API↔client boundary. |
| **property-based tests** (`testing/quick`/gopter) | money invariant violations on adversarial inputs | **BC1, BC4** | Catches arithmetic-order/rounding bugs example tests miss. |
| **DB constraints** (CHECK/UNIQUE/FK/advisory) | illegal states, double-apply, R-M-W races | **BC3, BC4** | Enforced at the only shared component; survives crashes/replicas. |
| **reconciliation job** | DB-vs-chain money drift | **BC1, BC4** | The net under all other layers. |

**What NO tool catches** (be honest): the *semantic/domain* invariants — "the pool credited equals
the sum of confirmed entry fees minus the 5% owner cut," "the league a user is confirmed into is the
one they POSTed /join against," "a reorged PlayerApplied must un-credit the pool," "shown pool ==
on-chain pool." No linter, no race detector, no CodeQL query knows your business rules. These are
*only* caught by (a) DB constraints that make them unrepresentable, (b) property/contract/golden
tests that encode them, and (c) the reconciliation job. That is why Areas 1, 2, 4, 5 matter more
than any scanner.

### CodeQL verdict for THIS team

**Not the right first investment.** CodeQL's strength is deep cross-file *taint* analysis for
injection-class vulns in web request paths; its Go coverage is acknowledged as shallower than its
C/Java/JS support, and it adds CI latency + triage overhead. This team's four bug classes are
**concurrency, event-listener fragility, missing DB atomicity, and domain-contract drift** — almost
none of which are taint flows. CodeQL would meaningfully catch ~none of BC1/BC2/BC3/BC4. The
dominant wins come from the lighter stack: `go test -race` + `golangci-lint` (incl. `staticcheck`/
`go vet`) + `govulncheck` + `gosec` on every PR, then property tests, contract/golden tests, DB
constraints, and the reconciliation job. Revisit CodeQL only after the API surface grows untrusted
user-input → SQL/exec sinks worth taint-tracking; until then it's cost without payoff for these bugs.
Sources: https://staticcheck.dev/docs/checks · https://golangci-lint.run/docs/linters/ ·
https://appsecsanta.com/sast-tools/sast-tools-for-go ·
https://github.blog/changelog/2026-02-24-codeql-adds-go-1-26-and-kotlin-2-3-10-support-and-improves-query-accuracy/

---

## Top cross-cutting priorities (the 1-page answer)

1. **Stand up CI** (`-race`, `golangci-lint`, `govulncheck`, `gosec`) — nothing runs today. BC3 + correctness. LOW effort, highest ROI.
2. **Finality buffer + honor `Log.Removed`** before pending→confirmed promotion & money credit. BC2/BC4. MED.
3. **Periodic DB↔chain reconciliation + alert** for prize pool / rewards / referral earnings. BC1/BC4. MED.
4. **Single shared `processed_events` inbox key + per-handler transaction** for uniform idempotency & atomicity. BC2/BC3. MED.
5. **Property tests for money invariants** (Σbps=10000, Σpayout ≤ pool, claimed ≤ owed). BC1/BC4. MED.
6. **API↔Zod contract test (or codegen)** so Go JSON and api-lib can't drift. BC1/BC4. MED.
7. **Money CHECK/advisory-lock constraints** in Postgres. BC3/BC4. LOW–MED.

CodeQL: skip for now — wrong tool for these bug classes; the lighter Go stack + tests + DB
constraints + reconciliation do the work.
