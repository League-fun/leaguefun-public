# Bulletproofing Synthesis — LockedIn backend + api-lib

Date: 2026-06-05. Inputs: 5 parallel audits in this directory (01 historical taxonomy, 02 chain-sync fragility, 03 LP/XP drift seams, 04 race/atomicity, 05 best practices). This file consolidates them into a prioritized roadmap.

## Headline

The codebase is **mature and largely well-defended**: the scoring formula drift was genuinely consolidated (#102/#122/#144/#164/#168), money math is integer `big.Int`, every dangerous DB sequence is currently saved by either single-goroutine serialization or a `UNIQUE` constraint + tx rollback, `SELECT … FOR UPDATE` is used in the confirm/claim atomics, and `go test -race` / `go vet` / `staticcheck` are all **clean** (no in-memory races; only style nits).

So the remaining risk is **not** "there's an obvious bug." It is:
1. **Fragility** — correctness rests on implicit backstops (one goroutine; a UNIQUE index) rather than being locally guaranteed. The instant someone parallelizes the event loop or adds a second writer, latent double-credit/double-count bugs activate.
2. **One unaudited gap with real money exposure: chain reorgs.** Events are trusted at 0 confirmations and never reverted.
3. **Prose contracts with nothing enforcing them** — the exact thing that produced the historical drift bugs.

## Empirical pattern (from 80 closed issues / 84 merged PRs)

Hottest subsystems: **chain-sync/listener (11)**, **LP/XP scoring (11)**, voucher/money-math (9), scheduler I/O (8). Hottest file by far: `scheduler/sync.go`.

Most recurrent root causes: **drift between two paths / shown-vs-actual (8)**, **swallowed error / silent absorb (7)**, **race / lost-update (7)**, **contract/spec violation (7)**, nil/zero mishandling (6), idempotency/replay gap (5), schema/migration drift (5), missing atomicity (4).

Top repeat offenders (recurred 2+ times — prime targets):
- **Ambiguous event→pending resolution** (`GetLatestUnconsumedByWallet`) — 5 faces: #82/#83/#99/#110/#111. The single biggest defect cluster in the history.
- **"Latest vs at-time" snapshot drift** (#162, #143).
- **Two-implementation LP/XP formula drift** (#102/#122/#144/#141/#143) — mostly fixed.
- **Swallowed errors as "benign replay"** (#24, #164.3/.4, #166.4/.6, #163.1/.2).
- **Normal edge → blanket HTTP 500** (#117 NaN, #135 no-row, #154 client-cancel).
- **Migration CHECK rejects historical rows on deploy** (#90/#92/#93).
- **"No chain event ⇒ pending row never cleaned"** (#24, #152, #164.4).

## CodeQL verdict: SKIP (for now)

Two audits independently concluded the same thing. This team's bug classes — concurrency, listener fragility, DB atomicity, domain-contract drift — are **not taint flows**, which is CodeQL's edge (and its Go coverage is shallower than C/JS/Java). It would catch ~none of these while adding CI latency + triage. Revisit only if an untrusted user-input → SQL/exec surface grows. The lighter stack (`-race` + golangci-lint + govulncheck) plus **DB constraints + property/contract tests + a reconciliation job** delivers the actual wins.

## What no tool catches (and therefore must become a test or a constraint)

"pool credited == Σ confirmed fees − 5% owner cut", "confirmed league == the one the user joined", "a reorged event must un-credit", "shown == on-chain", "never lose XP". No linter/race-detector/CodeQL knows these. The only defenses are: **make illegal states unrepresentable (DB constraints), property/contract/golden tests, and a periodic reconciliation job.**

---

# Prioritized roadmap

## Tier 0 — Automate the safety net (cheapest, stops regressions going forward)
There is **no CI at all** (`.github/workflows/` is absent). Every check in this session was run by hand.
- **T0.1** GitHub Actions on every PR: `go build ./...`, `go test -race ./...`, `go vet`, **golangci-lint** (bundles staticcheck), **govulncheck**. For api-lib: `deno test` + `deno lint`. Effort: LOW. Kills: regressions across every class; the race detector is exactly where the multi-goroutine drain loop needs it.
- **T0.2** Add an api-lib **contract test** in CI: run real captured backend JSON responses through the Zod schemas (and/or assert Go `api/models` ↔ Zod parity). Kills: the #31/#32/#33 schema-drift class. Effort: LOW–MED.

## Tier 1 — Turn prose contracts into enforced invariants (cheap, high-value)
- **T1.1** Dedup the **competition-rank algorithm** — `scheduler/leaderboard.go:rankByLP` vs `api/handlers/participation.go:assignCompetitionRanks` are independent implementations of the same algorithm on two sides of the wire, with **no test pinning them equal**. This is the still-live #122 failure class. Extract one shared `competitionRanks([]float64) []int`; add a parity test. Effort: LOW.
- **T1.2** DB **CHECK constraints** for the prose invariants: `CHECK (global_lp >= 0)` ("never lose XP", #121 — currently only a Go `max(LP,0)`), and any other expressible money bound (e.g. `prize_pool >= 0`). Effort: LOW.
- **T1.3** **Property-based tests** (`testing/quick`) for money invariants: Σbps==10000, Σpayout ≤ pool, dust ≤ remainder, referral credit ≤ owner fee. Follow the model `ComputePowerLawBps` already sets (it panics on its own invariant + has regression tests). Effort: MED.
- **T1.4** **api-lib schema fixes** (concrete, found): relax `League.entry_code` from the input regex to `z.string().nullable()` (the regex is an input constraint reused as an output validator — it throws on otherwise-valid custom/legacy rows, same crash class as #31); reconsider `User.global_rank` `.positive()`; send `total_volume` as a string like other atomic amounts (uint64 > 2^53 precision). Effort: LOW.
- **T1.5** Ban bare `log; return nil` swallows: every "benign replay" path must discriminate via `errors.As(&pgErr)` + `UniqueViolation` (the #29 pattern) and log loudly otherwise. Add an error-classification helper for the API 500-vs-4xx edges (#117/#135/#154). Effort: MED.

## Tier 2 — Architectural hardening (bigger; needs design + product/chain decisions)
- **T2.1 ★ Chain reorg / finality handling** — the biggest latent money risk. Events are promoted to confirmed and money is credited at **0 confirmations**; `go-ethereum`'s `Log.Removed` reorg signal is ignored; nothing is ever reverted. Add a confirmation-depth buffer (or use the `finalized` block tag) before irreversible side-effects, and a path to un-credit on `Removed`. **Design depends on the target chain's reorg depth — which chain are we deploying to?** Effort: MED–HIGH.
- **T2.2 Transactional event inbox** — a shared `processed_events(tx_hash, log_index)` row inserted in the **same transaction** as each handler's side-effects; wrap `promotePlayerApplied`'s read→insert-participant→credit-pool→delete-pending→notify in one tx. Unifies idempotency + atomicity structurally (kills the "non-transactional multi-step" + "idempotency gap" classes, and de-fragilizes H-1). Effort: MED.
- **T2.3 Periodic DB↔chain reconciliation** — promote `reconcilePrizePools` from startup-only to a ticker + pre-distribution check, extended to rewards and referral earnings, with an alert on mismatch. The net under everything. Effort: MED.
- **T2.4 Prevent duplicate `contract_league_id`** (the #1 historical repeat offender) at the source, not just detect it; and give `PrizeDistributed`-on-a-duplicate a settlement path (currently permanently unsettleable). Effort: MED.
- **T2.5 Persist the live-WS cursor** (today only catch-up writes `last_processed_block`), so cursor-lag monitoring is meaningful and replay windows shrink. Effort: LOW–MED.

## Tier 3 — Monitoring / defense-in-depth
- Cursor-lag + probe-failure alerting (a persistent probe failure currently looks healthy while covering nothing).
- `buildLeaderboards` overlap guard (mirror the `snapshotBusy` semaphore; today it can overlap, safe only by UNIQUE+tx rollback).
- Eager (not read-triggered-lazy) demotion everywhere (#139/#155 class).
- Pending/confirmed expiry/cancel paths independent of chain events (#24/#152 class).

## Related already-known issues this work intersects
#25 (no automated migration application) ⊂ Tier 0. #28 (schema↔migration drift) ⊂ Tier 0/1. #27 (stale pending rows no TTL) ⊂ Tier 3. #130 (LP/XP naming) is cosmetic but worsens the drift-comprehension problem.
