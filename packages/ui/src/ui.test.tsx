import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Button, buttonClasses } from "./Button";
import { EmptyState } from "./EmptyState";
import { ErrorState } from "./ErrorState";
import { LeagueCardShell } from "./LeagueCardShell";
import { SectionHeader } from "./SectionHeader";
import { Skeleton } from "./Skeleton";

afterEach(cleanup);

describe("Button", () => {
  it("renders and fires onClick", () => {
    const onClick = vi.fn();
    render(<Button onClick={onClick}>Join league</Button>);

    const button = screen.getByRole("button", { name: "Join league" });
    expect(button).toHaveProperty("type", "button");
    fireEvent.click(button);
    expect(onClick).toHaveBeenCalledTimes(1);
  });

  it("disables itself and sets aria-busy while loading", () => {
    const onClick = vi.fn();
    render(
      <Button loading onClick={onClick}>
        Join league
      </Button>,
    );

    const button = screen.getByRole("button", { name: /Join league/ });
    expect(button.getAttribute("aria-busy")).toBe("true");
    fireEvent.click(button);
    expect(onClick).not.toHaveBeenCalled();
    expect(screen.getByRole("status", { name: "Working" })).toBeTruthy();
  });

  it("lights the primary CTA on hover instead of swapping its fill", () => {
    // Figma's "Primary - Hover" (645:1198) keeps the resting fill and adds a
    // DROP_SHADOW. Swapping the background reads as a different button rather
    // than the same one lit up.
    const classes = buttonClasses({ variant: "primary" });
    expect(classes).toContain("bg-accent");
    expect(classes).toContain("hover:shadow-glow-hover");
    expect(classes).not.toContain("hover:bg-accent-bright");
    // A disabled CTA must not glow: :hover still matches a disabled button.
    expect(classes).toContain("disabled:shadow-none");
    // box-shadow has to be in the transition list or the glow snaps on.
    expect(classes).toContain("box-shadow");
  });

  it("lights the secondary button on hover with the SAME glow", () => {
    // "Primary - Hover" (645:1198) and "Secondary - Hover" (645:1204) carry an
    // identical DROP_SHADOW — same colour, same 11.8 blur, same zero offset.
    // The two families are one rule.
    const ghost = buttonClasses({ variant: "ghost" });
    const primary = buttonClasses({ variant: "primary" });
    expect(ghost).toContain("hover:shadow-glow-hover");
    expect(primary).toContain("hover:shadow-glow-hover");
    // Like primary, hover keeps the resting fill rather than swapping it:
    // "Secondary - Hover"'s fill is "Secondary - Default"'s fill.
    expect(ghost).toContain("bg-surface");
    expect(ghost).not.toContain("hover:bg-surface-bright");
    // A disabled secondary must not glow either: :hover still matches it.
    expect(ghost).toContain("disabled:shadow-none");
  });

  it.each([
    ["primary", "disabled:bg-accent-disabled", "disabled:text-text-inverse"],
    [
      "ghost",
      "disabled:border-button-disabled",
      "disabled:text-button-disabled",
    ],
  ] as const)(
    "paints %s's disabled state from Figma's named swatch",
    (variant, fill, label) => {
      // Figma names a disabled fill per family — "Disabled button Primary" and
      // "Disabled button secondary" — rather than fading the live colour.
      const classes = buttonClasses({ variant });
      expect(classes).toContain(fill);
      expect(classes).toContain(label);
      // Disabled must never glow: :hover still matches a disabled button, so
      // without this the hover shadow fires on a control that does nothing.
      expect(classes).toContain("disabled:shadow-none");
      expect(classes).toContain("disabled:cursor-not-allowed");
    },
  );

  it("keeps disabled primary distinguishable from live primary", () => {
    // The disabled fill is a desaturated accent, so "inactive" rests on
    // saturation rather than a shape change. The two must stay separate
    // tokens, with the live fill not reused.
    const classes = buttonClasses({ variant: "primary" });
    expect(classes).toContain("bg-accent");
    expect(classes).toContain("disabled:bg-accent-disabled");
    expect(classes).not.toContain("disabled:bg-accent ");
  });

  it("gives the secondary button an opaque white edge and a medium label", () => {
    // Figma's "Secondary - Default" (554:356) strokes fully opaque white, not
    // the 10% --lf-line hairline every other surface uses, and its label is
    // weight 500 rather than the body default.
    const classes = buttonClasses({ variant: "ghost" });
    expect(classes).toContain("border-button-edge");
    expect(classes).toContain("font-medium");
    // Split rather than substring-match: `border-line` is a prefix of both
    // `border-line-strong` and `border-button-disabled`, and a trailing-space
    // match would also miss it as the last class in the string.
    expect(classes.split(/\s+/)).not.toContain("border-line");
  });
});

