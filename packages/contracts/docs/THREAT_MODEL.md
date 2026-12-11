# Gateway Threat Model

Attack vectors considered for `src/Gateway.sol` and how each is mitigated **in this contract**.
Every mitigation names the enforcing function so it can be checked against source. Where a vector
corresponds to a tracked hardening issue, the issue number is noted; see also the trust model and
accepted behaviors in the repo-root `SECURITY.md`.

This was adapted from `leaguefun-web3`'s threat model and **re-verified against this repo's
Gateway**. That PR-stack contract had reinitializers, a `setPaymentToken`, a `topUpReferralPool`,
an `initializeV4` aggregate-migration, and a per-league player cap; this Gateway has none of those,
adds Merkle-settlement leagues with `sponsorLeague`, and freezes withdrawals under pause. Rows that no
longer described this contract were corrected (2, 5, 8, 11, 12, 13) and rows were added for the
sponsor paths (14, 15) and the Merkle settlement path (16). Each such change is called out inline.

Contract stack: `Initializable`, `AccessControlUpgradeable`, `UUPSUpgradeable`,
`PausableUpgradeable`, `ReentrancyGuardUpgradeable`, `EIP712Upgradeable`, OZ `ECDSA`, `SafeERC20`.

## Summary

| # | Vector | Mitigation (function) | Issue / status |
|---|---|---|---|
| 1 | Reentrancy | CEI + `nonReentrant`; balance-delta reads guarded | mitigated |
| 2 | Unprotected reinitializers | **no reinitializers exist** — single atomic `initialize` | closed by design (web3 #1, #12) |
| 3 | Upgrade hijack / bricking | two-step propose→approve; `proxiableUUID` check; `_authorizeUpgrade` reverts | mitigated (web3 #13) |
| 4 | Fee-on-transfer under-collateralization | balance-delta accounting in `applyLeague` + `sponsorLeague` | mitigated (web3 #8) |
| 5 | Gas-DoS via unbounded loops | Merkle settlement loops over no players; legacy leagues are the only loops left, at 23 players at most | mitigated since 2026-10-22 (issue #201) |
| 6 | Voucher replay & signature malleability | EIP-712 + nonce + deadline + OZ ECDSA | mitigated |
| 7 | Voucher front-running / misuse | caller-, selector-, and (apply) leagueId-bound vouchers | mitigated |
| 8 | Token stranding on token switch | **no `setPaymentToken`** — token immutable after init | closed by design (web3 #3) |
| 9 | Permanently locked funds | bounded `rescueTokens` (excess-only) | mitigated (web3 #9) |
| 10 | Unfair refund on cancel | legacy: refund by recorded contribution; Merkle: refund list rebuilt from join and sponsorship events | mitigated (web3 #37) |
| 11 | Referral pool insolvency | referral debt auto-funded from owner fee at accrual | mitigated (web3 #10) |
| 12 | Migration of new aggregates | **N/A — fresh deploy, aggregates start at zero** | not applicable |
| 13 | Frozen withdrawals under pause | **intended: pause DOES freeze claims** (ratified 2026-08-18) | by design (web3 #32 rejected) |
| 14 | Sponsor confiscation on cancel | `LeagueSponsored` is the refund record; the pool stays escrowed until the refund list | trusted to SIGNER (live since 2026-10-22) |
| 15 | Reentrancy on sponsor money path | `sponsorLeague` is `nonReentrant`; cancel moves no tokens | mitigated (live since 2026-10-22) |
| 16 | SIGNER chooses the Merkle settlement | `publishSettlement` bounds the total by the pool; the rest goes to excess | trusted to SIGNER (DECISIONS 2026-09-23 #17) |

---

## 1. Reentrancy

**Threat.** A malicious or callback-capable ERC-20 (e.g. ERC-777-style hooks) re-enters a
fund-moving function to double-withdraw or corrupt accounting.

**Mitigation.** Every external function that moves tokens into or out of escrow is `nonReentrant` **and** follows
Checks-Effects-Interactions:

- `claim` / `claimReferral`: zero the caller's balance (`_claimables[msg.sender] = 0`,
  `_referralClaimable[msg.sender] = 0`) *before* `safeTransfer`. `nonReentrant`.
- `applyLeague`: `nonReentrant`. It reads a **balance delta** (`balanceOf` after − before around
  `safeTransferFrom`) to credit only funds that actually arrived. That read is only trustworthy if
  no other balance-increasing path can execute mid-call, so `sponsorLeague` — the other entry point
  that pulls tokens in — is **also** `nonReentrant`. (v1 named `topUpReferralPool` here; that
  function no longer exists, and `sponsorLeague` now plays its role.)
- `sponsorLeague`: `nonReentrant`, same balance-delta pattern.

Four functions that move the token or read its balance are deliberately not `nonReentrant`:
`buyPRO`, `createLeague`, `createLeagueV2` and `rescueTokens`. The token is immutable after `initialize` (row 8). So a token change means a
new proxy, and that proxy must revisit these exceptions:

- `buyPRO` moves tokens, but straight from the caller to `_feeRecipient`. It writes no Gateway
  state, so a re-entry has nothing to corrupt.
- `createLeague` and `createLeagueV2` move no tokens. A seeded create reads `_availableExcess()`.
  During an `applyLeague` or `sponsorLeague` pull, the balance already holds the incoming amount.
  The liability is not booked yet, so a re-entry reads an overstated excess. Two facts close
  this. First, the deployed payment token (USDC) has no transfer hooks. Second, the backend signs
  a seeded voucher (`initialPrizepool > 0`) only for its own scheduler wallet
  (`apps/api/scheduler/createvoucher.go`). The player-facing create handlers sign a seed of 0.
  So a re-entering token contract cannot hold a seeded voucher.
- `rescueTokens` sends only the excess, and that read has the same in-flight overstatement. It
  is safe for a different reason: only `DEFAULT_ADMIN_ROLE` can call it, which is the Safe.

Proven by `test/Reentrancy.t.sol`: a malicious payment token (`ReentrantERC20`) re-enters from its
ERC-20 `_update` hook against `applyLeague`, `claim`, `claimReferral`, `sponsorLeague`, and `claimSettlement`; every
case armed against a guarded function reverts `ReentrancyGuardReentrantCall` with no state trace. Two cases pin the
`createLeague` exception: an unseeded re-entry books nothing, and a seeded one books a seed the
deposit cannot cover. `distribute` moves no tokens
(it only credits `_claimables`), so it has no token-reentrancy surface and is safely not guarded.

## 2. Access control / reinitializers (web3 #1, #12)

**Threat.** OZ `reinitializer(N)` stays callable by anyone until the version gate is consumed. An
unguarded reinitializer lets a front-runner call it in the window after deployment/upgrade and
seize whatever it seeds — e.g. grab `MAINTAINER_ROLE`.

**Mitigation — corrected from v1.** This Gateway has **no reinitializers at all**. `initialize` is
a single atomic `initializer` run once at proxy construction (no `initializeV2/V3/V4`). The
reinitializer attack surface is therefore closed by construction, not merely guarded. This is a
direct response to the 2026-07-01 incident, when an earlier version's unprotected
`initializeV2`/`initializeV3` let an attacker seize `MAINTAINER_ROLE` via Multicall3 on the (now
retired) mainnet proxy. The in-source note above `initialize` requires any future reinitializer to
be `onlyRole(DEFAULT_ADMIN_ROLE)` and removed in the next upgrade.

## 3. Upgrade safety — hijack, skip, and bricking (web3 #13)

**Threat.** (a) A single compromised operator upgrades unilaterally. (b) An approved but non-UUPS
implementation permanently bricks upgradeability. (c) Someone calls the standard UUPS
`upgradeToAndCall` to bypass governance.

**Mitigation — two independent controls:**

- **Two-step upgrade.** `proposeUpgrade` (MAINTAINER) records
  `{newImplementation, dataHash, proposer, proposedAt}`; `approveUpgrade` (ADMIN) executes only if
  `expectedImpl` and `keccak256(data)` match the stored proposal (`ProposalMismatch` otherwise).
  Neither role can upgrade alone. `cancelUpgrade` (ADMIN) vetoes.
- **ERC-1822 validation.** Because `approveUpgrade` calls `ERC1967Utils.upgradeToAndCall` directly
  (bypassing the disabled `_authorizeUpgrade`), it re-adds the compatibility check UUPS normally
  performs: it calls `proxiableUUID()` on the new impl and requires it to equal
  `ERC1967Utils.IMPLEMENTATION_SLOT`, reverting `UUPSUnsupportedProxiableUUID` on mismatch or
  `ERC1967InvalidImplementation` if the call reverts. This prevents bricking on a wrong/missing
  `proxiableUUID`.
- **`_authorizeUpgrade` always reverts** (`UpgradeNotApproved`). Any direct `upgradeToAndCall` on
  the proxy — even from ADMIN — is rejected, so the propose/approve workflow cannot be skipped.

## 4. Fee-on-transfer / rebasing under-collateralization (web3 #8)

**Threat.** With a fee-on-transfer token, crediting the *requested* amount while a smaller amount
actually arrives leaves the contract under-collateralized and eventually insolvent.

**Mitigation.** `applyLeague` (and `sponsorLeague`) credit only what arrived:

```solidity
uint256 balanceBefore = _paymentToken.balanceOf(address(this));
_paymentToken.safeTransferFrom(msg.sender, address(this), amount);
uint256 received = _paymentToken.balanceOf(address(this)) - balanceBefore;
```

All downstream accounting (`ownerFee`, `prizeAmount`, `_contribution`, prizepool, referral,
sponsorship) is derived from `received`, never `amount`. Combined with the solvency invariant
(SECURITY.md §2), the contract stays collateralized under fee-on-transfer behavior.

## 5. Gas-DoS via unbounded iteration — mitigated since 2026-10-22 (web3 #33 / #54)

**Threat.** `distribute` iterates the full winner array, and `cancelLeague` iterates the full
player array of a legacy league. An unbounded league could grow until those loops
exceed the block gas limit, permanently locking prize funds. A Merkle league loops over nothing:
each leaf is claimed in its own call.

**Status: mitigated by Merkle settlement, live since the upgrade in Base block 52949732 on 2026-10-22.** In production the backend creates every new Base league with `createLeagueV2` (`bindCreateDeployment` in `apps/api/api/handlers/leagues_chain.go`, `baseCreateMode` in `apps/api/scheduler/createvoucher.go`), and a Merkle league loops over nothing. The loops remain only for the legacy leagues created before the upgrade; the largest has 23 players, against a limit near 700.

~~**Status: OPEN — no mitigation in this contract.**~~ Unlike v1's PR-stack, this Gateway has **no**
per-league player cap: `applyLeague` does not bound `players.length`, and there is no
`setMaxPlayersPerLeague`. For legacy leagues the risk is bounded only operationally (the backend controls who
receives entry vouchers). ~~A per-league cap (`applyLeague` rejecting at a `maxPlayersPerLeague`,
with a hard ceiling on the setter) is the tracked fix — `leaguefun-web3` #33 / #54, still
worth-porting. This row deliberately claims no on-chain mitigation because none exists; a threat
model that asserted a cap we lack would be worse than none.~~ See the status above: a new
league is a Merkle league and never appends to `players`, so the cap guards nothing there.

Sponsorship adds no loop. `sponsorLeague` accepts Merkle leagues only and keeps no sponsor
list. It needs no voucher, so a sponsor list would be the one loop input that anyone can grow.
The cancellation loop of a legacy league reads only `players`, and every entry in `players`
needs a SIGNER voucher.

## 6. Voucher replay & signature malleability

**Threat.** Replaying a signed voucher, or forging a second valid signature from one (ECDSA
`s`-value malleability), to re-authorize an action.

**Mitigation.**

- **Domain binding.** `__EIP712_init("LeagueFun Gateway", "1")` and `_hashTypedDataV4` bind every
  voucher to this `chainId` **and** this contract's address (`verifyingContract`) — a voucher
  cannot be replayed on another chain or a sibling deployment.
- **Nonce.** Per-caller strictly-increasing nonce, checked and incremented in `_verifyVoucher`
  (`InvalidNonce`), so each voucher is single-use.
- **Deadline.** `block.timestamp > voucher.deadline` → `VoucherExpired`, bounding validity.
- **Malleability.** Signatures are recovered with OZ `ECDSA.recover`, which rejects high-`s`
  (malleable) signatures and `v` outside {27,28}. The recovered signer must hold `SIGNER_ROLE`
  (`InvalidSignature`).

## 7. Voucher front-running / cross-use

**Threat.** A voucher observed in the mempool is stolen and submitted by another account, for a
different function, or against a different league.

**Mitigation.** The signed struct binds the action, all re-checked on-chain:

- **Caller-bound:** `voucher.caller != msg.sender` → `InvalidCaller`.
- **Selector-bound:** `voucher.functionSelector` must equal the target selector
  (`this.createLeague.selector` / `this.applyLeague.selector`) → `WrongFunctionSelector`.
- **LeagueId-bound (apply only):** for `applyLeague`, `voucher.leagueId != leagueId` →
  `LeagueIdMismatch`. `createLeague` cannot bind the id (it does not exist until the tx runs), so
  it treats `voucher.leagueId` as an opaque signer-attested correlation tag — caller- and
  selector-binding still make each createLeague voucher single-use and non-transferable. See the
  in-source identity note above `createLeague` and SECURITY.md §3.

All binding fields are inside `VOUCHER_TYPEHASH`, so tampering invalidates the signature.

## 8. Token stranding on payment-token switch — closed by design (web3 #3)

**Threat.** Switching the payment token while escrow is held would strand in-flight funds or repay
obligations in the wrong token.

**Mitigation — corrected from v1.** This Gateway has **no `setPaymentToken`**. `_paymentToken` is
assigned once in `initialize` and is immutable thereafter, so the token can never change while
escrow is held — a stronger guarantee than v1's zero-balance-gated setter. If a token migration is
ever genuinely required, it is a new-proxy + snapshot/reload procedure (see the in-source note
above `setFeeRecipient`), never an in-place swap.

## 9. Permanently locked funds (web3 #9)

**Threat.** Dust from integer truncation, fee-on-transfer surplus, or tokens sent by accident
become permanently unrecoverable — or, conversely, a rescue function is broad enough to drain
escrow.

**Mitigation.** `rescueTokens` (ADMIN-only) threads the needle: for the **payment token** it can
withdraw at most `_rescuablePaymentToken()` = `_availableExcess()` = `balanceOf(this) −
(_totalClaimable + _referralPool + _activePrizepool + _merkleLiability)` (else `AmountExceedsRescuable`), i.e.
strictly the excess over tracked liabilities. Any **other** token is fully rescuable. Escrow is
never at risk; genuine surplus is recoverable.

## 10. Unfair refund on cancellation (web3 #37)

**Threat.** Entry amounts are server-controlled per voucher and can differ between players. An
equal split on cancel would over-refund some and under-refund others and leave truncation dust.
Sponsorships (variable, per-sponsor) compound the problem.

**Mitigation, legacy league.** `applyLeague` records each player's exact prize contribution in
`_contribution[leagueId][player]` (= `prizeAmount`). `cancelLeague` credits each player exactly that
amount to `_claimables`. Only the treasury `seed` remainder returns to excess, and the seed came out
of contract-owned excess.

**Mitigation, Merkle league.** The contract stores nothing per player or per sponsor.
`PlayerApplied` and `LeagueSponsored` record each refundable amount. After `cancelLeague`, the
server rebuilds the refund list from those events and publishes it with `publishSettlement`. The
chain does not check the list against the events: anyone can rebuild it and compare (row 16).

## 11. Referral pool insolvency (web3 #10)

**Threat.** If referral debt is accrued but the payout pool is funded separately/lazily, a
referrer's `claimReferral` can be starved (pool < owed).

**Mitigation — corrected from v1.** Referral debt is **auto-funded at accrual**. In `applyLeague`,
the referral share is carved out of the owner fee and, in the same transaction, both accrued
(`_referralClaimable[referrer] += referralOwed`) **and** funded (`_referralPool += referralOwed`).
Because funding is atomic, `referralPool()` *equals* the summed outstanding referral debt at all
times (there is no separate `_totalReferralOutstanding` counter and no `topUpReferralPool` path —
both existed in v1 and were removed as redundant once funding became atomic). `claimReferral` zeroes
the caller's debt and decrements the pool before transfer; it can never be starved.

## 12. Migrating new aggregate accounting — **not applicable**

**v1 context.** v1's PR-stack introduced aggregate liability trackers via an `initializeV4`
reinitializer over a proxy that **already held escrow**, so it needed a conservative seed, saturating
decrements, and a version-gated rescue to avoid mis-classifying un-migrated escrow as excess.

**This contract.** None of that applies. `_totalClaimable`, `_referralPool`, and `_activePrizepool`
are ordinary state that starts at zero on a fresh deploy and is maintained from the first
transaction — there was never an in-place migration over pre-existing untracked escrow. So the
decrements in `distribute`, `claim`, `claimReferral`, and `cancelLeague` are plain subtractions
(the aggregates are exact by construction), and `_rescuablePaymentToken` is simply
`_availableExcess()` with no version gate. The whole class of migration hazards is designed out.

## 13. Frozen withdrawals under pause — **intended behavior** (web3 #32 rejected)

**v1 framing (inverted here).** v1 treated a pause that froze withdrawals as a threat and made
`claim`/`claimReferral` callable while paused.

**This contract — ratified 2026-08-18.** `claim` and `claimReferral` **are** `whenNotPaused`, and so
is every other user money path (`createLeague`, `applyLeague`, `sponsorLeague`, `distribute`,
`buyPRO`). Pause exists to contain a compromised SIGNER, whose goal state *is* a credited balance
(`distribute` writes `_claimables`); a pause that froze crediting but not withdrawal would let
already-credited theft walk out mid-incident. The product owner ratified "pause freezes claims", so
`leaguefun-web3` PR #32 ("pause must not freeze credited withdrawals", web3 issue #20) is
**rejected — do not port it**. The single exception is `cancelLeague` (callable under pause: it moves
no tokens out, only converts escrow into claimables, and `claim` is paused), asserted by
`test_pause_cancelLeagueStillAllowedByDesign`. Full rationale in `docs/INVARIANTS.md` ("Pause freezes
claims — ratified").

## 14. Sponsor confiscation on cancellation

**Threat.** `sponsorLeague` promises a sponsor's money goes to the league's winners. If the league
is cancelled and never produces winners, that money must return to the sponsor. It must not fall
into `_availableExcess()`, where ADMIN's `rescueTokens` could withdraw it.

**Mitigation.** Only a Merkle league takes sponsorship; a legacy league reverts
`LeagueNotSponsorable`. `cancelLeague` moves no tokens, so the pool stays in `_activePrizepool`.
The refund list repays each `LeagueSponsored` amount. The contract keeps no per-sponsor ledger, so
the refund is as correct as the list that SIGNER publishes (row 16). A list that leaves a sponsor
out releases that amount to excess.

## 15. Reentrancy on the sponsor money path

**Threat.** `sponsorLeague` pulls tokens in, and a callback token could re-enter it (or `applyLeague`)
mid-pull to corrupt the balance-delta read.

**Mitigation.** `sponsorLeague` is `nonReentrant` (a single shared lock with `applyLeague` / `claim`
/ `claimReferral` / `claimSettlement`). `cancelLeague` moves no tokens. `test/Reentrancy.t.sol` arms
the malicious token to re-enter `sponsorLeague` during its pull and asserts
`ReentrancyGuardReentrantCall` with nothing committed.

## 16. SIGNER chooses the Merkle settlement

**Threat.** `publishSettlement` takes one root and one total from SIGNER (or ADMIN). The chain does
not know the winners or the refunds. A compromised SIGNER can publish a list that pays its own
addresses. It can also publish a low total: `pool - total` then goes to excess, and ADMIN can
withdraw excess with `rescueTokens`.

**What the chain enforces.**

- The total never exceeds the league's pool (`InvalidAllocation`), and claims never pay past the
  total. A league cannot pay out the money of another league.
- A prize list needs `block.timestamp >= settlementEligibleAt`. A refund list needs a cancelled
  league (`WrongSettlementKind`). Each league takes one publish (`InvalidSettlementState`).
- Joins (`LeagueNotJoinable`) and sponsorships (`LeagueNotSponsorable`) stop at
  `settlementEligibleAt`, so the pool is final before a prize list can be published.
- Pause freezes `publishSettlement` and `claimSettlement`.

**What it trusts.** The server builds the list and is trusted for it (DECISIONS 2026-09-23 #17).
The detection path is public: `SettlementPublished` carries `listHash`, the hash of the public
list file, and anyone can rebuild a refund list from `PlayerApplied` and `LeagueSponsored`.

---

### Residual trust (out of model)

The following are trusted by design and are not treated as vulnerabilities here (see SECURITY.md §1):

- A compromised **ADMIN Safe** can rotate roles and push an upgrade; even so, `rescueTokens` cannot
  touch tracked escrow.
- A compromised **SIGNER** can authorize entries and skew `distribute` splits among in-league
  players of a legacy league. On a Merkle league it can publish a list that pays any address, up to
  that league's pool. A low total releases the rest to excess, which ADMIN can rescue (row 16).
  It cannot exceed the pool of a league. Pause freezes `distribute`, `publishSettlement`, and every
  claim.
- **MAINTAINER** can pause and cancel leagues (refunds become claimable) and *propose* upgrades, but
  cannot approve them, grant roles, or rescue funds.
