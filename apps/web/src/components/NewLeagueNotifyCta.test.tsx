import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { WebPushState } from "../hooks/useWebPush";
import { pushPromptStore } from "../lib/pushPromptStore";
import { NewLeagueNotifyCta } from "./NewLeagueNotifyCta";

const push = {} as WebPushState;

vi.mock("../hooks/useWebPush", () => ({
  useWebPush: () => push,
}));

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

beforeEach(() => resetPush());

afterEach(() => {
  cleanup();
  pushPromptStore.clearDeclined();
});

const button = () => screen.queryByRole("button", { name: "Get notified" });

describe("NewLeagueNotifyCta", () => {
  it("offers Get notified when this browser has no subscription", () => {
    render(<NewLeagueNotifyCta />);
    expect(button()).toBeTruthy();
  });

  it("still offers it after the post-join prompt was declined", () => {
    pushPromptStore.markDeclined();
    render(<NewLeagueNotifyCta />);
    expect(button()).toBeTruthy();
  });

  it.each<[string, Partial<WebPushState>]>([
    ["push is unavailable", { available: false }],
    ["the push status is loading", { loading: true }],
    ["this browser is already subscribed", { subscribed: true }],
    ["permission is denied", { permission: "denied", blocked: true }],
  ])("renders nothing when %s", (_, overrides) => {
    resetPush(overrides);
    const { container } = render(<NewLeagueNotifyCta />);
    expect(container.innerHTML).toBe("");
  });

  it("enables push and confirms", async () => {
    render(<NewLeagueNotifyCta />);
    fireEvent.click(button() as HTMLElement);

    await screen.findByTestId("new-league-notify-confirmation");
    expect(push.enable).toHaveBeenCalledOnce();
    expect(push.setPreference).not.toHaveBeenCalled();
  });

  it("turns new-league alerts back on when the player had switched them off", async () => {
    resetPush({
      preferences: [{ type: "league_published", pushEnabled: false }],
    });
    render(<NewLeagueNotifyCta />);
    fireEvent.click(button() as HTMLElement);

    await screen.findByTestId("new-league-notify-confirmation");
    expect(push.setPreference).toHaveBeenCalledWith("league_published", true);
  });

  it("keeps the button and shows no confirmation when enable fails", async () => {
    resetPush({ enable: vi.fn(async () => false) });
    render(<NewLeagueNotifyCta />);
    fireEvent.click(button() as HTMLElement);

    await waitFor(() => expect(push.enable).toHaveBeenCalledOnce());
    expect(screen.queryByTestId("new-league-notify-confirmation")).toBeNull();
    expect(button()).toBeTruthy();
  });

  it("shows the hook's error", () => {
    resetPush({ error: "This browser couldn't register for notifications." });
    render(<NewLeagueNotifyCta />);
    expect(screen.getByRole("alert").textContent).toBe(
      "This browser couldn't register for notifications.",
    );
  });
});
