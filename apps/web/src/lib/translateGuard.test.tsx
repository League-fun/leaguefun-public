import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { installTranslateGuard } from "./translateGuard";

type Translation = "wrap" | "replace";

/**
 * What page translation does to each text node: move it into a `<font>`
 * ("wrap"), or swap it for a translated `<font>` copy ("replace").
 */
function translate(container: HTMLElement, how: Translation) {
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  const texts: Text[] = [];
  while (walker.nextNode()) texts.push(walker.currentNode as Text);
  for (const text of texts) {
    const font = document.createElement("font");
    if (how === "wrap") {
      text.before(font);
      font.append(text);
    } else {
      font.textContent = text.data;
      text.replaceWith(font);
    }
  }
}

/** The Button shape: a node that appears before a text child. */
function Label({ badge, hint }: { badge: boolean; hint: boolean }) {
  return (
    <span>
      {badge ? <b>new</b> : null}
      {hint ? "Pick five coins" : null}
      <i />
    </span>
  );
}

describe("installTranslateGuard", () => {
  let container: HTMLElement;
  let root: Root;
  let uninstall: (() => void) | undefined;

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.spyOn(console, "warn").mockImplementation(() => {});
    container = document.createElement("div");
    document.body.append(container);
    root = createRoot(container);
  });

  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    uninstall?.();
    uninstall = undefined;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  function renderThenTranslate(how: Translation) {
    act(() => root.render(<Label badge={false} hint={true} />));
    translate(container, how);
  }

  function update(badge: boolean, hint: boolean) {
    act(() => root.render(<Label badge={badge} hint={hint} />));
  }

  it.each<Translation>(["wrap", "replace"])(
    "without the guard, translation by %s crashes both calls",
    (how) => {
      renderThenTranslate(how);
      expect(() => update(true, true)).toThrow(
        expect.objectContaining({ name: "NotFoundError" }),
      );

      act(() => root.unmount());
      root = createRoot(container);
      container.replaceChildren();
      renderThenTranslate(how);
      expect(() => update(false, false)).toThrow(
        expect.objectContaining({ name: "NotFoundError" }),
      );
    },
  );

  it("inserts before the wrapper of a wrapped text node", () => {
    uninstall = installTranslateGuard();
    renderThenTranslate("wrap");

    update(true, true);

    expect(container.innerHTML).toBe(
      "<span><b>new</b><font>Pick five coins</font><i></i></span>",
    );
  });

  it("still inserts the node when the text node has left the parent", () => {
    uninstall = installTranslateGuard();
    renderThenTranslate("replace");

    update(true, true);

    expect(container.querySelector("span > b")?.textContent).toBe("new");
  });

  it("lets React remove a translated text node, and later updates apply", () => {
    uninstall = installTranslateGuard();
    renderThenTranslate("wrap");

    update(false, false);
    expect(container.textContent).toBe("");

    update(true, false);
    expect(container.querySelector("span > b")?.textContent).toBe("new");
    expect(console.warn).toHaveBeenCalled();
  });

  it("still throws for an element that is not a child", () => {
    uninstall = installTranslateGuard();
    const parent = document.createElement("div");
    const stranger = document.createElement("p");

    expect(() => parent.removeChild(stranger)).toThrow(
      expect.objectContaining({ name: "NotFoundError" }),
    );
    expect(() =>
      parent.insertBefore(document.createElement("a"), stranger),
    ).toThrow(expect.objectContaining({ name: "NotFoundError" }));
  });

  it("leaves ordinary DOM operations alone", () => {
    uninstall = installTranslateGuard();
    update(false, true);
    update(true, false);
    update(true, true);

    expect(container.innerHTML).toBe(
      "<span><b>new</b>Pick five coins<i></i></span>",
    );
    expect(console.warn).not.toHaveBeenCalled();
  });

  it("uninstall restores the native methods", () => {
    const { removeChild, insertBefore } = Node.prototype;
    installTranslateGuard()();
    expect(Node.prototype.removeChild).toBe(removeChild);
    expect(Node.prototype.insertBefore).toBe(insertBefore);
  });
});
