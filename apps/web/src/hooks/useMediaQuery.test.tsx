import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { stubMatchMedia } from "../test/matchMedia";
import { useMediaQuery } from "./useMediaQuery";

/**
 * The one place the app asks CSS a question from JavaScript. It must answer on
 * the FIRST render — a frame of "false" is a flash of the wrong layout — and
 * keep answering when the window is resized.
 */

function Probe({ query = "(min-width: 768px)" }: { query?: string }) {
  return <span data-testid="answer">{String(useMediaQuery(query))}</span>;
}

function answer(): string {
  return screen.getByTestId("answer").textContent ?? "";
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useMediaQuery", () => {
  it("answers on the first render, not one frame later", () => {
    stubMatchMedia(true);
    render(<Probe />);
    expect(answer()).toBe("true");
  });

  it("re-answers when the viewport crosses the breakpoint", () => {
    const media = stubMatchMedia(false);
    render(<Probe />);
    expect(answer()).toBe("false");

    media.resize(true);

    expect(answer()).toBe("true");
  });

  it("passes the query straight through to matchMedia", () => {
    const media = stubMatchMedia(false);
    render(<Probe query="(min-width: 1024px)" />);
    expect(media.matchMedia).toHaveBeenCalledWith("(min-width: 1024px)");
  });

  it("unsubscribes on unmount", () => {
    const media = stubMatchMedia(true);
    const { unmount } = render(<Probe />);
    expect(media.listeners.size).toBe(1);

    unmount();

    expect(media.listeners.size).toBe(0);
  });

  it("reads false, rather than crashing, without matchMedia", () => {
    // A missing implementation must never take the render path down with it.
    vi.stubGlobal("matchMedia", undefined);
    render(<Probe />);
    expect(answer()).toBe("false");
  });
});
