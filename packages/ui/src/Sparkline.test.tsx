import { cleanup, render } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { Sparkline } from "./Sparkline";

afterEach(cleanup);

/**
 * The whole component is geometry, so the tests read the geometry. jsdom has no
 * layout, but it does parse the `points` attribute — which is the thing that
 * would be wrong.
 */

function polylinePoints(container: HTMLElement): [number, number][] {
  const polyline = container.querySelector("polyline");
  const raw = polyline?.getAttribute("points") ?? "";
  return raw
    .split(" ")
    .filter((pair) => pair.length > 0)
    .map((pair) => {
      const [x, y] = pair.split(",");
      return [Number(x), Number(y)] as [number, number];
    });
}

describe("Sparkline", () => {
  it("renders nothing for fewer than two points", () => {
    // One close is not a trend, and an empty box in a list column is worse
    // than no box at all.
    expect(render(<Sparkline values={[]} />).container.innerHTML).toBe("");
    cleanup();
    expect(render(<Sparkline values={[1]} />).container.innerHTML).toBe("");
  });

  it("is decorative — the caller owns the words", () => {
    const { container } = render(<Sparkline values={[1, 2]} />);
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("aria-hidden")).toBe("true");
    expect(svg?.getAttribute("data-slot")).toBe("sparkline");
  });

  it("takes its colour from the surrounding text", () => {
    // The up/down decision already lives on the percentage beside it; a
    // sparkline with its own palette is a second place for that to drift.
    const { container } = render(<Sparkline values={[1, 2]} />);
    const polyline = container.querySelector("polyline");
    expect(polyline?.getAttribute("stroke")).toBe("currentColor");
    expect(polyline?.getAttribute("fill")).toBe("none");
    expect(polyline?.getAttribute("vector-effect")).toBe("non-scaling-stroke");
  });

  it("sizes the box and the viewBox together, with no inline style", () => {
    const { container } = render(
      <Sparkline values={[1, 2]} width={80} height={20} />,
    );
    const svg = container.querySelector("svg");
    expect(svg?.getAttribute("width")).toBe("80");
    expect(svg?.getAttribute("height")).toBe("20");
    expect(svg?.getAttribute("viewBox")).toBe("0 0 80 20");
    expect(svg?.getAttribute("style")).toBeNull();
  });

  it("spans the full width, inset by the stroke's half-width", () => {
    const points = polylinePoints(
      render(<Sparkline values={[1, 2, 3]} width={48} height={16} />).container,
    );
    expect(points).toHaveLength(3);
    expect(points[0]?.[0]).toBe(1);
    expect(points[1]?.[0]).toBe(24);
    expect(points[2]?.[0]).toBe(47);
  });

  it("puts the high at the top and the low at the bottom", () => {
    // SVG y grows downward, so a rising series must produce DECREASING y.
    const points = polylinePoints(
      render(<Sparkline values={[10, 20, 30]} height={16} />).container,
    );
    expect(points.map(([, y]) => y)).toEqual([15, 8, 1]);
  });

  it("centres a flat series instead of dividing by zero", () => {
    // No range to normalise against. Pinned to an edge, a coin that did
    // nothing would look like one that only went up.
    const points = polylinePoints(
      render(<Sparkline values={[5, 5, 5]} height={16} />).container,
    );
    expect(points.map(([, y]) => y)).toEqual([8, 8, 8]);
  });

  it("keeps every point inside the box, extremes included", () => {
    const height = 16;
    const points = polylinePoints(
      render(<Sparkline values={[3, 100, 1, 42]} height={height} />).container,
    );
    for (const [, y] of points) {
      expect(y).toBeGreaterThanOrEqual(1);
      expect(y).toBeLessThanOrEqual(height - 1);
    }
  });

  it("accepts a className for the caller's own layout", () => {
    const { container } = render(
      <Sparkline values={[1, 2]} className="hidden sm:inline-flex" />,
    );
    expect(container.querySelector("svg")?.getAttribute("class")).toContain(
      "sm:inline-flex",
    );
  });
});
