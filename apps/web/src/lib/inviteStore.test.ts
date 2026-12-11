import { afterEach, describe, expect, it, vi } from "vitest";
import { inviteStore } from "./inviteStore";

/**
 * The contract: bytes survive, garbage degrades to null, and a broken
 * localStorage never throws — a visitor in Safari private mode still signs
 * up, without a remembered code.
 */

afterEach(() => {
  localStorage.clear();
  vi.restoreAllMocks();
});

describe("inviteStore — pending code", () => {
  it("round-trips a code", () => {
    inviteStore.writePendingCode("REF01");
    expect(inviteStore.readPendingCode()).toBe("REF01");
    inviteStore.clearPendingCode();
    expect(inviteStore.readPendingCode()).toBeNull();
  });

  it("treats blank storage content as no code", () => {
    localStorage.setItem("leaguefun.invite.pendingCode", "   ");
    expect(inviteStore.readPendingCode()).toBeNull();
  });

  it("overwrites — the newest capture wins attribution", () => {
    inviteStore.writePendingCode("OLD1");
    inviteStore.writePendingCode("NEW2");
    expect(inviteStore.readPendingCode()).toBe("NEW2");
  });
});

describe("inviteStore — storage failure", () => {
  it("degrades to 'not remembered' instead of throwing", () => {
    const throwing = {
      getItem: () => {
        throw new Error("quota");
      },
      setItem: () => {
        throw new Error("quota");
      },
      removeItem: () => {
        throw new Error("quota");
      },
    };
    vi.stubGlobal("localStorage", throwing);

    expect(() => inviteStore.writePendingCode("REF01")).not.toThrow();
    expect(inviteStore.readPendingCode()).toBeNull();
    expect(() => inviteStore.clearPendingCode()).not.toThrow();

    vi.unstubAllGlobals();
  });
});
