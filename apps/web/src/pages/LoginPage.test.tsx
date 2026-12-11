import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { DevAccount } from "../host/devLogin";
import { captureLinkRequest } from "../host/oauthLinkTab";
import { consumeOAuthReturnPath } from "../host/oauthReturnPath";
import { LoginPage } from "./LoginPage";

/**
 * Content and behavior only: jsdom has no layout. The button count is
 * asserted because the method legend is information — `login()` takes no
 * method, so a pressable method would do nothing.
 */

const authMock = vi.hoisted(() => ({
  ready: true,
  isAuthenticated: false,
  login: vi.fn(),
}));
vi.mock("../host/AuthProvider", () => ({ useAuth: () => authMock }));

const authFlags = vi.hoisted(() => ({ configured: true }));
vi.mock("../env", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../env")>();
  return {
    ...actual,
    get authConfigured() {
      return authFlags.configured;
    },
  };
});

const devLoginFlags = vi.hoisted(() => ({
  available: false,
  accounts: [] as DevAccount[],
}));
vi.mock("../host/devLogin", () => ({
  devAccounts: () => devLoginFlags.accounts,
  devLoginAvailable: () => devLoginFlags.available,
}));
vi.mock("../host/devSession", () => ({ selectDevAccount: vi.fn() }));

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  authFlags.configured = true;
  devLoginFlags.available = false;
  devLoginFlags.accounts = [];
  authMock.ready = true;
  authMock.isAuthenticated = false;
  authMock.login.mockClear();
});

function renderLogin(state?: { from: string }) {
  render(
    <MemoryRouter initialEntries={[{ pathname: "/login", state }]}>
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/leagues" element={<p>leagues page</p>} />
        <Route path="/leagues/42" element={<p>league 42</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

describe("LoginPage", () => {
  it("asks for Farcaster when a mini app sent the player to link", () => {
    window.sessionStorage.clear();
    window.history.replaceState(null, "", "/?lf_link=twitter&lf_fid=42");
    captureLinkRequest();

    renderLogin();

    expect(
      screen.getByText(/Choose Farcaster, with the account you use/),
    ).toBeTruthy();
    window.sessionStorage.clear();
  });

  it("does not ask for Farcaster on a plain sign-in", () => {
    window.sessionStorage.clear();

    renderLogin();

    expect(screen.queryByText(/Choose Farcaster/)).toBeNull();
  });

  it("carries the brand as the lockup, named for a screen reader", () => {
    renderLogin();

    const logo = screen.getByAltText("League.fun");
    expect(logo.getAttribute("src")).toBe("/logo.svg");
    // One h1, and it states the action rather than repeating the mark.
    const h1s = screen.getAllByRole("heading", { level: 1 });
    expect(h1s).toHaveLength(1);
    expect(h1s[0]?.textContent).toBe("Sign in to play");
  });

  it("names every method and every promise, and makes a control of neither", () => {
    renderLogin();

    for (const method of ["Email", "Wallet", "X"]) {
      expect(screen.getByText(method)).toBeTruthy();
    }
    for (const promise of [
      "We create a wallet for you",
      "No crypto experience needed",
      "Gas is on us",
    ]) {
      expect(screen.getByText(promise)).toBeTruthy();
    }

    // Each list carries a name, so a screen reader is handed a caption and
    // its items rather than a bare bullet run. The methods list borrows its
    // visible caption; the promises list has none to borrow.
    expect(screen.getByRole("list", { name: "Sign in with" })).toBeTruthy();
    expect(
      screen.getByRole("list", { name: "What signing in gets you" }),
    ).toBeTruthy();
    expect(screen.getAllByRole("list")).toHaveLength(2);

    // The screen offers ONE control, and it is Continue. A method drawn as a
    // pressable box promises a tap that does nothing, which is the regression
    // this asserts against.
    expect(screen.getAllByRole("button")).toHaveLength(1);
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("opens Privy from the one button", () => {
    renderLogin();

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(authMock.login).toHaveBeenCalledTimes(1);
  });

  it("keeps the protected destination through OAuth sign-in", () => {
    renderLogin({ from: "/leagues/42" });

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(consumeOAuthReturnPath()).toBe("/leagues/42");
  });

  it("returns a declined social sign-in to the retry control", () => {
    renderLogin({ from: "/leagues/42" });

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    expect(consumeOAuthReturnPath(false)).toBe("/login");
  });

  it("holds the button until Privy is ready", () => {
    authMock.ready = false;
    renderLogin();

    const cta = screen.getByRole("button", { name: /Continue/ });
    expect(cta.hasAttribute("disabled")).toBe(true);
  });

  it("says why it cannot sign in when the build has no Privy app id", () => {
    authFlags.configured = false;
    renderLogin();

    expect(screen.getByText("Sign-in isn't configured")).toBeTruthy();
    expect(screen.getByText("VITE_PRIVY_APP_ID")).toBeTruthy();
    expect(screen.queryAllByRole("button")).toHaveLength(0);
    expect(screen.queryByText("Gas is on us")).toBeNull();
    // An account is not created on first sign-in where there is no sign-in.
    expect(screen.queryByText(/New here\?/)).toBeNull();
  });

  it("sends a signed-in player on, to where they were going", () => {
    authMock.isAuthenticated = true;
    renderLogin({ from: "/leagues/42" });
    expect(screen.getByText("league 42")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Continue" })).toBeNull();
  });

  it("sends a signed-in player with no destination to the leagues", () => {
    authMock.isAuthenticated = true;
    renderLogin();
    expect(screen.getByText("leagues page")).toBeTruthy();
  });

  it("holds the redirect until Privy is ready", () => {
    // A restored session reports authenticated before Privy settles; the
    // redirect waits for `ready` so it cannot fire on a stale hint.
    authMock.isAuthenticated = true;
    authMock.ready = false;
    renderLogin();
    expect(screen.queryByText("leagues page")).toBeNull();
    // Absence alone passes on a blank render; the screen must still be here.
    expect(
      screen.getByRole("button", { name: /Continue/ }).hasAttribute("disabled"),
    ).toBe(true);
  });

  it("dev sign-in offers exactly one control per anvil account", () => {
    authFlags.configured = false;
    devLoginFlags.available = true;
    devLoginFlags.accounts = [
      { index: 1, role: "anvil #1", address: "0x1111", privateKey: "0x1" },
      { index: 2, role: "anvil #2", address: "0x2222", privateKey: "0x2" },
      { index: 3, role: "anvil #3", address: "0x3333", privateKey: "0x3" },
    ] as unknown as DevAccount[];
    renderLogin();

    expect(screen.getAllByRole("button")).toHaveLength(3);
  });
});
