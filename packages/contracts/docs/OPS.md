# Gateway production operations

Ported and adapted from `leaguefun-web3` (`docs/SAFE_OPERATIONS.md`, `scripts/preflight-mainnet.ts`, `propose-upgrade.ts`, `validate-against-mainnet.ts`). Hardhat is gone; everything here is forge, cast, and three shell wrappers.

Status: verified against Base mainnet at blocks 50735040-50735283 (2026-09-01),
after the Shape-B upgrade (executed ~2026-08-26/27). Previous verification:
block 50140876 (2026-08-18), against the pre-Shape-B implementation.

## The three rules

1. **No script in this repo ever broadcasts to a public network.** On mainnet, scripts print calldata. Humans send it: the MAINTAINER EOA from its wallet, the ADMIN Safe via the Safe UI. Broadcasting works only on chain id 31337 (local anvil).
2. **Every state-changing path is gated.** It asserts the chain id, demands an exact `CONFIRM=<phrase>` env var, and defaults to a dry-run that prints what it would do.
3. **Storage may only be appended.** The live proxy holds real escrow. `script/ops/check-layout.sh` enforces the rule against the committed live baseline.

## Source of truth

- `deployments/base-mainnet.json` — proxy, implementation, roles, token, price. Every value carries a `_verified` entry saying how it was checked on-chain.
- `deployments/base-mainnet.layout.json` — the live implementation's storage layout. New code must extend it append-only.
- The immutable fixture is `test/fixtures/base-mainnet/contracts/LegacyGateway.sol`.
  It is git blob `d227eb092345d3604fea9c336d574814c3518956` from
  `leaguefun-web3` tip `b8ea61feaf6ac5f1486334892d4b377aece91e8b`.
  The pinned fork command compares its complete runtime with the live code.
  It replaces the UUPS `__self` immutable and removes CBOR metadata first.

## Live vs this repo — READ THIS BEFORE UPGRADING

**Since the upgrade in Base block 52949732 on 2026-10-22, the live implementation
is this repo's `src/Gateway.sol` at `1cc31e27` (`0x07B8…038C`).** Nothing listed
below as ahead of the chain is ahead any more. `deployments/base-mainnet.json`
is the record, and `ValidateLive` prints any new delta.

**Corrected 2026-09-01 — the Shape-B upgrade executed ~2026-08-26/27 closed most
of this gap.** This section previously said live had an 8-field voucher and no
treasury seeding, and called the remaining upgrade "backend-breaking twice
over". Measured against the live impl `0x3830…21e6` (bytecode fingerprint +
byte-identical source):

- the live voucher is the **9-field** shape with `initialPrizepool` —
  `VOUCHER_TYPEHASH()` returns `0x66aa4ea1…`, exactly what this repo and the
  backend sign. The voucher-shape switch is DONE; it is no longer part of any
  future upgrade.
- **treasury seeding (`LeagueSeeded`), `allocablePrizepool`, and `rescueTokens`
  are live.**
- ~~still ahead of the chain, in this repo only: **`sponsorLeague`** + the sponsor
  refund ledger (appended slots 16-17), the **3-param `LeagueCreated`** (live
  still emits 2-param — the dual-topic indexer window of `docs/UPGRADES.md` §5a
  still applies to the next upgrade), and **`whenNotPaused` on `distribute`**.~~
  All three are live since 2026-10-22, with Merkle settlement in slots 16-18.

~~So the remaining upgrade carries ONE new user-facing surface (`sponsorLeague`,
with its two appended slots) plus the event-signature change and the pause-gate
hardening. The voucher no longer changes: the signer keeps signing exactly what
it signs today.~~ `ValidateLive` prints the repo-to-chain delta every run.

## Identities (Base mainnet)

