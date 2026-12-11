import { act, cleanup, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useShrinkToFitText } from "./useShrinkToFitText";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(document, "fonts");
});

/** A no-op observer whose `observe`/`disconnect` calls the test can inspect. */
function stubResizeObserver() {
  const state = { observed: [] as Element[], disconnect: vi.fn() };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe(el: Element) {
        state.observed.push(el);
      }
      disconnect = state.disconnect;
    },
  );
  return state;
}

/**
 * jsdom's layout metrics are always 0, so `scrollWidth`/`clientWidth` are
 * stubbed on the prototype: `clientWidth` is a fixed "container", and
 * `scrollWidth` maps the element's CURRENT size class to a synthetic content
 * width — smaller classes measuring narrower, the way real text does — so the
 * hook's own stepping loop drives a realistic sequence of measurements.
 */
function stubMeasurements(widthByClass: Record<string, number>) {
  vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockReturnValue(200);
  return vi
    .spyOn(HTMLElement.prototype, "scrollWidth", "get")
    .mockImplementation(function (this: HTMLElement) {
      for (const [className, width] of Object.entries(widthByClass)) {
        if (this.classList.contains(className)) return width;
      }
      return 0;
    });
}

/**
 * jsdom implements no `FontFaceSet`, so `document.fonts` is installed for the
 * test and removed in cleanup. `resolve()` settles it and lets React flush the
 * re-measure it triggers.
 */
function stubFontsReady() {
  let settle!: () => void;
  const ready = new Promise<void>((resolve) => {
    settle = resolve;
  });
  Object.defineProperty(document, "fonts", {
    configurable: true,
    value: { ready },
  });
  return {
    async resolve() {
      settle();
      await act(async () => {
        await ready;
      });
    },
  };
}

function Name({ content, layoutKey }: { content: string; layoutKey?: string }) {
  const { ref, sizeClass } = useShrinkToFitText<HTMLHeadingElement>(
    content,
    layoutKey,
  );
  return createElement(
    "h1",
    { ref, "data-testid": "name", className: sizeClass },
    content,
  );
}

describe("useShrinkToFitText", () => {
  it("stays at the largest size where the browser has no ResizeObserver", () => {
    render(createElement(Name, { content: "a very long username indeed" }));
    expect(screen.getByTestId("name").classList.contains("text-2xl")).toBe(
      true,
    );
  });

  it("stays at the largest size when the content already fits", () => {
    stubResizeObserver();
    stubMeasurements({ "text-2xl": 100 });
    render(createElement(Name, { content: "satoshi" }));
    expect(screen.getByTestId("name").classList.contains("text-2xl")).toBe(
      true,
    );
  });

  it("steps down the ladder only as far as it takes to fit", () => {
    stubResizeObserver();
    // text-2xl and text-xl overflow the 200px stub container; text-lg fits.
    stubMeasurements({ "text-2xl": 300, "text-xl": 250, "text-lg": 190 });
    render(createElement(Name, { content: "cryptoqueen_2024" }));
    const name = screen.getByTestId("name").classList;
    expect(name.contains("text-lg")).toBe(true);
    expect(name.contains("text-2xl")).toBe(false);
    expect(name.contains("text-xl")).toBe(false);
  });

  it("settles on the smallest rung when nothing fits, rather than looping forever", () => {
    stubResizeObserver();
    stubMeasurements({
      "text-2xl": 400,
      "text-xl": 380,
      "text-lg": 360,
      "text-base": 340,
      "text-sm": 320,
    });
    render(createElement(Name, { content: "Silvia Elopoulos-Vanderberg" }));
    expect(screen.getByTestId("name").classList.contains("text-sm")).toBe(true);
  });

  it("re-measures once the web fonts land, which the observer cannot see", async () => {
    // Unbounded can load after first layout. Swapping it widens the text
    // without changing the element's box, so nothing resizes and the rung
    // picked against the fallback metrics would stand — overflowing.
    stubResizeObserver();
    const widths: Record<string, number> = { "text-2xl": 100 };
    stubMeasurements(widths);
    const ready = stubFontsReady();

    render(createElement(Name, { content: "cryptoqueen_2024" }));
    expect(screen.getByTestId("name").classList.contains("text-2xl")).toBe(
      true,
    );

    // The real face is wider than the fallback that was measured.
    widths["text-2xl"] = 300;
    widths["text-xl"] = 250;
    widths["text-lg"] = 190;
    await ready.resolve();

    const name = screen.getByTestId("name").classList;
    expect(name.contains("text-lg")).toBe(true);
    expect(name.contains("text-2xl")).toBe(false);
  });

  it("does not measure after unmount when the fonts land late", async () => {
    // The promise outlives the component, so the effect's cleanup has to
    // disarm it: a measure here reads a node that is already gone.
    stubResizeObserver();
    const scrollWidth = stubMeasurements({ "text-2xl": 100 });
    const ready = stubFontsReady();

    const { unmount } = render(createElement(Name, { content: "satoshi" }));
    unmount();
    scrollWidth.mockClear();

    await ready.resolve();

    expect(scrollWidth).not.toHaveBeenCalled();
  });

  it("observes the parent, so its own measurement cannot re-trigger it", () => {
    // docs/DECISIONS.md, 2026-12-09, dApp Store review, row 2.
    const observer = stubResizeObserver();
    stubMeasurements({ "text-2xl": 100 });
    render(createElement(Name, { content: "satoshi" }));
    const name = screen.getByTestId("name");
    expect(observer.observed).toEqual([name.parentElement]);
  });

  it("re-measures only when the parent's width changes", () => {
    let fire: () => void = () => {};
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(callback: () => void) {
          fire = callback;
        }
        observe() {}
        disconnect() {}
      },
    );
    const width = vi
      .spyOn(HTMLElement.prototype, "clientWidth", "get")
      .mockReturnValue(200);
    const scrollWidth = vi
      .spyOn(HTMLElement.prototype, "scrollWidth", "get")
      .mockReturnValue(100);
    render(createElement(Name, { content: "satoshi" }));

    scrollWidth.mockClear();
    act(() => fire());
    expect(scrollWidth).not.toHaveBeenCalled();

    width.mockReturnValue(150);
    act(() => fire());
    expect(scrollWidth).toHaveBeenCalled();
  });

  it("re-measures when a sibling appears beside the text", () => {
    // A claimed badge's gem narrows the name. The parent's width stays the
    // same, so the observer does not fire.
    stubResizeObserver();
    const scrollWidth = stubMeasurements({ "text-2xl": 100 });
    const { rerender } = render(createElement(Name, { content: "satoshi" }));
    scrollWidth.mockClear();
    rerender(createElement(Name, { content: "satoshi", layoutKey: "gold" }));
    expect(scrollWidth).toHaveBeenCalled();
  });

  it("disconnects the observer on unmount", () => {
    const observer = stubResizeObserver();
    stubMeasurements({ "text-2xl": 100 });
    const { unmount } = render(createElement(Name, { content: "satoshi" }));
    expect(observer.observed).toHaveLength(1);
    unmount();
    expect(observer.disconnect).toHaveBeenCalled();
  });
});
