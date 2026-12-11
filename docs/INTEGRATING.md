# How to integrate League.fun in your frontend

Status: written 2026-08-18. Honest about what ships today vs. what is a
designed seam. License note: the code is BUSL-1.1 (see `docs/LICENSING.md`);
integrating via the public app, the API, or the deployed contract does not
require a code license.

League.fun is one app that runs on three kinds of surface: standalone web
(league.fun), the Farcaster mini app, and embedded inside an external host
(a wallet's dapp browser, an in-app webview, a partner product). The
architecture that makes this possible is the **HostAdapter**: the app never
asks "who is hosting me" — it asks one interface for login, wallet, chain,
and link handling. A new surface is a new adapter, not a fork.

Pick your integration level.

## Level 1 — Link out (ships today, zero work)

Open `https://league.fun` in a browser, webview, or dapp browser.

- The app is mobile-first and installable as a PWA. It renders fully without a
  wallet — browsing leagues and leaderboards needs no sign-in.
- **Referral attribution**: append `?ref=<code>` to any entry link. The code
  is captured before OAuth redirects and bound at signup. If you have a
  referral code, your traffic earns the referral fee share (30–50% of the
  platform's 5% fee, per `docs/PRODUCT.md` §5) — paid on-chain, self-claimed.
- Embedding in an iframe requires being on the CSP `frame-ancestors`
  allowlist. That list ships with the deploy config (`docs/DEPLOY.md`). Ask.

## Level 2 — Host surface via HostAdapter (the seam; Farcaster first)

For hosts that want League.fun to use THEIR auth and wallet instead of
Privy's embedded wallet.

The contract is `HostAdapter` in `packages/core/src/host/HostAdapter.ts`:

| Member | The host answers |
|---|---|
| `kind` | `"web" \| "farcaster" \| "embedded"` |
| `login()` / `logout()` | how a session starts and ends |
| `getAuthToken()` | the bearer the API will verify |
| `getActiveWalletAddress()` | which wallet signs |
| `getChainId()` | which chain the host is on (Base = 8453) |
| `sendTransaction(tx)` | how a transaction gets signed and sent |
| `openUrl(url)` | how external links open (hosts often sandbox `window.open`) |

Identity stays the Privy DID on every surface. The wallet is a session
attribute — in the mini app the Farcaster host wallet signs; in an embedded
host, the host's EIP-1193 provider signs. This split is why one codebase can
serve all three surfaces.

**Status, plainly:** `WebHostAdapter` ships and runs production flows.
`FarcasterHostAdapter` and `EmbeddedHostAdapter` exist as typed seams with the
interface satisfied — the working Farcaster implementation exists in the
legacy repo (dual-mode detection, `sdk.actions.ready()`, silent Privy login,
host-wallet connect, chain gate) and is on the port backlog
(`docs/MIGRATION.md`). A MetaMask-style host integration means finishing
`EmbeddedHostAdapter` against your provider: detection, an EIP-1193 bridge
into `sendTransaction`, and an auth exchange. Budget it as days, not months —
the app-side abstraction is done and the Farcaster adapter is the template.

## Level 3 — Protocol level (API + contract, ships today)

Skip our UI entirely.

**Read the API (public, no auth):**

- `GET https://<api-host>/leagues` — leagues with filters
  (`?enrollment_status=enrolling|upcoming|in_progress|ended`).
  `?ended=joined` drops each ended league that the caller did not join. It
  needs an authenticated caller: without a token it drops every ended league.
  `?coins=map` returns `{ leagues, coins }`: each league lists coin ids, and
  `coins` maps each id to its symbol and image once.
- `GET /leagues/:id` · `GET /leagues/:id/leaderboard` (live standings +
  payout preview) · `GET /leaderboard` (global XP) · `GET /pro/price`

**Authenticated flows** need a Privy JWT for our app (`Authorization:
Bearer`). There is deliberately **no permissionless join**: every
`createLeague`/`applyLeague` requires an EIP-712 voucher signed by the
backend (anti-abuse, referral binding, fee integrity). Your frontend calls
`POST /leagues/:id/join`, receives the signed voucher, and submits it
on-chain from the user's wallet.

**On-chain (Base mainnet):**

- Gateway proxy: `0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB`
  (USDC `0x8335…2913`). ABI: `packages/contracts/src/interfaces/IGateway.sol`.
- The join sequence: `USDC.approve(gateway, fee)` →
  `gateway.applyLeague(leagueId, voucher)`. Free leagues skip the approve
  (zero-fee vouchers are first-class).
- Winners self-claim: `gateway.claim()`. Referrers: `gateway.claimReferral()`.
- Index the events (`LeagueCreated`, `PlayerApplied`, `PrizeDistributed`,
  `Claimed`, `ReferralAccrued`, …) from `IGateway.sol`. Note the upgrade
  window rule in `docs/UPGRADES.md` §5a if you build an indexer.
- Fund a prize pool: ~~**not possible on mainnet today.** Verified on-chain
  2026-08-18: the live implementation has an 8-field voucher (no
  `initialPrizepool`) and no `sponsorLeague`, so prize pools grow only from
  entry fees. Treasury seeding at creation and the permissionless
  `sponsorLeague` top-up both arrive with the v-next upgrade.~~ Both paths are
  live on mainnet. Treasury seeding at creation is live since the Shape-B
  upgrade of 2026-08-26/27. The permissionless `sponsorLeague` top-up is live
  since the 2026-10-22 upgrade, for Merkle leagues only
  (`packages/contracts/deployments/base-mainnet.json`). See `packages/contracts/docs/SPONSOR_RECIPE.md`.

## The rules that do not bend

1. Vouchers are the authorization layer. No voucher, no join — on every
   surface, including yours.
2. Identity is the Privy DID. Wallets are attributes.
3. Money is atomic USDC (6 decimals) on-chain; the API wire uses cents for
   fees. `packages/core/src/money.ts` is the reference converter.
4. Never ask users to paste keys, and never proxy their signatures. Hosts
   sign through their own wallet UX via `sendTransaction`.

## Contact points in code

`packages/core` (client, adapters, join machine) · `apps/web/src/host/`
(reference adapter wiring) · `packages/contracts` (ABI, recipes) ·
`docs/PRODUCT.md` (what the product promises users).