| Who | Address | Holds |
|---|---|---|
| Gateway proxy | `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB` | the state and the money |
| Implementation | `0x3830b30c3930fbFDFE6f211Fbb2ECc194a0021e6` (Shape B; pre-upgrade: `0x0482…1D9C`) | the code |
| ADMIN | Safe `0xd471f25cbCcA149d4Ece985bB0341040eA4df2aE` | `DEFAULT_ADMIN_ROLE` |
| MAINTAINER | EOA `0x487701BC69D785B0f6A23909d1C3Bf1127F7E4d6` | `MAINTAINER_ROLE` |
| SIGNER | EOA `0xF87f11BD607Fac8144eb7A3f0696f8b114686820` | `SIGNER_ROLE` (backend hot key) |
| Fee recipient | Safe `0xdEFE181aCe7738005100aaF92d347aED557310a8` | fees + PRO revenue |
| USDC | `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913` | payment token |

ADMIN bypasses every MAINTAINER/SIGNER gate via `onlyRoleOrAdmin`. It deliberately holds neither role. Upgrades need both parties: MAINTAINER proposes, ADMIN approves. Direct `upgradeToAndCall` always reverts.

## Read-only cast recipes

```bash
RPC=https://mainnet.base.org
GW=0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB

# implementation behind the proxy (ERC-1967 slot)
cast storage $GW 0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc --rpc-url $RPC

# roles
cast call $GW 'hasRole(bytes32,address)(bool)' 0x0000000000000000000000000000000000000000000000000000000000000000 <ADDR> --rpc-url $RPC
cast call $GW 'hasRole(bytes32,address)(bool)' $(cast keccak "MAINTAINER_ROLE") <ADDR> --rpc-url $RPC
cast call $GW 'hasRole(bytes32,address)(bool)' $(cast keccak "SIGNER_ROLE") <ADDR> --rpc-url $RPC

# config + state
cast call $GW 'paused()(bool)' --rpc-url $RPC
cast call $GW 'proPrice()(uint256)' --rpc-url $RPC
cast call $GW 'feeRecipient()(address)' --rpc-url $RPC
cast call $GW 'paymentToken()(address)' --rpc-url $RPC
cast call $GW 'nextLeagueId()(uint256)' --rpc-url $RPC
cast call $GW 'pendingUpgrade()((address,uint64,bool,address,bytes32))' --rpc-url $RPC

# solvency identity: balance must cover the three liability buckets
cast call 0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913 'balanceOf(address)(uint256)' $GW --rpc-url $RPC
cast call $GW 'totalClaimable()(uint256)' --rpc-url $RPC
cast call $GW 'activePrizepool()(uint256)' --rpc-url $RPC
cast call $GW 'referralPool()(uint256)' --rpc-url $RPC

# one player
cast call $GW 'getClaimable(address)(uint256)' <PLAYER> --rpc-url $RPC
cast call $GW 'getNonce(address)(uint256)' <PLAYER> --rpc-url $RPC
```

Full repo-vs-chain validation in one command (read-only):

```bash
./script/ops/validate-live.sh            # defaults to https://mainnet.base.org
```

### Event shapes

