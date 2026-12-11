# Forward-ports from the legacy repositories

`docs/MIGRATION.md` is a migration **audit**: it compared this monorepo against
four legacy repositories at four fixed commits, and it cannot see what legacy
learned afterwards. Legacy is still being developed. Until those repos are
archived, "did we miss anything?" is a **recurring** question, not a finished
one, and this file is its ledger.

## The check

Per legacy repo, from a checkout alongside this one:

```bash
git -C ../league-fun-legacy/<repo> fetch --prune
git -C ../league-fun-legacy/<repo> log --oneline <watermark>..origin/main
```

Every commit it lists must be **ported, or declined in writing** in the table
below. Then move the watermark. A watermark that moves without an entry here is
the failure this file exists to prevent.

Note the legacy repos squash aggressively: one listed commit is not one feature.
`DeDraft/frontend@b47e96b` is a single commit carrying 92 files and ~5,400 lines
across many unrelated features. Read the diff, not the subject line.

## Watermarks

Each is the last legacy commit whose content has been dispositioned here.

| Repo | Watermark | Date | Dispositioned through |
|---|---|---|---|
| `DeDraft/backend` | `80c1c4c` | 2026-08-25 | PR #92 |
| `DeDraft/api-lib` | `2787c04` | 2026-08-25 | PR #92 |
| `DeDraft/frontend` | `2be0415` | 2026-07-31 | `docs/MIGRATION.md` (audit) |
| `DeDraft/leaguefun-web3` | `b8ea61f` | 2026-08-26 | PR #92 |

## Ledger

### 2026-09-08 — v1's in-place Edit team (frontend `b47e96b`)

v1 edits a team by dragging a coin onto the slot it should hold, on the pitch
inside `ManageLeagueModal.tsx`. The v2 port had shipped a pick-list sheet
instead. This entry records the interaction itself as ported.

| Legacy commit | Repo | Disposition |
|---|---|---|
| `b47e96b` | frontend | **Ported, in part** — the in-place drag-and-drop edit, in `apps/web/src/components/TeamEditor.tsx` and `TeamPitch.tsx` |

**Ported.** Edit team is a mode on the Team tab, not a dialog. A drop is a swap
of two slot values, never an insert and never a shift, so the coin set and the
reserve count survive by construction. A coin dropped on the captain slot
becomes captain and the old captain takes its slot. The drop target scales up
and takes the accent glow. The reserve row is dimmed out of edit mode and full
inside it. Confirm reads "Confirm choice" and shows a spinner while the request
runs.

**Not ported, and why.** Seven behaviors were left behind on purpose:

- **Starter reorder and reserve reorder.** Legal for the backend, worthless for
  the player: a reorder changes nothing about the game and still re-baselines
  every active slot it touches. `canSwapSlots` refuses both.
- **The no-op confirm.** v1 has no dirty check, so a player can confirm a team
  they did not change and read "Team swapped successfully!" for a request that
  moved nothing. `editRequest` returns null for an unchanged draft, and Confirm
  is disabled on that null.
- **The silent scoring change.** v1 never says that a changed active slot
  restarts scoring. v2 counts the slots and says so before Confirm.
- **The missing drag end.** v1 has no `onDragEnd`, so an abandoned drag leaves
  the drop highlight on. v2 clears that highlight and keeps the coin held. A
  click that travels a few pixels becomes a drag, and the browser then
  suppresses the click, so a release here would make the player's tap do
  nothing.
- **The missing `dataTransfer`.** v1 carries the dragged slot in React state and
  calls no `setData`, which some Firefox versions need to start a drag at all.
- **Mouse only.** v1 has no touch and no keyboard path, so its edit flow cannot
  run on a phone. v2 adds select-then-select for both. Drag is offered on a fine
  pointer only; on a coarse one the slots are tap-only, so a pan stays a pan.
- **The `div` slots.** Every v1 slot is a plain `div` with no role, no name and
  no state, so the flow is invisible to a screen reader. Every v2 slot in edit
  mode is a `<button>` named "TICKER, captain" / "TICKER, starter n" /
  "TICKER, super sub n" with `aria-pressed` for the held state.

The frontend watermark does not move: `b47e96b` carries many unrelated
features, and this entry disposes of one of them. See the 2026-08-26 entry for
the rest of that commit.

