import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { RankBadge } from "./RankBadge";

/**
 * The rank plate, and specifically its recovery behaviour. Standings re-sort
 * while a league runs, so one component instance renders several different
 * ranks — and therefore several different plate URLs — over its life.
 */

afterEach(cleanup);

const plate = () => document.querySelector('img[src^="/position/"]');

/**
 * The classes one ready plate carries. Read off the component, never typed
 * here: a test that repeats the pixel values cannot catch a placeholder that
 * repeats them too.
 */
function readyClasses(size: "row" | "hero"): string[] {
  const { container, unmount } = render(<RankBadge rank={1} size={size} />);
  const classes = (container.firstElementChild as HTMLElement).className.split(
    " ",
  );
  unmount();
  return classes;
}

describe("RankBadge", () => {
  it("puts the podium on its own plate and everyone else on the shared one", () => {
    const { rerender } = render(<RankBadge rank={1} />);
    expect(plate()?.getAttribute("src")).toBe("/position/1_position.png");
    expect(screen.getByText("#1")).toBeTruthy();

    rerender(<RankBadge rank={9} />);
    expect(plate()?.getAttribute("src")).toBe("/position/other_position.png");
    expect(screen.getByText("#9")).toBeTruthy();
  });

  it("shows a dash rather than crowning a row on an unranked board", () => {
    render(<RankBadge rank={1} unranked />);
    expect(screen.getByText("—")).toBeTruthy();
    expect(screen.queryByText("#1")).toBeNull();
  });

  it("drops to a token pill when the plate fails, keeping the rank legible", () => {
    render(<RankBadge rank={2} />);
    const img = plate();
    expect(img).toBeTruthy();

    fireEvent.error(img as Element);

    expect(plate()).toBeNull();
    // The number is the point — it survives the image.
    expect(screen.getByText("#2")).toBeTruthy();
  });

  it("retries the image when the rank changes after a failure", () => {
    // The bug a boolean `failed` flag causes: this instance rendered rank 4's
    // shared plate, that request failed, and the board then re-sorted this
    // player up to 3. A latched boolean would leave bronze permanently
    // unrendered for the rest of the row's life.
    const { rerender } = render(<RankBadge rank={4} />);
    fireEvent.error(plate() as Element);
    expect(plate()).toBeNull();

    rerender(<RankBadge rank={3} />);
    expect(plate()?.getAttribute("src")).toBe("/position/3_position.png");
  });

  it("draws its own placeholder in the box the ready plate occupies", () => {
    // Whatever differs between the two ready plates is the size, so the same
    // classes must reach the placeholder. A caller that draws its own keeps
    // the old box the day this one is resized, and every card jumps when its
    // board resolves.
    const ready = { row: readyClasses("row"), hero: readyClasses("hero") };
    const sizeClasses = {
      row: ready.row.filter((name) => !ready.hero.includes(name)),
      hero: ready.hero.filter((name) => !ready.row.includes(name)),
    };

    for (const size of ["row", "hero"] as const) {
      expect(sizeClasses[size].length).toBeGreaterThan(0);

      render(<RankBadge rank={1} size={size} loading />);
      const skeleton = document.querySelector('[data-slot="skeleton"]');
      expect(skeleton).toBeTruthy();
      for (const name of sizeClasses[size]) {
        expect(skeleton?.classList.contains(name)).toBe(true);
      }
      // A placeholder stands in for the rank; it does not print one.
      expect(plate()).toBeNull();
      expect(screen.queryByText("#1")).toBeNull();
      cleanup();
    }
  });

  it("does not re-request a URL that already failed", () => {
    // The other half of the same rule: re-rendering the SAME rank must not
    // restart a request that is known to fail.
    const { rerender } = render(<RankBadge rank={4} />);
    fireEvent.error(plate() as Element);

    rerender(<RankBadge rank={4} unranked={false} />);
    expect(plate()).toBeNull();
  });
});