A deployment record declares the event signature its live implementation emits,
under `eventShapes`. The backend reads that claim to decide whether it still
needs its legacy `LeagueCreated` decode, so a stale claim either keeps dead code
alive or retires code that still runs (issue #156). Check every record against
the chain:

```bash
./script/ops/check-event-shape.sh                            # every record
./script/ops/check-event-shape.sh deployments/base-sepolia.json
./script/ops/check-event-shape.sh --rpc $RPC                 # the record for
                                                             # that chain
```

`preflight.sh` runs the `--rpc` form, so an upgrade gate re-checks the record for
whatever chain it targets and skips when no record describes it. Update the
record in the same change as the upgrade that moves an event, and re-run this
script to prove it.

`validate-live.sh` selects the deployment record from the connected chain ID.
It supports Base mainnet and Base Sepolia. Run it against the target RPC before
every Gateway upgrade.

## Routine operations

Print the exact transaction for any routine action. The script cannot broadcast.

```bash
ACTION=pause             forge script script/ops/SafePayloads.s.sol
ACTION=unpause           forge script script/ops/SafePayloads.s.sol
ACTION=set-pro-price     AMOUNT=100000000 forge script script/ops/SafePayloads.s.sol
ACTION=set-fee-recipient TARGET=0x...     forge script script/ops/SafePayloads.s.sol
ACTION=grant-maintainer  TARGET=0x...     forge script script/ops/SafePayloads.s.sol
ACTION=revoke-maintainer TARGET=0x...     forge script script/ops/SafePayloads.s.sol
ACTION=grant-signer      TARGET=0x...     forge script script/ops/SafePayloads.s.sol
ACTION=revoke-signer     TARGET=0x...     forge script script/ops/SafePayloads.s.sol
ACTION=cancel-upgrade    forge script script/ops/SafePayloads.s.sol
```

Who sends what:

- `pause` / `unpause` / `setProPrice`: MAINTAINER wallet directly, or the Safe.
- Role grants/revokes, `setFeeRecipient`, `cancelUpgrade`: ADMIN Safe only.
- **`pause()` also freezes `claim()` on live code.** It is the incident tool, not a convenience.

### Sending from the Safe

1. <https://app.safe.global>, network Base.
2. New Transaction → Contract Interaction.
3. Address: the **proxy**. Never the implementation.
4. The ABI loads from Basescan. Pick the function, fill the printed args. Value 0.
5. Propose. Collect signatures. Execute.

### Rotations

```text
MAINTAINER:  grant-maintainer NEW  →  revoke-maintainer OLD          (two Safe txs)
SIGNER:      grant-signer NEW  →  roll backend key  →  revoke-signer OLD
             (zero-downtime; both keys valid in the window)
ADMIN:       grant-admin NEW-SAFE  →  verify it can execute  →  revoke-admin OLD
             NEVER revoke the last DEFAULT_ADMIN_ROLE holder. No recovery exists.
```

Full key custody and compromise runbooks: `../../docs/KEYS.md`.

## The two-step upgrade

Never pause for an upgrade. Never deploy a new proxy (see `../../docs/UPGRADES.md` §2 for what that cost last time). Full runbook: `../../docs/UPGRADES.md`.

```bash
RPC=$BASE_RPC_URL

# 0. Rehearse the whole flow on a private anvil first. It uses the real scripts.
./script/ops/rehearse-upgrade.sh

# 1. Preflight (read-only): layout append-only vs live baseline, impl slot,
#    roles, config, solvency, pending proposal.
./script/ops/preflight.sh $RPC

# 2. Deploy the new implementation. This is the ONE tx the operator sends
#    directly (deployer needs no role; use hardware where possible).
forge create src/Gateway.sol:Gateway --rpc-url $RPC --ledger --broadcast

# 3. Re-run preflight with the candidate. It checks code, proxiableUUID, and
#    fingerprints event/voucher changes the backend must coordinate on.
./script/ops/preflight.sh $RPC <NEW_IMPL>

# 4. Print the MAINTAINER tx + the Safe payload. Dry-run only on mainnet.
NEW_IMPL=<addr> forge script script/ops/ProposeUpgrade.s.sol --rpc-url $RPC

# 5. MAINTAINER sends the printed proposeUpgrade tx from its own wallet.

# 6. Verify the pending proposal matches, and print the Safe payload again.
EXPECTED_IMPL=<addr> forge script script/ops/ApproveUpgrade.s.sol --rpc-url $RPC

# 7. ADMIN Safe executes approveUpgrade (Safe UI, proxy address, printed args).

# 8. Post-verify: impl slot moved, state intact, then update
#    deployments/base-mainnet.json (implementation, voucherTypehash if changed),
#    regenerate deployments/base-mainnet.layout.json from the new source, and
#    commit. Verify the new impl on Basescan.
./script/ops/validate-live.sh $RPC   # will fail until the json is updated — that is the reminder
```

Notes:

- `DATA` (reinitializer calldata) defaults to empty. If a reinitializer is ever needed it MUST be `onlyRole(DEFAULT_ADMIN_ROLE)` — an unprotected one lost MAINTAINER_ROLE on the old proxy. Prefer zero-default state.
- `approveUpgrade` matches `expectedImpl` and `keccak256(data)` against the stored proposal and re-checks ERC-1822 `proxiableUUID`, so a wrong or non-UUPS impl reverts instead of bricking.
- A new `proposeUpgrade` silently overwrites the pending one. Never approve a proposal you did not originate. ADMIN vetoes with `cancel-upgrade`.
- After the next upgrade specifically: the `LeagueCreated` dual-topic window (the voucher shape no longer changes — the Shape-B upgrade already flipped it to 9 fields, which is what the backend signs today). See "Live vs this repo" above.

## Rehearsal

Use two different rehearsals. They provide different evidence.

`./script/ops/rehearse-upgrade.sh` creates synthetic state on private Anvil.
It deploys the immutable legacy fixture, not `src/Gateway.sol`.
It seeds paid, seeded, and free leagues.
It also seeds prize claims, referrals, nonces, and roles.
It runs the two-step upgrade to the current candidate and withdraws both debts.

`./script/ops/rehearse-base-mainnet-fork.sh` uses Base block `50949315`.
Set `BASE_MAINNET_RPC_URL` to an archive-capable Base RPC URL.
The command fails if the RPC or pinned block is unavailable.
It never sends a transaction to Base.
It enumerates every proxy log from deployment through the selected block.
It reconciles prize, referral, and active-pool liabilities with storage.
It also verifies one prize claim, one referral claim, and their voucher nonces.
It atomically retains the complete report under
`packages/contracts/deployments/evidence/base-mainnet-<block>-<hash>.json`
(gitignored, and persistent across local-stack restarts).
Set `BASE_SNAPSHOT_OUTPUT` to choose another evidence path.
The report pins the selected block, implementation code hash, and fixture blobs;
it explicitly describes historical block state rather than claiming current state.
The accepted pinned report is
`deployments/evidence/base-mainnet-50949315-23acb118bdb68f6865cc5ae6437bf252fc0fa6b330aa5d4faf779d251fadcf03.json`
with SHA-256
`4370ece3a4a1228b16ccb0b73893a0bd3410394e84c9351ab4337695fe274993`.
It was produced in the pinned tools image with:

```bash
docker compose -f dev/compose.yaml run --rm --no-deps \
  -e FOUNDRY_OUT=out/base-fork-lane \
  -e FOUNDRY_CACHE_PATH=cache/base-fork-lane \
  -e BASE_MAINNET_RPC_URL=https://mainnet.base.org \
  tools bash -c \
  'cd packages/contracts && bash script/ops/rehearse-base-mainnet-fork.sh'
```

At block `51392217` (hash `0xa52f...7fbf`, timestamp
`2026-09-16T15:49:41Z`) a separate read-only freshness check still observed
implementation `0x3830...21e6`. That check covers implementation identity only;
it is not a fresh liability reconstruction.
This historical block is a reproducible baseline, not fresh release evidence.
For release evidence, set `BASE_FORK_BLOCK` and `BASE_FORK_BLOCK_HASH` together.
Select and record a reviewed recent block before you run the command.

`./script/ops/verify-base-mainnet-baseline.sh` needs no RPC.
It verifies both source blob hashes and runs the synthetic migration test.
Synthetic state is not a mainnet snapshot.

## Gas accounting

`.gas-snapshot` is committed and generated ONLY from the deterministic suite:

```bash
forge snapshot --match-path test/GatewayGas.t.sol
```

Per-call execution gas (logged by `forge test --match-path test/GatewayGas.t.sol -vv`). The
`sponsorLeague` (first) row and the V2 and settlement rows were measured on 2026-10-30 with
forge 1.7.1, the version in `dev/Dockerfile`. These are small-fixture regression measurements, not scalability or block-capacity
evidence.

| Operation | Gas | Note |
|---|---|---|
| `createLeague` (unseeded) | 67,381 | |
| `createLeague` (seeded) | 118,441 | + excess-balance draw + `LeagueSeeded` |
| `applyLeague` (free) | 109,950 | voucher verify + join, no token moves |
| `applyLeague` (paid) | 227,335 | 2 ERC-20 transfers + cold player slots |
| `applyLeague` (paid + referral) | 274,096 | + referral accrual |
| `sponsorLeague` (first) | ~~148,937~~ 82,641 | cold prize-pool slots; no sponsor list |
| `sponsorLeague` (repeat) | 14,880 | warm everything |
| `distribute` (3 winners) | 121,421 | |
| `distribute` (10 winners) | 291,244 | linear, ~24k per extra winner |
| `claim` | 30,170 | |
| `buyPRO` | 44,978 | straight transferFrom to feeRecipient |
| `createLeagueV2` (unseeded) | 91,813 | + Merkle mode and eligibility time |
| `applyLeagueV2` (free) | 39,804 | no player list, no token moves |
| `applyLeagueV2` (paid) | 49,714 | one ERC-20 pull |
| `cancelLeague` (Merkle, 10 players) | 25,514 | no loop: the refund list is published later |
| `publishSettlement` | 88,829 | one root and one total |
| `claimSettlement` (prize) | 75,452 | one proof |
| `claimSettlements` (ten leagues) | 531,729 | one call |

The exact legacy fixture's separate real-join diagnostic measures only the
terminal call after setup:

| Participants / winners | `cancelLeague` gas | `distribute` gas |
|---:|---:|---:|
| 1 | 71,411 | 72,720 |
| 32 | 759,056 | 803,972 |
| 128 | 2,962,586 | 3,143,230 |

Run it with
`forge test --match-contract LegacyScalabilityBaselineTest -vv`.
The measurements are comparative diagnostics within Forge, not cold-transaction
capacity estimates. `distribute` is O(winners). Cancellation is O(players) in
the live fixture. ~~O(players + sponsors) in the sponsorship candidate.~~ The live
`sponsorLeague` accepts Merkle leagues only and keeps no sponsor list, so it adds
nothing to the cancellation loop. An
external league-size cap does not erase an active league's on-chain refund debt,
and MAINTAINER authorization does not make an unbounded incident path safe.
Settlement migration and cancellation therefore require the bounded accounting
design and measured deadline gate in the protocol proposal.

The small-fixture gas tests also assert loose ceilings (~2x observed), which
catch large regressions at those sizes but do not prove asymptotic safety. CI
additionally prints an informational, non-blocking `forge snapshot --diff` on
every PR.

## Files

```
deployments/base-mainnet.json         source of truth, with _verified map
deployments/base-mainnet.layout.json  live storage-layout baseline (append-only gate)
script/ops/OpsBase.sol                shared gating + config loading
script/ops/PreflightUpgrade.s.sol     read-only pre-upgrade checks
script/ops/ProposeUpgrade.s.sol       step 1: print (mainnet) / broadcast (anvil only)
script/ops/ApproveUpgrade.s.sol       step 2: verify proposal, print Safe payload
script/ops/SafePayloads.s.sol         calldata printer for routine ops (no broadcast path)
script/ops/ValidateLive.s.sol         repo-vs-chain comparison, v-next delta report
script/ops/SeedLocalState.s.sol       anvil-only state seeding for the rehearsal
script/ops/check-layout.sh            append-only layout gate vs the live baseline
script/ops/check-event-shape.sh        deployment records' eventShapes vs live bytecode
script/ops/preflight.sh               layout gate + event shapes + PreflightUpgrade
script/ops/validate-live.sh           layout gate + event shapes + ValidateLive
script/ops/rehearse-upgrade.sh        full two-step rehearsal on a private anvil
script/ops/rehearse-base-mainnet-fork.sh  block-pinned, fail-closed Base fork rehearsal
script/ops/verify-base-mainnet-baseline.sh immutable source and synthetic state gate
```
