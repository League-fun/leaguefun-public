# @leaguefun/contracts

Foundry package for the League.fun Gateway.

Trust claim: say "the backend holds no treasury key and cannot move a player's
money" (`docs/WHITEPAPER.md` §6.5). Do not say "audited contracts": the live
contract has open audit findings.

## Production rules: read before you touch `src/`

- `src/Gateway.sol` is the live implementation behind the production UUPS
  proxy `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB` on Base mainnet.
  `deployments/base-mainnet.json` is the verified record.
- Storage is append-only. Never insert state above existing slots.
  `script/ops/check-layout.sh` checks against `deployments/base-mainnet.layout.json`.
- Prefer zero-default state to a reinitializer. An unprotected reinitializer
  lost the previous proxy's `MAINTAINER_ROLE` on mainnet. If an upgrade needs
  one, gate it with `onlyRole(DEFAULT_ADMIN_ROLE)` (`SECURITY.md`).
- Upgrades are two-step: MAINTAINER `proposeUpgrade`, then the ADMIN Safe
  `approveUpgrade`. Direct `upgradeToAndCall` reverts by design.
- Rehearse every upgrade first: `./script/ops/rehearse-upgrade.sh`.
- The 9-field `Voucher` typehash never changes. `VoucherV2` (Merkle leagues) is
  a separate typehash. Both spend one per-wallet nonce sequence.
- Do not change the compiler settings in `foundry.toml`. They match the
  deployed artifact.
- Never edit `lib/` (vendored OpenZeppelin, see `lib/VENDORED.md`).
- Changing an event signature changes its topic0. Resync the backend ABI as
  `apps/api/CLAUDE.md` describes, and decode both topics across the upgrade.

## The v-next delta

Code comments cite these items by number.

1. Merkle-settlement leagues: `createLeagueV2`, `applyLeagueV2`,
   `publishSettlement`, `claimSettlement(s)`. They never loop over players.
2. `sponsorLeague` works on Merkle leagues only. A legacy league cancels by
   refunding players only, so it cannot refund a sponsor.
3. `distribute` is `whenNotPaused`. `cancelLeague` stays callable while
   paused on purpose: it moves no tokens out, and "pause, then cancel" is the
   incident path.
4. `LeagueCreated` emits `voucherLeagueId`, and `createLeague` does not check
   it. The backend signs a `pending_leagues` UUID there, which never equals
   the sequential id. Strict binding would reject every voucher.
   The emitted id binds the league to its off-chain row. It replaces the
   calldata-reflection recovery in `apps/api/scheduler/sync.go`, which
   corrupted production rows (backend issues #83 and #111).
   To bind strictly, the backend must first sign the real sequential id.

## Commands

- `pnpm build` / `forge build`; `pnpm check`.
- `pnpm test` runs `pnpm ops:test && forge test`. Plain `forge test` skips the
  Python ops tests.
- `./script/ops/validate-live.sh` shows the repo-versus-chain delta.

## Production ops

`packages/contracts/docs/OPS.md` is the operations guide.

- Ops scripts in `script/ops/` need an exact `CONFIRM=<phrase>` for any
  state change. Without it they print calldata for the MAINTAINER wallet or
  the ADMIN Safe.
- Only `DeployGateway.s.sol` broadcasts outside chain 31337, and only to Base
  Sepolia (84532).
