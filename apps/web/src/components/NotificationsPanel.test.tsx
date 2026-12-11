import type { Notification } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissedNotificationsStore } from "../lib/dismissedNotificationsStore";
import { NotificationsButton } from "./NotificationsPanel";

/**
 * The notification inbox, from the outside: the bell's badge, the panel's
 * sections, the mark-read POSTs, and where a tap on each card lands.
 *
 * The copy/route/icon decisions have their own tests in core's
 * notifications.test.ts — this suite is about what the user sees and what
 * requests leave the app.
 */

const { authMock } = vi.hoisted(() => ({
  // `did` is independent of `isAuthenticated` on purpose: session restore has
  // a real window where `isAuthenticated: true` and `did: null` both hold
  // (`AppProviders.tsx`'s "restoring" branch — the hint says who is signed in
  // before the DID is confirmed). Tests that need that window set `did`
  // directly instead of deriving it from `isAuthenticated`.
  authMock: { isAuthenticated: true, did: "did:privy:me" as string | null },
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.isAuthenticated ? authMock.did : null,
    isAuthenticated: authMock.isAuthenticated,
    walletAddress: null,
    login: vi.fn(),
    logout: vi.fn(),
    host: {},
  }),
}));

function notification(overrides: Partial<Notification> = {}): Notification {
  return {
    id: "n1",
    type: "league_completed",
    payload: {
      league_id: "l1",
      league_name: "Degen Summer",
      final_rank: 1,
      total_participants: 8,
      payout_usdt: "25000000",
    },
    created_at: "2026-08-01T12:00:00Z",
    read_at: null,
    ...overrides,
  };
}

/** Stub fetch: GET /notifications and POST /notifications/:id/read.
 * `failReadIds` makes the mark-read POST for those ids resolve 500 (the API
 * rejected it); `networkFailReadIds` makes the underlying `fetch` itself
 * reject (offline, DNS, a dropped connection) — two different layers the
 * client's `request()` handles differently (an HTTP error vs. `ok: false,
 * status: 0`), and a removal must fail to hide the row under either one. */
function stubNotifications(
  list: Notification[] | "error",
  options: {
    failReadIds?: ReadonlySet<string>;
    networkFailReadIds?: ReadonlySet<string>;
  } = {},
) {
  const readPosts: string[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string }) => {
      if (url.includes("/read") && init?.method === "POST") {
        const id = url.split("/notifications/")[1]?.split("/")[0] ?? "";
        readPosts.push(decodeURIComponent(id));
        if (options.networkFailReadIds?.has(decodeURIComponent(id))) {
          return Promise.reject(new Error("ECONNREFUSED (test)"));
        }
        if (options.failReadIds?.has(decodeURIComponent(id))) {
          return Promise.resolve({
            ok: false,
            status: 500,
            json: () => Promise.resolve({ error: "boom" }),
            text: () => Promise.resolve('{"error":"boom"}'),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.reject(new SyntaxError("empty body")),
          text: () => Promise.resolve(""),
        });
      }
      if (url.includes("/notifications")) {
        if (list === "error") {
          return Promise.reject(new Error("ECONNREFUSED (test)"));
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(list),
          text: () => Promise.resolve(""),
        });
      }
      throw new Error(`unexpected request ${url}`);
    }),
  );
  return { readPosts };
}

