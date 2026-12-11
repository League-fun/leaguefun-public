# Costing the pending/confirm collapse

**Verdict: partial collapse, and not yet.** The proposed target shape — "create
the real row when the event arrives, delete the pending tables" — cannot be
built. The events do not carry the data the rows are made of. What the
correlation id actually retired is the *heuristic recovery path*, not the
staging tables. That path is ~250 lines, is already marked for deletion in its
own doc comment, and cannot be removed until the mainnet contract upgrade has
landed. Everything else on the list is a bigger, riskier change than it looks.

This note costs the thesis honestly and recommends against most of it.

---

## 1. The premise is half right

The thesis says the machinery exists because the backend could not tell which
on-chain league belonged to which request. That is true, and it is fixed. The
voucher signs the pending league's UUID as a uint256
(`apps/api/pkg/gateway/voucher.go:163-168`), the contract echoes it back as
`voucherLeagueId`, and the handler reverses the encoding losslessly to a primary
key (`apps/api/scheduler/sync.go:1270-1277`, consumed at `sync.go:1290-1317`).
That path involves no guessing. The doc comment says so plainly
(`sync.go:1151-1157`).

But correlation was never the only job. The pending tables are also the only
place the off-chain payload lives between the API call and the event. Read the
three event structs:

| Event | Fields | Source |
|---|---|---|
| `LeagueCreated` | `leagueId`, `creator`, `voucherLeagueId` | `apps/api/pkg/gateway/gateway.go:2495-2500` |
| `PlayerApplied` | `leagueId`, `player`, `fee`, `prizePoolContribution` | `apps/api/pkg/gateway/gateway.go:3082-3088` |
| `ProBought` | `buyer`, `amount` | `apps/api/pkg/gateway/gateway.go:3383-3387` |

Now read what the rows hold. `PendingLeague`
(`apps/api/pkg/models/models.go:159-184`) carries name, entry code, creator
user id, a four-timestamp enrollment window, entry fee, up to 200 supported coin
ids, league type, sponsor amount, super-subs and wave id. `LeagueCreated`
carries none of them. `PendingLeagueParticipant`
(`apps/api/pkg/models/models.go:268-280`) carries captain, four players, three
reserves and the Privy user id. `PlayerApplied` carries none of them.
`PendingProPurchase` (`apps/api/pkg/models/pro_purchase.go:17-25`) carries the
user id. `ProBought` carries only a wallet.

The chain is the source of truth for **money**. It is not the source of truth
for anything else in this product. The pending tables are not a two-phase commit
over data the chain already has — they are the staging buffer for data the chain
has never seen. Delete them and the event arrives naming a row whose contents
nobody kept.

So the collapse, correctly stated, is not "delete the pending tables". It is
"merge them into their confirmed counterparts behind a nullable
`contract_league_id` and a status flag". That is a real simplification with a
real price. It is costed in §7.

---

## 2. What each pending table actually buys

### `pending_leagues`

**Buys 1 — payload staging.** As above. Survives the collapse only as a merged
row; nothing replaces it if it is deleted outright.

**Buys 2 — name uniqueness across the in-flight set.** `leagues.name` and
`pending_leagues.name` each carry their own UNIQUE index
(`models.go:108`, `models.go:161`). `HandleCreateLeague` checks both in
sequence (`apps/api/api/handlers/leagues.go:972` then `:988`) and treats the
racing UNIQUE violation as a 409-and-retry (`leagues.go:1132-1136`). The
scheduler does the same two-table check before broadcasting a scheduled league
(`apps/api/scheduler/leagues.go:584-599`, and again in the wave-resume scan at
`leagues.go:234-242`). *Survives the collapse, and improves:* one table means
one UNIQUE index instead of two indexes plus an application-level sequence with
a race window.

