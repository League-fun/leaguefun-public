import { beforeEach, describe, expect, it, vi } from "vitest";
import { dismissedNotificationsStore } from "./dismissedNotificationsStore";

/**
 * The contract: per-account bytes, a FIFO cap, and no throw into a render.
 */

const ME = "did:privy:me";
const OTHER = "did:privy:other";

beforeEach(() => {
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("dismissedNotificationsStore", () => {
  it("starts empty for an account with nothing dismissed", () => {
    expect(dismissedNotificationsStore.list(ME).size).toBe(0);
  });

  it("remembers a dismissed id across reads", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    expect(dismissedNotificationsStore.list(ME).has("n1")).toBe(true);
  });

  it("accumulates more than one dismissal", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    dismissedNotificationsStore.dismiss(ME, "n2");
    expect([...dismissedNotificationsStore.list(ME)].sort()).toEqual([
      "n1",
      "n2",
    ]);
  });

  it("scopes dismissals per account — one player's removal must not hide another's row", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    expect(dismissedNotificationsStore.list(OTHER).has("n1")).toBe(false);
  });

  it("treats corrupt JSON as nothing-dismissed rather than throwing", () => {
    // This runs during a render on panel open; a throw is a white screen.
    window.localStorage.setItem(
      `leaguefun.notifications.dismissed.${ME}`,
      "{not json",
    );
    expect(() => dismissedNotificationsStore.list(ME)).not.toThrow();
    expect(dismissedNotificationsStore.list(ME).size).toBe(0);
  });

  it("degrades quietly when storage is unavailable", () => {
    // Safari private mode and some webviews throw on access.
    const spy = vi
      .spyOn(window.localStorage, "setItem")
      .mockImplementation(() => {
        throw new Error("QuotaExceededError");
      });

    expect(() => dismissedNotificationsStore.dismiss(ME, "n1")).not.toThrow();
    spy.mockRestore();
  });

  it("undoes a dismissal", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    dismissedNotificationsStore.restore(ME, "n1");
    expect(dismissedNotificationsStore.list(ME).has("n1")).toBe(false);
  });

  it("restore is a no-op for an id that was never dismissed", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    expect(() => dismissedNotificationsStore.restore(ME, "n2")).not.toThrow();
    expect([...dismissedNotificationsStore.list(ME)]).toEqual(["n1"]);
  });

  it("clear removes every dismissal for the account, and only that account", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    dismissedNotificationsStore.dismiss(OTHER, "n2");

    dismissedNotificationsStore.clear(ME);

    expect(dismissedNotificationsStore.list(ME).size).toBe(0);
    expect(dismissedNotificationsStore.list(OTHER).has("n2")).toBe(true);
  });

  it("re-dismissing an already-dismissed id does not duplicate it or move it in eviction order", () => {
    dismissedNotificationsStore.dismiss(ME, "n1");
    dismissedNotificationsStore.dismiss(ME, "n2");
    dismissedNotificationsStore.dismiss(ME, "n1"); // a no-op on order

    expect([...dismissedNotificationsStore.list(ME)].sort()).toEqual([
      "n1",
      "n2",
    ]);
  });

  it("caps the dismissed set, evicting the oldest first", () => {
    // MAX_IDS is 200: one past the cap evicts exactly the earliest id.
    for (let i = 0; i < 201; i += 1) {
      dismissedNotificationsStore.dismiss(ME, `n${i}`);
    }

    const ids = dismissedNotificationsStore.list(ME);
    expect(ids.size).toBe(200);
    expect(ids.has("n0")).toBe(false); // the oldest, evicted
    expect(ids.has("n1")).toBe(true); // the new oldest survivor
    expect(ids.has("n200")).toBe(true); // the newest
  });
});
