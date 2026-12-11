# The scheduled-league census

`census.sql` reproduces the shape of the scheduled leagues on the **test
server** (Base Sepolia, chain 84532), measured on 2026-09-09.
See `docs/superpowers/specs/2026-09-09-scheduler-cron-design.md` section 4.

It holds **scheduled leagues only**. No users, no participants, no wallets, no
addresses. League names and public timestamps are the whole content, plus two
`matches` rows that carry no user either.

## What it reproduces, and why each case is here

| Property | The case it covers |
|---|---|
| 208 scheduled leagues | the measured total |
| 46 rows named `Scheduled League $10 - 2026-01-05` | a naming generation with no wave number at all, so it resolves to no job and stays unstamped |
| 151 rows carrying the `'26` season token | the legacy generation |
| 11 rows without it | the rename that caused issue #217 |
| 8 rows at `#93`, sharing one `wave_id` | the wave that was minted twice, which is that issue |
| `Telegram Smoke Test` topping out at `#92` | a name that lags the newest wave. A derivation that reads only the newest wave gives it no job and its history no guard |
| `Degen Summer` present in 68 waves, the others in 27 | production's shape: one league ran alone before the rest joined |
| 70 distinct wave numbers between 1 and 95 | 25 missing, each an outage that crossed a mint |
| two `matches` rows on one finished league | the migration derives the round cadence from match spacing and raises without it |

The per-name maxima are what `SeedNextIndex` is tested against:

| Name | `'26` max | plain max | seeds to |
|---|---|---|---|
| Degen Summer | 93 | 95 | 96 |
| Moonshot League | 93 | 95 | 96 |
| Send It Season | 93 | 95 | 96 |
| Free Money | 93 | 94 | 95 |
| Telegram Smoke Test | 92 | none | 93 |

That last row is the proof case. A seed that reads one prefix returns 0 for it
and mints `#1` beside an existing `#92`, with no `UNIQUE` violation because the
full strings differ.

## It is run-scoped, and that is not optional

Every name carries `{{SUFFIX}}` and every chain id is offset by `{{CIDBASE}}`.
`censusStore` in `census_test.go` replaces both per run, and its cleanup deletes
only the rows carrying that suffix.

Four other integration suites share this database — `TEST_WALLET_DSN`,
`TEST_MIRROR_DSN`, `TEST_ADMIN_DSN` and `TEST_TELEGRAM_DSN` all point at the same
place in `dev/ci-local.sh` — and `go test` runs packages in parallel. A fixture
that truncated `leagues` would break them at random, and `leagues` cascades to
participants, leaderboards and rewards.

`contract_league_id` needs the same treatment for a different reason: it carries
a partial `UNIQUE` index, and this database already holds rows from the local
stack.

## Which tests load it

- `seed_test.go` — the per-name maxima above.
- `differential_test.go` — the old name-equality check against the new
  `(job_id, fire_at)` identity, over the `#93` wave.

## Production is not this shape

Production carries **two** naming generations, not three, and 32 rows rather
than 208. The fixture is deliberately the richer superset, so it exercises cases
production can still reach. The **migration** is validated against production's
shape; see section 4.6 of the design.
