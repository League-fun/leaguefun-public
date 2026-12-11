/// <reference types="vite/client" />

/**
 * Build-time environment for the admin SPA. Declared so `import.meta.env.X`
 * is typed rather than `any` — which matters most for VITE_SENTRY_DSN, whose
 * `string | undefined` type is exactly what makes the dormancy guard
 * (`if (!DSN) return`) type-check as a real narrowing instead of a no-op.
 */
interface ImportMetaEnv {
  /** Public hostname serving this SPA. See .env.example. */
  readonly VITE_ADMIN_DOMAIN?: string;
  /** The player app's origin, for PRO code links. See .env.example. */
  readonly VITE_PLAYER_APP_URL?: string;
  /** Dev-only proxy target for /api/*. See vite.config.ts. */
  readonly VITE_DEV_API_TARGET?: string;
  /**
   * Sentry ingest DSN. Unset in local dev and CI, which is what keeps the SDK
   * out of the first-paint graph entirely — see src/lib/errorTracking.ts.
   */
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
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
