import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useReserveHeight } from "./useReserveHeight";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

/** An observer the test fires by hand, as a real resize would. */
function stubResizeObserver() {
  const state = { fire: () => {}, disconnect: vi.fn() };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        state.fire = callback;
      }
      observe() {}
      disconnect = state.disconnect;
    },
  );
  return state;
}

function Harness() {
  const { spacerRef, targetRef } = useReserveHeight();
  return createElement(
    "div",
    null,
    createElement("div", { ref: spacerRef, "data-testid": "spacer" }),
    createElement("div", { ref: targetRef, "data-testid": "bar" }),
  );
}

describe("useReserveHeight", () => {
  it("keeps the spacer as tall as the bar, as the bar grows", () => {
    const observer = stubResizeObserver();
    let barHeight = 104;
    vi.spyOn(HTMLElement.prototype, "offsetHeight", "get").mockImplementation(
      function (this: HTMLElement) {
        return this.dataset.testid === "bar" ? barHeight : 0;
      },
    );

    const { unmount } = render(createElement(Harness));
    const spacer = screen.getByTestId("spacer");
    expect(spacer.style.height).toBe("104px");

    // A press adds the reply line; the bar grows past any fixed class.
    barHeight = 215;
    act(() => observer.fire());
    expect(spacer.style.height).toBe("215px");

    unmount();
    expect(observer.disconnect).toHaveBeenCalledOnce();
  });

  it("leaves the spacer to its class where ResizeObserver is absent", () => {
    vi.stubGlobal("ResizeObserver", undefined);
    render(createElement(Harness));
    expect(screen.getByTestId("spacer").style.height).toBe("");
  });
});
