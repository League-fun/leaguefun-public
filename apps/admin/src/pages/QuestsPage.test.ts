import { describe, expect, it } from "vitest";
import type { QuestRow } from "../lib/api";
import { draftOfQuest, questPatchOf } from "./QuestsPage";

const ladder: QuestRow = {
  id: "win",
  kind: "win_ladder",
  title: "Win paid leagues",
  description: "",
  url: "/leagues",
  xp: 0,
  levels: { steps: [{ at: 1, xp: 50 }], every: 25, every_xp: 2000 },
  enabled: true,
  sort_order: 70,
  updated_at: "2026-11-20T00:00:00Z",
};

const follow: QuestRow = {
  ...ladder,
  id: "x_follow",
  kind: "x_follow",
  xp: 100,
  levels: {},
};

describe("questPatchOf", () => {
  it("sends the parsed ladder", () => {
    const draft = draftOfQuest(ladder);
    const result = questPatchOf(ladder, {
      ...draft,
      levels: '{"steps":[{"at":2,"xp":60}]}',
    });
    expect(result).toEqual({
      patch: expect.objectContaining({
        levels: { steps: [{ at: 2, xp: 60 }] },
      }),
    });
  });

  it("refuses levels that are not JSON or have no steps", () => {
    const draft = draftOfQuest(ladder);
    for (const levels of ["{", "[]", "{}", '{"steps":[]}', "null"]) {
      expect("problem" in questPatchOf(ladder, { ...draft, levels })).toBe(
        true,
      );
    }
  });

  it("sends no levels for a one-time quest and checks its XP", () => {
    const draft = draftOfQuest(follow);
    const result = questPatchOf(follow, draft);
    expect("patch" in result && result.patch.levels).toBe(undefined);
    expect("problem" in questPatchOf(follow, { ...draft, xp: "-1" })).toBe(
      true,
    );
    expect("problem" in questPatchOf(follow, { ...draft, title: " " })).toBe(
      true,
    );
  });
});
