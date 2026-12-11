# pkg/ Simplification & Safety Audit (store + domain packages)

Scope: `pkg/store/`, `pkg/store/gorm/*`, `pkg/models/`, `pkg/leaderboard/`,
`pkg/distribution/`, `pkg/referral/`, `pkg/badges/`, `pkg/notifications/`,
`pkg/coingecko/`, `pkg/gateway/` (non-generated only), `pkg/pgnotify/`.

The code is, on the whole, deliberately structured: repo-per-table is a real
boundary, money-as-decimal-string / big.Int is intentional precision, the
ReferralRepo cross-table exception is documented, and the "pure stdlib-only"
domain packages (referral, badges, leaderboard, distribution) are a genuine
testability win. Findings below distinguish accidental from essential
complexity and never recommend behavior changes.

Comment density is extremely high (the 824-line `store.go` interface is ~80%
comment). That is mostly a feature here — these contracts encode hard-won
idempotency/locking invariants. The findings target *structural* drift risk and
genuinely unused surface, not comment volume.

Ordered by payoff (HIGH → LOW).

---

## 1. Two named constants for the same on-chain `OWNER_FEE_BPS = 500`
**Category:** magic-constant / risky-implicit-invariant
**Files:** `pkg/distribution/distribution.go:14` (`ProtocolFeeBps = 500`),
`pkg/referral/split.go:27` (`OwnerFeeBps = 500`)

The Solidity contract has a single `OWNER_FEE_BPS = 500`. The Go side defines it
**twice** under two different names, in two different packages, each with a
comment saying "mirrors Gateway.sol… if it ever changes, change this in
lockstep." That is a drift trap by construction: a future contract upgrade to
(say) 4% requires editing two unrelated files, and nothing links them. They are
also consumed independently — `distribution.ProtocolFeeBps` in
`api/handlers/participation.go:779` and `referral.OwnerFeeBps` in
`scheduler/sync.go:1251`.

**Simplification:** define the fee bps **once** (e.g. a `pkg/protocol` or reuse
`pkg/gateway`) and have both packages reference it. The blocker the comments
cite is the "stdlib-only" invariant of `pkg/referral` — but a bare
`const OwnerFeeBps = 500` in a tiny leaf package (no third-party imports) would
satisfy that invariant and still be the single source. At minimum, make one
constant an alias of the other so a single edit propagates.
**Risk:** LOW (value is identical today; pure rename/redirect).
**Payoff:** HIGH (kills a financial-correctness drift class for one edit).

---

## 2. Dead / unused exported repo methods on the Store interface
**Category:** dead-code / interface-bloat
**Files:** `pkg/store/store.go` + impls

Confirmed via full-repo grep (excluding tests and the interface/impl files
themselves) that these interface methods have **no production caller**:

- `MatchRepo.GetByLeagueAndUser` (`store.go:422`, impl `match.go:139`) — zero
  callers anywhere (not even tests). The doc comment in
  `api/handlers/participation.go:152` says it was *replaced* by
  `GetResolvedByLeagueAndUser`. Pure leftover.
- `ReferralRepo.GenerateAndAssignCode` (`store.go:560`, impl `referral.go:34`) —
  the public wrapper has no caller; only the internal `generateAndAssignCodeTx`
  (used by `SetInfluencerFlag` and mirrored inline in
  `ClaimBadgeAtomicWithReferralCode`) is live. The exported method + its
  ~10-line idempotence/retry doc block is dead surface.
- `VoucherRepo.GetByDigest` (`store.go:673`, impl `gateway.go:81`) — no
  production caller (only a `panic("not implemented")` fake in a test).
- `ContractEventRepo.Create` (`store.go:690`, impl `gateway.go:128`) — no
  caller; the event-inbox path uses `MarkProcessed`/`IsProcessed`, not `Create`.

Each unused interface method forces every fake/mock in the test suite to stub
it and forces a reader to wonder when it fires.

**Simplification:** delete the four methods (and their impls + any fake stubs).
Each is independently removable.
**Risk:** LOW (verify once more against `api-lib`/scheduler before deleting;
grep was clean).
**Payoff:** HIGH (shrinks the interface a developer must understand; fewer mock
stubs to maintain).

---

## 3. `store.Wave` and `badges.Wave` are duplicate projection structs glued by a manual copy loop
**Category:** model-redundancy / duplication
**Files:** `pkg/store/store.go:186` (`store.Wave{WaveID, EnrollmentEnd}`),
`pkg/badges/badges.go:153` (`badges.Wave{ID, EnrollmentEnd}`),
copy loop at `pkg/badges/streak.go:45-51`.

Two structs hold the same two fields (just renamed `WaveID`→`ID`), and
`ComputeStreak` exists largely to translate one into the other in a hand-rolled
loop. The split is motivated by the "badges is stdlib+models only, store carries
gorm tags" invariant — but `store.Wave`'s only consumer is `WalkStreak` via this
copy, and the field rename is the only real difference, which is itself a small
drift hazard (someone reorders fields).

