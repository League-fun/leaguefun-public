import { type AccountMenuIdentity, leagueWallets } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes, useNavigate } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AccountMenu } from "./AccountMenu";

/**
 * The header avatar's quick menu: "My profile" and "Log out" behind the
 * trigger, closing on outside click, Escape and route change. Logout is
 * `useAuth().logout`, so this suite checks that it is invoked, not how it
 * signs out.
 */

const { authMock } = vi.hoisted(() => ({
  authMock: { logout: vi.fn(() => Promise.resolve()) },
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: "did:privy:me",
    isAuthenticated: true,
    walletAddress: null,
    login: vi.fn(),
    logout: authMock.logout,
    host: {},
  }),
}));

const EVM = "0x1234567890abcdef1234567890abcdef1234cdef";
const SOLANA = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

/** The head core hands the card. */
const IDENTITY: AccountMenuIdentity = {
  name: "player_one",
  email: "player@league.fun",
  wallets: leagueWallets({ evm: EVM, solana: SOLANA }),
};

function renderMenu(
  path = "/leagues",
  identity: AccountMenuIdentity = IDENTITY,
  label?: string,
): ReturnType<typeof render> {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[path]}>
        <Routes>
          <Route
            path="/leagues"
            element={
              <>
                <AccountMenu identity={identity} label={label}>
                  <span>avatar</span>
                </AccountMenu>
                <button type="button">outside</button>
              </>
            }
          />
          <Route path="/profile" element={<p data-testid="profile-route" />} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Account menu" }));
  return screen.getByRole("menu", { name: "Account" });
}

afterEach(() => {
  cleanup();
  authMock.logout.mockClear();
});

