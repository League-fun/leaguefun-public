import { defineConfig } from "vitepress";

/**
 * docs.league.fun — Markdown in, a static site out. VitePress reads these
 * files directly: no bespoke renderer, no second bundler (it runs on Vite,
 * same as apps/web). See apps/docs/CLAUDE.md for why this generator won.
 *
 * `srcDir` stays at the package root (the default) so content lives at
 * apps/docs/*.md and apps/docs/guide/*.md, next to this config, rather than
 * under an extra `docs/` nesting level vitepress' own docs favor — this repo
 * already has a top-level `docs/` for internal engineering notes, and a
 * second one one level down would be confusing.
 */
export default defineConfig({
  title: "League.fun Docs",
  description:
    "How League.fun works: leagues, drafting, scoring, prizes, and the contracts on Base and Solana.",
  cleanUrls: true,
  lastUpdated: false,
  // CLAUDE.md sits at this package's root, like every other workspace
  // package's — it is contributor/agent documentation, not a site page, and
  // without this vitepress renders it as a public /CLAUDE.html.
  srcExclude: ["CLAUDE.md"],
  // Broken internal links fail the build instead of shipping quietly. This is
  // this package's real correctness gate — see the `check` script.
  ignoreDeadLinks: false,

  // Bind mounts do not deliver inotify events on Docker Desktop, so the
  // watcher never fires and editing a .md file appears to do nothing until the
  // container is restarted. dev/compose.yaml sets LF_DEV_POLL for the
  // containerised run; a native `pnpm dev` leaves it unset and keeps free
  // filesystem events. Same switch, same reasoning as apps/web/vite.config.ts.
  vite: {
    server: process.env.LF_DEV_POLL
      ? { watch: { usePolling: true, interval: 300 } }
      : undefined,
    // Emit sourcemaps without the //# sourceMappingURL comment, matching
    // apps/web and apps/admin.
    //
    // The deploy uploads this app's dist to Sentry alongside the other two, and
    // without this it was uploading a directory with no maps in it: `sourcemaps
    // inject` stamped debug ids that paired to nothing, and every docs stack
    // trace stayed minified while the pipeline reported success.
    build: {
      sourcemap: "hidden",
      rollupOptions: {
        onwarn(warning, warn) {
          // VitePress renders Markdown without chaining a sourcemap. The
          // maps stay usable for the theme code; only page modules map
          // loosely, so this warning is noise for this package.
          if (
            warning.code === "SOURCEMAP_BROKEN" &&
            warning.plugin === "vitepress"
          )
            return;
          warn(warning);
        },
      },
    },
  },

  head: [["link", { rel: "icon", href: "/favicon.svg" }]],

  themeConfig: {
    nav: [
      { text: "Guide", link: "/guide/what-is-league-fun" },
      { text: "FAQ", link: "/faq" },
      { text: "Security", link: "/security" },
      { text: "Privacy", link: "/privacy" },
      { text: "Terms", link: "/terms" },
      { text: "Play now", link: "https://league.fun" },
    ],

    sidebar: [
      {
        text: "Guide",
        items: [
          { text: "What League.fun is", link: "/guide/what-is-league-fun" },
          { text: "Leagues", link: "/guide/leagues" },
          { text: "Drafting your team", link: "/guide/drafting" },
          { text: "Scoring", link: "/guide/scoring" },
          {
            text: "Prizes and claiming",
            link: "/guide/prizes-and-claiming",
          },
          { text: "Fees", link: "/guide/fees" },
          { text: "On-chain and the Gateway", link: "/guide/on-chain" },
        ],
      },
      { text: "FAQ", link: "/faq" },
    ],

    socialLinks: [
      { icon: "discord", link: "https://discord.gg/wChwkCryVJ" },
      { icon: "x", link: "https://x.com/Leaguedotfun" },
    ],

    footer: {
      message: "Fantasy sports for crypto, on Base and Solana.",
      copyright: "League.fun",
    },

    search: {
      provider: "local",
    },
  },
});