**Simplification:** either (a) have `WalkStreak` accept `store.Wave` directly and
delete `badges.Wave` + the copy loop, or (b) unify on one struct name with one
field name (`WaveID`) so the loop becomes a no-op slice pass or disappears.
Option (a) keeps badges pure if `store.Wave` is moved to a tag-free leaf, but
even leaving it as-is and just dropping `badges.Wave` removes one struct and one
translation.
**Risk:** LOW.
**Payoff:** MED-HIGH (removes a struct, a copy loop, and a field-name drift seam
on a correctness-sensitive path).

---

## 4. Two near-identical "lock row → decide → write badge (+maybe code)" fat methods
**Category:** fat-method / duplication
**Files:** `pkg/store/gorm/user.go:192` (`ClaimBadgeAtomic`),
`user.go:274` (`ClaimBadgeAtomicWithReferralCode`)

These two methods are ~80% identical: same SELECT FOR UPDATE, same decider
dispatch, same domain-error/no-op/write tri-state, same `pro_via_dev` co-write,
same Returning-clause UPDATE. The second adds only a tail (Pro + no existing
code → inline code-gen loop). The code-gen loop is itself a **third copy** of the
retry pattern in `referral.go:70-101` (`generateAndAssignCodeTx`) — the comment
even says "mirrors referral.go:265-291".

Grep shows `ClaimBadgeAtomic` (the plain variant) still has callers, so both
must stay live — but the *bodies* should share a private helper. As written, a
fix to the lock/decide/tri-state semantics (the exact thing the HI-01 TOCTOU
comment warns about) must be applied in two places and kept byte-identical by
hand.

**Simplification:** extract the shared lock+decide+write into one private
`claimBadgeTx(tx, …, afterWrite func(tx, locked, decision) error)` and have both
public methods call it, passing nil or the code-gen tail as `afterWrite`. Fold
the inline code-gen loop into a single shared helper alongside
`generateAndAssignCodeTx` so there is exactly one retry loop in the package.
**Risk:** MED (transactional core; needs the existing claim/Pro integration
tests green).
**Payoff:** HIGH (collapses the most-duplicated, most-invariant-laden code in
the package into one place).

---

## 5. Repeated "find-one-or-NotFound" boilerplate via `gorm.G[...].Limit(1).Find` + len check
**Category:** duplication
**Files:** `user.go:22-32`, `league_participant.go:55-69`, `reward.go:31-45`,
`referral.go:108-125`, `match.go:93-107`, `league.go:62-73`, `league.go:127-152`
(and the alternate `.First(&x)` style scattered elsewhere).

There are at least **two** competing idioms for "fetch one row, translate empty
to `gorm.ErrRecordNotFound`":
1. `gorm.G[T](db).Where(...).Limit(1).Find(ctx)` then `if len(out)==0 { return
   …, ErrRecordNotFound }` (user, reward, league_participant, match, referral).
2. plain `.First(&x)` which already returns `ErrRecordNotFound` (pending_league,
   voucher, pro_purchase, notification, chain_sync — all in `gateway.go`).

The `Limit(1).Find + len` dance reimplements what `First` does natively, in 6+
places, each ~8 lines. Mixing the two idioms also makes a reader unsure whether
a method can return a zero-value-without-error.

**Simplification:** add one generic helper (e.g.
`firstOrNotFound[T](db, ctx, conds…) (T, error)`) or simply standardize on
`.First`/`.Take` (which already yields `ErrRecordNotFound`) and delete the
hand-rolled length checks. Pick ONE idiom repo-wide.
**Risk:** LOW (behavior-preserving; `First` returns the same sentinel callers
already branch on via `IsErrNotFound`).
**Payoff:** MED-HIGH (removes a recurring 6-8 line pattern and a real
"zero-value vs error" footgun).

---

## 6. Wallet-lowercasing repeated as raw SQL `LOWER(...) = LOWER(?)` at ~8 call sites
**Category:** duplication / risky-implicit-invariant
**Files:** `reward.go:80,100,147`, `league.go:177`, `pro_purchase.go:49,83`,
`gateway.go:55,96,114` (`LOWER(wallet_address) = LOWER(?)`).

Case-insensitive wallet matching is a load-bearing invariant (mixed-case
checksum addresses vs stored lowercase). It is currently enforced by
remembering to wrap **both sides** in `LOWER()` in every hand-written WHERE. Miss
it once and a claim/sum/dedup silently fails to match. This is exactly the kind
of implicit invariant the task asks to make "hard to get wrong."

**Simplification:** introduce a single boundary helper, e.g.
`whereWalletEq(q, col, wallet)` (or a typed `Wallet` string that normalizes on
construction) so the lowering lives in one place. Even a documented constant
predicate string referenced everywhere reduces the miss surface.
**Risk:** LOW-MED (must preserve the functional-index match noted in the reward
comments — the helper should keep `LOWER(col) = LOWER(?)` form to hit the
migration-004 index).
**Payoff:** MED-HIGH (turns a "remember to LOWER both sides" rule into a typed
guarantee).

---

## 7. `League` vs `PendingLeague` structs are duplicated field-for-field; promotion is a manual 14-field copy
**Category:** model-redundancy / fat-method
**Files:** `pkg/models/models.go:68` (League) vs `:111` (PendingLeague);
manual copy in `league.go:223-238` (`ConfirmFromPending`).

