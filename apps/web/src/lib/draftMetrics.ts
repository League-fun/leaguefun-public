import type { RebuildSignal } from "@leaguefun/core";
import { countMetric } from "./errorTracking";

/**
 * Sends one draft signal from core's `observeDraftChange` as a metric. It is
 * the only place a signal becomes a metric name, so the allow-list in
 * `errorScrub.ts` and this switch change together.
 */
export function reportRebuildSignal(signal: RebuildSignal): void {
  if (signal.kind === "team_completed") {
    void countMetric("draft.team_completed");
    return;
  }
  void countMetric("draft.team_emptied_by_hand", {
    removals: signal.removals,
  });
}