**Buys 3 — scheduler idempotency across ticks.** `leagues.go:592-599` is the
guard that stops a repeated scheduler tick minting a second on-chain league for
the same wave slot. It reads `pending_leagues`, because between broadcast and
promotion there is no `leagues` row to read. *Survives the collapse* against the
merged row. Delete the pending table without a merged replacement and this guard
silently stops working — every tick re-broadcasts, and each re-broadcast spends
real gas and, on sponsored waves, real treasury.

**Does NOT buy: slot reservation.** There is no capacity limit anywhere — no
`max_participants` column, no cap in `Gateway.sol`. A league cannot fill.

**Does NOT buy: entry-code uniqueness.** There is no UNIQUE index on
`entry_code` in either table; `post_migrate.sql:25-27` and `:49-51` are CHECK
constraints on presence and format only. Collisions are tolerated and resolved
at read time with a 409 (`leagues.go:339-349`).

### `pending_league_participants`

**Buys 1 — the team.** `promotePlayerApplied` reads captain, players and
reserves off the pending row and copies them into `league_participants`
(`sync.go:1569-1586`). This is the whole reason the row exists. There is no
substitute short of putting the team on-chain.

**Buys 2 — the wallet→user binding for this join.** `PlayerApplied` names a
wallet. The pending row is what maps it to a Privy DID
(`sync.go:1569`, `:1578-1586`).

**Buys 3 — join idempotency.** `HandleJoinLeague` branches on the pending row's
existence (`leagues.go:754-795`); the replay branch re-hands the same voucher
and takes the wallet from the stored row rather than the request body, so a
retry cannot smuggle a different team or wallet (`leagues.go:760-762`,
`:788-795`).

**Buys 4 — disambiguation evidence on the nine corrupted rows.** When
`GetByContractID` returns `ErrAmbiguousContractID`, the self-healing branch
picks the candidate league where *this wallet has a pending participation*
(`sync.go:1483-1548`). The pending row is the only unambiguous evidence
available. This buy expires when the duplicate rows are cleaned up, not before.

**Does NOT buy: slot reservation.** Same as above — no capacity anywhere. And
the FK points at `leagues(id)`, not `pending_leagues`
(`apps/api/cmd/migrate/post_migrate.sql:43`), so you can only stage a join
against an already-confirmed league. There is no window in which a league could
"fill up" between voucher issuance and submission, because there is no fill.

### `pending_pro_purchases`

**Buys — the only wallet→user binding that exists for `buyPRO`, and the UNIQUE
is what makes it unambiguous.**

The UNIQUE index is on `lower(wallet_address)`
(`post_migrate.sql:88`), enforced as `INSERT … ON CONFLICT DO NOTHING` at the
repo boundary (`apps/api/pkg/store/gorm/pro_purchase.go:24-38`). It exists
because `ProBought(buyer, amount)` carries no user id at all, and the scheduler
resolves the buyer by `SELECT … FOR UPDATE` on the pending row
(`pro_purchase.go:76-84`, called from `sync.go:2195-2215`). Two open pending
rows for one wallet would make that resolution a coin flip on somebody's money.
The handler's 409 branch is explicit about this: same user reuses the row,
different user gets blocked, "so we never mis-attribute their in-flight
purchase" (`apps/api/api/handlers/pro.go:128-147`).

**The correlation-id argument does not reach this table at all.** `buyPRO` is
not voucher-gated — it is a direct user call after `approve`, and
`pkg/gateway/voucher.go:24-34` says so in as many words. There is no voucher, so
there is no UUID to sign, so there is nothing for the event to echo back.

Could `users.wallet_address` replace it? No. That column is nullable,
best-effort, and backfill-only (`models.go:42-49`; the join only sets it when
NULL, `leagues.go:906`), and it carries **no unique index** — the only index on
it is a partial index over the NULL case (`post_migrate.sql:94`).
`UserRepo.GetByWallet` is a `Limit(1)` over a non-unique predicate
(`apps/api/pkg/store/gorm/user.go:333-344`). Resolving a payment through it
would be exactly the "pick a plausible row" pattern that corrupted nine leagues.

**This table does not collapse. Nothing replaces it.**

---

## 3. If the user never submits the transaction

