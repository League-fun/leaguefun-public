import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import type { ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  AddMiniAppOutcome,
  MiniAppStatus,
  MiniAppStatusEvent,
} from "../host/miniapp";
import { miniappPromptStore } from "../lib/miniappPromptStore";
import {
  AddMiniAppPrompt,
  MiniAppNotificationSetting,
} from "./MiniAppNotifications";

/**
 * The client half of Farcaster notifications. What these tests guard is the two
 * ways the feature dies: nagging, because a client sheet reopened every visit
 * gets dismissed reflexively and the app can then never be added; and lying,
 * because "added" and "notifications on" are independent and offering "Add" to
 * an added player is a button that changes nothing.
 *
 * The seam is mocked rather than the SDK: these components go through
 * `host/miniapp.ts` and never reach the SDK themselves.
 */

const seam = {
  status: vi.fn<() => Promise<MiniAppStatus>>(),
  add: vi.fn<() => Promise<AddMiniAppOutcome>>(),
  subscribe:
    vi.fn<(listener: (event: MiniAppStatusEvent) => void) => () => void>(),
};

/** The host's push channel, captured so a test can fire a real event. */
let emit: ((event: MiniAppStatusEvent) => void) | null = null;

vi.mock("../host/miniapp", () => ({
  readMiniAppStatusThroughHost: () => seam.status(),
  addMiniAppThroughHost: () => seam.add(),
  subscribeMiniAppStatusThroughHost: (
    listener: (event: MiniAppStatusEvent) => void,
  ) => seam.subscribe(listener),
}));

const authMock = { hostKind: "farcaster" as "web" | "farcaster" };

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({ host: { kind: authMock.hostKind } }),
}));

function renderWithQuery(node: ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
  );
}

beforeEach(() => {
  authMock.hostKind = "farcaster";
  miniappPromptStore.clearDeclined();
  emit = null;
  seam.status
    .mockReset()
    .mockResolvedValue({ added: false, notificationsEnabled: false });
  seam.add.mockReset().mockResolvedValue("added");
  seam.subscribe.mockReset().mockImplementation((listener) => {
    emit = listener;
    return () => {
      emit = null;
    };
  });
});

afterEach(() => {
  cleanup();
  miniappPromptStore.clearDeclined();
});

describe("AddMiniAppPrompt — the one ask", () => {
  it("offers to notify a player who has just joined a league", async () => {
    renderWithQuery(<AddMiniAppPrompt />);
    expect(await screen.findByTestId("miniapp-add-prompt")).toBeTruthy();
  });

  it("never renders on the web surface, and never asks the host", async () => {
    // Zero pixels and zero round trips: the SDK chunk must not be fetched to
    // discover that a browser tab is not a Farcaster client.
    authMock.hostKind = "web";
    renderWithQuery(<AddMiniAppPrompt />);

    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull(),
    );
    expect(seam.status).not.toHaveBeenCalled();
  });

  it("says nothing while the host is still answering", async () => {
    // Rendering "add me" and removing it a frame later, for a player who added
    // us months ago, is worse than arriving a beat late.
    let settle: (value: MiniAppStatus) => void = () => {};
    seam.status.mockReturnValue(
      new Promise<MiniAppStatus>((resolve) => {
        settle = resolve;
      }),
    );
    renderWithQuery(<AddMiniAppPrompt />);

    expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull();

    settle({ added: false, notificationsEnabled: false });
    expect(await screen.findByTestId("miniapp-add-prompt")).toBeTruthy();
  });

  it("stays away from a player who already added the app", async () => {
    seam.status.mockResolvedValue({ added: true, notificationsEnabled: true });
    renderWithQuery(<AddMiniAppPrompt />);

    await waitFor(() => expect(seam.status).toHaveBeenCalled());
    expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull();
  });

  it("confirms in place once the host has added us", async () => {
    renderWithQuery(<AddMiniAppPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: /notify me/i }));

    expect(
      await screen.findByTestId("miniapp-added-confirmation"),
    ).toBeTruthy();
    expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull();
  });

  it("STAYS on screen while the client's own sheet is open", async () => {
    // The client's sheet takes seconds to read and act on. A card that
    // disappeared for that span would read as the tap having dismissed it.
    let settle: (value: AddMiniAppOutcome) => void = () => {};
    seam.add.mockReturnValue(
      new Promise<AddMiniAppOutcome>((resolve) => {
        settle = resolve;
      }),
    );
    renderWithQuery(<AddMiniAppPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: /notify me/i }));

    expect(await screen.findByRole("button", { name: /adding/i })).toBeTruthy();
    expect(screen.getByTestId("miniapp-add-prompt")).toBeTruthy();

    settle("added");
    expect(
      await screen.findByTestId("miniapp-added-confirmation"),
    ).toBeTruthy();
  });

  it("takes 'no thanks' as FINAL, across reloads", async () => {
    const first = renderWithQuery(<AddMiniAppPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: /no thanks/i }));
    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull(),
    );
    first.unmount();

    renderWithQuery(<AddMiniAppPrompt />);
    await waitFor(() => expect(seam.status).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull();
  });

  it("treats a rejection in the HOST's own sheet as the same 'no'", async () => {
    // A no said in the client's UI rather than ours changes nothing about how
    // often we may ask again.
    seam.add.mockResolvedValue("rejected");
    const first = renderWithQuery(<AddMiniAppPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: /notify me/i }));

    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull(),
    );
    first.unmount();

    renderWithQuery(<AddMiniAppPrompt />);
    await waitFor(() => expect(seam.status).toHaveBeenCalledTimes(2));
    expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull();
  });

  it("shows the player nothing when OUR manifest is the problem", async () => {
    // An unsigned or mismatched accountAssociation is our bug, already logged,
    // and must not surface as an error the player caused.
    seam.add.mockResolvedValue("invalid_manifest");
    renderWithQuery(<AddMiniAppPrompt />);
    fireEvent.click(await screen.findByRole("button", { name: /notify me/i }));

    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-add-prompt")).toBeNull(),
    );
    expect(screen.queryByTestId("miniapp-added-confirmation")).toBeNull();
  });
});

