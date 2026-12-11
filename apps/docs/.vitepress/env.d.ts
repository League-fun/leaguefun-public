// Ambient types for the side-effect CSS imports in theme/index.ts. VitePress'
// own theme is untyped for this (it is a Vite app, and Vite's own client
// types cover this — but pulling in `vite` here only for that one ambient
// declaration would be a second, redundant way to get it, since vitepress
// already carries Vite as a dependency).
declare module "*.css";

/**
 * Build-time env consumed by theme/errorTracking.ts. Declared here rather than
 * pulled in via `vite/client` for the same reason the CSS module above is: it
 * would be a second, redundant route to types vitepress already carries.
 */
interface ImportMetaEnv {
  /** Sentry ingest DSN. Empty ⇒ the SDK is eliminated from the build entirely. */
  readonly VITE_SENTRY_DSN?: string;
  /**
   * Commit SHA stamped in by .github/workflows/deploy-pages.yml. Absent in a
   * local build, where "unknown release" is the honest answer.
   */
  readonly VITE_SENTRY_RELEASE?: string;
  /**
   * Sentry environment for this deployment: "testnet" or "mainnet", injected
   * by .github/workflows/deploy-pages.yml. Absent locally, where "local" is
   * the honest answer.
   */
  readonly VITE_SENTRY_ENVIRONMENT?: string;
  readonly MODE: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
