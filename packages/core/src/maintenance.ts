import { queryOptions } from "@tanstack/react-query";
import { queryKeys } from "./queries.ts";

/**
 * Maintenance mode, as the web app sees it.
 *
 * dev/maintenance.sh turns on a Cloudflare rule that answers every request for
 * the web host with a 302 to the maintenance page. A browser with the service
 * worker never sends a page load to Cloudflare: the worker answers it with the
 * cached app. So the app asks for itself, with a request the worker does not
 * answer, and leaves for the page when Cloudflare redirects it.
 *
 * The probe path is also in the worker's `navigateFallbackDenylist`
 * (apps/web/vite.config.ts), so the navigation that follows reaches Cloudflare
 * too. dev/maintenance-test.sh fails when the two disagree.
 */
export const MAINTENANCE_PROBE_PATH = "/maintenance";

/**
 * One request a minute per open tab. The probe is a HEAD on a static path, so
 * Pages answers it from the asset layer, where requests are not billed.
 */
export const MAINTENANCE_PROBE_INTERVAL_MS = 60_000;

/**
 * The slice of `fetch` the probe needs. Core has no DOM, so the web app passes
 * the browser's `fetch`. `type` is `"opaqueredirect"` when a request made with
 * `redirect: "manual"` was answered with a redirect.
 */
export type MaintenanceFetch = (
  path: string,
  init: { method: "HEAD"; redirect: "manual"; cache: "no-store" },
) => Promise<{ type: string }>;

/**
 * True when the web host redirects: maintenance is on. Any other answer, and a
 * failed request, is false. An offline player keeps the app, and the probe
 * never turns a network problem into a maintenance page.
 */
export async function probeMaintenance(
  fetcher: MaintenanceFetch,
): Promise<boolean> {
  try {
    const response = await fetcher(MAINTENANCE_PROBE_PATH, {
      method: "HEAD",
      redirect: "manual",
      cache: "no-store",
    });
    return response.type === "opaqueredirect";
  } catch {
    return false;
  }
}

export function maintenanceQuery(fetcher: MaintenanceFetch) {
  return queryOptions({
    queryKey: queryKeys.maintenance.probe(),
    queryFn: () => probeMaintenance(fetcher),
    staleTime: MAINTENANCE_PROBE_INTERVAL_MS,
    refetchInterval: MAINTENANCE_PROBE_INTERVAL_MS,
    // A tab that comes back to the front checks at once, not up to a minute later.
    refetchOnWindowFocus: true,
    // probeMaintenance never throws; a retry has nothing to retry.
    retry: false,
  });
}
