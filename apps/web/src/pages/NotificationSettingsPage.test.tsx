import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebPushState } from "../hooks/useWebPush";
import { NotificationSettingsPage } from "./NotificationSettingsPage";

/**
 * The permanent control. "You cannot be notified" has four causes with four
 * remedies, and the screen must name the right one: a browser setting that does
 * not exist for an iPhone user, or a Turn on button for someone whose
 * permission is denied, both leave the player stuck.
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

vi.mock("../hooks/useWebPush", () => ({ useWebPush: () => push }));
// The Farcaster card has its own tests and renders nothing on web. Stubbing it
// keeps this file about the browser channel.
vi.mock("../components/MiniAppNotifications", () => ({
  MiniAppNotificationSetting: () => null,
}));

function resetPush(overrides: Partial<WebPushState> = {}) {
  Object.assign(push, {
    available: true,
    loading: false,
    permission: "default" as const,
    blocked: false,
    subscribed: false,
    devices: 0,
    otherDevices: 0,
    preferences: [
      { type: "league_published" as const, pushEnabled: true },
      { type: "match_won" as const, pushEnabled: true },
      { type: "match_lost" as const, pushEnabled: false },
      { type: "league_completed" as const, pushEnabled: true },
    ],
    busy: false,
    error: null,
    enable: vi.fn(async () => true),
    disable: vi.fn(async () => undefined),
    setPreference: vi.fn(),
    ...overrides,
  });
}

function renderPage() {
  return render(
    <MemoryRouter>
      <NotificationSettingsPage />
    </MemoryRouter>,
  );
}

beforeEach(() => resetPush());
afterEach(() => cleanup());

describe("the device card names the right obstacle", () => {
  it("offers to turn push on when nothing is in the way", () => {
    renderPage();
    fireEvent.click(screen.getByRole("button", { name: "Turn on" }));
    expect(push.enable).toHaveBeenCalledOnce();
  });

  /**
   * The page cannot fix a denied permission: `requestPermission()` resolves
   * instantly with "denied" and nothing happens.
   */
  it("explains a block instead of offering a button that cannot work", () => {
    resetPush({ permission: "denied", blocked: true });
    renderPage();

    expect(screen.queryByRole("button", { name: "Turn on" })).toBeNull();
    expect(screen.getByText(/browser settings/i)).toBeTruthy();
  });

  /**
   * Mobile Safari exposes the Push API only to an installed home-screen app,
   * so the copy has to name that gesture.
   */
  it("tells an iPhone user to install the app rather than to change a setting", () => {
    resetPush({ available: false });
    // jsdom has no PushManager, which is the state this branch reads.
    renderPage();
    expect(screen.getByText(/Add to Home Screen/i)).toBeTruthy();
  });

  it("offers to turn push off on a subscribed device, and counts the others", () => {
    resetPush({
      permission: "granted",
      subscribed: true,
      devices: 3,
      otherDevices: 2,
    });
    renderPage();

    expect(screen.getByText(/2 other devices/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Turn off here" }));
    expect(push.disable).toHaveBeenCalledOnce();
  });

  /**
   * Push on another device does not make this one subscribed, so "Turn off
   * here" would retire nothing.
   */
  it("does not claim this device is on just because another one is", () => {
    resetPush({
      permission: "granted",
      subscribed: false,
      devices: 1,
      otherDevices: 1,
    });
    renderPage();

    expect(screen.queryByRole("button", { name: "Turn off here" })).toBeNull();
    expect(screen.getByRole("button", { name: "Turn on" })).toBeTruthy();
    // It says where push already works, so the offer makes sense.
    expect(screen.getByText(/already on for 1 other device/i)).toBeTruthy();
  });

  it("surfaces the reason an enable attempt failed", () => {
    resetPush({ error: "This browser couldn't register for notifications." });
    renderPage();
    expect(screen.getByRole("alert").textContent).toContain(
      "couldn't register",
    );
  });
});

describe("the per-type switches", () => {
  it("renders one labelled switch per type the server sent", () => {
    renderPage();
    const switches = screen.getAllByRole("switch");
    expect(switches).toHaveLength(4);

    // aria-checked, not "checked": role=switch announces on and off.
    const matchLost = screen.getByRole("switch", { name: "Matches you lose" });
    expect(matchLost.getAttribute("aria-checked")).toBe("false");
    expect(
      screen
        .getByRole("switch", { name: "Matches you win" })
        .getAttribute("aria-checked"),
    ).toBe("true");
  });

  it("writes the flipped value, not the current one", () => {
    renderPage();
    fireEvent.click(screen.getByRole("switch", { name: "New leagues" }));
    expect(push.setPreference).toHaveBeenCalledWith("league_published", false);

    fireEvent.click(screen.getByRole("switch", { name: "Matches you lose" }));
    expect(push.setPreference).toHaveBeenCalledWith("match_lost", true);
  });

  /**
   * Preferences are account-level. Disabling them on an unsubscribed browser
   * would make them look device-scoped and strand someone fixing their phone's
   * settings from a laptop.
   */
  it("stays usable on a device that is not itself subscribed", () => {
    resetPush({ subscribed: false, devices: 1 });
    renderPage();
    const toggle = screen.getByRole("switch", { name: "New leagues" });
    expect(toggle.hasAttribute("disabled")).toBe(false);
    fireEvent.click(toggle);
    expect(push.setPreference).toHaveBeenCalled();
  });

  /**
   * The SERVER owns the type vocabulary — the list is rendered as received, so
   * a type this build has never heard of still gets a working switch instead
   * of a preference the user cannot see or change.
   */
  it("renders a switch for a type this build does not know", () => {
    resetPush({
      preferences: [
        {
          type: "server_maintenance" as WebPushState["preferences"][number]["type"],
          pushEnabled: true,
        },
      ],
    });
    renderPage();
    expect(
      screen.getByRole("switch", { name: "Server maintenance" }),
    ).toBeTruthy();
  });
});

// Muting a type must never be able to hide a prize. The page says so, because
// that is the one thing a user might reasonably fear about these switches.
it("says the inbox still receives everything", () => {
  renderPage();
  expect(screen.getByText(/can never hide money/i)).toBeTruthy();
});
