import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ScrollToTop } from "./ScrollToTop";

/**
 * The component itself, in isolation. `AppRoutes.test.tsx` pins the other half
 * — which pathname it is handed when the draft overlay is open.
 */
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function spyOnScroll() {
  const scrollTo = vi.fn();
  vi.stubGlobal("scrollTo", scrollTo);
  return scrollTo;
}

describe("ScrollToTop", () => {
  it("scrolls to the top on mount", () => {
    const scrollTo = spyOnScroll();
    render(<ScrollToTop pathname="/leagues" />);
    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("scrolls again when the pathname changes", () => {
    const scrollTo = spyOnScroll();
    const { rerender } = render(<ScrollToTop pathname="/leagues" />);
    scrollTo.mockClear();

    rerender(<ScrollToTop pathname="/leaderboard" />);

    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("stays put when the same pathname re-renders", () => {
    // A parent re-render is not a navigation. Scrolling on one would fight a
    // player who has scrolled down and then triggered any state change.
    const scrollTo = spyOnScroll();
    const { rerender } = render(<ScrollToTop pathname="/leagues" />);
    scrollTo.mockClear();

    rerender(<ScrollToTop pathname="/leagues" />);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("leaves the scroll to the page when the URL has a fragment", () => {
    const scrollTo = spyOnScroll();
    render(<ScrollToTop pathname="/profile" hash="#past-leagues" />);
    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("leaves the scroll alone on a navigation to a fragment", () => {
    const scrollTo = spyOnScroll();
    const { rerender } = render(<ScrollToTop pathname="/leagues/l1" />);
    scrollTo.mockClear();

    rerender(<ScrollToTop pathname="/profile" hash="#past-leagues" />);

    expect(scrollTo).not.toHaveBeenCalled();
  });

  it("resets on a navigation from a fragment to a page without one", () => {
    const scrollTo = spyOnScroll();
    const { rerender } = render(
      <ScrollToTop pathname="/profile" hash="#past-leagues" />,
    );

    rerender(<ScrollToTop pathname="/leagues" />);

    expect(scrollTo).toHaveBeenCalledWith(0, 0);
  });

  it("renders nothing", () => {
    spyOnScroll();
    const { container } = render(<ScrollToTop pathname="/leagues" />);
    expect(container.firstChild).toBeNull();
  });
});
