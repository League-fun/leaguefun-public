import { ToastProvider } from "@leaguefun/ui";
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
import { afterEach, describe, expect, it, vi } from "vitest";
import { Layout } from "./Layout";

/**
 * The app shell's header avatar: wires the signed-in player's `pfp_index`
 * (via `selfQuery`) into a mascot image, and — the split this suite is
 * about — renders a bare link on mobile but the quick menu
 * (`AccountMenu.test.tsx` covers its own behavior in isolation) on desktop.
 * Both markups exist in the DOM at once (jsdom applies no real CSS), so
 * they're told apart by their responsive classes rather than visibility.
 */

const { authMock } = vi.hoisted(() => ({
  authMock: {
    isAuthenticated: true,
    email: null as string | null,
    walletAddress: null as string | null,
    login: vi.fn(() => Promise.resolve()),
    logout: vi.fn(() => Promise.resolve()),
  },
}));

const authFlags = vi.hoisted(() => ({ configured: false }));
vi.mock("../env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env")>();
  return {
    ...actual,
    get authConfigured() {
      return authFlags.configured;
    },
  };
});

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: "did:privy:me",
    isAuthenticated: authMock.isAuthenticated,
    email: authMock.email,
    walletAddress: authMock.walletAddress,
    embeddedWallets: [],
    login: authMock.login,
    logout: authMock.logout,
    host: {},
  }),
}));

// MiniAppNotice needs a <HostProvider>, which is unrelated to what this
// suite exercises (the header avatar) — isolate it like any other sibling.
vi.mock("./MiniAppNotice", () => ({ MiniAppNotice: () => null }));

function stubSelf(pfpIndex: number) {
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string) => {
      if (new URL(url).pathname === "/users/self") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              privy_user_id: "did:privy:me",
              username: "player_one",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:00:00Z",
              claimed_badge: null,
              claimed_at: null,
              pfp_index: pfpIndex,
              status: null,
              x_handle: null,
              rank_change: null,
              onboarded_at: null,
              total_volume: 0,
              xp: 0,
              global_rank: 0,
              leagues_won: 0,
              leagues_lost: 0,
              win_rate: null,
            }),
          text: () => Promise.resolve(""),
        });
      }
      // NotificationsButton (also in the header) fetches its own list —
      // an empty inbox, since this suite is about the avatar, not the bell.
      return Promise.resolve({
        ok: true,
        status: 200,
        json: () => Promise.resolve([]),
        text: () => Promise.resolve(""),
      });
    }),
  );
}

function renderLayout(path = "/leagues") {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter initialEntries={[path]}>
          <Routes>
            <Route path="/" element={<Layout />}>
              <Route
                path="leagues"
                element={<p data-testid="leagues-page" />}
              />
              <Route
                path="profile"
                element={<p data-testid="profile-page" />}
              />
            </Route>
          </Routes>
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  authMock.isAuthenticated = true;
  authMock.email = null;
  authMock.walletAddress = null;
  authMock.logout.mockClear();
  authMock.login.mockClear();
  authFlags.configured = false;
});

// A player's home is the dashboard, a visitor's the marketing page
// (docs/DECISIONS.md, 2026-12-09).
describe("Layout — the logo", () => {
  const logoHref = () =>
    screen.getByRole("link", { name: "League.fun" }).getAttribute("href");

  it("takes a signed-in player to /leagues", () => {
    stubSelf(1);
    renderLayout();
    expect(logoHref()).toBe("/leagues");
  });

  it("takes a visitor to the marketing page", () => {
    authMock.isAuthenticated = false;
    stubSelf(1);
    renderLayout();
    expect(logoHref()).toBe("/");
  });
});

