# @leaguefun/web

The player-facing app: a Vite and React single-page app, installable as a PWA.
It renders only. Business logic lives in `@leaguefun/core`.

- Figma is the design source. Every value goes into `@leaguefun/tokens`
  first (invariant 3).
- `docs/WHITEPAPER.md` is the product source. `docs/DECISIONS.md` holds the
  owner's design calls. Read it before you change a screen to match Figma.
- Check every screen at 390x844. `dev/e2e-web.sh` tests that width.

## Commands

- `pnpm dev`: Vite dev server. It boots with no env vars (`.env.example`).
- `pnpm check`: tsc, biome, `scripts/check-style.sh`,
  `scripts/check-sentry-dormant.sh`, and vitest.
- `pnpm test:e2e-web`: the Playwright browser suite in `tests/e2e`. It needs
  the local stack. `dev/e2e-web.sh` boots the stack and runs the suite.
- `pnpm build`, then `pnpm preview`: the only way to verify the PWA, the push
  service worker, and the built Farcaster manifest. Dev disables the service
  worker.
- `pnpm icons`: regenerates the PWA icon set from `@leaguefun/tokens`.

## Invariants

- **Tokens only.** No hex colors and no inline styles in TSX.
  `scripts/check-style.sh` fails `check` on either.
- **No `useEffect` for data fetching.** Use the `queryOptions` factories from
  `@leaguefun/core`. `useEffect` for DOM lifecycle is allowed.
- `src/env.ts` is the only place that reads `import.meta.env`.
- One API client (`src/lib/api.ts`) and one viem client (`src/lib/chain.ts`).
- Money is atomic USDC inside the app. The wire sends cents for `entry_fee`
  and `sponsor_amount_usdt` (table in `packages/core/CLAUDE.md`).
  `@leaguefun/core`'s `money.ts` is the only converter.

## Rules an agent can break

- **Never add an `/admin` route.** Admin is `apps/admin`, with its own auth
  (`docs/ADMIN_AUTH.md`). `src/components/Nav.test.tsx` asserts this.
- **Import `@privy-io/react-auth` only in `src/host/PrivyRuntime.tsx`.** Reach
  it only through the dynamic `import()` in `src/host/authRuntime.ts`, so the
  SDK stays off first paint. `authRuntime.test.ts` enforces this.
- **Keep `@solana-program/memo` in `package.json`.** No source file imports
  it, but `@privy-io/react-auth/solana` imports it at load.
- **Identity is the Privy DID** (`useAuth().did`). Never key anything off
  `walletAddress` or `x_handle`.
- **Every reload goes through `src/lib/staleBuild.ts`.** `skipWaiting` is
  `false` so an update never interrupts a join with money in it. A plain
  `location.reload()` cannot leave a stale build.
- **`HomePage`, `JoinPage`, `LeaguesPage` and `LoginPage` load eagerly; every
  other page uses `lazyPage()`.** Read the budget in the `src/AppRoutes.tsx` header comment
  before you move a page across that boundary.

## The Farcaster mini app

- **Import `@farcaster/*`, `wagmi`, and `@privy-io/react-auth/farcaster` only
  in the modules that `src/host/miniapp.ts` loads lazily.**
  `miniapp.test.ts` enforces this.
- **`VITE_MINIAPP_SIGNER` (`embedded` | `host`) is one switch.** Its effects
  live in core's `MiniAppSigner` and `FarcasterHostAdapter`, the bridge swap in
  `PrivyRuntime`, and the manifest gates. `docs/FARCASTER.md` is the launch
  document.

## Link previews — Open Graph on a SPA

- `edge/pageMeta.ts` is the one route-to-meta table (`pageMetaFor`). The Pages
  Function, the Vite plugin, the build, and `PageTitle` all read it. Do not
  set a title or meta tag anywhere else.
- Brand copy lives in `edge/brand.ts`, which imports nothing.
- The Pages Function never throws (`handleEdgeRequest`). It sits in front of
  every route, so a throw takes the site down. Only the image route returns
  a 500.
- The images are rendered at the edge (`edge/leagueImage.ts`).
  `satori` stays on `^0.32`. Version 0.33 and later fail every render in the
  Workers runtime. Test a bump with `wrangler pages dev dist`, with and
  without `--compatibility-flags=nodejs_compat` (`docs/DEPLOY.md`).
- The Pages Function must stay under Cloudflare's 3 MB free-plan Worker limit.
  Before you bump `satori` or `@resvg/resvg-wasm`, re-measure with
  `pnpm dlx wrangler@4.156.1 pages functions build --outdir <dir>`.

## Layout and dialogs

- A `backdrop-filter` or `transform` ancestor becomes the containing block
  for `position: fixed`. Open every dialog through `@leaguefun/ui`'s
  `dialogPortal`. Animations fill backwards only, and the page fade is
  opacity only, for the same reason.
- Touch targets are 44px or more, and no page scrolls sideways at 320px. The
  browser suite measures both.
- Below 640px the header keeps just the logo, the bell and the account
  control. A bottom tab bar carries the navigation.
- `tests/e2e/tablet.spec.ts` pins the rules for 640px to 1023px. Read it
  before you change a grid or a column breakpoint.
- The browser suite must not pay. A spec that needs a finished join or a paid
  league answers those reads itself, as `join.spec.ts` does.
  `x-follow.spec.ts` answers `GET /leagues/:id/x-follow` itself: both projects
  share an account, and the dev gate keeps one answer per account.
- A shell asset is PNG or SVG. WebP art stays out of the precache and needs
  a `runtimeCaching` rule. `vite/artCaching.test.ts` makes you classify each
  `public/` art directory.

## Screens

- **Cover art is append-only.** Run `scripts/optimize-images.sh`, then append
  to `ADDED_COVERS` in `packages/core/src/leagueArt.ts`. Never edit
  `LEGACY_COVERS`: its indices are what live leagues show. Keep the covers'
  `maxEntries` in `vite.config.ts` above the set size.
- **The join flow is two clicks**: the card's "Pick your team" link, then the
  draft's "Join for $N". Core sends with `signing: "auto"`, which skips the
  wallet modal only for a wallet the app provisioned. `JoinSheet` is the
  confirmation. Do not write copy that tells the player to confirm in a
  wallet.
- **Get PRO on the draft opens `BuyProModal` in place.** Navigating away
  discards the team the player built.
- **Pass `imageUrl` at every `CoinAvatar` call site.** Without it a coin
  outside the curated set shows only the ticker circle. The exception is the
  `HomePage` art (the team chip and the step card): the coins are a fixed,
  curated list.
- **Web Push asks once.** `WebPushPrompt` appears only in the join success
  state, and `lib/pushPromptStore.ts` latches a refusal.
  `NewLeagueNotifyCta` under an empty Upcoming section is a button, not a
  prompt. It ignores that latch, because the player starts it. Preferences gate
  push only. The inbox always receives everything, so a switch never hides
  a prize.
- `public/push-sw.js` is a plain script outside the bundle. It cannot import
  core. `sameOriginTarget` keeps every tap target on the same origin.
