import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Reveal } from "./Reveal";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

/** An observer the test fires by hand. */
function stubObserver() {
  const callbacks: IntersectionObserverCallback[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: IntersectionObserverCallback) {
        callbacks.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  return (isIntersecting: boolean) =>
    act(() => {
      for (const callback of callbacks) {
        callback(
          [{ isIntersecting } as IntersectionObserverEntry],
          {} as IntersectionObserver,
        );
      }
    });
}

describe("Reveal", () => {
  it("waits unseen under motion-safe, then rises once it is sighted", () => {
    const sight = stubObserver();
    render(
      <Reveal step={2} id="faq" as="section">
        Body
      </Reveal>,
    );
    const block = screen.getByText("Body");

    // `motion-safe`, so a reduced-motion reader never gets a hidden block.
    expect(block.className).toContain("motion-safe:opacity-0");
    expect(block.className).not.toContain("--lf-anim-reveal");
    expect(block.id).toBe("faq");
    expect(block.tagName).toBe("SECTION");

    sight(false);
    expect(block.className).toContain("motion-safe:opacity-0");

    sight(true);
    expect(block.className).not.toContain("opacity-0");
    expect(block.className).toContain("animate-(--lf-anim-reveal)");
    expect(block.className).toContain("[animation-delay:180ms]");
  });

  it("shows the block at once where no observer exists", () => {
    vi.stubGlobal("IntersectionObserver", undefined);
    render(<Reveal>Body</Reveal>);
    expect(screen.getByText("Body").className).not.toContain("opacity-0");
  });
});
