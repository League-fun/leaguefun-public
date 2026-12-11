# Gateway invariants & coverage

> **Status (2026-10-16): this file records the suite before Merkle settlement.**
> The sponsor refund ledger, invariant I9, and `invariant_sponsorLedgerMatchesGhosts`
> no longer exist: a Merkle league refunds sponsors from a published refund list
> (DECISIONS 2026-09-23 #17). The live invariants are the `invariant_*` functions in
> `test/invariant/Gateway.invariant.t.sol`. The figures below are from that earlier run.

Base: `leaguefun-web3` origin/main @ `b020fd8` + the v-next delta (`sponsorLeague`,
sponsor refund ledger, paused `distribute`, league-id correlation).
Invariant suite: `test/invariant/` (Handler-driven stateful campaign, 64 runs x 32
calls, every invariant asserted after every call). Unit/branch coverage:
`test/Gateway.t.sol` + `test/GatewayCoverage.t.sol`. Guard depth and layout are
pinned by `test/Reentrancy.t.sol` and `test/StorageLayout.t.sol` (see below). 119
tests total.

## Invariant table

| ID | Statement (plain English) | Enforcing code (src/Gateway.sol) | Asserting test | Status |
| --- | --- | --- | --- | --- |
| I1 | The contract always holds at least what it owes: active prize pools + unclaimed claimables + referral pool. | `_availableExcess()` L729-732 clamps; liabilities updated at L343, L396, L450-451, L466-467, L488, L663, L694 | `invariant_solvency` | HOLDS |
| I1b | Exact form: balance == liabilities + tracked excess (donations + truncation dust + cancelled **treasury-seed** remainders − rescues − seeds). Nothing leaks untracked. | same as I1; excess consumed at L266-268 (seed), L716 (rescue cap) | `invariant_balanceIdentityExact` | HOLDS — **restated in v-next**, see note below |
| I2 | applyLeague moves exactly `expectedValue` from the player: 5% owner fee (minus the referral carve-out) forwarded to feeRecipient, 95% escrowed to the pool; a free apply (0) moves nothing; sponsorLeague escrows 100%; buyPRO passes through without escrow. | applyLeague L326-361; sponsorLeague L389-405; buyPRO L496-498 | handler `_check`s in `applyLeague`/`applyFree`/`sponsorLeague`/`buyPRO` via `invariant_noPostConditionViolations`; `invariant_feeConservation`; unit `test_applyLeague_pullsFeeAndSplits` | HOLDS |
| I3 | distribute credits exactly floor(prizepool x pct / 10000) per winner; the credited sum never exceeds the pool and truncation dust (< players.length units) becomes rescuable excess, not a locked balance. | distribute L434-451 | handler `_check`s in `distribute`; `invariant_aggregatesMatchGhosts`; `invariant_claimablesMatchGhosts`; unit `test_distribute_roundingDustBecomesExcess` | HOLDS |
| I4 | claim pays exactly the prior claimable and zeroes it (same for claimReferral). | claim L461-469; claimReferral L482-490 | handler `_check`s in `claim`/`claimReferral`; `invariant_claimablesMatchGhosts` | HOLDS |
| I5 | Per-address voucher nonces advance by exactly one per accepted voucher; they never repeat and never decrease (nonce == count of accepted vouchers). | `_verifyVoucher` L187-188 | `invariant_nonceIntegrity`; unit `test_voucher_replayReverts`, `test_voucher_nonceReuseAcrossFunctionsReverts` | HOLDS |
| I6 | League status only moves Active → Completed (distribute) or Active → Cancelled (cancelLeague), never backwards; both transitions check `status == Active` first. | L425-427 + L454; L649-654 | `invariant_leagueStateMatchesGhosts`; unit `test_distribute_twiceReverts`, `test_cancelLeague_reverts` | HOLDS |
| I7 | A referral accrual never exceeds MAX_REFERRAL_BPS (50%) of that entry's owner fee; the referral pool is funded atomically at accrual so it always EQUALS the summed unclaimed referral debt; claimReferral pays exactly the accrued amount. | L306, L340-342, L348-350, L488 | `invariant_referralPoolEqualsOutstanding` (exact), `invariant_referralPoolCoversClaimable` (upstream's >= form), handler `_check`s; `testFuzz_referralAccruesCorrectDebt` | HOLDS — the old base's "unfunded referral liability" weakness is GONE: atomic funding (upstream `ce507cb`) made the previously flagged v4 candidate (pool covers outstanding) a structural property |
| I8 | A league's prizepool storage changes only through applyLeague (+prize), sponsorLeague (+amount), and seeded createLeague (initial); `activePrizepool` stays exactly the sum over Active leagues. | L266-268, L342-343, L395-396, L451, L663 | `invariant_leagueStateMatchesGhosts` (per-league ghost equality), `invariant_activePrizepoolMatchesActiveLeagues`, `invariant_aggregatesMatchGhosts` | HOLDS |
| ~~I9~~ | ~~**(new, v-next)** Every unit sponsored via `sponsorLeague` is recorded against its sponsor, and on cancellation is credited back to that sponsor — never absorbed into rescuable excess. Each sponsor appears once per league; the entry is zeroed as it is credited, so no sponsorship is refundable twice.~~ | ~~sponsorLeague L401-405; cancelLeague L681-694~~ | ~~`invariant_sponsorLedgerMatchesGhosts`; handler `_check`s in `sponsorLeague`/`cancelLeague`; unit `test_sponsorLeague_cancelRefundsPlayersAndSponsor`, `..._cancelRefundsMultipleSponsors`, `..._cancelRefundsSponsorWhoIsAlsoPlayer`, `..._cancelTwiceDoesNotDoubleRefund`, `..._cancelSolvencyIdentityHolds`~~ | REMOVED: Merkle refund lists replace the ledger |