describe("LeagueCardShell", () => {
  it("draws the same hairline whether or not the league is completed", () => {
    const { container: open } = render(
      <LeagueCardShell coverUrl="/cover/1.webp" title="Wave 1">
        stats
      </LeagueCardShell>,
    );
    const openCard = open.firstElementChild;
    expect(openCard?.className).toContain("border border-line");
    expect(openCard?.className).not.toContain("border-2");
    expect(openCard?.className).not.toContain("shadow-card-completed");

    cleanup();

    const { container: done } = render(
      <LeagueCardShell coverUrl="/cover/1.webp" title="Wave 1" completed>
        stats
      </LeagueCardShell>,
    );
    const doneCard = done.firstElementChild;
    expect(doneCard?.className).toContain("border border-line");
    // The prize glow is the ONLY thing a completed league adds.
    expect(doneCard?.className).toContain("shadow-card-completed");
  });

  it("keeps the prize glow under the pointer, and throws the card's drop itself", () => {
    // Two box-shadow utilities on one element do not add up: the later rule
    // in the compiled stylesheet wins, so a `hover:` glow beside a resting
    // one REPLACES it. Written the obvious way, a completed card swapped its
    // 30px prize halo for the 11.8px button glow the moment a pointer
    // arrived — losing the one thing that marks it completed. Each state is
    // one composed utility instead (@leaguefun/tokens theme.css).
    const { container } = render(
      <LeagueCardShell coverUrl="/cover/1.webp" title="Wave 1" completed>
        stats
      </LeagueCardShell>,
    );
    // Class-list membership, not a substring: every name below is a prefix
    // of another one in this file.
    const classesOf = (el: Element | null | undefined) =>
      (el?.className ?? "").split(/\s+/).filter(Boolean);

    const card = classesOf(container.firstElementChild);
    expect(card).toContain("shadow-card-completed");
    expect(card).toContain("hover:shadow-card-completed-hover");
    // The plain hover glow must not ride along beside it.
    expect(card).not.toContain("hover:shadow-glow-hover");
    expect(card).not.toContain("shadow-glow-accent");

    // The shell clips the cover to its corners.
    expect(card).toContain("overflow-hidden");
  });

  /**
   * The topmost card's photo is the dashboard's Largest Contentful Paint
   * element, and a lazy image is not requested until layout has run and the
   * browser knows it intersects the viewport — which queues the one request
   * the metric is measured on behind the whole first layout pass. jsdom has no
   * layout, so this asserts the cause: the three attributes that decide when
   * the browser asks for the image and when it may present it.
   */
  it("lazy-loads covers by default and eagerly fetches the priority one", () => {
    const { container: normal } = render(
      <LeagueCardShell coverUrl="/cover/1.webp" title="Wave 1">
        stats
      </LeagueCardShell>,
    );
    const lazy = normal.querySelector('[data-slot="league-cover"]');
    expect(lazy?.getAttribute("loading")).toBe("lazy");
    // Off-thread decoding is free smoothness for the covers below the fold.
    expect(lazy?.getAttribute("decoding")).toBe("async");
    // Absent, not "auto": one high-priority hero is faster than sixteen, so
    // the hint is opt-in rather than merely down-weighted.
    expect(lazy?.hasAttribute("fetchpriority")).toBe(false);

    cleanup();

    const { container: first } = render(
      <LeagueCardShell coverUrl="/cover/1.webp" title="Wave 1" priority>
        stats
      </LeagueCardShell>,
    );
    const eager = first.querySelector('[data-slot="league-cover"]');
    expect(eager?.getAttribute("loading")).toBe("eager");
    expect(eager?.getAttribute("fetchpriority")).toBe("high");
    // The third attribute, and the one easiest to leave behind: `async` would
    // let the browser present the LCP image a frame late, giving back part of
    // what the other two just bought.
    expect(eager?.getAttribute("decoding")).toBe("sync");
  });
});

