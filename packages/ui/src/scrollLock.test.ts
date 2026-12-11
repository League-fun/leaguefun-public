import { afterEach, describe, expect, it } from "vitest";
import { acquireScrollLock } from "./scrollLock";

const { body, documentElement: root } = document;

afterEach(() => {
  body.removeAttribute("style");
  root.removeAttribute("style");
});

function locked(): boolean {
  return body.style.overflow === "hidden" && root.style.overflowY === "clip";
}

describe("acquireScrollLock", () => {
  it("locks the root and the body, and clears both on release", () => {
    const release = acquireScrollLock();
    expect(locked()).toBe(true);
    release();
    expect(body.style.overflow).toBe("");
    expect(root.style.overflowY).toBe("");
  });

  it("unlocks when the dialogs close in the order they opened", () => {
    const first = acquireScrollLock();
    const second = acquireScrollLock();
    first();
    expect(locked()).toBe(true);
    second();
    expect(locked()).toBe(false);
  });

  it("unlocks when the dialogs close in reverse order", () => {
    const first = acquireScrollLock();
    const second = acquireScrollLock();
    second();
    expect(locked()).toBe(true);
    first();
    expect(locked()).toBe(false);
  });

  it("ignores a second release from the same holder", () => {
    const first = acquireScrollLock();
    const second = acquireScrollLock();
    first();
    first();
    expect(locked()).toBe(true);
    second();
    expect(locked()).toBe(false);
  });

  it("does not put back the lock of a modal that closed first", () => {
    // Privy's login modal (Headless UI) sets `overflow: hidden` on the root
    // and clears it when it closes. A new account's first-run carousel opens
    // while that modal is still up (docs/DECISIONS.md, 2026-12-09).
    root.style.overflow = "hidden";
    const carousel = acquireScrollLock();
    root.style.overflow = "";
    carousel();
    expect(root.style.overflowY).toBe("");
    expect(body.style.overflow).toBe("");
  });

  it("leaves a lock that another modal set after ours", () => {
    const sheet = acquireScrollLock();
    root.style.overflow = "hidden";
    sheet();
    expect(root.style.overflowY).toBe("hidden");
  });
});