Today: the pending row is orphaned and the TTL sweeper reaps it once its voucher
can no longer be redeemed — `now - (voucherValidity + 15m)`
(`apps/api/scheduler/cleanup.go:21-30`, swept at `:39-60`).

Under a merge-into-main collapse: the orphan is a row in `leagues` or
`league_participants` with a NULL `contract_league_id`, and something still has
to reap it. The sweeper does not disappear; it changes its `WHERE` clause. **This
is not an argument for the collapse.** It is neutral at best and slightly
negative — a stale row in the live table is more dangerous than a stale row in a
side table, because every reader now has to remember to exclude it.

Under a literal "delete the pending tables" collapse there is genuinely nothing
left behind, and the sweeper genuinely dies. But that shape is unbuildable for
the reasons in §1.

One real cost the sweeper already imposes: it can reap a pending row whose
transaction is slow, and then the correlation id resolves to nothing. The
handler refuses to guess and logs for manual reconciliation
(`sync.go:1291-1305`). That is the correct behaviour and the comment names the
nine corrupted ids as the reason. It is also a genuine data-loss window that a
merged row with no TTL would not have.

## 4. If the event never arrives

Today the pending row is the durable record of intent, and the front end holds a
second copy (`packages/core/src/join/machine.ts:271-281` persists before the
first wallet prompt). If the indexer is down, the row waits; the sweeper only
reaps it after the voucher expires, so a slow indexer plus a fast sweep can lose
the intent. If the RPC is down the sync cursor simply does not advance
(`sync.go:1131`), and catch-up replays the log later — the pending row is still
there and the promotion happens late.

Losing the intent is **acceptable for money and not acceptable for payload**.
The money is on-chain regardless. But the team a user drafted is not, and if the
row is reaped before the event lands, `promotePlayerApplied` finds nothing and
logs "No pending participation found" (`sync.go:1571-1574`) — the user paid and
has no team. That failure mode exists today and the collapse does not change it
either way. It is worth a separate issue; it is not an argument about pending
tables.

The reorg case is already handled by the dedup inbox rather than by the pending
row (`contract_events`, §6).

## 5. The confirm UX

**The participation long-poll already waits on row existence, not on
promotion.** `HandleAwaitParticipationConfirm` calls
`LeagueParticipant().Exists` and nothing else (`leagues.go:633`, polled again at
`:659`). It never touches a pending table. It survives any collapse
**unchanged**.

`createJoinFlow` therefore needs no changes at all. Its confirm loop is six
attempts against `confirmParticipation`, folding 408 into "not yet"
(`packages/core/src/join/machine.ts:413-436`, `CONFIRM_ATTEMPTS` at `:154-155`,
408-folding in `packages/core/src/api/client.ts:264-269`). The resume rule
already knows the confirm step needs no live voucher
(`machine.ts:208-219`), and `AlreadyInLeague` already falls through to the
confirm poll rather than failing (`machine.ts:404-410`). Nothing in that file
knows the pending table exists.

**The viem-receipt alternative is a downgrade.** Watching your own receipt tells
you the transaction mined. It does not tell you the backend has written your
team, which is the thing the UI is actually waiting for. You would replace one
long-poll with a receipt watch *plus* a poll for the same row, and lose the
`pg_notify` fast path. Do not do this.

The league confirm poll is the only one that reads a pending row, and only as a
denial-of-service gate: an outsider on a private league is 404'd immediately
instead of holding a 30-second goroutine (`leagues.go:432-454`). Against a
merged table that gate reads the unconfirmed `leagues` row instead — same
behaviour, one less table. Worth noting that `confirmLeague` has **no production
caller**: `apps/web/src` contains no create-league UI and no `confirmLeague`
call; the only callers are `apps/api/tests/`. Both the create-league endpoint
and its confirm poll are test-only surface in this repo today.

## 6. `vouchers`, `contract_events`, `chain_sync_state`

