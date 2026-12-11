# Security Policy

This document is the auditor-facing security reference for the **Gateway** contract
(`packages/contracts/src/Gateway.sol`, interface `packages/contracts/src/interfaces/IGateway.sol`):
a UUPS-upgradeable, voucher-authorized league / escrow contract. It states the trust model,
the invariants the contract is built to hold, and the behaviors that are intentional (so they
are not filed as bugs). Every claim below is traceable to a specific function or modifier in
the source.

It was adapted from `leaguefun-web3`'s security docs and **re-verified against this repo's
Gateway**, which differs from that PR-stack: this Gateway has no reinitializers, no
`setPaymentToken`, and no `topUpReferralPool`; it adds `sponsorLeague` with a per-sponsor
refund ledger; and — by owner ruling on 2026-08-18 — pause **does** freeze withdrawals. Claims
that no longer held were corrected, not copied.

Operational companions: `packages/contracts/docs/OPS.md` (running ADMIN as a Safe),
`packages/contracts/docs/THREAT_MODEL.md` (attack vectors + remediations),
`packages/contracts/docs/INVARIANTS.md` (formal invariants, fuzz/invariant campaign, and
coverage), and `docs/UPGRADES.md` (the two-step upgrade runbook). This file does not repeat
them.

---

## 1. Roles & trust model

The contract uses OpenZeppelin `AccessControlUpgradeable` with three roles. A custom
`onlyRoleOrAdmin(role)` modifier gates most privileged functions: it authorizes the caller if
they hold **either** `role` **or** `DEFAULT_ADMIN_ROLE`. This structurally encodes "ADMIN has
full control" — ADMIN can call every MAINTAINER- and SIGNER-gated function **without** being
granted those roles. Functions that must stay ADMIN-exclusive use the plain
`onlyRole(DEFAULT_ADMIN_ROLE)` instead.

```solidity
modifier onlyRoleOrAdmin(bytes32 role) {
    if (!hasRole(role, msg.sender) && !hasRole(DEFAULT_ADMIN_ROLE, msg.sender)) {
        revert AccessControlUnauthorizedAccount(msg.sender, role);
    }
    _;
}
```

Live Base-mainnet holders (chainId 8453, proxy `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB`;
values verified read-only against chain — see `packages/contracts/deployments/base-mainnet.json`):

| Role | Constant | Intended holder (live address) | Trust level |
|---|---|---|---|
| **ADMIN** | `DEFAULT_ADMIN_ROLE` (`0x00…00`) | Safe multisig `0xd471f25cbCcA149d4Ece985bB0341040eA4df2aE` | Root of trust. Grants/revokes all roles, approves upgrades, rescues excess funds. Holds neither MAINTAINER nor SIGNER — it uses the `onlyRoleOrAdmin` bypass. |
| **MAINTAINER** | `MAINTAINER_ROLE` | Operator EOA `0x487701BC69D785B0f6A23909d1C3Bf1127F7E4d6` | Operational authority: proposes upgrades, pauses, tunes params, cancels leagues. |
| **SIGNER** | `SIGNER_ROLE` | Backend hot key EOA `0xF87f11BD607Fac8144eb7A3f0696f8b114686820` | Signs vouchers off-chain and calls `distribute`. Trusted for game logic, not for custody. Must be an EOA — the voucher check is ECDSA recovery, not EIP-1271. |

The owner-fee recipient is a separate Safe `0xdEFE181aCe7738005100aaF92d347aED557310a8`; the
payment token is Base USDC `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`.

### Exactly what each role gates

**`onlyRole(DEFAULT_ADMIN_ROLE)` — ADMIN only (no `onlyRoleOrAdmin` fallback):**

| Function | Purpose |
|---|---|
| `setFeeRecipient` | rotate the owner-fee recipient |
| `approveUpgrade` | step 2 of the upgrade: execute a pending proposal |
| `cancelUpgrade` | veto a pending upgrade proposal |
| `rescueTokens` | withdraw only balance in excess of tracked liabilities |