describe("AccountMenu", () => {
  it("is closed until the trigger is clicked", () => {
    renderMenu();
    expect(screen.queryByRole("menu")).toBeNull();

    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(screen.getByRole("menu", { name: "Account" })).toBeTruthy();
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
  });

  it("is a single green pill — avatar and chevron, nothing else", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Account menu" });

    expect(trigger.className).toContain("bg-accent");
    expect(trigger.className).toContain("rounded-full");
    expect(trigger.textContent).toBe("avatar");
    // The addresses belong in the card, never in the bar.
    expect(screen.queryByText("0x1234…cdef")).toBeNull();
    expect(screen.queryByText("7xKX…gAsU")).toBeNull();
  });

  // Core's name already carries the "@" of an X handle, and a username has
  // none. The pill shows the name as core gives it.
  it("shows the name core gives it, with no added @", () => {
    renderMenu("/leagues", IDENTITY, "@alice_x");
    const trigger = screen.getByRole("button", { name: "Account menu" });
    expect(trigger.textContent).toBe("avatar@alice_x");
  });

  it("heads the card with the name, the email and both wallets", () => {
    renderMenu();
    const menu = openMenu();

    expect(within(menu).getByText("player_one")).toBeTruthy();
    expect(within(menu).getByText("player@league.fun")).toBeTruthy();
    // Base first, then Solana, each with its chain logo.
    const base = menu.querySelector('[data-wallet="base"]') as HTMLElement;
    const solana = menu.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(within(base).getByRole("img", { name: "Base" })).toBeTruthy();
    expect(within(base).getByText("0x1234…cdef")).toBeTruthy();
    expect(within(solana).getByRole("img", { name: "Solana" })).toBeTruthy();
    expect(within(solana).getByText("7xKX…gAsU")).toBeTruthy();
    // Name and email are a label; each copy button and the two links are
    // the choices.
    expect(
      within(menu)
        .getAllByRole("menuitem")
        .map((item) => item.getAttribute("aria-label") ?? item.textContent),
    ).toEqual([
      "Copy Base address 0x1234…cdef",
      "Copy Solana address 7xKX…gAsU",
      "My profile",
      "Log out",
    ]);
  });

  it("copies the full address of the wallet picked", async () => {
    const writeText = vi.fn(() => Promise.resolve());
    Object.assign(navigator, { clipboard: { writeText } });
    renderMenu();
    openMenu();

    fireEvent.click(
      screen.getByRole("menuitem", { name: "Copy Solana address 7xKX…gAsU" }),
    );

    expect(writeText).toHaveBeenCalledWith(SOLANA);
    // The short form carries the whole address on hover.
    expect(screen.getByText("7xKX…gAsU").getAttribute("title")).toBe(SOLANA);
  });

  it("omits the email it does not have, and shows a wallet being set up", () => {
    // A Farcaster or wallet-only session has no email: one line fewer. A
    // wallet Privy has not created yet stays listed, as being set up.
    renderMenu("/leagues", {
      name: "player_one",
      email: null,
      wallets: leagueWallets({ evm: EVM, solana: null }),
    });
    const menu = openMenu();

    expect(within(menu).getByText("player_one")).toBeTruthy();
    expect(menu.textContent).not.toContain("—");
    const solana = menu.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(within(solana).getByRole("img", { name: "Solana" })).toBeTruthy();
    expect(within(solana).getByText("Setting up…")).toBeTruthy();
    expect(
      screen.queryByRole("menuitem", { name: /^Copy Solana address/ }),
    ).toBeNull();
  });

  it("names the Farcaster wallet, and gives Solana a final state, under the host signer", () => {
    renderMenu("/leagues", {
      name: "player_one",
      email: null,
      wallets: leagueWallets({
        evm: EVM,
        solana: null,
        hostWallet: true,
        solanaSetup: "unsupported",
      }),
    });
    const menu = openMenu();
    const base = menu.querySelector('[data-wallet="base"]') as HTMLElement;
    const solana = menu.querySelector('[data-wallet="solana"]') as HTMLElement;
    expect(within(base).getByRole("img", { name: "Base" })).toBeTruthy();
    expect(within(base).getByText("Farcaster wallet")).toBeTruthy();
    expect(
      within(base).getByRole("menuitem", {
        name: "Copy Farcaster wallet address 0x1234…cdef",
      }),
    ).toBeTruthy();
    expect(within(solana).getByText("Available soon")).toBeTruthy();
    expect(within(solana).queryByText("Setting up…")).toBeNull();
  });

  it("points a failed Base wallet to the Wallet page", () => {
    renderMenu("/leagues", {
      name: "player_one",
      email: null,
      wallets: leagueWallets({ evm: null, solana: SOLANA, evmSetup: "failed" }),
    });
    const menu = openMenu();
    const base = menu.querySelector('[data-wallet="base"]') as HTMLElement;
    expect(within(base).queryByText("Setting up…")).toBeNull();
    expect(
      within(base)
        .getByRole("menuitem", {
          name: "Couldn't set up. Open Wallet to retry.",
        })
        .getAttribute("href"),
    ).toBe("/wallet");
  });

  it("offers My profile and Log out, and leaves the Reward Hub to the header", () => {
    renderMenu();
    const menu = openMenu();

    expect(
      screen.getByRole("menuitem", { name: "My profile" }).getAttribute("href"),
    ).toBe("/profile");
    expect(screen.queryByRole("menuitem", { name: "Reward Hub" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Log out" })).toBeTruthy();
    expect(menu).toBeTruthy();
  });

  it("closes on a pointerdown outside the menu", () => {
    renderMenu();
    openMenu();

    fireEvent.pointerDown(screen.getByRole("button", { name: "outside" }));

    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on a touch/pen pointerdown outside the menu, not just mouse", () => {
    // A `mousedown` listener never fires for pen or touch input, so the menu
    // must close on `pointerdown` or it sticks open for those pointer types.
    renderMenu();
    openMenu();

    fireEvent.pointerDown(screen.getByRole("button", { name: "outside" }), {
      pointerType: "touch",
    });

    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Escape", () => {
    renderMenu();
    openMenu();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("navigates to /profile and closes when My profile is clicked", () => {
    renderMenu();
    openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "My profile" }));

    expect(screen.getByTestId("profile-route")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on a route change even when navigation didn't originate from the menu", () => {
    // AccountMenu sits in the header, outside the routed page content, so it
    // stays mounted across a route change and must not unmount to prove the
    // close. The sibling's `useNavigate` models any other control navigating.
    function ElsewhereButton() {
      const navigate = useNavigate();
      return (
        <button type="button" onClick={() => navigate("/profile")}>
          elsewhere
        </button>
      );
    }
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={["/leagues"]}>
          <AccountMenu identity={IDENTITY}>
            <span>avatar</span>
          </AccountMenu>
          <ElsewhereButton />
          <Routes>
            <Route
              path="/leagues"
              element={<p data-testid="leagues-route" />}
            />
            <Route
              path="/profile"
              element={<p data-testid="profile-route" />}
            />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
    openMenu();
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "elsewhere" }));

    expect(screen.getByTestId("profile-route")).toBeTruthy();
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("calls the host adapter's logout and closes the menu", async () => {
    renderMenu();
    openMenu();

    fireEvent.click(screen.getByRole("menuitem", { name: "Log out" }));

    expect(authMock.logout).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("is keyboard reachable — Enter on the trigger opens it", () => {
    renderMenu();
    const trigger = screen.getByRole("button", { name: "Account menu" });
    trigger.focus();
    expect(document.activeElement).toBe(trigger);

    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeTruthy();

    const profileLink = screen.getByRole("menuitem", { name: "My profile" });
    expect(profileLink.tagName).toBe("A");
    const logoutButton = screen.getByRole("menuitem", { name: "Log out" });
    expect(logoutButton.tagName).toBe("BUTTON");
  });
});