**`contract_events` — stays. Load-bearing.** It is the exactly-once inbox. Its
UNIQUE `(tx_hash, log_index)` is claimed inside the same transaction as the
handler's money writes (`processOnce`, `sync.go:2131-2144`; repo at
`apps/api/pkg/store/gorm/gateway.go:147-158`). The interface doc is explicit
that this is what upgrades the handlers from "idempotent, replayed at least
once" to genuinely exactly-once (`apps/api/pkg/store/store.go:1013-1028`). The
payload column is a stub `"{}"` (`sync.go:2110-2118`) — the row exists for its
key. This is not a pending table and is not adjacent to one.

**`chain_sync_state` — stays. Load-bearing.** Single-row cursor, read at
`sync.go:140`, `:972`, `main.go:49`, advanced at `sync.go:441` and `:1131`.
Without it every restart re-scans from genesis. Not a pending table either.

**`vouchers` — stays, but the thesis is right that it is doing less than it
looks.** Every read:

| Site | Purpose | Load-bearing? |
|---|---|---|
| `leagues.go:772-784` | join replay: re-hand the identical voucher | UX, not safety |
| `leagues.go:995-1010` | create replay **and ownership proof for the name** | **Yes, today** |
| `sync.go:1309-1314` | find the digest to mark consumed | No — miss is logged and ignored |
| `sync.go:1415-1422` | legacy calldata heuristic | Legacy path only |
| `sync.go:2096-2103` | legacy creator heuristic | Legacy path only |
| `sync.go:1633-1638` | mark apply voucher consumed | Best-effort tail |

Two observations.

`consumed_at` is **not** the replay protection. The contract's monotonic nonce is
(`voucher.go:132-141`). Two vouchers issued for the same nonce cannot both land;
the second reverts `InvalidNonce`. So the replay branches are a courtesy that
avoids a wasted wallet prompt, not a safety property. Re-issuing on every call
would be sound.

The one genuinely load-bearing read is `leagues.go:995-1010`, where "holds an
unconsumed createLeague voucher scoped to this pending league + wallet" is used
as *proof of ownership of the pending name*. That is an odd thing to prove with
a voucher when `pending_leagues.creator_user_id` is right there
(`models.go:163`, set from the JWT at `leagues.go:1118`). Replacing that check
with a direct `creator_user_id` comparison is ~15 lines, removes an
authorization decision from an audit table, and is worth doing **independently of
any collapse**.

After that change and after the legacy path is deleted, `vouchers` is: one
consume-marking write, one replay read, and forensics. It could then be reduced
to an append-only audit table with no reads. Keep it — vouchers are the
authorization artefact for money movement and a signer-key incident needs the
ledger (`docs/KEYS.md`). But it is no longer structural.

## 7. Migration path

Any collapse has rows in flight at deploy. The shapes differ enormously in cost.

**Shape A — merge pending into main (the real collapse).**

1. Additive migration: `leagues.contract_league_id` is already nullable
   (`models.go:138`); add nothing there. Add `league_participants.confirmed_at`
   nullable. AutoMigrate handles both (`apps/api/cmd/migrate/main.go:1-12`).
2. Backfill: `INSERT INTO leagues SELECT … FROM pending_leagues` and the same
   for participants, leaving `contract_league_id`/`confirmed_at` NULL. Explicit
   SQL in `db/migrations/` — AutoMigrate is additive-only and cannot do this.
3. **Audit every read.** 37 `League()` call sites and 23 `LeagueParticipant()`
   call sites outside tests, plus 18 raw GORM queries in
   `pkg/store/gorm/`. Each must decide whether it wants confirmed rows only.
   Enforce it at the repo layer, not per-caller.
4. Deploy the readers *before* the backfill, so an unconfirmed row can never be
   visible to a reader that has not been taught to exclude it.
5. Rewrite `ConfirmFromPending` (`apps/api/pkg/store/gorm/league.go:197-267`)
   as an UPDATE, and `promotePlayerApplied` (`sync.go:1566-1650`) likewise. The
   `ToLeague` mapper (`models.go:194-213`) and one of the two duplicate structs
   disappear — that is the real prize.