**This Gateway has NO reinitializers.** `initialize` is a single atomic `initializer` run once at
proxy construction; there is no `initializeV2/V3/V4`. That is deliberate. An earlier version had
**unprotected** `initializeV2` / `initializeV3`, and on 2026-07-01 the V3 slot was seized on the
live mainnet proxy (a Multicall3 call let an attacker grab `MAINTAINER_ROLE`). The current design
avoids the class entirely: new state is designed so zero-defaults are correct, so no migration
reinitializer is needed. If one ever is, the in-source contract note (above `initialize`) requires
it to be `onlyRole(DEFAULT_ADMIN_ROLE)` and removed in the next upgrade.

**`onlyRoleOrAdmin(MAINTAINER_ROLE)` — MAINTAINER or ADMIN:**

| Function | Purpose |
|---|---|
| `setProPrice` | set the PRO purchase price |
| `pause` / `unpause` | incident lever (freezes user money paths — see §3) |
| `cancelLeague` | cancel an Active league. A legacy league credits each player's contribution as claimable; a Merkle league credits nothing until `publishSettlement` publishes its refund root |
| `proposeUpgrade` | step 1 of the upgrade: register a pending implementation |

> There is no `setPaymentToken` and no `setMaxPlayersPerLeague`. The escrow token is immutable
> after `initialize` (see §2.4); there is currently no per-league player cap (an OPEN item — see
> THREAT_MODEL vector 5).

**`onlyRoleOrAdmin(SIGNER_ROLE)` — SIGNER or ADMIN:**

| Function | Purpose |
|---|---|
| `distribute` | credit prize claimables per off-chain result and complete the league. **`whenNotPaused`** — unlike v1, distribute is frozen under pause so a compromised SIGNER cannot settle escrow to attacker addresses while the contract is paused. |

Additionally, `_verifyVoucher` is not modifier-gated but requires the **recovered** EIP-712
signer to hold `SIGNER_ROLE` (`hasRole(SIGNER_ROLE, signer)`), else `InvalidSignature`. This
gates every voucher-authorized entry point (`createLeague`, `applyLeague`).

**Unprivileged (no role) — user-facing:**
`createLeague` and `applyLeague` (authorized by a SIGNER voucher, `whenNotPaused`); `buyPRO`
(`whenNotPaused`); `sponsorLeague` (permissionless — anyone may add funds to any Active league's
prize pool, `whenNotPaused`, `nonReentrant`); `claim`, `claimReferral` (self-service withdrawals,
`whenNotPaused` — frozen under pause, see §3); all view functions.

> There is no `topUpReferralPool`. Referral debt is funded atomically from the owner fee at
> apply-time (§2.3), so a separate pool top-up path was removed as redundant.

### Trust assumptions

- **ADMIN (Safe) is fully trusted** and is the root of custody. A compromised ADMIN can rotate
  every role, push an upgrade (via `proposeUpgrade` + `approveUpgrade`), and withdraw *excess*
  funds — but even ADMIN's `rescueTokens` cannot touch tracked escrow (see §2, §3). ADMIN must
  be a multisig in production (see `packages/contracts/docs/OPS.md`).
- **SIGNER is trusted for game logic, not custody.** It decides who may enter (voucher) and how
  a prize pool splits (`distribute`), but it cannot move funds to arbitrary addresses: entry
  funds land in escrow, and `distribute` percentages must sum to `TOTAL_BPS` and only credit
  players already in the league. A compromised SIGNER can grief/misallocate prize splits and
  authorize entries; its key should be rotatable (grant→revoke, zero downtime), and pause now
  contains it — `distribute` is `whenNotPaused`.
- **MAINTAINER is trusted for operations, not custody.** It can pause, tune params, cancel
  leagues (which only makes proportional refunds claimable), and *propose* — but not *approve* —
  upgrades. It cannot rescue funds or grant roles.

---

## 2. Key invariants

