import { createApiClient } from "@leaguefun/core";
import { env } from "../env";

/**
 * The one API client (invariant 6).
 *
 * The token is read lazily from a mutable holder: this singleton is built
 * before React mounts, and the token only exists once Privy has hydrated.
 * Rebuilding the client on each auth transition would invalidate every query
 * key's identity.
 */

type TokenSource = () => Promise<string | null>;

let tokenSource: TokenSource = () => Promise.resolve(null);

/** Called once by the auth layer as soon as a host adapter exists. */
export function setAuthTokenSource(source: TokenSource): void {
  tokenSource = source;
}

export const apiClient = createApiClient({
  baseUrl: env.apiUrl,
  getAuthToken: () => tokenSource(),
});
