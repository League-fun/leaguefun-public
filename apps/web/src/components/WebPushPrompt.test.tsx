import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebPushState } from "../hooks/useWebPush";
import { pushPromptStore } from "../lib/pushPromptStore";
import { WebPushPrompt } from "./WebPushPrompt";

/**
 * The post-join ask.
 *
 * The properties that matter are the two ways this feature dies, and they are
 * the same two as the Farcaster prompt's:
 *
 *  1. It NAGS. `Notification.requestPermission()` is effectively one-shot per
 *     origin — browsers suppress the prompt for sites that ask repeatedly — so
 *     a card that reappears on every join does not get more players notified,
 *     it burns the ability to ask at all. One ask, then silence.
 *  2. It LIES. Offering "Notify me" to someone whose permission is already
 *     granted, or permanently denied, is a button that resolves instantly and
 *     changes nothing.
 */

const push: WebPushState = {
  available: true,
  loading: false,
  permission: "default",
  blocked: false,
  subscribed: false,
  devices: 0,
  otherDevices: 0,
  preferences: [],
  busy: false,
  error: null,
  enable: vi.fn(async () => true),
  disable: vi.fn(async () => undefined),
  setPreference: vi.fn(),
};

vi.mock("../hooks/useWebPush", () => ({
  useWebPush: () => push,
}));

function renderPrompt(node: ReactNode = <WebPushPrompt />) {
  return render(<MemoryRouter>{node}</MemoryRouter>);
}

function resetPush(overrides: Partial<WebPushState> = {}) {
  Object.assign(push, {
    available: true,
    loading: false,
    permission: "default",
    blocked: false,
    subscribed: false,
    devices: 0,
    otherDevices: 0,
    preferences: [],
    busy: false,
    error: null,
    enable: vi.fn(async () => true),
    disable: vi.fn(async () => undefined),
    setPreference: vi.fn(),
    ...overrides,
  });
}

beforeEach(() => {
  pushPromptStore.clearDeclined();
  resetPush();
});

afterEach(() => {
  cleanup();
  pushPromptStore.clearDeclined();
});

describe("WebPushPrompt — the one ask", () => {
  it("offers to notify a player who has just joined", () => {
    renderPrompt();
    expect(screen.getByTestId("web-push-prompt")).toBeTruthy();
  });

  it("confirms once enabled, rather than leaving the ask on screen", async () => {
    renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "Notify me" }));

    await waitFor(() =>
      expect(screen.getByTestId("web-push-enabled-confirmation")).toBeTruthy(),
    );
    expect(push.enable).toHaveBeenCalledOnce();
  });

  it("never asks again once declined", () => {
    const first = renderPrompt();
    fireEvent.click(screen.getByRole("button", { name: "No thanks" }));
    expect(screen.queryByTestId("web-push-prompt")).toBeNull();

    // And not on the next join either — the latch is persisted, not state.
    first.unmount();
    renderPrompt();
    expect(screen.queryByTestId("web-push-prompt")).toBeNull();
  });

  /**
   * A dismissed BROWSER prompt leaves permission at "default", so nothing in
   * the permission state stops us asking again. Treating the refusal as a
   * decline is what does — and it has to, because a second ask in the same
   * place would show the same nothing.
   */
  it("treats a refused browser prompt as a decline", async () => {
    resetPush({ enable: vi.fn(async () => false) });
    const first = renderPrompt();

    fireEvent.click(screen.getByRole("button", { name: "Notify me" }));
    await waitFor(() =>
      expect(screen.queryByTestId("web-push-prompt")).toBeNull(),
    );

    first.unmount();
    renderPrompt();
    expect(screen.queryByTestId("web-push-prompt")).toBeNull();
  });

  it("stays silent when there is nothing to ask for", () => {
    for (const state of [
      // No VAPID key on the server, or no Push API in this browser.
      { available: false },
      // The server has not answered yet — a card that appears and vanishes is
      // worse than one that arrives a beat late.
      { loading: true },
      // Already granted: nothing to ask.
      { permission: "granted" as const },
      // Permanently denied: only browser settings can undo it, so a button
      // here could not work.
      { permission: "denied" as const, blocked: true },
      { permission: "unsupported" as const },
    ]) {
      resetPush(state);
      const { unmount } = renderPrompt();
      expect(screen.queryByTestId("web-push-prompt")).toBeNull();
      unmount();
    }
  });

  // The prompt's whole promise is "you can change this later", so the way
  // there has to be in the prompt.
  it("points at the permanent settings page", () => {
    renderPrompt();
    const link = screen.getByRole("link", { name: "notification settings" });
    expect(link.getAttribute("href")).toBe("/settings/notifications");
  });
});
