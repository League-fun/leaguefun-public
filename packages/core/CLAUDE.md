# @leaguefun/core

Shared business logic: API client, wire types, query options, the HostAdapter,
chain reads, and the join flow. Components render; this package decides.
`docs/WHITEPAPER.md` states each product rule and its build status. Read it
before you change a rule.

## Invariants

- **No DOM. This package must run under Expo.** `tsconfig.json` uses
  `lib: ["ES2023"]`. Browser APIs arrive as injected seams (`JoinStore`,
  `FetchLike`, `PrivyBridge`).
- The API client never throws on HTTP errors. It returns
  `{ok, data | error, status}`. Only `queries.ts` and `mutations.ts` throw
  `ApiError`, at the TanStack Query boundary.
- Query keys live only in `queryKeys` (`src/queries.ts`). An inline key forks
  the cache and breaks invalidation.

## Extensionful imports

- Every relative import carries `.ts`. Plain Node (for example
  `apps/web/vite/pageMeta.ts`) has no extensionless fallback.
- `biome.json` cannot hold comments, so this is its explanation.
  `useImportExtensions` needs the workspace-wide `project` domain. That domain
  also enables `noUnresolvedImports`, `useJsonImportAttributes` and
  `noImportCycles`, so the top level turns those off. Only the
  `packages/core` override turns `useImportExtensions` on.
- A consumer that typechecks this source needs `allowImportingTsExtensions`
  in its `tsconfig.json`.

## Money

The API does not send atomic USDC everywhere. `money.ts` is the boundary:

| Wire field | Encoding | Convert with |
|---|---|---|
| `entry_fee`, `sponsor_amount_usdt`, `total_volume` | **cents** (2dp), JSON number | `atomicFromCents()` |
| `*_usdt`, `pending_amount`, `price`, `amount` | atomic units, decimal **string** | `parseAtomic()` |
| `*_decimal` | pre-formatted display string | ignore; format with `format.ts` |

## HostAdapter

- `tx.signing: "auto"` says the app already showed the amount and recipient.
  An adapter skips its own modal only for a wallet it provisioned.
- A provisioned wallet is not the same test as sponsorship. Sponsorship also
  needs `sponsorshipAvailable` on the chain. Asking Privy to sponsor where no
  paymaster exists (anvil, `eip155:31337`) fails the whole send.
- For a wallet the player brought, the adapter omits Privy's `showWalletUIs`.
  It never sends `false` (`WebHostAdapter.ts`).
- `HostTxError.nonRetryable` marks a failure where a retry can double-spend.

## The join flow (`join/machine.ts`)

- It is resumable. The voucher persists before the first wallet prompt.
- It preflights chain, payment token, balance and voucher deadline before any
  signature prompt.
- A record past `apply` never re-submits its voucher. The voucher is consumed.
- A Solana send that may have left is never repeated. The program keeps no
  join nonce (`docs/DECISIONS.md` 2026-09-23 #9).

## Only the player sets the captain

No role button, repair or removal in `draft.ts` fills an empty captain
slot on the player's behalf (`docs/DECISIONS.md` 2026-09-06).