### 2026-09-01 — legacy branch `feat/unlimited-members` (web3, NOT on origin/main)

| Legacy commit | Repo | Disposition |
|---|---|---|
| `d21af66` (+ manifest `39ac216`) | leaguefun-web3, branch `feat/unlimited-members` | **NOT ported — needs an owner decision before either side ships** |

`feat(gateway): paginated distribute + cancel — unbounds league size` replaces
the single-tx `distribute`/`cancelLeague` (O(N) over players, gas-capped around
~700 players) with chunked equivalents: `distributeChunk` + `finalizeDistribution`
(SIGNER) and `cancelChunk` + `finalizeCancel` (MAINTAINER), plus views
`distributedBps` / `cancelRefundedCount`.

Two reasons it cannot be merged as-is, and why it is recorded rather than ported:

1. **Storage collision.** It APPENDS slots 16-17 as `_distributedBps` and
   `_cancelRefundedCount`. This repo's v-next `src/Gateway.sol` appends slots
   16-17 as the sponsor refund ledger (`_sponsorContribution`, `_sponsors`).
   Both are individually append-only and layout-gate-clean against the live
   baseline — but they claim the SAME slots for different state, so whichever
   upgrade executes second corrupts the first's storage unless it is rebased to
   append AFTER the other's entries. An owner has to sequence them.
2. **ABI break.** It REMOVES `distribute` and `cancelLeague` in favor of the
   chunked names. The v2 backend ABI (`apps/api/pkg/gateway/gateway.abi`) and
   scheduler know only the old names; the branch also implies backend restart /
   resume semantics (`distributedBps` as a cursor) that v2 has no code for.

**Watermark method gap, recorded 2026-09-01:** the check at the top of this file
reads `<watermark>..origin/main` only. A legacy BRANCH carrying layout-affecting
work — this one appends storage to a production contract — is invisible to it
until merged, by which point the collision above would already be baked into
legacy history. When dispositioning web3, also run
`git branch -r --no-merged origin/main` and eyeball anything touching
`contracts/`. The watermarks table is unchanged by this entry (nothing moved on
`origin/main`).

### 2026-08-27 — mainnet upgrade tooling (web3 `b8ea61f`)

| Legacy commit | Repo | Disposition |
|---|---|---|
| `b8ea61f` | leaguefun-web3 | **Declined — already correct here** |

`fix(propose-mainnet-upgrade): target active proxy 0xc62D…` repoints legacy's
own Safe-proposal script away from `0x0443…E97a`, which it calls "PAUSED +
role-compromised and must NEVER be the upgrade target".

Nothing to port: this repo never carried that hardcode. `deployments/base-mainnet.json`,
`docs/KEYS.md`, `docs/UPGRADES.md` and `SECURITY.md` all already name `0xc62D…85EB`
as live and `0x0443…E97a` as retired and paused, and this repo has its own upgrade
path (`docs/UPGRADES.md` §4) rather than that script.

Worth reading anyway for what its Safe metadata records: the upgrade it proposes
"adds voucher.initialPrizepool … Voucher typehash flips 8→9 fields at approval".
That upgrade has since been approved — the live proxy now returns the 9-field
typehash (see Open), which is the shape this repo already signs.

### 2026-08-26 — `GET /gateway/config` (backend `80c1c4c`, api-lib `2787c04`)

Legacy added a public endpoint declaring the ordered ABI tuple of the EIP-712
voucher a backend build signs, so a client can encode `applyLeague` without
embedding a Gateway ABI or branching on chain.

| Legacy commit | Repo | Disposition |
|---|---|---|
| `849d77a` | backend | **Ported** — `gateway.VoucherFields` / `VoucherVersion` |
| `12b8d41` | backend | **Ported** — `GET /gateway/config`, unauthenticated |
| `70fc4d7` | backend | **Ported** — selector-binding tests |
| `75a4761` | api-lib | **Ported** — `getGatewayConfig()` + response types in `packages/core` |
| `2787c04` | api-lib | **N/A** — a package version bump; `packages/core` is not published |
| `b47e96b` | frontend | **Declined, in part** — see below |

