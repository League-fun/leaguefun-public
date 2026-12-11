# How to sponsor a league

This tops up a league's prize pool with USDC. Anyone can do it. The money goes
to the league's winners when prizes are published. It works only on a Merkle
league whose funding is still open. A league created before the upgrade rejects
sponsorship (docs/DECISIONS.md 2026-09-23 #2).

~~Note: `sponsorLeague` ships with the next contract upgrade (v-next). It does
not exist on mainnet until that upgrade is live.~~ `sponsorLeague` is live on
mainnet since the 2026-10-22 upgrade (`packages/contracts/deployments/base-mainnet.json`).

## What happens to your money

There are two outcomes.

1. **The league completes.** Your sponsorship is part of the prize pool and is
   paid to the winners in the published split.
2. **The league is cancelled.** You get your full sponsorship back. Each
   sponsorship payment is its own leaf of the refund list, so two payments
   are two refunds. Claim them with `claimSettlement` or `claimSettlements`,
   using the proof the League.fun app provides. Anyone can also rebuild the
   refund list from the league's join and sponsorship events. The claim pays
   the wallet that sponsored.

Claiming is blocked while the contract is paused. A pause does not change what
you are owed.

## Base mainnet addresses

These are the live production addresses, verified on-chain 2026-08-18 and
re-verified 2026-09-01. The Safe template below is pre-filled with them.

- Gateway proxy (LIVE): `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB`
- USDC (canonical Circle): `0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913`
- Old Gateway proxy (RETIRED, paused — do not send funds): `0x0443Dc971f0c5d2E36687Bd17F9E546C9E64E97a`

Note (corrected 2026-09-01 — the Shape-B upgrade of ~2026-08-26/27 changed
half of this): the live mainnet contract now **has treasury seeding** — its
`VOUCHER_TYPEHASH` is the 9-field variant (`0x66aa4ea1…`) with
`initialPrizepool`, verified on-chain 2026-09-01. ~~But it still has **no
`sponsorLeague`** (the selector is absent from the live bytecode; that arrives
with the next upgrade).~~ Since the 2026-10-22 upgrade it also has
`sponsorLeague`, for Merkle leagues (`packages/contracts/deployments/base-mainnet.json`). This section previously
said live was the 8-field variant `0x29586ca1…` with neither feature; that was
true when measured 2026-08-18 and is not anymore.

~~Until the next upgrade is live on mainnet, there is still no **permissionless**
way to top up a mainnet prize pool: the only path in is the backend seeding a
league **at creation** via a signer-authorized `initialPrizepool` voucher,
drawn from the contract's excess balance.~~ `sponsorLeague` is the
permissionless way to top up a Merkle league. A legacy league, created before
the upgrade, refuses it. Do not transfer USDC to the Gateway
expecting it to reach a specific league — it sits as excess, which only the
seeding path (or ADMIN via the now-live `rescueTokens`) can move.

For testnet or local runs, use the addresses from your deployment
(`deployments/local.json` for the local stack).

## Amounts: USDC has 6 decimals

On-chain amounts are in atomic units. Multiply the USDC amount by 1,000,000.

- 50 USDC = `50000000`
- 100 USDC = `100000000`
- 1,000 USDC = `1000000000`

## Option A: from a regular wallet with `cast`

Two steps. First approve the Gateway to pull your USDC. Then sponsor.

Replace the placeholders:

- `$RPC_URL` — your Base RPC endpoint, e.g. `https://mainnet.base.org`
- `$USDC_ADDRESS` — the USDC token address
- `$GATEWAY_ADDRESS` — the League.fun Gateway proxy address
- `$LEAGUE_ID` — the league you want to sponsor
- `$AMOUNT` — atomic units (see above; 50 USDC = 50000000)

Step 1 — approve:

```sh
cast send $USDC_ADDRESS \
  "approve(address,uint256)" $GATEWAY_ADDRESS $AMOUNT \
  --rpc-url $RPC_URL \
  --ledger
```

Step 2 — sponsor:

```sh
cast send $GATEWAY_ADDRESS \
  "sponsorLeague(uint256,uint256)" $LEAGUE_ID $AMOUNT \
  --rpc-url $RPC_URL \
  --ledger
```

`--ledger` signs with a Ledger hardware wallet. If you use a different signer,
use the matching cast flag for it. Never paste a raw private key into a command.

Check it worked:

```sh
cast call $GATEWAY_ADDRESS "getLeague(uint256)((uint256,uint256,address[],uint8))" $LEAGUE_ID --rpc-url $RPC_URL
```

The second number is the prize pool. It should have grown by your amount.

## Option B: from the Gnosis Safe

Use the template file `docs/safe-sponsor-league.json`. It batches the approve
and the sponsorLeague call into one Safe transaction.

1. Open the file in a text editor. The mainnet USDC and Gateway addresses are
   already filled in — verify them against the list above.
2. Set both `amount` fields to the same atomic amount (50 USDC = `50000000`).
3. Set `leagueId` to the league you want to sponsor.
4. In the Safe web app, open Apps -> Transaction Builder.
5. Drag the edited JSON file into the Transaction Builder ("Load batch" /
   drag-and-drop area).
6. Review both decoded calls, press Create Batch, then Send Batch.
7. Collect the other signatures and execute as usual.
