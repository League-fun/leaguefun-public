# Testnet dual-chain release

Use this checklist to merge `feat/isolated-chain-settlement` and to move the test
box to Base Sepolia Merkle settlement and Solana devnet.
Do not run these steps against production.

Record every command, transaction hash, and observed value in the release log.

## The path

The test box moves to a **new** Gateway proxy. It does not upgrade the old one.
The old proxy `0xbe655B4a422a48D9ddE3c78508540B9DbaAd27D7` cannot be upgraded,
paused, or cancelled from: its admin and maintainer `0x051b…5161` has no key.
Its signer `0x57EE…0138` still works, so the backend can settle its leagues.

## Deployed contracts

| Item | Value |
|---|---|
| Base Gateway proxy | `0x485ec8f750CbeE5A0F7002f659967EeaE78B9071` |
| Base implementation | `0x2fFCdD58BcCFbb4Af0AF821c073b499142e3AAfb` |
| Base deploy blocks | 48317023 (implementation), 48317024 (proxy) |
| Base admin and maintainer | `0x2756073A8f9e6aF22C61672b4436CD27619C0984` |
| Base signer and fee recipient | `0x57EE9d4a6ED17B2817C686917089948363F00138` |
| Base payment token, PRO price | `0x036CbD53842c5426634e7929541eC2318f3dCF7e`, 100 USDC |
| Solana program | `14aKXLZPBrERsSfodNeXaotiYgTsjh8zC2PFDVkJ5FCV` |
| Solana Config | `BQQij6XumLgWbMyeDViB2nWrvNy9iTvho7k9fUtJNgL5` |
| Solana admin, maintainer, upgrade authority | `9PXkb5zs7SUSsYc3EiSYTmQ1BoNTTjV1a43tqYbyk6Kn` |
| Solana signer and settlement authority | `3mncHJAbf3eG1xFtDGP7iPFGConJhf9tBCUkWaNSFH9V` |
| Solana start slot, lookup table | 512755994, `UsBnj4zvqtTnBRzTEoJ6LgJJ1EYSwE1ByCLTnE6teyD` |

- [x] Deploy the Base Gateway with `script/ops/DeployGateway.s.sol`.
- [x] Read every role and setting of the new proxy back from the chain.
- [x] Deploy the Solana program and Config with `deploy-cluster.ts --apply`.
- [x] Confirm a second `deploy-cluster.ts` preview lists no actions.

## Keys

- [ ] Store each key in the approved vault:
  - `evm-deployer.key`: Base admin and maintainer;
  - `deployer.json`: Solana admin, maintainer, and upgrade authority;
  - `signer.json`: Solana signer;
  - `packages/solana/deployments/devnet-program-keypair.json`: the program ID keypair.
- [ ] Confirm another operator can restore every key from the vault.

The program ID keypair goes to the vault only, never to CI.
An upgrade needs the upgrade authority, not the program keypair.
`pnpm build:devnet` copies the file, so restore it before a devnet build.

## Before merge

- [ ] Rebase the branch on `main`, when the owner asks.
- [ ] Commit `deploy/test/config.yaml`:
  - `gateway_contract_address` and `gateway_address` are `0x485e…9071`;
  - `previous_gateway_addresses` lists `0xbe65…27D7`.
- [x] Commit `packages/contracts/deployments/base-sepolia-test.json`, the record of the new proxy.
  `TestEveryDeployedGatewayHasARecord` fails while `deploy/test/config.yaml` names a proxy with no record.
- [ ] Get a green `signoff` and `signoff/e2e` on the tip.
- [ ] Set these repository variables before the merge, because a push can start a deploy:
  - `TEST_BASE_HISTORY_FROM_BLOCK` = `48317023`;
  - `PROD_BASE_HISTORY_FROM_BLOCK` = `48495195`;
  - `TEST_VITE_GATEWAY_ADDRESS` = `0x485ec8f750CbeE5A0F7002f659967EeaE78B9071`;
  - `TEST_VITE_SOLANA_RPC_URL` and `TEST_VITE_SOLANA_WS_URL` = the allowlisted devnet endpoints;
  - `PROD_VITE_SOLANA_RPC_URL` = the allowlisted mainnet endpoint;
  - `TEST_SOLANA_DEPLOYMENT_JSON` = the JSON line in `.leaguefun-devnet/apply-14aK.log`.
- [ ] Set these secrets:
  - `TEST_SOLANA_RPC_URL` = the server application's devnet HTTPS endpoint;
  - `TEST_SOLANA_VOUCHER_SIGNER_KEY` = the `signer.json` bytes;
  - `TEST_SOLANA_SETTLEMENT_AUTHORITY_KEY` = the same `signer.json` bytes.