describe("Layout — header avatar", () => {
  it("shows Sign in, no avatar, when signed out", () => {
    authMock.isAuthenticated = false;
    stubSelf(1);
    renderLayout();

    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Your profile" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Account menu" })).toBeNull();
  });

  it("opens the sign-in modal in place, when auth is configured", () => {
    authMock.isAuthenticated = false;
    authFlags.configured = true;
    stubSelf(1);
    renderLayout();

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(authMock.login).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("link", { name: "Sign in" })).toBeNull();
  });

  it("renders both the mobile link and the desktop quick-menu trigger, marked by responsive classes", async () => {
    stubSelf(2);
    renderLayout();

    const mobileLink = await screen.findByRole("link", {
      name: "Your profile",
    });
    expect(mobileLink.className).toContain("sm:hidden");

    const desktopTrigger = screen.getByRole("button", {
      name: "Account menu",
    });
    // The trigger's positioning wrapper carries "hidden sm:flex" — present
    // in markup, hidden below 640px purely by the responsive utility class.
    expect(desktopTrigger.parentElement?.className).toContain("hidden");
    expect(desktopTrigger.parentElement?.className).toContain("sm:flex");
  });

  it("resolves the signed-in player's mascot into both avatars once the profile loads", async () => {
    stubSelf(3);
    renderLayout();

    await waitFor(() => {
      const images = document.querySelectorAll(
        'img[src="/player/Player_icon03_WIZZER.png"]',
      );
      // One in the mobile link, one in the desktop trigger.
      expect(images.length).toBe(2);
    });
  });

  it("falls back to the generated mark for a pfp_index outside the mascot set", async () => {
    stubSelf(0);
    renderLayout();

    // Scoped to the two avatar slots, not the whole header — which also
    // carries the logo's own <img> (Wordmark, unrelated to this fallback).
    const mobileLink = await screen.findByRole("link", {
      name: "Your profile",
    });
    const desktopTrigger = screen.getByRole("button", {
      name: "Account menu",
    });
    expect(mobileLink.querySelector("img")).toBeNull();
    expect(desktopTrigger.querySelector("img")).toBeNull();
  });

  it("opens the desktop quick menu and navigates via My profile", async () => {
    stubSelf(1);
    renderLayout();

    await screen.findByRole("button", { name: "Account menu" });
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));

    const menu = screen.getByRole("menu", { name: "Account" });
    fireEvent.click(within(menu).getByRole("menuitem", { name: "My profile" }));

    expect(await screen.findByTestId("profile-page")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("logs out through the host adapter from the desktop quick menu", async () => {
    stubSelf(1);
    renderLayout();

    await screen.findByRole("button", { name: "Account menu" });
    fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));

    expect(authMock.logout).toHaveBeenCalledTimes(1);
  });

  it("carries the account's name, email and address INSIDE the dropdown", async () => {
    // Production's card is name over email, and the wallet address belongs in
    // here rather than as a second pill in the app bar.
    // The header is asserted to be clear of the address.
    authMock.email = "player@league.fun";
    authMock.walletAddress = "0x1234567890abcdef1234567890abcdef12345678";
    stubSelf(1);
    renderLayout();

    const trigger = await screen.findByRole("button", {
      name: "Account menu",
    });
    expect(screen.getByRole("banner").textContent).not.toContain("0x1234");

    fireEvent.click(trigger);
    const menu = screen.getByRole("menu", { name: "Account" });
    expect(within(menu).getByText("player@league.fun")).toBeTruthy();
    // Shortened by core's `shortenHex`, not printed in full.
    expect(within(menu).getByText("0x1234…5678")).toBeTruthy();
    // The name arrives with `/users/self`; until then core names the account
    // from the email's local part rather than leaving the card headless.
    expect(within(menu).getByText("player")).toBeTruthy();
    await waitFor(() =>
      expect(within(menu).getByText("player_one")).toBeTruthy(),
    );
  });
});

/**
 * The signed-out app bar (owner, 2026-09-01).
 *
 * "Invite friends" must not render for anonymous visitors. `Nav.test.tsx` pins
 * the rule inside the nav module; these two pin that the SHELL actually
 * applies it — the header button and the phone's tab bar are separate render
 * sites.
 */
describe("Layout — signed out", () => {
  it("offers no Invite friends button", () => {
    authMock.isAuthenticated = false;
    stubSelf(1);
    renderLayout();

    expect(screen.queryByRole("link", { name: "Invite friends" })).toBeNull();
    expect(screen.getByRole("link", { name: "Sign in" })).toBeTruthy();
  });

  it("keeps Invite out of the phone's tab bar too", () => {
    authMock.isAuthenticated = false;
    stubSelf(1);
    renderLayout();

    const tabBar = screen.getByTestId("bottom-tab-bar");
    expect(within(tabBar).queryByRole("link", { name: "Invite" })).toBeNull();
    expect(within(tabBar).getByRole("link", { name: "Leagues" })).toBeTruthy();
  });

  it("shows Invite on both surfaces once signed in", () => {
    stubSelf(1);
    renderLayout();

    expect(screen.getByRole("link", { name: "Invite friends" })).toBeTruthy();
    const tabBar = screen.getByTestId("bottom-tab-bar");
    expect(within(tabBar).getByRole("link", { name: "Invite" })).toBeTruthy();
  });
});
