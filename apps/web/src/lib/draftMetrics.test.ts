import { beforeEach, describe, expect, it, vi } from "vitest";

const { countMetric } = vi.hoisted(() => ({ countMetric: vi.fn() }));
vi.mock("./errorTracking", () => ({ countMetric }));

import { reportRebuildSignal } from "./draftMetrics";

describe("reportRebuildSignal", () => {
  beforeEach(() => {
    countMetric.mockReset();
  });

  it("counts a completed team with no attributes", () => {
    reportRebuildSignal({ kind: "team_completed" });
    expect(countMetric).toHaveBeenCalledExactlyOnceWith("draft.team_completed");
  });

  it("counts an emptied team with the removal count", () => {
    reportRebuildSignal({ kind: "team_emptied_by_hand", removals: 5 });
    expect(countMetric).toHaveBeenCalledExactlyOnceWith(
      "draft.team_emptied_by_hand",
      { removals: 5 },
    );
  });
});
