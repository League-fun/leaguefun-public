import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Overlay } from "./Overlay";
import { Sheet } from "./Sheet";

afterEach(cleanup);

describe("Overlay", () => {
  function Harness({ onClose = vi.fn() }: { onClose?: () => void }) {
    return (
      <Overlay open label="League" onClose={onClose}>
        <h1>Degen Summer</h1>
        <button type="button">First</button>
        <button type="button">Last</button>
      </Overlay>
    );
  }

  it("is a labelled modal dialog", () => {
    render(<Harness />);
    const dialog = screen.getByRole("dialog", { name: "League" });
    expect(dialog.getAttribute("aria-modal")).toBe("true");
  });

  it("names itself with aria-label so the screen's own h1 is not doubled", () => {
    render(<Harness />);
    // Exactly one heading, and it belongs to the page inside — not to the
    // chrome. Sheet's `aria-labelledby` header would have announced twice.
    expect(screen.getAllByRole("heading")).toHaveLength(1);
    expect(screen.getByRole("heading").textContent).toBe("Degen Summer");
  });

  it("renders nothing when closed", () => {
    render(
      <Overlay open={false} label="League" onClose={vi.fn()}>
        content
      </Overlay>,
    );
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("closes on Escape", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes when the scrim is clicked", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    // Both the scrim and the corner X are labelled "Close"; the scrim is first.
    fireEvent.click(
      screen.getAllByRole("button", { name: "Close" })[0] as HTMLElement,
    );
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("closes from the corner affordance", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    const closers = screen.getAllByRole("button", { name: "Close" });
    fireEvent.click(closers[closers.length - 1] as HTMLElement);
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("moves focus to the dialog itself, not to its close button", () => {
    render(<Harness />);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
  });

  it("restores focus to whatever opened it", () => {
    render(<button type="button">Open league</button>);
    const trigger = screen.getByRole("button", { name: "Open league" });
    trigger.focus();

    const { unmount } = render(<Harness />);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));

    unmount();
    expect(document.activeElement).toBe(trigger);
  });

  it("locks body scroll while open and restores it on close", () => {
    const { unmount } = render(<Harness />);
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("locks the ROOT element too, which is the one that actually scrolls", () => {
    // `body { overflow: hidden }` only locks the viewport while the root
    // element's own overflow is `visible`, and apps/web's index.css sets
    // `html, body { overflow-x: clip }` — the `html` half is the one that
    // matters, because it is the root element the viewport reads. Without the
    // html half the body lock is a no-op and the page scrolls underneath open
    // dialogs (at 390x844 a 600px wheel moves the leagues grid behind the join
    // modal).
    //
    // `clip` rather than `hidden` because `hidden` would coerce the
    // stylesheet's `overflow-x: clip` to `hidden` as well, making the root a
    // scroll container and killing `position: sticky` for the page behind.
    const { unmount } = render(<Harness />);
    expect(document.documentElement.style.overflowY).toBe("clip");
    unmount();
    expect(document.documentElement.style.overflowY).toBe("");
  });

  it("traps Tab inside the dialog", () => {
    render(<Harness />);
    const dialog = screen.getByRole("dialog");
    const focusables = Array.from(dialog.querySelectorAll("button"));
    const last = focusables[focusables.length - 1] as HTMLElement;
    last.focus();

    fireEvent.keyDown(document, { key: "Tab" });

    expect(document.activeElement).toBe(focusables[0]);
  });

  it("wraps backwards on Shift+Tab from the first control", () => {
    render(<Harness />);
    const dialog = screen.getByRole("dialog");
    const focusables = Array.from(dialog.querySelectorAll("button"));
    (focusables[0] as HTMLElement).focus();

    fireEvent.keyDown(document, { key: "Tab", shiftKey: true });

    expect(document.activeElement).toBe(focusables[focusables.length - 1]);
  });

  it("rebuilds the scroll container when the screen inside changes", () => {
    // A fresh element starts at scrollTop 0, so keying it IS the scroll reset.
    // jsdom has no layout to scroll, so the mechanism is what is asserted:
    // the container is a different node, and the overlay around it is not.
    const scroller = () =>
      screen.getByRole("dialog").querySelector(".overflow-y-auto");

    const { rerender } = render(
      <Overlay open label="League" onClose={vi.fn()} scrollKey="/leagues/l1">
        <p>body</p>
      </Overlay>,
    );
    const dialog = screen.getByRole("dialog");
    const before = scroller();

    rerender(
      <Overlay
        open
        label="Build your team"
        onClose={vi.fn()}
        scrollKey="/leagues/l1/draft"
      >
        <p>body</p>
      </Overlay>,
    );

    expect(scroller()).not.toBe(before);
    // The panel itself survived — a remount would lose the focus restoration
    // target and hand focus back to the document body on close.
    expect(screen.getByRole("dialog")).toBe(dialog);
  });

  it("gives its position:fixed children a containing block", () => {
    // The draft screen pins its join bar with `fixed`. Without paint
    // containment on the panel that bar pins to the VIEWPORT — i.e. behind
    // the scrim, outside the panel it belongs to.
    render(<Harness />);
    expect(screen.getByRole("dialog").className).toContain("[contain:paint]");
  });
});

describe("Overlay — nested dialogs", () => {
  /** A route overlay with a sheet open inside it, as the league detail screen. */
  function Nested({
    onOverlayClose,
    onSheetClose,
  }: {
    onOverlayClose: () => void;
    onSheetClose: () => void;
  }) {
    const [sheetOpen, setSheetOpen] = useState(true);
    return (
      <Overlay open label="League" onClose={onOverlayClose}>
        <button type="button">Reveal winners</button>
        <Sheet
          open={sheetOpen}
          title="Winners"
          onClose={() => {
            setSheetOpen(false);
            onSheetClose();
          }}
        >
          <button type="button">Claim</button>
        </Sheet>
      </Overlay>
    );
  }

  it("Escape dismisses only the topmost surface", () => {
    // Both handlers live on `document`. Without the dialog stack, one Escape
    // closes the reveal AND the overlay under it — the player loses the league
    // as well as the sheet.
    const onOverlayClose = vi.fn();
    const onSheetClose = vi.fn();
    render(
      <Nested onOverlayClose={onOverlayClose} onSheetClose={onSheetClose} />,
    );

    fireEvent.keyDown(document, { key: "Escape" });

    expect(onSheetClose).toHaveBeenCalledTimes(1);
    expect(onOverlayClose).not.toHaveBeenCalled();
  });

  it("hands Escape back to the overlay once the sheet is gone", () => {
    const onOverlayClose = vi.fn();
    const onSheetClose = vi.fn();
    render(
      <Nested onOverlayClose={onOverlayClose} onSheetClose={onSheetClose} />,
    );

    fireEvent.keyDown(document, { key: "Escape" });
    fireEvent.keyDown(document, { key: "Escape" });

    expect(onSheetClose).toHaveBeenCalledTimes(1);
    expect(onOverlayClose).toHaveBeenCalledTimes(1);
  });

  it("leaves the background locked while the inner sheet unwinds", () => {
    const onOverlayClose = vi.fn();
    const onSheetClose = vi.fn();
    render(
      <Nested onOverlayClose={onOverlayClose} onSheetClose={onSheetClose} />,
    );

    fireEvent.keyDown(document, { key: "Escape" });

    // The overlay still holds the lock.
    expect(document.body.style.overflow).toBe("hidden");
    expect(document.documentElement.style.overflowY).toBe("clip");
  });

  it("unlocks the page when the dialog that opened first closes first", () => {
    // Two sibling surfaces, closed in the order they opened
    // (docs/DECISIONS.md, 2026-12-09, dApp Store review, row 1).
    function Pair({ first, second }: { first: boolean; second: boolean }) {
      return (
        <>
          <Sheet open={first} title="First" onClose={vi.fn()}>
            <p>first</p>
          </Sheet>
          <Sheet open={second} title="Second" onClose={vi.fn()}>
            <p>second</p>
          </Sheet>
        </>
      );
    }
    const { rerender } = render(<Pair first second={false} />);
    rerender(<Pair first second />);
    rerender(<Pair first={false} second />);
    expect(document.documentElement.style.overflowY).toBe("clip");
    rerender(<Pair first={false} second={false} />);
    expect(document.body.style.overflow).toBe("");
    expect(document.documentElement.style.overflowY).toBe("");
  });

  it("gives initial focus to the inner sheet when both mount at once", () => {
    // A `?reveal=1` deep link lands on an overlaid league with the winners
    // sheet ALREADY open, so both surfaces mount in one commit. React runs
    // child effects first, so the overlay's focus effect runs second — and
    // without the stack guard it yanks focus straight back out of the sheet's
    // trap, leaving the keyboard on a dialog the user cannot see the top of.
    render(
      <Overlay open label="League" onClose={vi.fn()}>
        <button type="button">Reveal winners</button>
        <Sheet open title="Winners" onClose={vi.fn()}>
          <button type="button">Claim</button>
        </Sheet>
      </Overlay>,
    );

    const sheet = screen.getByRole("dialog", { name: "Winners" });
    expect(document.activeElement).toBe(sheet);
  });

  it("keeps focus inside the overlay when that inner sheet closes", () => {
    // The other half of the same commit: the sheet captured whatever was
    // focused before EITHER surface existed — a link on the grid, behind the
    // overlay — so restoring it would walk focus out of a modal still on
    // screen.
    render(<button type="button">Reveal winners on a card</button>);
    const card = screen.getByRole("button", {
      name: "Reveal winners on a card",
    });
    card.focus();

    function Both() {
      const [sheetOpen, setSheetOpen] = useState(true);
      return (
        <Overlay open label="League" onClose={vi.fn()}>
          <button type="button">Close reveal</button>
          <Sheet
            open={sheetOpen}
            title="Winners"
            onClose={() => setSheetOpen(false)}
          >
            <button type="button">Claim</button>
          </Sheet>
        </Overlay>
      );
    }
    render(<Both />);

    fireEvent.keyDown(document, { key: "Escape" });

    const overlay = screen.getByRole("dialog", { name: "League" });
    expect(document.activeElement).toBe(overlay);
    expect(document.activeElement).not.toBe(card);
  });

  it("traps Tab in the inner sheet, not in the overlay around it", () => {
    const onOverlayClose = vi.fn();
    const onSheetClose = vi.fn();
    render(
      <Nested onOverlayClose={onOverlayClose} onSheetClose={onSheetClose} />,
    );

    const sheet = screen.getByRole("dialog", { name: "Winners" });
    const claim = screen.getByRole("button", { name: "Claim" });
    claim.focus();

    fireEvent.keyDown(document, { key: "Tab" });

    // Wrapped to the sheet's own first control — never out to the overlay's.
    expect(sheet.contains(document.activeElement)).toBe(true);
  });
});

describe("useDialogSurface — stability", () => {
  it("does not steal focus back when the parent re-renders", () => {
    // Callers pass `onClose={() => setOpen(false)}` — a new function every
    // render. With that identity in the effect's dependency list, every
    // parent re-render would tear the surface down and set it up again,
    // refocusing the panel and yanking the caret out of whatever the user is
    // typing in.
    const { rerender } = render(
      <Overlay open label="League" onClose={() => {}}>
        <input aria-label="Entry code" />
      </Overlay>,
    );

    const input = screen.getByLabelText("Entry code");
    input.focus();

    rerender(
      <Overlay open label="League" onClose={() => {}}>
        <input aria-label="Entry code" />
      </Overlay>,
    );

    expect(document.activeElement).toBe(input);
  });
});
