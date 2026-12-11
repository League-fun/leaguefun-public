/**
 * The service worker's offline cache for API reads. `vite.config.ts` registers
 * the rule, and the app deletes the cache when the account changes.
 */

export const API_CACHE_NAME = "leaguefun-api";

/**
 * Which requests the API cache may store and answer.
 *
 * A request with an `Authorization` header is never cached. Its response
 * belongs to one account, and the cache has no account in its key, so an
 * offline fallback could serve it to the next account on this browser.
 *
 * workbox-build serializes this function into sw.js, so its body can refer
 * to nothing outside it.
 */
export function isCacheableApiRequest({
  url,
  request,
}: {
  url: URL;
  request: Request;
}): boolean {
  return (
    request.method === "GET" &&
    !request.headers.has("authorization") &&
    /\/(leagues|leaderboard|users|notifications|referrals|pro|healthz)/.test(
      url.pathname,
    ) &&
    url.origin !== self.location.origin
  );
}

/** Best effort: a browser with no Cache API has nothing to delete. */
export async function clearApiCache(): Promise<void> {
  try {
    if (typeof caches !== "undefined") await caches.delete(API_CACHE_NAME);
  } catch {
    // Storage is blocked. The next authenticated read is not cached anyway.
  }
}