function renderBell() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/leagues"]}>
        <Routes>
          <Route path="/leagues" element={<NotificationsButton />} />
          <Route path="/rewards" element={<p data-testid="rewards-route" />} />
          <Route
            path="/leagues/:id"
            element={<p data-testid="league-route" />}
          />
          <Route path="/profile" element={<p data-testid="profile-route" />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function openPanel() {
  fireEvent.click(await screen.findByRole("button", { name: /Notifications/ }));
  // The dialog's accessible name is "Notifications" plus the unread-count
  // pill's digits when there are any (Figma 905:1486's red badge, folded
  // into the Sheet `title` node) — match the stable prefix.
  return screen.getByRole("dialog", { name: /^Notifications/ });
}

beforeEach(() => {
  authMock.isAuthenticated = true;
  authMock.did = "did:privy:me";
  localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("NotificationsButton", () => {
  it("renders nothing when signed out — the API would only 401", () => {
    authMock.isAuthenticated = false;
    stubNotifications([]);
    renderBell();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("shows the unread count on the bell and in its accessible name", async () => {
    stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", read_at: "2026-08-01T13:00:00Z" }),
      notification({ id: "c", type: "badges_lost", payload: {} }),
    ]);
    renderBell();

    const bell = await screen.findByRole("button", {
      name: "Notifications, 2 unread",
    });
    expect(
      within(bell).getByTestId("notifications-unread-badge").textContent,
    ).toBe("2");
  });

  it("wears no badge when everything is read", async () => {
    stubNotifications([notification({ read_at: "2026-08-01T13:00:00Z" })]);
    renderBell();

    await screen.findByRole("button", { name: "Notifications" });
    expect(screen.queryByTestId("notifications-unread-badge")).toBeNull();
  });
});

describe("NotificationsPanel", () => {
  it("splits the inbox into To view and Past", async () => {
    stubNotifications([
      notification({ id: "fresh" }),
      notification({
        id: "old",
        type: "badge_promotion",
        payload: { tier: "expert" },
        read_at: "2026-08-01T13:00:00Z",
      }),
    ]);
    renderBell();
    const dialog = await openPanel();

    expect(within(dialog).getByText("To view")).toBeTruthy();
    expect(within(dialog).getByText("Past")).toBeTruthy();
    expect(within(dialog).getByText("Degen Summer has finished!")).toBeTruthy();
    expect(within(dialog).getByText("You've been promoted!")).toBeTruthy();
  });

  it("shows the unread count as a pill beside the header, not a subtitle", async () => {
    stubNotifications([
      notification({ id: "a" }),
      notification({
        id: "b",
        type: "badges_lost",
        payload: {},
        read_at: "2026-08-01T13:00:00Z",
      }),
    ]);
    renderBell();
    const dialog = await openPanel();

    expect(
      within(dialog).getByTestId("notifications-panel-unread-count")
        .textContent,
    ).toBe("1");
  });

  it("shows no unread pill once everything is read", async () => {
    stubNotifications([
      notification({ id: "a", read_at: "2026-08-01T13:00:00Z" }),
    ]);
    renderBell();
    const dialog = await openPanel();

    expect(
      within(dialog).queryByTestId("notifications-panel-unread-count"),
    ).toBeNull();
  });

  it("shows the empty state when the inbox is empty", async () => {
    stubNotifications([]);
    renderBell();
    const dialog = await openPanel();

    expect(within(dialog).getByText("No notifications yet")).toBeTruthy();
    expect(
      within(dialog).queryByRole("button", { name: "Mark all as read" }),
    ).toBeNull();
  });

  it("marks one notification read with its own button — and only that one", async () => {
    const { readPosts } = stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Mark as read: Degen Summer has finished!",
      }),
    );

    await waitFor(() => expect(readPosts).toEqual(["a"]));
    // Optimistic: the row leaves "New" without waiting for a refetch.
    expect(within(dialog).getByText("You lost your badges")).toBeTruthy();
  });

  it("marks everything read from the header action", async () => {
    const { readPosts } = stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
      notification({ id: "seen", read_at: "2026-08-01T13:00:00Z" }),
    ]);
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Mark all as read" }),
    );

    // Only the two unread rows POST — re-marking read rows is noise.
    await waitFor(() => expect(readPosts.sort()).toEqual(["a", "b"]));
  });

  it("navigates where the notification points and marks it read", async () => {
    const { readPosts } = stubNotifications([notification({ id: "a" })]);
    renderBell();
    const dialog = await openPanel();

    // A finished league points at the LEAGUE page (core decides): it shows
    // the final standing and, for a winner, the claim button — /rewards would
    // show the payout without ever saying what the league did. Click the card
    // body (the title text) — the mark-read button is its own control.
    fireEvent.click(within(dialog).getByText("Degen Summer has finished!"));

    await waitFor(() =>
      expect(screen.getByTestId("league-route")).toBeTruthy(),
    );
    await waitFor(() => expect(readPosts).toEqual(["a"]));
  });

  it("explains a load failure and offers a retry", async () => {
    stubNotifications("error");
    renderBell();
    const dialog = await openPanel();

    const alert = await within(dialog).findByRole("alert");
    expect(alert.textContent).toContain("ECONNREFUSED (test)");
    expect(within(alert).getByRole("button", { name: "Retry" })).toBeTruthy();
  });

  it("removes a notification with its own button, marks it read, and leaves the other row alone", async () => {
    const { readPosts } = stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );

    // Remove is a local dismissal + a real mark-read call — there is
    // no delete endpoint (apps/api's notifications handler has none either).
    await waitFor(() => expect(readPosts).toEqual(["a"]));
    expect(within(dialog).queryByText("Degen Summer has finished!")).toBeNull();
    expect(within(dialog).getByText("You lost your badges")).toBeTruthy();
  });

  it("keeps a removed notification hidden across a panel close and reopen", async () => {
    stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();
    let dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );
    await waitFor(() =>
      expect(
        within(dialog).queryByText("Degen Summer has finished!"),
      ).toBeNull(),
    );

    // Close, then reopen the same panel instance — the list refetches from
    // the (still un-deleting) API, so without the durable local latch the row
    // would reappear the moment it does.
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    dialog = await openPanel();

    expect(within(dialog).getByText("You lost your badges")).toBeTruthy();
    expect(within(dialog).queryByText("Degen Summer has finished!")).toBeNull();
  });

  it("keeps a removed notification hidden past a full unmount — not just this Sheet instance never unmounting", async () => {
    // `NotificationsButton`/`NotificationsPanel` never unmount just because the
    // Sheet closes — the close/reopen test above would pass even if the
    // "removed" set lived only in this component's React state, proving
    // nothing about localStorage. This test tears the whole tree down and
    // rebuilds it, the way a real page reload does, so only a genuinely
    // persisted dismissal can pass it.
    stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    const first = renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );
    await waitFor(() =>
      expect(
        within(dialog).queryByText("Degen Summer has finished!"),
      ).toBeNull(),
    );

    first.unmount();
    renderBell();
    const reopened = await openPanel();

    expect(within(reopened).getByText("You lost your badges")).toBeTruthy();
    expect(
      within(reopened).queryByText("Degen Summer has finished!"),
    ).toBeNull();
  });

  it("offers remove on an already-read row too, without a second mark-read POST", async () => {
    const { readPosts } = stubNotifications([
      notification({ id: "seen", read_at: "2026-08-01T13:00:00Z" }),
    ]);
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );

    expect(within(dialog).queryByText("Degen Summer has finished!")).toBeNull();
    // Already read — removing it must not re-POST mark-read.
    expect(readPosts).toEqual([]);
  });

  it("does NOT hide a row whose mark-read call fails — a permanent hide with no server confirmation would strand the bell forever", async () => {
    const { readPosts } = stubNotifications([notification({ id: "a" })], {
      failReadIds: new Set(["a"]),
    });
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );

    // Wait for the failed request to actually settle before asserting on its
    // aftermath, then give React a tick to apply the mutation's onError
    // rollback — there is nothing else observable to key `waitFor` off, since
    // the whole point is that NOTHING in the UI is supposed to change.
    await waitFor(() => expect(readPosts).toEqual(["a"]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The mutation's own onError rolls the optimistic patch back
    // (packages/core/mutations.ts), and removeNotification only ever hides
    // on the mutation's onSuccess — so the row must still be here, still
    // counted unread, after the failed request settles. Figma 905:1486 has
    // no "New" text badge: the "To view" section heading plus a per-row "Mark
    // as read" affordance that only unread rows get is what "still counted
    // unread" means.
    expect(within(dialog).getByText("Degen Summer has finished!")).toBeTruthy();
    expect(
      within(dialog).getByRole("button", {
        name: "Mark as read: Degen Summer has finished!",
      }),
    ).toBeTruthy();
  });

  it("does NOT hide a row whose mark-read call fails at the network layer either — not just an HTTP error", async () => {
    const { readPosts } = stubNotifications([notification({ id: "a" })], {
      networkFailReadIds: new Set(["a"]),
    });
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );

    await waitFor(() => expect(readPosts).toEqual(["a"]));
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(within(dialog).getByText("Degen Summer has finished!")).toBeTruthy();
  });

  it("the bell's unread count and the panel's visible rows can never disagree — both read the same filtered list", async () => {
    stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();

    const dialog = await openPanel();
    expect(
      await screen.findByRole("button", { name: "Notifications, 2 unread" }),
    ).toBeTruthy();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );
    await waitFor(() =>
      expect(
        within(dialog).queryByText("Degen Summer has finished!"),
      ).toBeNull(),
    );

    // The removed row is gone from the panel AND out of the bell's count —
    // both are `unreadNotificationCount`/the row list over the identical
    // `dismissedIds`-filtered array (`NotificationsButton` computes both),
    // so there is no path where one updates without the other.
    expect(
      await screen.findByRole("button", { name: "Notifications, 1 unread" }),
    ).toBeTruthy();
  });

  it("removing survives a mark-all-read after it — the removed row was never counted as still-unread", async () => {
    const { readPosts } = stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );
    await waitFor(() => expect(readPosts).toEqual(["a"]));

    fireEvent.click(
      within(dialog).getByRole("button", { name: "Mark all as read" }),
    );

    // "Mark all as read" iterates the visible unread rows; "a" is gone from
    // that list (removed AND already read), so only "b" gets a second POST.
    await waitFor(() => expect(readPosts).toEqual(["a", "b"]));
  });

  it("re-syncs dismissed ids once the DID resolves during session restore, instead of assuming it is stable", async () => {
    // Session restore's real window: isAuthenticated true, did still null
    // (AppProviders.tsx's "restoring" branch). A prior session already
    // dismissed "a" under the DID this restore will resolve to.
    authMock.did = null;
    dismissedNotificationsStore.dismiss("did:privy:me", "a");

    stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();
    let dialog = await openPanel();

    // While did is still unresolved, the panel cannot know whose dismissals
    // to apply, so it shows everything the API returned — a transient state,
    // not a bug: the alternative (guessing) risks showing the WRONG
    // account's hidden rows for a moment instead.
    expect(within(dialog).getByText("Degen Summer has finished!")).toBeTruthy();

    // The DID resolves. Close and reopen — a real re-render, the same as any
    // navigation or state change after PrivyRuntime settles — and the
    // previously-dismissed row must now be gone.
    authMock.did = "did:privy:me";
    fireEvent.click(within(dialog).getByRole("button", { name: "Close" }));
    dialog = await openPanel();

    expect(within(dialog).queryByText("Degen Summer has finished!")).toBeNull();
    expect(within(dialog).getByText("You lost your badges")).toBeTruthy();
  });

  it("Undo restores a removed row and un-persists the dismissal", async () => {
    stubNotifications([
      notification({ id: "a" }),
      notification({ id: "b", type: "badges_lost", payload: {} }),
    ]);
    renderBell();
    const dialog = await openPanel();

    fireEvent.click(
      within(dialog).getByRole("button", {
        name: "Remove: Degen Summer has finished!",
      }),
    );
    await waitFor(() =>
      expect(
        within(dialog).queryByText("Degen Summer has finished!"),
      ).toBeNull(),
    );

    const undo = await within(dialog).findByRole("button", { name: "Undo" });
    // Removing a row also removes ITS OWN button from the DOM — the Undo
    // control is where focus has to land instead, or a keyboard/screen-reader
    // user is dropped on <body> with no idea what just happened.
    expect(document.activeElement).toBe(undo);

    fireEvent.click(undo);

    expect(within(dialog).getByText("Degen Summer has finished!")).toBeTruthy();
    // The undo must reach the persisted latch too, not just this render's
    // in-memory state, or the row would vanish again on the next reopen.
    expect(dismissedNotificationsStore.list("did:privy:me").has("a")).toBe(
      false,
    );
  });
});