- [ ] Keep `TEST_GATEWAY_SIGNER_PRIVATE_KEY`. The new proxy uses the same signer.
- [ ] Confirm `TEST_SETTLEMENTS_HOST` and the `TEST_R2_*` values name the test settlement bucket.

## Drain the old proxy

A league on the old proxy settles only while the backend points at that proxy.
After the switch, the web claims only from the new proxy.

- [ ] Disable every recurring schedule on the test box, so no new league starts on the old proxy.
- [ ] Wait until every active league on the old proxy is distributed.
  `activePrizepool()` on `0xbe65…27D7` answers 0.
- [ ] Record `totalClaimable()`, `referralPool()`, and the USDC balance of the old proxy.
- [ ] Decide what happens to unclaimed amounts: tell the players, or accept them as lost testnet funds.
  A player can still call `claim()` on the old proxy directly.

## Preflight

- [ ] Confirm the box config sets `gateway_chain_id` to `84532`.
- [ ] Take a database dump.
- [ ] Restore that dump into a disposable database and verify the restored schema.
- [ ] Confirm `pending_pro_purchases` has no open row with a non-EVM wallet:

  ```sql
  SELECT id, wallet_address
  FROM pending_pro_purchases
  WHERE wallet_address !~* '^0x[0-9a-f]{40}$';
  ```

  The result must contain no rows.
- [ ] Run the R2 bucket and custom-domain provisioning.
- [ ] Confirm an unauthenticated request can reach the settlement host.
- [ ] Confirm the Solana rent vault holds 0.1 SOL and the signer holds devnet SOL for fees.

## Deploy

- [ ] Merge. The owner merges.
- [ ] Confirm the deploy-api and deploy-pages runs for `test` pass.
- [ ] Confirm the API log reports the Base Merkle capability.
- [ ] Confirm the scheduler log reports `Base Merkle publishing is on`.
- [ ] Confirm the scheduler log reports the Solana deployment `devnet`.
- [ ] Confirm `/chains` lists Base Sepolia and Solana devnet.
- [ ] Enable the recurring schedules again.

## Postflight

- [ ] Create, join, settle, and claim one Base Merkle league.
- [ ] Create, join, settle, and claim one Solana league.
- [ ] Download each prize file without authentication.
- [ ] Confirm each downloaded file hash equals its on-chain `listHash`.
- [ ] Confirm the new proxy's USDC balance covers all tracked liabilities.
- [ ] Confirm the solvency check is green.

## Tear down the solana stack

The solana stack runs on the old Solana program `FvWQzJ2yFbwRV2w7fDrAnycbfd4h74ckpJt9foRagZdw`.
This branch builds for the new program ID, so it can no longer upgrade that program.

- [ ] Follow `docs/DEPLOY-RUNBOOK.md` section 14.
- [x] Remove `packages/contracts/deployments/base-sepolia-solana-stack.json`.
- [ ] Remove the `SOLANA_*` repository variables and secrets.

## Upgrade the Solana program

The admin approves every upgrade, as `approveUpgrade` does on Base.
On this deployment the deployer is also the admin, so it does both steps.

The maintainer proposes:

- [ ] Build with `pnpm build:devnet`.
- [ ] Record the build hash: `sha256sum target/devnet/deploy/leaguefun_solana.so`.
- [ ] If the build is larger than the program account, extend it first:
  `solana program extend 14aKXLZPBrERsSfodNeXaotiYgTsjh8zC2PFDVkJ5FCV <bytes> --url <rpc> --keypair <deployer.json>`.
- [ ] Write the build to a buffer:
  `solana program write-buffer target/devnet/deploy/leaguefun_solana.so --url <rpc> --keypair <deployer.json>`.
- [ ] Hand the buffer to the admin, when the admin is another key:
  `solana program set-buffer-authority <buffer> --new-buffer-authority <admin> --url <rpc> --keypair <deployer.json>`.

The admin approves:

- [ ] Dump the buffer: `solana program dump <buffer> buffer.so --url <rpc>`.
- [ ] Confirm its hash equals the build hash.
- [ ] Upgrade: `solana program upgrade <buffer> 14aKXLZPBrERsSfodNeXaotiYgTsjh8zC2PFDVkJ5FCV --upgrade-authority <admin.json> --url <rpc>`.

With a Squads admin, the maintainer creates an upgrade proposal for the same buffer, and the admin approves it in Squads.

## Rollback

The API image can return to the prior release.
Restore its matching configuration and secrets with that image.
The prior configuration points at the old proxy, which still settles and claims.

Applied Solana transactions and initialized accounts cannot be rolled back.
A correction requires new transactions or a replacement deployment.
