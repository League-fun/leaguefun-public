# Solana mainnet launch

This checklist puts the `leaguefun-solana` program on Solana mainnet and turns
it on in production. Production serves Base only until the last step sets
`PROD_SOLANA_DEPLOYMENT_JSON`.

## Keys

Each key is a Solana CLI keypair file, a JSON array of 64 bytes. The owner
keeps each one in the 1Password shared vault. The repository holds only the
public keys.

| Role | Address | Custody |
|---|---|---|
| Program ID | `LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd` | 1Password only, never CI. Only the first deploy uses it |
| Maintainer and deployer | `A3NgAaxwCNKDaAr3CcmgQ1BoKbSF3A59NEq1LQPC11HN` | 1Password. It pays the deploy and stays the Config maintainer |
| Signer: voucher signer and settlement authority | `FBGifAmDmELn8JswDUaWcC2XGPjfkEAKFezegfQvJJEn` | 1Password, and the `PROD_SOLANA_VOUCHER_SIGNER_KEY` and `PROD_SOLANA_SETTLEMENT_AUTHORITY_KEY` secrets (both set 2026-11-04) |
| Admin and upgrade authority | Squads vault `4Gqdm9erzfspMCgUP59y5Gmr4uz1vFgWA5mLur1SCema` | Squads members (DECISIONS 2026-09-23 #7) |
| Fee recipient | ~~A Squads vault of a second multisig. Address to be added~~ The admin vault `4Gqdm9erzfspMCgUP59y5Gmr4uz1vFgWA5mLur1SCema`. Its USDC account is `8nN7M6meAMWierjiwyGHrGgYZrysZrPfz4sYQxhbVYVw` | Squads members (DECISIONS 2026-11-05) |

One key holds both signer roles, as the Base SIGNER does (`docs/KEYS.md`
§2.17). It pays the fees of publishes, cancels and scheduled creates, so it
needs a SOL balance.

The fee recipient receives the protocol fee of each join and each PRO
purchase, in its USDC associated token account. No instruction changes it
after `initialize_config` (`docs/KEYS.md` §2.19). A multisig keeps its address
when its members change, so a lost key does not need a new fee recipient.

## Deployment

The program was deployed on 2026-11-05 from `main` at `53768330`. The artifact
SHA-256 is `3fdf2d30ada318105b97beb164c8780e69465271a4e905a21f0f94e45c5bb436`,
520,392 bytes, and the program data has the same size.
`packages/solana/deployments/mainnet-cluster.json` is the inventory.

| Account | Address |
|---|---|
| Program | `LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd` |
| Config | `4XQz46GRDpJ3FFvBiM7TkZis8WwMYJbKLG4WVKvLKnbX` |
| Treasury vault | `DY9H3bV1FVntxJqo1BCwwuFHCw7MxvFUWaTaNDnjyC1o` |
| Rent vault | `9ha6mP34ph7qHYWeHrhuNuPhSuWCRrjGNcXPFS8SMRVd` |
| Lookup table | `F9e5sjZ2zvenTxsFtYcV87YCHbDncmhuWkF6ZzcmzJqv` |
| Fee destination | `8nN7M6meAMWierjiwyGHrGgYZrysZrPfz4sYQxhbVYVw` |

The vault holds the Config admin and the upgrade authority. The rent vault
holds 2 SOL, and the treasury holds no USDC. The maintainer set the PRO price
to 100 USDC, as on Base. The deploy starts at slot 465827182.

## Preflight: Squads rehearsal

- [x] The admin multisig exists. Its vault address is in the keys table.
- [x] The maintainer is a member with the Propose permission. Enough members
      to reach the threshold are available.
- [x] The maintainer holds at least 0.1 SOL. The rehearsal locks about
      0.065 SOL at most, and the close returns all but about 0.002 SOL.
- [x] The member who executes holds SOL for the fees and the Squads
      transaction rent.
- [x] The throwaway program ID has no account on mainnet
      (`solana account <throwaway ID>` returns `AccountNotFound`).
- [x] The rehearsal builds two versions of a small program as SBPF v3, the
      architecture of the real program. Version 2 behaves differently, so a
      call shows which version runs.
- [x] The same flow passed on a local validator started with
      `--clone-feature-set --url mainnet-beta`.

## Squads rehearsal

A closed program ID can never take a program again. The rehearsal uses a
throwaway keypair, never the program ID above.

1. The maintainer deploys version 1 under the throwaway ID at its exact size
   (`--max-len` equal to the artifact size). Then it hands the upgrade
   authority to the vault.
2. The maintainer writes version 2 to a buffer, then sets the buffer
   authority to the vault.
3. Simulate the upgrade as the vault. It fails with `AccountDataTooSmall`,
   because version 2 is larger than the program data.
4. The maintainer extends the program data by 10,240 bytes
   (`solana program extend <ID> 10240`). This needs no Squads transaction:
   `ExtendProgram` needs only a payer, and `ExtendProgramChecked` is inactive
   on mainnet. SIMD-0431 sets the minimum extend at 10,240 bytes, unless the
   extend reaches the maximum size.
5. The maintainer proposes the upgrade in Squads, with the maintainer as the
   spill account. The members approve and execute it.
6. Check that the program data bytes have the SHA-256 hash of version 2, and
   that a call shows the version 2 behavior.
7. Propose, approve and execute the loader `Close` instruction through the
   vault. Send the lamports to the maintainer.
8. Check that the program data account is gone and that the lamports arrived.
   The 36-byte program account keeps its rent, and its ID is burned.

The program has no instruction that closes its Config or withdraws its
treasury. Rent and USDC in those accounts stay there for good. The real deploy
therefore seeds no treasury until launch (`--treasury-seed 0`).

## Preflight: mainnet deploy

- [x] The rehearsal is complete: Squads executed both the upgrade and the
      close, and the maintainer received the lamports.
- [x] This branch is merged. Build from `main` with `pnpm build:mainnet`.
      The IDL address is the program ID above. Record the artifact's SHA-256.
- [x] The program ID has no account on mainnet.
- [ ] The program ID, maintainer and signer keys are in 1Password.
- [x] The admin vault address is in the keys table.
- [x] ~~The fee recipient multisig exists, distinct from the admin multisig.
      Its vault address is in the keys table.~~ The fee recipient is the admin
      vault (DECISIONS 2026-11-05).
- [x] The fee recipient's USDC associated token account exists. The vault is
      off curve, so the maintainer sent the associated token program's
      idempotent create instruction (data `[1]`). Its address is
      `--fee-destination`.
- [x] Choose `--max-len`. Mainnet rent is 5,080 lamports per byte
      (`solana rent`): 2.64 SOL at the artifact size, 5.33 SOL at 1 MiB. The
      close returns it.
- [x] The maintainer holds the program data rent, the 2 SOL rent vault target
      (`--rent-vault-lamports`), and at least 0.5 SOL for the Config, vault and
      lookup table accounts and the fees.
- [x] The signer holds SOL for fees.
- [x] `MAINNET_RPC_URL` is a dedicated RPC endpoint. The public endpoint can
      rate-limit the buffer writes of a 520 KB program.

## Deploy

Run these in the tools container from `packages/solana`.

```sh
pnpm build:mainnet
pnpm deploy:cluster -- --cluster mainnet \
  --rpc-url "$MAINNET_RPC_URL" \
  --upgrade-authority <maintainer keypair> \
  --program-keypair <program ID keypair> \
  --admin <Squads vault> \
  --payment-mint EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v \
  --fee-destination <fee recipient USDC account> \
  --voucher-signer FBGifAmDmELn8JswDUaWcC2XGPjfkEAKFezegfQvJJEn \
  --settlement-authority FBGifAmDmELn8JswDUaWcC2XGPjfkEAKFezegfQvJJEn \
  --protocol-fee-bps 500 \
  --treasury-seed 0 \
  --max-len <program data size>
```

- The command previews by default. Read its action list, then run it again
  with `--apply`.
- On mainnet the script refuses another payment mint than native USDC, and an
  admin that is the deployer.
- `--max-len` sizes the program data on the first deploy only. A later build
  that is larger needs an extend by the maintainer before the Squads upgrade
  (rehearsal step 4).
- The script hands the Config admin and then the upgrade authority to the
  vault. From then on, every upgrade goes through Squads.
- [x] Commit the printed `deployments/mainnet-cluster.json`. It holds public
      addresses only.
- [x] A second preview lists no actions.

## Turn it on

- [x] Set the `PROD_SOLANA_DEPLOYMENT_JSON` variable to the printed value.
- [ ] Deploy the API to production. `GET https://api.league.fun/chains` lists
      `solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`.
- [ ] Both API and scheduler logs show the Solana deployment line.
- [ ] Create, join, settle and claim one league on Solana mainnet.
- [ ] Dispatch Deploy Pages from `prod` for the docs app (`docs/DEPLOY.md` §9).
