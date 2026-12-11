import { beforeEach, describe, expect, it, vi } from "vitest";

const { countMetric } = vi.hoisted(() => ({ countMetric: vi.fn() }));
vi.mock("./errorTracking", () => ({ countMetric }));

import { countPublicFallback, resetPublicFallbackCountForTests } from "./chain";

describe("countPublicFallback", () => {
  beforeEach(() => {
    countMetric.mockReset();
    resetPublicFallbackCountForTests();
  });

  it("counts the first fallback of a page load only", () => {
    countPublicFallback();
    countPublicFallback();
    countPublicFallback();
    expect(countMetric).toHaveBeenCalledExactlyOnceWith(
      "rpc.evm_public_fallback",
    );
  });
});