No invariant failed against the real code during the campaigns (64 runs x 32 depth,
2048 calls per invariant, 0 reverts). One upstream repo bug was found while porting,
not an on-chain property: origin/main's own Foundry invariant suite still signs
8-field vouchers (missing `initialPrizepool`) and does not compile there; fixed in
this port.

### I1b restated: the suite used to RATIFY the sponsor-confiscation bug

Before the v-next security fixes, I1b's "tracked excess" term included **cancelled
sponsor remainders**, and `Handler.cancelLeague` implemented that literally:

```solidity
ghostExcess += (pool - refunded); // sponsored/seeded remainder -> excess
```

Because `refunded` counted only player `_contribution`, a cancelled league's sponsored
money flowed into `ghostExcess` — and the invariant then *asserted* that the contract
agreed. That made the High-severity finding a **passing** property: a correct
implementation (one that refunded sponsors) would have FAILED
`invariant_balanceIdentityExact`. The invariant was measuring the bug, not the spec.

What changed:

- `Handler.cancelLeague` now mirrors the fixed contract: it walks the sponsor roster,
  moves each sponsorship into `ghostClaimable[sponsor]`, and adds it to `refunded`.
  Only the **treasury seed** remainder still reaches `ghostExcess` — which is correct,
  since a seed is drawn from contract-owned excess in the first place.
- `Handler.sponsorLeague` maintains a `ghostSponsorContribution` / `_ghostSponsors`
  mirror of the on-chain ledger.
- Two new handler post-conditions: the on-chain sponsorship recorded at sponsor time
  matches the ghost, and every recorded sponsorship is credited back (and its ledger
  entry zeroed) at cancel time.
- New invariant **I9** (`invariant_sponsorLedgerMatchesGhosts`) makes the ledger a
  first-class checked property rather than an implicit consequence of I1b.

Mutation-checked: reintroducing the confiscation (neutralizing the sponsor refund loop
in `cancelLeague`) now fails **12 tests — 5 of them invariants**
(`invariant_balanceIdentityExact`, `invariant_aggregatesMatchGhosts`,
`invariant_claimablesMatchGhosts`, `invariant_sponsorLedgerMatchesGhosts`,
`invariant_noPostConditionViolations`). Before the fix, that same mutation was the
behavior the suite required.

### Pause coverage (v-next)

`distribute` was the only value-moving entry point without `whenNotPaused`, so pause
could not contain a compromised SIGNER. It is now guarded; `test_pause_blocksAllGuardedEntrypoints`
asserts all seven guarded entry points (createLeague, applyLeague, sponsorLeague,
distribute, claim, claimReferral, buyPRO). `cancelLeague` is deliberately left callable
while paused — it moves no tokens out (it only converts escrow into claimables, and
`claim` is paused), and "pause, then cancel" is the expected incident path. That
asymmetry is asserted by `test_pause_cancelLeagueStillAllowedByDesign`. The invariant
handler never pauses, so the campaign is unaffected.

#### Pause freezes claims — ratified (owner decision, 2026-08-18)

Pause means everything stops for user money. The product owner ratified this on
2026-08-18. `claim()` and `claimReferral()` keep `whenNotPaused`.

The opposite design was proposed and REJECTED. v1 `leaguefun-web3` PR #32
("pause() must not freeze credited withdrawals", fixes v1 issue #20, still open
there) drops `whenNotPaused` from both withdrawal paths so credited balances stay
withdrawable during an incident. Do not port that PR. The reasoning: pause exists
to contain a compromised SIGNER, and a compromised SIGNER's goal state IS a
credited balance (`distribute` writes `_claimables`). A pause that freezes
crediting but not withdrawal lets any already-credited theft walk out mid-incident.

The line between frozen and usable:

- FROZEN under pause — every user-facing money path: `createLeague`,
  `applyLeague`, `sponsorLeague`, `distribute`, `claim`, `claimReferral`, `buyPRO`.