**Why the frontend half was declined.** That commit replaces the frontend's
compiled-in Gateway ABI with the layout read from this endpoint at runtime,
because legacy runs *two* Gateway revisions at once — a 9-field voucher on one
chain and a 10-field one with `initialPrizepool` on another — and one build has
to talk to both.

`packages/core/src/chain/abis.ts` already records the opposite decision for this
repo, deliberately: one compiled-in layout, because `IGateway.Voucher` here has
ten fields and "one way to do each thing" (invariant 6). Reproducing legacy's
runtime layout fork would reopen that decision, so it is a design change for a
human to make, not a forward-port to apply.

What this repo took instead is the *safety* half. `packages/core/src/chain/gatewayConfig.ts`
reads the descriptor and **verifies** it, and both money-path machines run that
check in their `preflight` step — before the wallet is prompted, so a refusal
costs nothing.

It compares all three inputs to the EIP-712 domain the contract recovers
against: the Gateway address (`verifyingContract`), the chain id, and the field
list (which fixes the typehash and the selector). Checking two of the three is
not enough — a backend signing for a different proxy with an identical tuple
passes layout and chain and still fails signature recovery. In every one of
those cases the voucher is *well formed*: nothing else on the client can see the
problem, and the cost of finding out is gas plus, on a join, a USDC approval.

A backend that ANSWERS and disagrees is fatal. A backend that cannot answer is
not — this endpoint is newer than the money path, and letting an unreachable
advisory endpoint block joins would add a failure mode that did not exist before
it shipped.

That commit also carries substantial unrelated work (orphan-wallet recovery, a
welcome tutorial, reveal-winners changes, referral-claim changes). None of it is
dispositioned here, which is why the frontend watermark **does not move**.

## Open

- **`DeDraft/frontend@b47e96b` is undispositioned** apart from the gateway-config
  slice above. It is the largest outstanding forward-port question.
- **Legacy `prod` is a stale branch — read `main`, and read the chain.** Owner,
  2026-08-27: the deployed tip is `main`; the `prod` branch (10 commits ahead of
  `main`, 13 behind) is not maintained and is not what production runs. Recorded
  because its contents look authoritative and are not, and because reasoning from
  it produces confident wrong answers in BOTH directions — first that this repo's
  voucher was incompatible with mainnet, then that the cutover SQL was verified
  against the wrong schema. Neither was true.

  The chain settles the voucher question without reference to any branch. Read
  from Base mainnet on **2026-08-27** (`eth_call VOUCHER_TYPEHASH()`):

  | Proxy | State | `VOUCHER_TYPEHASH` | Signed fields |
  |---|---|---|---|
  | `0xc62D…85EB` — **live** | not paused | `0x66aa4ea1…` | **9, incl. `initialPrizepool`** |
  | `0x0443…E97a` — retired | paused | `0x29586ca1…` | 8 |

  `0x66aa4ea1…` is byte-for-byte the type string in
  `packages/contracts/src/Gateway.sol` and
  `apps/api/pkg/gateway/voucher_typehash_test.go`, so **this repo's voucher is
  what the live contract accepts today**. The 8-field typehash `prod` signs for
  belongs to the retired proxy — which is what marks `prod` as stale rather than
  as a second live configuration.

  The rule that falls out: a deployment claim is settled by the chain or by a
  dump of the database in question, never by a legacy branch name. Both are one
  command.

- ~~**`deployments/base-mainnet.json` records a stale implementation.**~~
  **Resolved 2026-09-01.** It and `docs/KEYS.md` named the pre-Shape-B impl
  `0x048261690bcbe320CeF62Be93111320d5A311D9C` while the proxy's EIP-1967 slot
  read `0x3830b30c3930fbfdfe6f211fbb2ecc194a0021e6`. Every value in that file
  has since been re-verified against the chain (blocks 50735040-50735283) and
  updated: the new impl was byte-verified against leaguefun-web3
  `contracts/Gateway.sol` @ `2baa1dd`, its layout confirmed identical to the
  committed baseline (Shape-B added no storage), and `docs/KEYS.md`,
  `packages/contracts/docs/OPS.md`, `SPONSOR_RECIPE.md`, `SECURITY.md` and
  `docs/UPGRADES.md` were corrected with it.
