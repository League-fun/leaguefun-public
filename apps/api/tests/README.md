# API end-to-end suite

This Deno suite runs the API, the scheduler, and the store together against a
real chain. It is also the executable contract for the `packages/core` client.

## Run it

From the repository root:

```sh
docker compose -p leaguefun-e2e -f dev/compose.yaml run --rm tools dev/e2e.sh
```

`dev/e2e.sh` purges, boots, runs, and tears down. `-p leaguefun-e2e` keeps
its `docker compose down` from removing the runner container. Use `--keep` to leave the
stack up. Use `--dirty` to run against a stack that is already up. Never sign
off from a `--dirty` run.

To run the task directly against a stack that `./dev/up.sh` booted:

```sh
docker compose -f dev/compose.yaml run --rm -w /workspace/apps/api/tests tools deno task e2e
```

Boot with `./dev/up.sh`, not a bare `docker compose up`. The bare command skips
the per-boot database purge.

## Operating rules

- **`src/reset_chain_state.ts` runs first.** It checks readiness and reconciles
  the database with the chain. It sets every `leagues.contract_league_id` to
  NULL, because the Gateway is redeployed on each boot. Never run it while a
  suite is running.
- **`deno.lock` is frozen** (`"lock": { "frozen": true }` in `deno.json`).
  Deno ignores pnpm's `minimumReleaseAge`, so the lock is the only pin. Import
  a package through the `imports` map, not by URL. `deno outdated` reads only
  the map. After you change an import, refresh the lock from `apps/api/tests`
  in the tools container, then commit it:

  ```sh
  deno install --frozen=false --entrypoint src/*.ts print_voucher.ts
  ```

- **Do not "simplify" `utils.isolateWalletToUser`.** It parks displaced holders
  on a synthetic `0xdead…` address, never NULL. A NULL `wallet_address` makes a
  user eligible for wallet re-resolution. `RegistrationRetrySchedule` and
  `ResolveDetached` then write the wallet back through `SetWalletAddressIfNull`.
  `wallet_resolution_test.ts` pins this. The helper sets
  `league_wallet_address` to NULL on purpose. A placeholder in that column
  would receive referral credit.
- **The PRIV-03 scheduled-league join test always warn-skips.** `dev/up.sh`
  seeds two chain-linked scheduled leagues. `reset_chain_state.ts` then sets
  their `contract_league_id` to NULL, so the test finds no league to join.
- **CoinGecko is stubbed.** `dev/up.sh` points `dev.coingecko_base_url` at the
  scheduler dev API (`scheduler/dev-coingecko.go`). The real keyless tier
  rate-limits back-to-back runs. The fixture price is constant and equals the
  price `reset_chain_state.ts` seeds. `reset_chain_state.ts` fails if the
  fixture is missing. Set `LF_COINGECKO_KEY` to use the real service instead.
- **One wallet per file under `--parallel`.** The Gateway voucher nonce is
  strict per address, so two files on one wallet fail each other.
  `prize_claim_test.ts` owns anvil account #11 and funds itself. Copy that
  pattern.
- **A non-2xx from any dev endpoint fails the test.** The raw `request` arm in
  `src/client.ts` returns an error for any non-2xx, even with an empty body.
- **Drive time through the scheduler dev API on :8081.** Use mock snapshots,
  matchmaking, and event injection. Do not wait on real time.
- **Stack discovery is in `src/env.ts`.** Every value has an `LF_E2E_*`
  override.
