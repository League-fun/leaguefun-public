import { describe, expect, it } from "vitest";
import { devWatch } from "./devWatch";

describe("devWatch", () => {
  it("never watches the reports that test runs write", () => {
    for (const watch of [devWatch(true), devWatch(false)]) {
      expect(watch.ignored).toEqual(
        expect.arrayContaining([
          "**/coverage/**",
          "**/playwright-report/**",
          "**/test-results/**",
        ]),
      );
    }
  });

  it("polls only when asked", () => {
    expect(devWatch(true).usePolling).toBe(true);
    expect(devWatch(false).usePolling).toBeUndefined();
  });
});
