# Backend parity — legacy v1 versus `apps/api`

**Question:** if the v2 backend replaces the deployed one, does anything users have
today stop working?

**Answer, measured 2026-08-24 against legacy `3318087` and monorepo `4b546f6`:**
no feature or behaviour is lost. Four comparison axes came back at exactly zero
losses. Seven differences exist, and they are **five** routes that gained a
rate-limit middleware, **one** chain event superseded by a form v2 also indexes,
and **one** renamed e2e step — each named below.

Method note: this was produced by generated inventories and throwaway-database
comparisons, not by reading. The tooling was **scaffolding and is deliberately not
in this repository** — it is meaningless once the legacy repos are archived, and
`dev/parity/` is gitignored so it cannot drift in. What follows is the result, with
enough method recorded that it can be reproduced from scratch if it is ever
challenged.

---

## 1. Surface parity

Seven inventories were extracted from both trees, normalised for line endings **and**
the `github.com/DeDraft/backend` → `github.com/lethaale/leaguefun/apps/api` module
rename, sorted, and diffed.

| Inventory | Removed | Added | What a removal would have meant |
|---|---:|---:|---|
| store interface | **0** | 31 | a persistence capability gone |
| scheduler jobs | **0** | 11 | a ticker or goroutine no longer wired |
| config keys | **0** | 15 | a deploy-time knob silently ignored |
| response shapes (JSON tags) | **0** | 36 | a field the frontend reads, gone |
| routes (method + path + **middleware chain**) | 5 | 21 | an endpoint gone, or an auth check dropped |
| chain events (ABI + indexed) | 1 | 5 | the indexer blind to an event |
| e2e suite steps | 1 | 5 | a behaviour the suite no longer asserts |

**No store method, scheduler job, config key or JSON response field present in the
legacy backend is missing from `apps/api`.**

### The seven differences

- **Five routes** — same method, same path, same handler. The *middleware chain*
  changed: `rl.PerIP()` / `rl.PerUser()` were added to `POST /auth/register`,
  `POST /leagues/create`, `POST /leagues/:league_id/join`,
  `GET /leagues/by-code/:code` and `POST /pro/purchase/init`. This closes
  `docs/MAINNET.md` item 10. It is a real behavioural change, not a loss: traffic
  above the configured burst now receives 429 where v1 returned 200. Limits live in
  `config.yaml` under `rate_limit`.
- **One chain event** — `LeagueCreated(uint256,address)` superseded by
  `LeagueCreated(uint256,address,uint256)`. v2 indexes **both** forms, so this does
  not hold the backend back — it constrains *rollback*, not rollout. See §3.
- **One e2e step** — `"Scheduler - Coin Snapshotting"` renamed to
  `"… (dev injection path)"` when a second snapshot test was added beside it.

Route *paths* are a strict superset (35 → 51). The middleware chain was compared as
part of the key deliberately: an endpoint that keeps its path while losing
`mw.Authenticated()` is a security regression that a path-only comparison reports as
green.

The additions are admin session auth + TOTP, web push, rate limiting, league
sponsorship, Gateway lineage, the solvency monitor, streak reminders, global rank
snapshots, Sentry forwarding, onboarding and X-handle sync, and `/healthz`.

## 2. Schema parity