describe("MiniAppNotificationSetting — the standing control", () => {
  it("reports notifications that are on, with nothing to press", async () => {
    seam.status.mockResolvedValue({ added: true, notificationsEnabled: true });
    renderWithQuery(<MiniAppNotificationSetting />);

    expect(await screen.findByText("On")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /turn on/i })).toBeNull();
  });

  it("tells a MUTED player where the switch actually is", async () => {
    // Only their client can unmute us. `addMiniApp()` for an added player
    // resolves instantly and changes nothing, which reads as a broken button.
    seam.status.mockResolvedValue({ added: true, notificationsEnabled: false });
    renderWithQuery(<MiniAppNotificationSetting />);

    expect(await screen.findByText("Muted")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /turn on/i })).toBeNull();
    expect(screen.getByText(/settings in your Farcaster client/i)).toBeTruthy();
  });

  it("offers to add for a player who has not", async () => {
    renderWithQuery(<MiniAppNotificationSetting />);
    fireEvent.click(await screen.findByRole("button", { name: /turn on/i }));
    await waitFor(() => expect(seam.add).toHaveBeenCalledTimes(1));
  });

  it("stays available after a decline elsewhere — 'never again' is only the PROMPT", async () => {
    miniappPromptStore.markDeclined();
    renderWithQuery(<MiniAppNotificationSetting />);
    expect(
      await screen.findByRole("button", { name: /turn on/i }),
    ).toBeTruthy();
  });

  it("follows the host when the player mutes us mid-session", async () => {
    // `sdk.context` resolves once per page load and never updates, so without
    // the subscription this card claims notifications are on for the rest of a
    // session in which the player turned them off.
    seam.status.mockResolvedValue({ added: true, notificationsEnabled: true });
    renderWithQuery(<MiniAppNotificationSetting />);
    await screen.findByText("On");

    emit?.({ kind: "notifications", enabled: false });

    expect(await screen.findByText("Muted")).toBeTruthy();
  });

  it("keeps 'added' intact when only notifications are turned off", async () => {
    // The host sends deltas, and `notificationsDisabled` says nothing about
    // whether the app is still added. Inventing `added: false` here offers a
    // re-add that does nothing.
    seam.status.mockResolvedValue({ added: true, notificationsEnabled: true });
    renderWithQuery(<MiniAppNotificationSetting />);
    await screen.findByText("On");

    emit?.({ kind: "notifications", enabled: false });
    await screen.findByText("Muted");

    expect(screen.queryByRole("button", { name: /turn on/i })).toBeNull();
  });

  it("goes back to offering when the player removes the app", async () => {
    seam.status.mockResolvedValue({ added: true, notificationsEnabled: true });
    renderWithQuery(<MiniAppNotificationSetting />);
    await screen.findByText("On");

    emit?.({ kind: "removed" });

    expect(
      await screen.findByRole("button", { name: /turn on/i }),
    ).toBeTruthy();
  });

  it("renders nothing on web", async () => {
    authMock.hostKind = "web";
    renderWithQuery(<MiniAppNotificationSetting />);
    await waitFor(() => expect(seam.status).not.toHaveBeenCalled());
    expect(screen.queryByText("Notifications")).toBeNull();
  });
});