The two structs share ~12 identical columns; the inline comment at
`models.go:106` already acknowledges the duplication and explains the
composition trade-off (rejected for ergonomics). The bigger cost is the
**field-by-field copy** in `ConfirmFromPending`, which the comment notes "mirrors
the inline construction at sync.go:350-364" — i.e. the same copy exists in **two**
places. Add a column to leagues and you must update three sites (both structs +
two copies) with no compiler help; a missed field silently drops data on
promotion (SuperSubs/WaveID were both retrofit hazards here, per their comments).

**Simplification:** keep the two structs (the ergonomic argument stands) but add
one `func (p PendingLeague) ToLeague(contractID uint64) League` method and call
it from both `ConfirmFromPending` and the scheduler `handleLeagueCreated`. The
copy then lives once and adding a field is one edit.
**Risk:** LOW (mechanical extraction; covered by league-promotion tests).
**Payoff:** MED-HIGH (removes a silent-data-loss drift class on the
pending→confirmed seam).

---

## 8. `LeagueParticipantRepo.Exists` is implemented as a full-row fetch
**Category:** fat-method / duplication
**File:** `pkg/store/gorm/league_participant.go:17-25`

`Exists` calls `GetByLeagueAndUser` (which SELECTs the whole participation row
incl. text[] arrays + jsonb swap_events) just to check presence, then maps
`ErrRecordNotFound`→`false`. Every other repo's existence check is a cheap
`Count` (`ExistsByName`, `CountByLeague`, `ProPurchase`, `Reward.ExistsBy*`).
This one over-reads and couples two methods.

**Simplification:** make `Exists` a `SELECT 1 … LIMIT 1` / `Count > 0` like the
sibling existence checks, decoupling it from `GetByLeagueAndUser`.
**Risk:** LOW.
**Payoff:** MED (consistency + avoids hydrating arrays/jsonb for a boolean).

---

## 9. `IsLeagueWin` is a one-line wrapper used in one place
**Category:** dead-code / naming
**Files:** `pkg/distribution/winners.go:36`, sole non-comment caller
`pkg/store/gorm/leaderboard.go:96`.

`IsLeagueWin(rank, w) { return rank <= w }` is a "thin helper for readability"
with exactly one live call site. It adds a public symbol + doc block to save
five characters. Not harmful, but it is surface for no reuse.

**Simplification:** inline `row.Rank <= w` at the single call site and delete the
function, OR leave it — borderline. Listed for completeness; lowest priority.
**Risk:** LOW.
**Payoff:** LOW.

---

## 10. `TotalVolume` return-unit / column-unit mismatch is a latent invariant trap (not a bug)
**Category:** risky-implicit-invariant
**Files:** `store.go:80` (doc says "entry_fee is in cents of euros"),
`models.go:78` (League.EntryFee doc: "EUR cents (2 decimals)"),
impl `user.go:162` sums `leagues.entry_fee`.

`entry_fee` is a money quantity stored as a bare `uint` with the "EUR cents"
meaning living only in comments. `TotalVolume` returns `uint64` of summed cents.
Nothing type-distinguishes "cents", "atomic token units" (the decimal-string
`prize_pool` / `amount_usdt` fields), and plain counts — they are all ints/uints
or strings. This is the model-redundancy/"string-typed money" concern: the
*unit* is an unenforced convention.

**Simplification (low-risk slice):** at minimum, name the unit at the type level
for the EUR-cents money — e.g. a `type EURCents uint` used by `EntryFee` and
`TotalVolume` — so a future caller can't accidentally add cents to atomic units.
A full money-type overhaul is out of scope and risky; flagging the seam.
**Risk:** MED (touches model field type + callers).
**Payoff:** MED (documents+enforces a unit that is currently comment-only).

---

## Non-findings (deliberately NOT recommending change)

- **Repo-per-table split / 16-repo Store interface** — essential boundary;
  matches the two-table pending/confirmed DB pattern. Not bloat.
- **ReferralRepo owning users.referral_* across tables** — documented exception
  (D-08); the alternative (cross-repo tx orchestration) is correctly rejected.
- **Money as decimal string / big.Int (`prize_pool`, `amount_usdt`,
  `expected_value`, ProPurchase.Amount)** — required for uint256 precision; do
  not "simplify" to int64.
- **calculateScoreV1 frozen byte-for-byte** — intentional for in-flight legacy
  leagues; the `ScoringVersion` dispatch is the right shape.
- **ComputePowerLawBps length + comments** — a faithful port of a validated
  prototype with panic-guarded invariants and a regression test pinning
  Hamilton residual allocation. Essential complexity, well-fenced.
- **Heavy doc comments on store.go** — encode idempotency/locking contracts that
  would otherwise be tribal knowledge. Keep.
- **`pkg/coingecko`** — self-contained external client; local constants, no
  cross-package duplication. Clean.
- **`Alpha = 0.65`, badge multipliers/thresholds, `OwnerFeeBps` magnitudes** —
  each defined once in its proper home (the fee bps is the ONE exception, see
  Finding #1).