Both backends already use GORM AutoMigrate (legacy issue #6), so the cutover is not
"run a migration script" but "point a newer AutoMigrate at the same database".

Three databases were built from scratch on a throwaway postgres 14.5 — `legacy_ref`
(legacy's own migrate binary), `v2_fresh` (this repo's), and `cutover` (legacy's,
then this repo's) — and five questions asked:

| # | Question | Result |
|---|---|---|
| 0 | Is the reference really the deployed schema? | **PASS** — matches legacy's committed golden `db/schema.snapshot.txt` exactly |
| 1 | Does the upgraded database equal a fresh v2 install? | **PASS** — identical |
| 2 | Does the deploy remove or retype anything? | **PASS** — 46 catalog lines added, nothing removed |
| 3 | Is a second migrate a no-op? | **PASS** — a retried deploy is safe |
| 4 | Does the reviewable SQL land on the same schema? | **PASS** — identical, and idempotent |

Question 0 is what licenses the rest, and is the one to challenge first. `legacy_ref`
is built by running *legacy's own* migrate binary, which is a claim about production
rather than proof of it — so legacy's own `db/schema-snapshot.sql` query was run
against it and diffed against the golden snapshot legacy's CI enforces. They match,
so the reference is the running schema.

### What the deploy adds

Four new tables — `admin_users`, `admin_sessions` (session auth + TOTP, replacing
v1's static bearer token), `push_subscriptions`, `notification_preferences` (web
push) — five new nullable columns (`users.x_handle`, `users.onboarded_at`,
`users.previous_global_rank`, `users.rank_snapshot_at`,
`league_rewards.gateway_address`), and two partial unique indexes on `notifications`
that make once-only emission safe under concurrency.

No table is dropped, no column renamed or retyped, and **there is no backfill**:
every new column is nullable, and NULL is already the correct value for every
existing row.

**Added after this survey (PR #187, 2026-09-06):** `short_coins text[] NOT NULL
DEFAULT '{}'` on `league_participants`, `pending_league_participants` and
`match_participants`. The column is not nullable, and it still needs no backfill:
the default, an empty set, means "every coin is Up", which is what every existing
row already does. AutoMigrate adds it; `db/schema.snapshot.txt` carries it.

## 2b. The migration, emulated end to end with data

§2 compares empty schemas. That proves the shape converges, and it is **not enough
to propose a script that runs against a live database**: a catalog can be
byte-identical while v2 still mis-reads a row v1 wrote. So the whole sequence was
run on one database, in order — v1's migrate, then v1's **models** writing a
fixture, then the cutover SQL, then v2's **store** reading it back, then v2's
migrate on top.

The fixture is written through legacy's own GORM models on purpose. That is what
makes the on-disk representation production's rather than something hand-rolled to
look similar: `pq.StringArray` into `text[4]` and `text[3]`, a JSONB payload carried
as a Go string, the `badge_tier` enum, `numeric(20,4)` XP.

| | Assertion | Result |
|---|---|---|
| D | v1's migrate really reproduces production | **PASS** — matches legacy's committed golden snapshot |
| A | the migration changes no existing value | **PASS** — 20 tables, every pre-existing column identical either side |
| B | v2 reads every v1-written row back | **PASS** — 10 rows through v2's store, 0 errors |
| C | v2's migrate is still a no-op, with data present | **PASS** — ran clean, changed no data |
| E | **v1 still works after the cutover SQL** | **PASS** — read 3 users, 1 league, 2 participants, 4 notifications back, then INSERTed a user, 2 notifications and a league |

The SQL's statement ORDER is load-bearing, and it was wrong until review caught
it. Everything is one transaction, so every lock is held to `COMMIT`, and
`lock_timeout` bounds only how long a statement waits to ACQUIRE a lock — never
how long the transaction HOLDS one. With the two partial indexes on
`notifications` last, `users` sat under ACCESS EXCLUSIVE across both index
builds. "Built over an empty subset" is a statement about an index's contents,
not its build: Postgres still scans the table in full to evaluate the WHERE
clause. That is up to `statement_timeout` twice over with every read and write on
`users` blocked behind it — the exact stall the `lock_timeout` line exists to
prevent. The indexes now run first, so `users` is held only for four
catalog-only `ALTER`s and the transaction commits straight after.

E is the one that was missing, and it is the assertion the deployment ORDER rests
on. §4's Rollback paragraph — everything here is new and unreferenced by v1, so v1
keeps running against this schema — is what licenses running the schema step early
and alone, days before anything else moves. D, A, B and C each test a different
claim; none of them was "v1 keeps working". It now runs v1's own GORM models
against the post-cutover database and does both things v1 does in production. The
write half is the one that could fail: a v1 INSERT names only v1's columns, so it
succeeds only because every column added here is NULLable with no default. It runs
last in the harness, because it writes and A and C are before/after comparisons.

B is the one §2 could not reach. v2 read back the `text[4]` player list, the `text[3]`
reserves, the JSONB swap events, the `badge_tier` enum and the `numeric(20,4)` XP that
v1 wrote — and returned `<nil>` for `x_handle` and `onboarded_at`, the columns the
cutover had just added, rather than failing on the NULL.

Two notes on the method, because both are the difference between a real result and a
green light that means nothing:

- **A does not compare `pg_dump --data-only`.** The first version did, and reported 18
  differences on a migration that changed nothing: adding a column rewrites the COPY
  column list and appends a null to every row, and new empty tables appear as empty
  COPY blocks. It now freezes the pre-migration column list per table and reads
  exactly those columns either side, so new columns are invisible to the comparison
  and an edited value is not.
- **A was briefly vacuous.** `docker exec -i` consumes stdin, and stdin was the very
  file the loop was reading, so the first table swallowed the rest and the assertion
  passed having compared one empty table. It reported "1 tables" where it should have
  said 20 — which is why the count is printed rather than just PASS.

## 3. Deployment ordering — the constraint runs the other way

`LeagueCreated` gained a third argument, and it is tempting to conclude the backend
swap must wait for the contract upgrade. **It does not.** Checked in the code rather
than inferred from the ABI diff:

- **v2 indexes BOTH forms.** `scheduler/gatewaylogs.go` derives a second topic from a
  pinned pre-upgrade fragment (`legacyLeagueCreatedABI`), registers it in the filter
  alongside the current one, and decodes it with `parseLegacyLeagueCreated`. There is
  even a guard that fails if the two hashes ever coincide. v1 registers only the
  2-argument topic, from its own ABI.
- **The voucher is unchanged — and this is now measured, not inferred.** An earlier
  version of this section argued from `pkg/gateway/voucher.go` being byte-identical
  between the two backends, plus "the live contract must already accept it, because
  v1 creates leagues today". Both are weak: the comparison was against legacy `main`,
  and legacy's DEPLOYED branch is `prod`, which signs a different, 8-field voucher
  (see `docs/FORWARD-PORTS.md`). Neither legacy branch settles what mainnet accepts.

  The chain does, in one call. Read **2026-08-27** from Base mainnet:

  | Call on `0xc62D…85EB` | Result |
  |---|---|
  | `VOUCHER_TYPEHASH()` | `0x66aa4ea1c542…1e4d` |
  | `paused()` | `false` |

  `0x66aa4ea1…` is keccak of the 9-field type string carrying `initialPrizepool` —
  byte-for-byte the one pinned in `apps/api/pkg/gateway/voucher_typehash_test.go` and
  declared in `packages/contracts/src/Gateway.sol`. **The live Gateway already
  accepts exactly the voucher this repo signs.**

So v2 is **strictly more contract-compatible than either legacy branch**: its voucher
is the one the live proxy returns today, and its indexer reads both `LeagueCreated`
forms, so it works against the live Gateway *and* the upgraded one. Legacy `main`
matches the voucher but indexes only the 2-argument topic; legacy `prod` — the
deployed one — signs the older 8-field voucher entirely. The backend can therefore be
deployed independently of, and before, the contract upgrade.

The real constraint is the reverse, and it is a **rollback** constraint: once the
contract is upgraded and starts emitting the 3-argument event, **v1 can no longer
index league creation** — it has no topic for it, and nothing fails loudly; leagues
simply stop appearing. After the contract upgrade, rolling the backend back to v1 is
not an option.

> Deploy order that follows: schema → **v2 backend** → verify → contract upgrade.
> Only the last step is irreversible, and by then the backend has already been
> proven against production traffic.

*This section previously claimed the opposite* — that v2 could not index the current
mainnet Gateway, so contract and backend had to flip in one window. That claim came
from `docs/MIGRATION.md` loss risk 1 and `docs/CUTOVER.md`, both of which predate the
dual-topic support, and I repeated it without reading `gatewaylogs.go`. `docs/CUTOVER.md`
§"The constraint that fixes the order" still carries the stale version and is corrected
alongside this.

## 4. The migration plan

**`apps/api/db/cutover/001_v2_cutover.sql`** — additive only, idempotent, no backfill.

It is equivalent to what `apps/api/cmd/migrate` does on its own; it exists so the
change can be *read* before it runs against real money rather than inferred from Go
struct tags. The equivalence was checked, not assumed: the file was applied to a
database built by legacy's migrate, and the result required to be byte-identical to a
fresh v2 install (question 4 above).

**Order on the day:**

1. **Its own day.** Take a dump off the box (`docs/CUTOVER.md` Phase 0), then run
   `001_v2_cutover.sql` against production. v1 reads none of it and keeps running
   normally.
2. **A later day — the backend swap** (`docs/CUTOVER.md` Phase 2). v2 runs against
   the live, un-upgraded contract, and stopping v2 to restart v1 is a real rollback.
3. **Later still — the contract upgrade** (Phase 4), alone and last, per §3. This is
   the only irreversible step, and it closes the v1 rollback.
4. **Afterwards.** `apps/api/cmd/migrate` on every deploy as usual — idempotent, and
   it will find nothing left to do.

Rollback for step 1 is to do nothing: the new tables and columns are unreferenced by
v1. That is what makes it safe to run early, and it is the only part of the cutover
that is genuinely reversible.

### Why step 1 has no data-dependent failure mode

A schema step against a live database normally has exactly one way to fail on data
rather than on syntax: a UNIQUE index whose existing rows already violate it. This
file creates eight indexes, and six are on the four brand-new tables, so they are
trivially empty.

The remaining two are partial unique indexes on the pre-existing `notifications`
table, and they are empty too — for a reason worth writing down. `notifications.type`
in v1 takes exactly four values: `league_completed`, `referral_signup`,
`badge_promotion`, `badges_lost` (legacy `pkg/models/models.go:422-425`).
`league_published` and `streak_at_risk` are **v2-only** types with v2-only emitters,
and legacy emits neither anywhere. Both `WHERE` clauses therefore match zero rows in
a database written by v1.

So the schema step is safe regardless of what production contains, and there is
nothing to inspect or clean up beforehand.

> **Note, 2026-09-01.** The v2-only roster has since grown to FOUR types:
> `match_won` and `match_lost` joined the two above
> (`scheduler/matchmaker.go:emitMatchResults`, per resolved round). The safety
> argument is unchanged — legacy emits none of the four, so both `WHERE`
> clauses still match zero v1-written rows. And the cutover file's two partial
> unique indexes deliberately still cover only `league_published` and
> `streak_at_risk`: they exist to give those emitters' once-only guards
> (`CreateOnce` / `CreateBroadcast`'s bare `ON CONFLICT DO NOTHING`) a
> database-level backstop. The match-result emitters make no at-most-once
> claim — they insert through the plain `Create` path, and re-emission is
> prevented upstream because a resolved round is never re-resolved (the repo's
> score writes are `IS NULL`-guarded). No new index is owed.

*This section previously said the opposite* — that duplicates could have accumulated
because v1 ran without these indexes, with a guard and a de-duplication procedure to
match. That was wrong, and wrong in an instructive way: the "proof" was a fixture
written by hand to violate the index, not data v1 could actually produce. Reviewing
the legacy notification types settled it. The guard is gone.

## 5. What this does not prove

Stated plainly, because a parity document that oversells itself is worse than none.

- **Surface, not behaviour.** §1 proves the two trees *declare* the same things. It
  cannot prove a handler still returns the same value for the same input. The best
  available evidence for that is the 182-test Deno suite — a direct descendant of
  legacy's, whose step list is compared above — but a suite can be edited alongside
  the code it guards, and this comparison catches a *deleted* step, not a weakened
  assertion inside a surviving one.
- **Data shape, not data volume.** §2b exercises the migration against rows written
  by v1's own models, so the representations are production's — but the fixture is
  small. Nothing here measures how long the migration takes, or how it behaves under
  concurrent load, at production row counts.
- **Rate limits are unmeasured against real traffic.** Those five routes are the only
  place where identical input can now produce a different status code. The configured
  limits look generous, but "looks generous" is not a measurement.
- **No production dump was used.** The reference schema was reconstructed from
  legacy's migrate and validated against legacy's committed golden snapshot. That is
  strong evidence, but it is not the same as diffing the real database — if a dump
  becomes available, question 0 should be re-run against it.

## 6. If this needs re-running

The comparison is reproducible from what is in the two repositories, and was built
from these sources:

- **Inventories** — routes from `api/main.go` (verb, path, group prefix, middleware
  chain, handler); store methods from `pkg/store/store.go`; scheduler jobs from
  tickers plus the package functions `scheduler/main.go` calls; chain events from
  `pkg/gateway/gateway.abi` compared by *signature* (identical signatures have
  identical topics, so no keccak implementation is needed); config keys from the
  committed `config/*.example.{yaml,env}`; response shapes from `json:"…"` struct
  tags; e2e steps from `Deno.test` / `t.step` names.
- **Schema** — legacy's `cmd/migrate` and this repo's, run against scratch databases
  on postgres 14.5, compared via `pg_catalog` (columns with `format_type`, NOT NULL,
  defaults; constraints via `pg_get_constraintdef`; indexes via `indexdef`; enum
  labels), excluding the prod-only `schema_migrations` ledger.

Two traps worth knowing if it is rebuilt. Legacy is checked out with
`autocrlf=true` while this repo forces LF, so an un-normalised comparison reports
every line of every file as changed. And two extractor bugs produced phantom losses
on the first pass — a `\s*` indent group that matched newlines (seven config keys
reported lost, all present) and a goroutine pattern matching only bare `go name(`
(the chain indexer itself reported dropped). A harness that invents regressions is
worse than none, because the real ones drown in its noise.
