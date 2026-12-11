import { afterEach, describe, expect, it } from "vitest";
import {
  isTopDialog,
  popDialog,
  pushDialog,
  suspendDialogKeyboard,
} from "./dialogStack";

/**
 * The ordering rule nested dialogs rest on. Exercised directly as well
 * as through the components (Overlay.test.tsx), because "which of two open
 * dialogs owns Escape" is a rule, and a rule is cheaper to pin down here than
 * through two rendered surfaces.
 */

const registered: symbol[] = [];

/** A panel in the document, optionally inside another one. */
function panel(parent?: HTMLElement): HTMLElement {
  const element = document.createElement("div");
  (parent ?? document.body).append(element);
  return element;
}

function register(element: HTMLElement | null): symbol {
  const id = Symbol("dialog");
  registered.push(id);
  pushDialog(id, () => element);
  return id;
}

afterEach(() => {
  for (const id of registered.splice(0)) popDialog(id);
  document.body.innerHTML = "";
});

describe("dialogStack", () => {
  it("nobody owns the keyboard when nothing is open", () => {
    expect(isTopDialog(Symbol("orphan"))).toBe(false);
  });

  it("a lone dialog owns the keyboard", () => {
    const only = register(panel());
    expect(isTopDialog(only)).toBe(true);
  });

  it("gives it to the INNER dialog regardless of registration order", () => {
    // React runs child effects first, so the sheet inside an overlay always
    // registers BEFORE the overlay containing it. A last-in-wins stack would
    // hand Escape to the overlay and close both surfaces at once.
    const outerPanel = panel();
    const innerPanel = panel(outerPanel);

    const inner = register(innerPanel);
    const outer = register(outerPanel);

    expect(isTopDialog(inner)).toBe(true);
    expect(isTopDialog(outer)).toBe(false);
  });

  it("hands it back to the outer dialog once the inner one closes", () => {
    const outerPanel = panel();
    const inner = register(panel(outerPanel));
    const outer = register(outerPanel);

    popDialog(inner);

    expect(isTopDialog(outer)).toBe(true);
  });

  it("gives it to the most recent of two side-by-side dialogs", () => {
    // Neither contains the other, so nesting says nothing — the one that
    // opened last is the one in front.
    const first = register(panel());
    const second = register(panel());

    expect(isTopDialog(second)).toBe(true);
    expect(isTopDialog(first)).toBe(false);
  });

  it("survives an outer dialog closing under an inner one", () => {
    // The URL can change beneath a route overlay while a sheet inside it is
    // still mounted. Removing the middle must not strand the rest.
    const outerPanel = panel();
    const inner = register(panel(outerPanel));
    const outer = register(outerPanel);

    popDialog(outer);

    expect(isTopDialog(inner)).toBe(true);
  });

  it("ignores a pop for an id that was never registered", () => {
    const live = register(panel());
    popDialog(Symbol("ghost"));
    expect(isTopDialog(live)).toBe(true);
  });

  it("re-registers rather than duplicating", () => {
    const firstPanel = panel();
    const secondPanel = panel();
    const first = register(firstPanel);
    const second = register(secondPanel);

    pushDialog(first, () => firstPanel);
    expect(isTopDialog(first)).toBe(true);

    // One pop is enough: the repeat push must not have left a second entry.
    popDialog(first);
    expect(isTopDialog(second)).toBe(true);
  });

  it("treats a dialog with no panel yet as nesting nothing", () => {
    // A registration whose ref has not attached cannot claim to contain
    // anything, and must not silently outrank a real panel.
    const pending = register(null);
    const real = register(panel());

    expect(isTopDialog(real)).toBe(true);
    expect(isTopDialog(pending)).toBe(false);
  });
});

describe("suspendDialogKeyboard", () => {
  it("takes the keyboard from every dialog until each hold is released", () => {
    const id = register(panel());
    const first = suspendDialogKeyboard();
    const second = suspendDialogKeyboard();
    expect(isTopDialog(id)).toBe(false);
    first();
    first();
    expect(isTopDialog(id)).toBe(false);
    second();
    expect(isTopDialog(id)).toBe(true);
  });
});