- USABLE under pause — admin/ops paths needed to run the incident: `cancelLeague`
  (see above), `rescueTokens` (ADMIN, excess-only by construction), `pause` /
  `unpause`, the two-step upgrade flow (`proposeUpgrade` / `approveUpgrade` /
  `cancelUpgrade`), and the config setters `setFeeRecipient` / `setProPrice`.

The frontend tells users what a pause means for them: core's claim preflight reads
`paused()` and refuses with a "claims are paused, funds are safe" message instead
of letting the send revert with `EnforcedPause`
(`packages/core/src/claim.ts`, `apps/web/src/components/ClaimErrorNotice.tsx`).

### Reentrancy guard depth (test/Reentrancy.t.sol)

Invariants I1/I1b (solvency), I4 (claim pays exactly the prior balance), and I7
(referral pool exactly backs debt) all assume the `nonReentrant` locks actually
hold — otherwise a callback token could double-withdraw or corrupt the
balance-delta read that funds them. This suite proves the guards by installing a
malicious payment token (`ReentrantERC20`, previously vendored but imported by
nothing) at `initialize` and re-entering the Gateway from its ERC-20 `_update`
hook. Five armed cases (`applyLeague` pull, cross-function `claim` during that
pull, `claim` payout double-withdraw, `sponsorLeague` pull, `claimReferral`
payout) each revert `ReentrancyGuardReentrantCall` with no state trace; a
disarmed control proves the mock is otherwise a normal ERC-20. `distribute` is
shown to have no token-reentrancy surface (it moves no tokens), which is why it
is safely not `nonReentrant`. Ported from `leaguefun-web3` PR #51; the dropped v1
`topUpReferralPool` case maps onto `sponsorLeague` (the removal made it moot).

### Storage-layout regression (test/StorageLayout.t.sol)

The in-suite twin of the two CI layout gates (`scripts/check-storage-layout.sh`,
`script/ops/check-layout.sh`). Those gates enforce the append-only PREFIX rule;
this test pins the EXACT current 16-entry layout — count and per-entry (slot,
offset, type, name) read from the compiled `storageLayout` — so a same-slot
retype or a repacking that leaves the prefix intact is still caught. It also
asserts the 14-entry live-mainnet baseline (`deployments/base-mainnet.layout.json`)
is an exact prefix, and that the only appended entries are the two v-next
sponsor-ledger slots (16-17).

## Invariant run config

`foundry.toml`: `[invariant] runs = 64, depth = 32, fail_on_revert = false,
shrink_run_limit = 5000`; `[fuzz] runs = 256`. Handler post-conditions record
violations instead of reverting (fail_on_revert would swallow requires); the
`invariant_noPostConditionViolations` check surfaces them.

## Coverage

Final `forge coverage` on `src/` (interface `IGateway.sol` has no executable code):

```
| File            | % Lines          | % Statements     | % Branches      | % Funcs         |
|-----------------|------------------|------------------|-----------------|-----------------|
| src/Gateway.sol | 95.83% (253/264) | 96.18% (277/288) | 100.00% (60/60) | 100.00% (42/42) |
```

Up from 95.55% / 95.94% / 58 branches / 40 funcs before the v-next security fixes —
every axis at or above the prior level. The two new branches are the sponsor
first-registration guard in `sponsorLeague` and the per-sponsor credit guard in
`cancelLeague`; the two new functions are the `sponsorContribution` / `getSponsors`
views.

Branch and function coverage are 100%. The 11 unhit "lines" are instrumentation
artifacts, not untested code — each sits inside a function the same report proves
executed (nonzero FNDA hits), and each executes unconditionally whenever its
enclosing function/branch runs:

| Line | Code | Why it is provably executed |
| --- | --- | --- |
| 113 | `_disableInitializers()` | constructor: 88 hits; `test_implementation_cannotBeInitialized` only passes because it ran |
| 142-145 | `__AccessControl_init()` etc. | `initialize`: 85 hits; roles/pause state assert their effects |
| 275 | `return leagueId` | `createLeague`: 1400+ hits; returned id asserted == 1 |
| 359 | `if (referralOwed > 0)` (emit guard) | branch table reports both directions taken (100% branches); `ReferralAccrued` asserted via `vm.expectEmit` |
| 609 / 613 | `_pause()` / `_unpause()` | `pause` / `unpause` hits; EnforcedPause reverts prove the state flip |
| 778-779 | `upgradeToAndCall` + `UpgradeApproved` emit | `approveUpgrade` 7 hits; `version() == 2` after the two-step test proves the upgrade executed |

These lose their line hits because coverage instrumentation runs with the optimizer
disabled and `--ir-minimum` (plain `forge coverage` fails to compile this codebase:
the 9-field voucher struct triggers stack-too-deep in `test/invariant/Handler.sol`
without via-ir). `--ir-minimum` is the documented workaround and what CI should use.

## Reproduce

```sh
cd packages/contracts
forge test                        # unit + fuzz + invariant campaign
forge coverage --ir-minimum --no-match-coverage "(script|test)" --report summary
```
