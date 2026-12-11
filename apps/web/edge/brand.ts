/**
 * The brand copy, once.
 *
 * These four strings were written out in five places — `index.html`'s
 * `<title>` and `<meta name="description">`, `edge/pageMeta.ts`'s homepage
 * card, `vite/farcasterManifest.ts`'s manifest JSON, `vite.config.ts`'s PWA
 * manifest, and the tagline in the rendered share image. Four of those are
 * read by something that never runs our JavaScript (a scraper, a Farcaster
 * client, an install prompt), so a rewrite that updated three of them would
 * look completely correct in a browser and be wrong everywhere it mattered.
 * The `index.html` pair was in fact already DEAD: `vite/pageMeta.ts` strips
 * and replaces both at build time, so editing them changed nothing at all.
 *
 * ## Why its own module, importing nothing
 *
 * Its consumers span four worlds: `vite.config.ts` and
 * `vite/farcasterManifest.ts` run on Vite's CONFIG graph, `edge/pageMeta.ts`
 * runs in a Cloudflare Pages Function, and `src/components/PageTitle.tsx` is
 * a browser bundle. It is import-free because it is four short
 * constants, every one of those four worlds reads it, and `edge/pageMeta.ts`
 * imports THIS module (for the route table's copy) rather than the other way
 * around, so a module this small has no business depending on
 * `@leaguefun/core`'s types, satori, or anything else `edge/pageMeta.ts` and
 * `edge/leagueImage.ts` pull in.
 *
 * `edge/pageMeta.ts` re-exports `SITE_NAME`, `DEFAULT_TITLE` and
 * `DEFAULT_DESCRIPTION` so the route table stays the one place a card's copy
 * is looked up; this is where the words live.
 */

/** The unqualified brand name — `og:site_name`, never a page title. */
export const SITE_NAME = "League.fun";

/** The homepage's `<title>`, the PWA manifest's `name`, the no-data fallback. */
export const DEFAULT_TITLE = "League.fun — fantasy sports for crypto";

/** The one-sentence pitch: `og:description`, the manifest, the app store copy. */
export const DEFAULT_DESCRIPTION =
  "Draft a team of coins, compete head-to-head, and win USDC prizes on Base.";

/** The three-word version. The Farcaster subtitle, and the share image's corner. */
export const TAGLINE = "Fantasy sports for crypto";
