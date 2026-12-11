import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Card } from "./Card";
import { Modal } from "./Modal";
import { Overlay } from "./Overlay";
import { Sheet } from "./Sheet";

afterEach(cleanup);

/**
 * The failure these tests exist for: a dialog rendered inside a glass card.
 * `backdrop-filter` makes an element the containing block for its
 * `position: fixed` descendants, so the dialog's `fixed inset-0` layer covers
 * the card instead of the viewport; the card's `overflow: hidden` then clips
 * the dialog's buttons off screen, and at 390px the card's own layers paint
 * over them. Either way the primary action of the paid join flow cannot be
 * pressed.
 *
 * jsdom has no layout, so none of that is directly observable here. What IS
 * observable is the cause: whether the layer is a descendant of a
 * containing-block-creating element. That is the thing to pin; the geometry
 * itself is asserted for real in `apps/web/tests/e2e/join.spec.ts`, in a
 * browser, at both widths.
 */

/** The `fixed inset-0` layer a dialog paints into. */
function layerOf(dialog: HTMLElement): HTMLElement {
  const layer = dialog.parentElement;
  if (!layer) throw new Error("dialog has no layer");
  return layer;
}

describe("DialogPortal — a dialog inside a glass Card", () => {
  function Harness({ onClose = vi.fn() }: { onClose?: () => void }) {
    return (
      <Card title="Local League">
        <p>Entry fee $5.00</p>
        <Modal open title="Join" onClose={onClose}>
          <p>Pay the entry fee to join.</p>
          <button type="button">Pay and Confirm</button>
          <button type="button">Cancel</button>
        </Modal>
      </Card>
    );
  }

  it("the Card really is a containing block, or this test proves nothing", () => {
    // Guard rail. If Card ever stops being glass, the assertions below would
    // still pass while testing nothing at all, so the premise is asserted too.
    const { container } = render(<Harness />);
    const card = container.querySelector("section");
    expect(card?.className).toContain("backdrop-blur-glass");
  });

  it("renders its fixed layer outside the card, in the document body", () => {
    const { container } = render(<Harness />);
    const card = container.querySelector("section") as HTMLElement;
    const layer = layerOf(screen.getByRole("dialog"));

    expect(card.contains(layer)).toBe(false);
    expect(layer.parentElement).toBe(document.body);
    // ...and it is still the viewport-covering layer, not something reshaped
    // to fit inside a card.
    expect(layer.className).toContain("fixed inset-0");
  });

  it("keeps both footer actions reachable", () => {
    render(<Harness />);
    expect(
      screen.getByRole("button", { name: "Pay and Confirm" }),
    ).toBeTruthy();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeTruthy();
  });

  it("still closes on Escape from inside a card", () => {
    const onClose = vi.fn();
    render(<Harness onClose={onClose} />);
    fireEvent.keyDown(document, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("still traps focus and locks body scroll from inside a card", () => {
    const { unmount } = render(<Harness />);
    expect(document.activeElement).toBe(screen.getByRole("dialog"));
    expect(document.body.style.overflow).toBe("hidden");
    unmount();
    expect(document.body.style.overflow).not.toBe("hidden");
  });

  it("takes the layer with it when it closes", () => {
    const { rerender, container } = render(<Harness />);
    expect(document.body.querySelector(".fixed.inset-0")).toBeTruthy();

    rerender(
      <Card title="Local League">
        <Modal open={false} title="Join" onClose={vi.fn()}>
          <p>Pay the entry fee to join.</p>
        </Modal>
      </Card>,
    );

    expect(screen.queryByRole("dialog")).toBeNull();
    expect(document.body.querySelector(".fixed.inset-0")).toBeNull();
    expect(container.querySelector("section")).toBeTruthy();
  });
});

describe("DialogPortal — nesting is deliberately left in place", () => {
  it("keeps a sheet inside the overlay panel that contains it", () => {
    // `dialogStack` answers "which surface owns Escape" by asking whether one
    // panel CONTAINS the other, and `Overlay`'s panel carries `contain: paint`
    // so the draft screen's fixed join bar pins to the panel. Portalling a
    // NESTED dialog to the body would break both. It must stay where it is.
    render(
      <Overlay open label="League" onClose={vi.fn()}>
        <button type="button">Reveal winners</button>
        <Sheet open title="Winners" onClose={vi.fn()}>
          <button type="button">Claim</button>
        </Sheet>
      </Overlay>,
    );

    const overlay = screen.getByRole("dialog", { name: "League" });
    const sheet = screen.getByRole("dialog", { name: "Winners" });

    expect(overlay.contains(sheet)).toBe(true);
    // The OUTER surface is the one that left the flow.
    expect(layerOf(overlay).parentElement).toBe(document.body);
  });

  it("portals a sheet that is NOT inside another dialog", () => {
    render(
      <Sheet open title="Deposit" onClose={vi.fn()}>
        <button type="button">Copy address</button>
      </Sheet>,
    );
    expect(layerOf(screen.getByRole("dialog")).parentElement).toBe(
      document.body,
    );
  });
});
