/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

interface ImportMetaEnv {
  readonly VITE_SENTRY_DSN?: string;
  /**
   * Commit SHA stamped in by .github/workflows/deploy-pages.yml. Absent in a
   * local build, where "unknown release" is the honest answer.
   */
  readonly VITE_SENTRY_RELEASE?: string;
  readonly VITE_API_URL?: string;
  readonly VITE_RPC_URL?: string;
  /** The Solana cluster's JSON-RPC endpoint; public once built. */
  readonly VITE_SOLANA_RPC_URL?: string;
  /** The cluster's WebSocket endpoint; derived from the RPC URL when unset. */
  readonly VITE_SOLANA_WS_URL?: string;
  readonly VITE_GATEWAY_ADDRESS?: string;
  readonly VITE_USDC_ADDRESS?: string;
  readonly VITE_PRIVY_APP_ID?: string;
  readonly VITE_CHAIN?: string;
  readonly VITE_PRIVY_DEPOSITS?: string;
  /**
   * The absolute origin this build is deployed at, e.g. https://league.fun.
   * Read at BUILD time by vite/farcasterManifest.ts for the mini app manifest
   * and the fc:miniapp embed — never at runtime, so it is not in `src/env.ts`.
   */
  readonly VITE_APP_URL?: string;
  /**
   * The signed Farcaster account association proving domain ownership.
   * Build-time only, same as VITE_APP_URL. Absent in dev: the build warns and
   * emits placeholders rather than failing.
   */
  readonly VITE_FC_ACCOUNT_ASSOCIATION_HEADER?: string;
  readonly VITE_FC_ACCOUNT_ASSOCIATION_PAYLOAD?: string;
  readonly VITE_FC_ACCOUNT_ASSOCIATION_SIGNATURE?: string;
}

interface ImportMeta {
  readonly env: ImportMetaEnv;
}
