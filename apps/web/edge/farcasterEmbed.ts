import { SITE_NAME } from "./brand";

/**
 * The Farcaster EMBED payload — the `fc:miniapp` / `fc:frame` tag that turns a
 * pasted league.fun link in a cast into a playable card instead of a bare URL.
 *
 * ## Why it is per page
 *
 * An embed injected at BUILD time is identical on every page: `action.url`
 * is always `<appUrl>/`, so a player who taps a shared LEAGUE link lands on
 * the homepage and has to find the league again. The embed is per-URL in
 * Farcaster's own spec; it belongs with the other per-route metadata, so it
 * comes out of the one route→meta table in `pageMeta.ts` like every `og:*` tag
 * does — the same table, the same escaping, the same four renderers.
 *
 * ## Why it is a module of its own, with NO `@leaguefun/core` import
 *
 * `vite/farcasterManifest.ts` still needs three of these constants for the
 * MANIFEST (`/.well-known/farcaster.json`), which is a different document with
 * a different lifetime — one static file per deploy, not one payload per page.
 * That plugin runs on the Vite CONFIG graph. This module stays
 * `@leaguefun/core`-free: it is tiny, `edge/pageMeta.ts` imports
 * it — not the other way round — for the per-route embed, and
 * `vite/farcasterManifest.ts` has no reason to pull in core's route table
 * just to read three constants. Splitting the shared values out is what lets
 * the manifest and the embed keep naming the same app without either
 * importing the other's world. The app's NAME comes from `edge/brand.ts`,
 * which imports nothing at all and is therefore readable from every one of
 * these worlds.
 *
 * No DOM and no `node:*` either: this is read by the Pages Function
 * (`workerd`), the Vite plugins (Node) and the app (browser) alike.
 */

/** Farcaster caps the embed button at 32 characters. */
export const BUTTON_TITLE = "Play League.fun";

/**
 * From `@leaguefun/tokens` (`--lf-bg-deep`). Both documents this feeds are
 * JSON, not CSS, so a literal is the same sanctioned copy the PWA manifest
 * already makes — a `var()` has nothing to resolve against inside a Farcaster
 * client's splash screen.
 */
export const SPLASH_BACKGROUND = "#0a0015";

export interface FarcasterEmbedInput {
  /** Absolute, no trailing slash — where the splash art is served from. */
  origin: string;
  /** Absolute URL the button LAUNCHES: this page, not the homepage. */
  pageUrl: string;
  /** Absolute URL of the card image. Farcaster wants a strict 3:2. */
  imageUrl: string;
  /**
   * `launch_miniapp` is current; `launch_frame` is the same thing under the
   * name older clients look for, which is why both tags come from one builder
   * and cannot describe two different apps.
   */
  actionType: "launch_miniapp" | "launch_frame";
}

/** The embed as the JSON string a `content="…"` attribute carries. */
export function buildFarcasterEmbed({
  origin,
  pageUrl,
  imageUrl,
  actionType,
}: FarcasterEmbedInput): string {
  return JSON.stringify({
    version: "1",
    imageUrl,
    button: {
      title: BUTTON_TITLE,
      action: {
        type: actionType,
        name: SITE_NAME,
        url: pageUrl,
        splashImageUrl: `${origin}/farcaster/splash.png`,
        splashBackgroundColor: SPLASH_BACKGROUND,
      },
    },
  });
}