describe("ErrorState", () => {
  it("announces as an alert and wires the retry callback", () => {
    const onRetry = vi.fn();
    render(<ErrorState message="Could not load leagues" onRetry={onRetry} />);

    expect(screen.getByRole("alert").textContent).toContain(
      "Could not load leagues",
    );
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("omits the retry button without a callback", () => {
    render(<ErrorState message="Nope" />);
    expect(screen.queryByRole("button")).toBeNull();
  });
});

describe("EmptyState", () => {
  it("renders title and description", () => {
    render(<EmptyState title="No leagues yet" description="Check back soon" />);
    expect(screen.getByText("No leagues yet")).toBeTruthy();
    expect(screen.getByText("Check back soon")).toBeTruthy();
  });
});

describe("Skeleton", () => {
  it("is hidden from the accessibility tree", () => {
    const { container } = render(<Skeleton className="h-4 w-24" />);
    const skeleton = container.querySelector('[data-slot="skeleton"]');
    expect(skeleton?.getAttribute("aria-hidden")).toBe("true");
  });

  it("defaults to the rounded-sm shape and carries no other radius class", () => {
    const { container } = render(<Skeleton className="h-4 w-24" />);
    const skeleton = container.querySelector('[data-slot="skeleton"]');
    expect(skeleton?.className).toContain("rounded-sm");
    for (const other of [
      "rounded-md",
      "rounded-lg",
      "rounded-full",
      "rounded-none",
    ]) {
      expect(skeleton?.className).not.toContain(other);
    }
  });

  // jsdom resolves no stylesheet, so it cannot say which of two radius
  // utilities wins. One radius class per element makes that question moot.
  it("shape swaps the radius class rather than appending to it", () => {
    for (const shape of ["none", "sm", "md", "lg", "full"] as const) {
      const { container, unmount } = render(
        <Skeleton className="size-12" shape={shape} />,
      );
      const classes =
        container.querySelector('[data-slot="skeleton"]')?.classList ?? [];
      expect(
        [...classes].filter((c) => c.startsWith("rounded-")),
        shape,
      ).toEqual([`rounded-${shape}`]);
      unmount();
    }
  });
});

describe("SectionHeader", () => {
  it("names the section with a heading and shows the chip, subtitle and action", () => {
    render(
      <SectionHeader
        title="Quests"
        icon={<svg />}
        chip="2 ready"
        subtitle="1 of 5 completed"
        action={<button type="button">See all</button>}
      />,
    );
    expect(
      screen.getByRole("heading", { level: 2, name: "Quests" }),
    ).toBeTruthy();
    expect(screen.getByText("2 ready")).toBeTruthy();
    expect(screen.getByText("1 of 5 completed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "See all" })).toBeTruthy();
  });

  it("renders the title alone", () => {
    render(<SectionHeader title="XP history" as="h3" tone="neutral" />);
    expect(
      screen.getByRole("heading", { level: 3, name: "XP history" }),
    ).toBeTruthy();
  });
});
