import type { Theme } from "vitepress";
import DefaultTheme from "vitepress/theme";
// The ONLY place colors exist (CLAUDE.md invariant 3). Imported here, not
// via a CSS `@import` inside custom.css, so this package's dependency on
// @leaguefun/tokens is visible to knip and to `pnpm why` alike — a CSS-only
// `@import` resolves fine at build time but leaves no trace either tool can
// see.
import "@leaguefun/tokens/tokens.css";
import "./custom.css";
import { initErrorTracking } from "./errorTracking";

export default {
  extends: DefaultTheme,
  /**
   * VitePress calls this once per app instance — on the server for each page
   * it prerenders, and once in the browser on hydration. `initErrorTracking`
   * returns immediately in the first case (no `window`) and in any build with
   * no DSN, so this costs nothing in either.
   *
   * Fire-and-forget, like apps/web's bootstrap: observability must never sit
   * on the path that renders the page.
   */
  enhanceApp() {
    void initErrorTracking();
  },
} satisfies Theme;