Each invariant below was verified against the source; the enforcing code is named. Formal
statements, the stateful invariant campaign, and the mutation checks live in
`packages/contracts/docs/INVARIANTS.md`.

1. **Solvency.** `balanceOf(this) >= totalClaimable() + referralPool() + activePrizepool()`.
   The contract tracks its aggregate payment-token liabilities in `_totalClaimable`,
   `_referralPool`, and `_activePrizepool`, maintained across `applyLeague`, `sponsorLeague`,
   `distribute`, `cancelLeague`, `claim`, and `claimReferral`. `rescueTokens` enforces this from
   the other side: for the payment token it can withdraw at most `balanceOf(this) − liabilities`
   (`_availableExcess`), so escrow can never be rescued. (Invariant I1 / I1b.)

2. **Per-caller monotonic nonce.** `_verifyVoucher` requires `voucher.nonce == _nonces[msg.sender]`
   then does `_nonces[msg.sender]++`. Nonces are per-caller, strictly increasing by one, and a
   consumed nonce can never be replayed. (Invariant I5.)

3. **Referral pool exactly backs outstanding referral debt.** `referralPool()` equals the summed
   unclaimed `referralClaimable(*)` at all times. `applyLeague` carves the referral share out of
   the owner fee and, in the **same transaction**, both accrues it
   (`_referralClaimable[referrer] += referralOwed`) and funds it (`_referralPool += referralOwed`).
   Because funding is atomic, no separate outstanding counter exists — the pool *is* the
   outstanding total — and `claimReferral` can never be starved. (Invariant I7.)

4. **Payment token is immutable.** There is no setter: `_paymentToken` is assigned once in
   `initialize` and never changes. Every escrow entry is denominated in that token but not tagged
   by it, so allowing a swap while funds are held would strand old-token balances or make claims
   revert. The immutability is the guarantee (stronger than a zero-balance-gated setter): the
   token cannot change post-deployment at all. See the in-source note above `setFeeRecipient` for
   the migration procedure if a swap is ever genuinely required.

---

## 3. Accepted / by-design behaviors

These are intentional and are **not** vulnerabilities. Each is traceable to code.

- **The 5% owner fee is non-refundable on cancel.** In `applyLeague`, `ownerFee =
  received * OWNER_FEE_BPS / TOTAL_BPS` (5%) is forwarded to `_feeRecipient` immediately (less any
  referral share, which is escrowed as pool liquidity). Only `prizeAmount = received − ownerFee`
  (~95%) is recorded as the player's `_contribution`. `cancelLeague` refunds each player exactly
  their `_contribution`, so players recover their ~95% prize contribution but not the fee. A
  Merkle league's refund list uses the same ~95% (`PlayerApplied.prizePoolContribution`), and the
  Solana program records `amount − protocol_fee` as refundable (`docs/DECISIONS.md`, 2026-11-18).

- **Referral rewards are carved from the owner fee and auto-funded.** `referralOwed =
  ownerFee * referralBps / TOTAL_BPS` is taken *out of* the owner fee (never added on top), capped
  at `MAX_REFERRAL_BPS` (50% of the fee), and set aside in `_referralPool` at apply-time. The fee
  recipient receives `ownerFee − referralOwed`. Referrals reduce the owner's take, not the prize.

- **Sponsorship is permissionless, and refundable to the sponsor on cancel.** `sponsorLeague`
  lets anyone add funds to an Active Merkle league's prize pool, with no fee; a legacy league
  rejects sponsorship. If the league is **cancelled**, the published refund list pays each sponsor
  their whole `LeagueSponsored` amount. The list replaces the per-sponsor ledger and invariant I9,
  which are removed (`packages/contracts/docs/INVARIANTS.md`).

- **`distribute` is SIGNER-trusted off-chain game logic.** The winner set and percentage split are
  supplied by the SIGNER-role caller. The contract enforces only structural safety: percentages
  must sum to `TOTAL_BPS`, every listed player must already be in the league, and amounts are
  bounded by the league prizepool. Fairness of the split is an off-chain trust assumption on
  SIGNER. Truncation dust (< `players.length` units) is left as rescuable excess, not locked.

