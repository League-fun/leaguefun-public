import { act, cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useInView } from "./useInView";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** An observer whose sightings the test fires, and that records what it saw. */
function stubObserver() {
  const state = {
    callback: null as ((entries: { isIntersecting: boolean }[]) => void) | null,
    observed: [] as Element[],
    disconnect: vi.fn(),
  };
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(cb: (entries: { isIntersecting: boolean }[]) => void) {
        state.callback = cb;
      }
      observe(element: Element) {
        state.observed.push(element);
      }
      disconnect = state.disconnect;
    },
  );
  return state;
}

describe("useInView", () => {
  it("counts everything as in view where the browser has no observer", () => {
    const { result } = renderHook(() => useInView());
    act(() => result.current.ref(document.createElement("div")));
    expect(result.current.inView).toBe(true);
  });

  it("waits for the first sighting, then stays true", () => {
    const observer = stubObserver();
    const { result } = renderHook(() => useInView());
    act(() => result.current.ref(document.createElement("div")));
    expect(result.current.inView).toBe(false);

    act(() => observer.callback?.([{ isIntersecting: false }]));
    expect(result.current.inView).toBe(false);

    act(() => observer.callback?.([{ isIntersecting: true }]));
    expect(result.current.inView).toBe(true);
    expect(observer.disconnect).toHaveBeenCalled();
  });

  it("observes an element that arrives after the first render", () => {
    const observer = stubObserver();
    const { result } = renderHook(() => useInView());
    // A caller that mounts the observed element behind a condition. Nothing
    // to observe on the first pass, and the element must still be picked up.
    expect(observer.observed).toHaveLength(0);

    const late = document.createElement("div");
    act(() => result.current.ref(late));
    expect(observer.observed).toEqual([late]);

    act(() => observer.callback?.([{ isIntersecting: true }]));
    expect(result.current.inView).toBe(true);
  });
});
