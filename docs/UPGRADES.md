# Upgrading the Gateway without losing anything

Status: verified against the live chain and `leaguefun-web3` origin/main,
2026-08-18; re-verified 2026-09-01 after the Shape-B upgrade (executed
~2026-08-26/27: live impl is now `0x3830…21e6` with the 9-field voucher and
treasury seeding — the first production run of the two-step flow this document
describes). ~~Where this document says "v-next", the voucher-shape half has
already shipped; what remains ahead of the chain is `sponsorLeague` (+ appended
slots 16-17), the 3-param `LeagueCreated`, and the `distribute` pause gate.~~
**The v-next upgrade executed in Base block 52949732 on 2026-10-22:** the live
implementation is `0x07B8…038C`, with Merkle settlement (appended slots 16-18),
`sponsorLeague` for Merkle leagues, the 3-param `LeagueCreated`, and the
`distribute` pause gate. `deployments/base-mainnet.json` records the transactions.

## 1. What an upgrade can and cannot lose

**XP, LP, match history, streaks, badges, referral history live in Postgres, not on-chain.**
A contract upgrade cannot touch them. They are at risk only from database loss.
Protect them with the backup sidecar (already in `apps/api/compose.yaml`) and a tested restore.

**On-chain state lives in the proxy, not the implementation.**
League records, prize pools, claimables, referral accruals, voucher nonces, and roles
all sit in the proxy's storage. A UUPS upgrade swaps the implementation and keeps
the proxy — all storage survives by construction.

## 2. The one rule

**An upgrade is: same proxy, new implementation, through the two-step flow.**
Never "upgrade" by deploying a new proxy. The August proxy swap
(old `0x0443…E97a` → live `0xc62D…85EB`) was a redeploy, not an upgrade.
It stranded claimables on the old proxy — which is now paused, and its code
blocks `claim()` while paused. That incident is the proof of this rule.

## 3. Pre-flight checklist (run all, in order)

1. **Manifest sanity.** Read the proxy's implementation slot on-chain and confirm
   the OZ manifest records that exact implementation. If not, `forceImport` the
   live proxy first. Skipping this validates the storage layout against the wrong
   baseline and can brick the proxy.
2. **Storage layout.** New implementation must be append-only: no reordering, no
   type changes, no deletions of existing variables. Run the upgrade-safety
   validation and the storage-layout regression test (upstream ships one; it is
   being ported into `packages/contracts`).
3. **Reinitializers.** Any `reinitializer(N)` function in the new implementation
   must be role-gated. Ungated reinitializers were the audit's P0.
4. **Fork rehearsal.** Run
   `packages/contracts/script/ops/rehearse-base-mainnet-fork.sh`.
   The command requires an archive-capable Base RPC and fails closed.
   Its default block is a historical reproducible baseline.
   Set `BASE_FORK_BLOCK` and `BASE_FORK_BLOCK_HASH` together for release evidence.
   The rehearsal uses `proposeUpgrade` and `approveUpgrade` on the local fork.
   It reconstructs all event-derived leagues, claimables, referrals, and nonces,
   reconciles them with pinned storage, and proves known debts remain payable.
   The synthetic baseline separately covers cancellation and pause incidents.
5. **Do not pause for the upgrade.** On current code, pause also freezes user
   claims. The two-step flow does not require pausing.

## 3a. Pause behavior — decided, and what v-next changes

The product owner ratified on 2026-08-18: **pause freezes claims.** Pause is a
full stop for user money movement. This is already the live mainnet behavior —
the deployed implementation has `whenNotPaused` on `claim()` and
`claimReferral()` (the stranded old proxy in §2 is the proof). The rejected
alternative — v1 `leaguefun-web3` PR #32, which unfreezes credited withdrawals
during pause — stays unmerged and must not be ported. Rationale:
`packages/contracts/docs/INVARIANTS.md`, "Pause freezes claims — ratified".

The pause delta that DOES reach mainnet with the next upgrade: `distribute`
gains `whenNotPaused`, so a pause now also stops a compromised SIGNER from
settling leagues. Modifier-only change — no storage change (the layout gates
`script/ops/check-layout.sh` and `scripts/check-storage-layout.sh` pass).
~~(Still pending as of 2026-09-01: the Shape-B upgrade did NOT include it — the
live impl's `distribute` remains ungated, verified against the byte-identical
source.)~~ Live since the 2026-10-22 upgrade.

## 4. Execution

1. Deploy the new implementation only (no proxy calls).
2. MAINTAINER: `proposeUpgrade(newImpl, data)`. `data` is empty unless a gated
   `initializeVN` must run; then it is that encoded call.
3. ADMIN Safe: `approveUpgrade(newImpl, data)` with the exact same arguments —
   the contract matches them by hash. Collect Safe signatures, execute.
4. Verify: implementation slot now points at the new address; run the post-deploy
   state assertions; verify source on Basescan.
5. Commit the updated OZ manifest.

## 5. After the upgrade

- The proxy address is unchanged, so the backend indexer continues from its
  cursor. No re-index. The `contract_events` inbox makes replays idempotent anyway.
- Run one reconciliation cycle and check the prize-pool and claimable alerts.
- XP/LP require zero action. They never left Postgres.

## 5a. Event signature changes need a dual-topic window

Adding a parameter to an event changes its topic0 hash. An indexer filtering on
the old hash then matches nothing and stops seeing those events — silently, with
no error. This is how the `LeagueCreated` break reached the repo.

The v-next upgrade changes `LeagueCreated` from two parameters to three. The
backend already decodes **both** topic hashes, so no events are lost across the
upgrade window.

Retiring the legacy path is a manual step, and it is not urgent:

1. After the upgrade, confirm on **every** network that the indexer's sync
   cursor (`chain_sync_state.last_processed_block`) is past the upgrade block.
   Until then, legacy events are still within scan range.
2. Only then remove the legacy topic handling in `apps/api/scheduler/`.
3. Nothing alerts you when step 1 becomes true. Check it deliberately.

Do not delete the legacy path "because the upgrade is done". The cursor, not the
deploy, decides when it is safe.

## 6. If a new proxy is ever unavoidable

This is a migration, not an upgrade. It needs its own plan: announce, stop new
leagues, wait for all leagues to complete, get all claimables to zero (unpause
the old proxy if needed — pause blocks claims), snapshot state, deploy, repoint
backend + frontend, and keep the old proxy's remaining balance recoverable.
Avoid this path. The stranded-claimables issue from August is what it costs.