6. Retarget the sweeper's `WHERE` (`cleanup.go:39-60`); it does not die.
7. Drop `pending_leagues` / `pending_league_participants` only after the sync
   cursor is provably past the deploy block on every network.

`pending_pro_purchases` does not participate. It has no confirmed counterpart to
merge into — `pro_purchases` is keyed by `tx_hash`, which the pending row does
not have.

**Shape B — delete the legacy heuristics only.** No data migration. Gate on the
cursor: delete `recoverPendingFromTxWithClient` (`sync.go:1356-1423`),
`recoverPendingByCreator` (`sync.go:2094-2104`), PATH 2 in `handleLeagueCreated`
(`sync.go:1226-1258`), and the legacy topic machinery
(`apps/api/scheduler/gatewaylogs.go:57-75`, `:206-218`). The code already
carries the deletion instruction and its precondition
(`sync.go:1166-1171`).

---

## 8. Recommendation

**Do a partial collapse, after mainnet, in this order.**

### Blocked on the mainnet upgrade

The deployed mainnet contract still emits the 2-arg
`LeagueCreated`. **The correlation id does not exist on mainnet today.** Until
the upgrade lands and the cursor is past the upgrade block on every network, the
heuristics are the only recovery path in production, and the premise of this
whole thesis is a property of a contract that is not deployed. Nothing here can
start before that.

### Do now (independent of everything else)

- Replace the voucher-as-ownership-proof at `leagues.go:995-1010` with a
  `creator_user_id` comparison. ~15 lines. Removes an authorization decision
  from an audit table.

### Do immediately after the cutover — Shape B

- Delete the legacy topic and both heuristic recovery paths. **~250 lines
  deleted, zero migration, no behaviour change on the current contract.** The
  code has been asking for this since it was written. This is the entire
  correlation-id dividend, and it is the part of the thesis that is unambiguously
  right.

### Consider later, on its own merits — Shape A

- Merging pending into main is a genuine simplification: it kills the duplicate
  `League`/`PendingLeague` structs, the `ToLeague` mapper and its documented
  forgotten-field hazard (`models.go:186-193`), one of two name UNIQUE indexes,
  and `ConfirmFromPending`'s insert-and-delete dance.
- **Size: ~1,200–1,800 lines touched across ~12 files, 60 call sites to audit, a
  destructive migration, and a full re-run of the integration suite. Call it one
  to two weeks.** It does not delete the sweeper, does not delete the long-poll,
  does not delete `pending_pro_purchases`, and does not delete `vouchers`.
- Judge it as a schema-hygiene project, not as a correlation-id dividend. The
  correlation id is not why it is possible and does not make it safer.

### Do not do

- Do not delete `pending_pro_purchases`. `buyPRO` is not voucher-gated
  (`voucher.go:24-34`) and `users.wallet_address` is not unique
  (`user.go:333-344`). There is no replacement.
- Do not replace the confirm long-poll with a client-side receipt watch. The
  receipt does not answer the question the UI is asking.
- Do not touch `contract_events` or `chain_sync_state`.

### The riskiest part

Shape A's step 3. Moving unconfirmed rows into `leagues` and
`league_participants` means every existing reader — listings, the visibility
predicate, leaderboards, matchmaking, prize distribution, the reward mapper —
inherits rows that do not exist on-chain. One missed `WHERE contract_league_id
IS NOT NULL` puts a league that was never created into a listing, or a
participant who never paid into a prize distribution. `handlePrizeDistributed`
already refuses to write partial rewards when a wallet has no participant row
(`sync.go:1763-1773`); the inverse — a participant row with no on-chain
application — has no such guard, because today it cannot happen.

That is the same failure class as issues #83/#111: a row that looks legitimate
to a reader that cannot tell it apart. The correlation id fixed *identification*.
It does nothing about *visibility*. A collapse done for the sake of tidiness
would reintroduce, at a different layer, the exact hazard the last one cost nine
production rows to close.
