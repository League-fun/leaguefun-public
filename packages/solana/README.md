# Solana program foundation

This package contains the native Solana program for League.fun.
It uses Anchor and the classic SPL Token Program.
The package is licensed under the repository Business Source License 1.1.

## Current scope

The program has one league format and one instruction set.
It implements these operations:

- Initialize one configuration through the program upgrade authority.
- Change application roles and pause state.
- Fund the configuration treasury with checked token transfers.
- Create and join leagues with Ed25519 vouchers that expire.
- Sponsor an open league until its settlement eligibility time.
- Cancel an open league. A cancellation moves no tokens.
- Publish one root and one total for the prize list, or for the refund list of
  a cancelled league. The rest of the pool goes to the treasury.
- Claim one leaf of a published list with an OpenZeppelin standard-tree proof.

The server is trusted to build each list. The program keeps no member list: a
league keeps its pool, the published root and total, and the amount paid. A
claim bitmap in lazily created pages pays each leaf once.
[`docs/protocol/merkle-settlement-v1.md`](../../docs/protocol/merkle-settlement-v1.md)
defines the lifecycle and the tree. Every event goes through `emit_cpi!`.
Each league uses a separate token vault controlled by its league account.

Create and join use the fixed bytes in [`spec/authorization.md`](./spec/authorization.md).
The immediately preceding instruction must verify those bytes through the native Ed25519 program.

Referrals and PRO mirror Base (docs/DECISIONS.md 2026-09-23 #3, #4, and #10).
A join voucher sets the referrer's share of the 5% protocol fee.
The program holds the shares in one referral vault per configuration and keeps a balance account per referrer.
`claim_referral` pays the whole balance.
`buy_pro` pays the configured PRO price to the fee recipient, and the backend grants PRO to the buyer's account.
`set_pro_price` sets the price; a zero price refuses every purchase.

~~The program is a local implementation milestone, not production readiness or
a supported-capacity claim.~~ The program runs on Solana devnet for the test box.
The docs describe it as part of production (`docs/DECISIONS.md` 2026-10-22),
~~but its mainnet deployment has no address yet.~~ Its mainnet program
`LFunTf3nJjdBJDLaLTVX8uWYanRq2MstKDfhAvf78Wd` was deployed on 2026-11-05.
`docs/DEPLOY.md` §9 lists what each box serves.

## Toolchain

The package pins these versions:

- Rust 1.91.1
- Program minimum supported Rust version 1.89.0
- Anchor CLI and crates 1.2.0
- Solana CLI and validator 4.1.2
- Solana platform tools 1.54 with bundled Rust 1.89.0

Use the repository tools container.
Do not install these tools on the host.

```sh
pnpm --dir packages/solana build
pnpm --dir packages/solana test
pnpm --dir packages/solana check
```

`build` must produce `target/deploy/leaguefun_solana.so` and an Interface Definition Language file.
`test` must run against the pinned local validator.
The package is not release-ready until validator integration tests cover every active money path.

The test gate uses a package-owned legacy-validator runner because Anchor CLI 1.2.0
blocks in its synchronous program-log WebSocket subscription before it spawns Vitest
with this pinned Agave validator. The runner still loads both real SBF artifacts through
the upgradeable loader, verifies their live bytes and authority, exports the Anchor
provider variables, and runs the complete Vitest directory. Each run owns a uniquely
named ledger below `target/`, a fixed-port lock, and only its spawned process groups.
The same lock covers the security checks, Rust tests, and artifact build; signals stop
and reap those owned process groups before another run can acquire it.
Failed-run logs and ledgers are preserved below `target/validator-test.*`.

`pnpm dev` starts the persistent local validator in the foreground.
It keeps its ledger below `target/` and does not reset it automatically.
Its RPC/WebSocket ports are 8899/8900 and its Agave-required dynamic range is 8901-8927.
Ephemeral tests use the disjoint 18999/19000 and 19001-19027 ranges.
Run `scripts/deploy-local.sh` after `pnpm build` to deploy and initialize local state.
It reads the chain and does only what is missing: it deploys the program, or
upgrades it when the built bytes differ, and creates the mint, the Config, and the
treasury seed. A rerun on the same ledger changes nothing. It writes the inventory to
ignored `deployments/local.json`. A nonblocking kernel lock beside that inventory
serializes deployment across the separate compiler and persistent-stack target volumes.

For devnet, place the private program keypair outside Git. Set
`SOLANA_PROGRAM_KEYPAIR` to its path before `pnpm build:devnet`.
Then run `pnpm deploy:cluster --` with every argument shown by the command.
It needs the RPC, authority keypair, mint, fee token account, role addresses,
fee rate, and treasury seed. The command previews by default. Add `--apply`
only after reviewing that preview. A successful apply prints the complete
`settlement.solana` block. It also prints the
`TEST_SOLANA_DEPLOYMENT_JSON` repository-variable value.
Store the program keypair, authority keypair, and deployment JSON outside this checkout.
Later runs pass the recorded table through `--lookup-table`.
The command verifies that table before reusing it.

For mainnet, build with `pnpm build:mainnet`. The build never copies the
program keypair. Then pass `--cluster mainnet`, `--program-keypair` and
`--admin` to `pnpm deploy:cluster`. The apply prints the
`PROD_SOLANA_DEPLOYMENT_JSON` value. `docs/releases/solana-mainnet.md` is the
checklist. Each cluster's addresses, paths and guards are in `CLUSTERS`
(`scripts/deployment-guards.ts`).

## Security boundaries

Initialization requires the current loader upgrade authority.
Application roles do not grant program-upgrade permission.
Money operations accept only the classic SPL Token Program.
Account constraints bind the mint, token owner, league vault, wallet, and PDA seeds.
All token transfers use `transfer_checked` with the configured mint decimals.
All counters and balances use checked arithmetic.

A published total never exceeds the league pool, and claims never pay past it.

The upgrade authority, production role keys, deployment keys, cluster mint, and operating capacity remain release decisions.
Do not infer those values from local fixtures.
All committed keys under `tests/fixtures` are public local-test keys.
Never use them in a production build or deployment.