- **`createLeague` echoes `voucher.leagueId` as an opaque correlation id.** Unlike `applyLeague`
  (which strictly requires `voucher.leagueId == leagueId`), `createLeague` cannot bind the id: the
  on-chain id does not exist until the tx runs. The signed value (the backend's off-chain UUID) is
  emitted in `LeagueCreated` purely as a signer-attested correlation tag — it is **not** validated
  and carries no on-chain uniqueness guarantee. See the in-source identity note above
  `createLeague` and THREAT_MODEL vector 7.

- **`pause()` DOES freeze withdrawals.** `claim`, `claimReferral`, and every other user money path
  are `whenNotPaused`. **This was ratified by the product owner on 2026-08-18** and is the opposite
  of v1's design: pause exists to contain a compromised SIGNER, and a compromised SIGNER's goal
  state *is* a credited balance (`distribute` writes `_claimables`). A pause that froze crediting
  but not withdrawal would let already-credited theft walk out mid-incident. v1 `leaguefun-web3`
  PR #32 ("pause must not freeze credited withdrawals") is therefore **rejected — do not port it**.
  `cancelLeague` is the deliberate exception (callable under pause: it moves no tokens out, only
  converts escrow into claimables, and `claim` is paused). The frontend surfaces a "claims are
  paused, funds are safe" preflight rather than letting the send revert. Full rationale in
  `packages/contracts/docs/INVARIANTS.md` ("Pause freezes claims — ratified").

- **`rescueTokens` can only take excess.** For the payment token it reverts unless `amount <=
  _rescuablePaymentToken()`, i.e. balance above `_totalClaimable + _referralPool +
  _activePrizepool` (dust, fee-on-transfer surplus, accidental transfers). Non-payment tokens are
  fully rescuable. There is **no** version gate on this (v1 gated it behind an `initializeV4`
  migration): this Gateway starts every aggregate at zero on a fresh deploy — it was never an
  in-place migration over pre-existing untracked escrow — so `_rescuablePaymentToken` is simply
  `_availableExcess()`, always safe.

---

## 4. Reporting a vulnerability

The public policy is <https://docs.league.fun/security> (`apps/docs/security.md`).
`https://league.fun/.well-known/security.txt` links to it. Keep the contact and scope here the
same as on that page.

- **Contact:** `devs@league.fun`. Do **not** open a public GitHub issue for security-sensitive
  reports.
- **Scope:** `packages/contracts/src/Gateway.sol` and its interface, the two-step upgrade flow,
  the Solana mainnet program `LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd`, the app at
  `league.fun` and the API at `api.league.fun`, and the live Base-mainnet proxy
  `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB` (implementation
  `0x07B84003c16218903385dfe6Be7F82e618a7038C` since block 52949732 on 2026-10-22; before
  that `0x3830b30c3930fbFDFE6f211Fbb2ECc194a0021e6` from ~2026-08-26/27, and
  `0x048261690bcbe320CeF62Be93111320d5A311D9C` first). The first mainnet proxy
  `0x0443Dc971f0c5d2E36687Bd17F9E546C9E64E97a` is **retired and paused** (replaced by a fresh
  deploy, not an upgrade); residual claimables on it are frozen.
- **What to include:** affected function(s), a description of the invariant or trust boundary
  violated (reference §2/§3 above), and a minimal reproduction (a Foundry test is ideal — see
  `packages/contracts/test/`).
- **Process:** the team confirms it has the report, agrees a fix timeline with the reporter, and
  coordinates disclosure. No reply time is promised yet. Ask for a reasonable embargo before
  public disclosure.
- **Out of scope:** the accepted behaviors in §3; anything requiring a compromised ADMIN Safe
  or SIGNER key (these are trusted roles by design — see §1), though a report that such a key
  leaked is in scope; denial-of-service tests, spam, and social engineering of the team.
