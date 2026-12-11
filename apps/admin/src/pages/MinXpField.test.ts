import { describe, expect, it } from "vitest";
import { withMinXp } from "./MinXpField";

describe("withMinXp", () => {
  it("defaults a newly gated draft to wave exclusion when untouched", () => {
    const draft = { min_xp: 0, exclude_from_waves: false, name: "League" };

    expect(withMinXp(draft, 100, false)).toEqual({
      min_xp: 100,
      exclude_from_waves: true,
      name: "League",
    });
  });

  it("preserves the exclusion choice once touched", () => {
    const draft = { min_xp: 0, exclude_from_waves: false };

    expect(withMinXp(draft, 100, true)).toEqual({
      min_xp: 100,
      exclude_from_waves: false,
    });
  });

  it("clears the default exclusion when the minimum returns to 0 untouched", () => {
    const draft = { min_xp: 100, exclude_from_waves: true };

    expect(withMinXp(draft, 0, false)).toEqual({
      min_xp: 0,
      exclude_from_waves: false,
    });
  });

  it("keeps a chosen exclusion when the minimum returns to 0", () => {
    const draft = { min_xp: 100, exclude_from_waves: true };

    expect(withMinXp(draft, 0, true)).toEqual({
      min_xp: 0,
      exclude_from_waves: true,
    });
  });

  it("does not reapply the default outside the zero-to-positive transition", () => {
    const draft = { min_xp: 100, exclude_from_waves: false };

    expect(withMinXp(draft, 200, false)).toEqual({
      min_xp: 200,
      exclude_from_waves: false,
    });
  });
});
