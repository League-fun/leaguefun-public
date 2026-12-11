# Reconcile duplicate wallet bindings

Some Privy users received more than one embedded EVM wallet. The web and API
select the lowest HD wallet index. Older `users.wallet_address` values can
still name another wallet because normal resolution fills only null values.

`reresolve-wallets` compares every stored binding with the user's current
Privy embedded-wallet set. It scans users in stable pages and calls Privy
sequentially. Preview mode is the default.

The command applies a change only when all these conditions hold:

- Privy returns at least two distinct embedded EVM wallets.
- Privy owns both the stored and selected addresses.
- The selected address differs from the stored address.
- The stored address still matches the previewed database value.

The last condition is a compare-and-swap guard. A concurrent change produces
a failure instead of an overwrite. Missing and unowned bindings are reported
without changes. Resolution and update failures produce a nonzero exit.

## Deployment

Deploy the referral attribution fix from issue 271 before applying this repair.
Referral ingestion must no longer identify referees through the mutable profile
wallet.

The command ships in the API image as `/usr/local/bin/reresolve-wallets`. It
uses the API service's database and Privy configuration. The stack must be up.

Find the running API image:

```sh
cd /root/leaguefun
img=$(docker ps --filter label=com.docker.compose.project=leaguefun \
                --filter label=com.docker.compose.service=api \
                --format '{{.Image}}' | head -1)
```

Preview every binding and save the JSON Lines output:

```sh
LF_API_IMAGE="$img" docker compose run --rm --no-deps -T api \
  /usr/local/bin/reresolve-wallets > wallet-reresolution-preview.jsonl
```

Review every `candidate`, `foreign_binding`, and `missing_binding` result.
Confirm the final summary has zero failures. Then apply safe candidates:

```sh
LF_API_IMAGE="$img" docker compose run --rm --no-deps -T api \
  /usr/local/bin/reresolve-wallets --apply \
  > wallet-reresolution-apply.jsonl
```

Compare the preview and apply outputs. Every preview candidate must become
`updated` or `unchanged`. A `conflict` means the database changed between
reading and writing. Investigate it before another run.

No production record changes without `--apply`.

## Cause control

~~The production web runtime configures Privy with
`createOnLogin: "users-without-wallets"`. It has no manual `createWallet()`
call. The only remaining manual call is inside the local development adapter.
Before applying this repair, confirm the deployed web release contains that
configuration.~~ Since 2026-11-12 the app is the only creator of the EVM
wallet (`docs/DECISIONS.md`, 2026-11-12). Privy creates no wallet at login,
and `useEnsureWallet` in `apps/web/src/host/PrivyRuntime.tsx` makes the one
`createWallet()` call, under a lock, after it reads the user again. The call
carries one idempotency key per account and chain (2026-11-12 #7). Confirm
Privy reports no newer duplicate creation dates.

## Rollback

Keep both JSON Lines files with the deployment record. Each updated line names
the exact old and new addresses. Restore only an affected row whose current
value still equals that line's new address. Use the same compare-and-swap
condition as the command. Stop if any row has changed again.

## Retirement

Run preview again after test and production apply runs. Retire the binary when
both environments have zero candidates and no unexplained anomalies. Remove
the command and its Dockerfile entries in that cleanup change.
