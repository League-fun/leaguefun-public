import { MAINTENANCE_PROBE_PATH, maintenanceQuery } from "@leaguefun/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect } from "react";

const browserFetch = (...args: Parameters<typeof fetch>) => fetch(...args);

/**
 * Leaves the app for the maintenance page while dev/maintenance.sh has it on.
 *
 * The service worker answers page loads from its cache, so a returning player
 * never sees Cloudflare's redirect on their own (core `maintenance.ts`). This
 * asks once a minute, and on a redirect navigates to the probe path. The worker
 * lets that navigation through, and Cloudflare sends it on to the page.
 *
 * Mounted at the app root beside `UpdatePrompt`, so it covers every route.
 */
export function MaintenanceRedirect() {
  const { data: down, dataUpdatedAt } = useQuery(
    maintenanceQuery(browserFetch),
  );

  // Every answer, not only the first: an unsaved draft asks "Leave page?",
  // and a player who stays must be asked again at the next check.
  // biome-ignore lint/correctness/useExhaustiveDependencies: dataUpdatedAt is the trigger, read for its change only
  useEffect(() => {
    if (down) window.location.assign(MAINTENANCE_PROBE_PATH);
  }, [down, dataUpdatedAt]);

  return null;
}
