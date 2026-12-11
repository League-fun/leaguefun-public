import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SignInCta } from "./SignInCta";

/**
 * The one sign-in control that does not leave the flow it sits in.
 *
 * Both branches matter: a configured build opens Privy's modal over the
 * surface, and a build without a Privy app id has no modal to open, so it
 * still has to reach /login, where the dev account picker lives.
 */

const loginMock = vi.hoisted(() => vi.fn());
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({ login: loginMock }),
}));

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

afterEach(() => {
  cleanup();
  authFlags.configured = true;
  loginMock.mockClear();
});

function LoginFrom() {
  const state = useLocation().state as { from?: string } | null;
  return <p data-testid="from">{state?.from}</p>;
}

function renderCta(onNavigate?: () => void) {
  render(
    <MemoryRouter>
      <SignInCta fullWidth onNavigate={onNavigate}>
        Sign in to join
      </SignInCta>
    </MemoryRouter>,
  );
}

describe("SignInCta", () => {
  it("opens Privy in place rather than navigating, when auth is configured", () => {
    renderCta();

    const cta = screen.getByRole("button", { name: "Sign in to join" });
    fireEvent.click(cta);

    expect(loginMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("link")).toBeNull();
  });

  it("does not run onNavigate when it never navigates", () => {
    const onNavigate = vi.fn();
    renderCta(onNavigate);

    fireEvent.click(screen.getByRole("button", { name: "Sign in to join" }));

    expect(onNavigate).not.toHaveBeenCalled();
  });

  it("links to /login when the build has no Privy app id", () => {
    authFlags.configured = false;
    const onNavigate = vi.fn();
    renderCta(onNavigate);

    const cta = screen.getByRole("link", { name: "Sign in to join" });
    expect(cta.getAttribute("href")).toBe("/login");

    fireEvent.click(cta);
    expect(onNavigate).toHaveBeenCalledTimes(1);
    expect(loginMock).not.toHaveBeenCalled();
  });

  it("returns to the page it was opened from after the sign-in", () => {
    authFlags.configured = false;
    render(
      <MemoryRouter initialEntries={["/reward-hub"]}>
        <Routes>
          <Route path="/reward-hub" element={<SignInCta>Sign in</SignInCta>} />
          <Route path="/login" element={<LoginFrom />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(screen.getByRole("link", { name: "Sign in" }));
    expect(screen.getByTestId("from").textContent).toBe("/reward-hub");
  });

  it("carries the intent marker that warms the wallet SDK chunk", () => {
    // `AppProviders` prefetches on hover through a delegated listener whose
    // other selectors are anchors, so a button opts in with this attribute.
    renderCta();
    expect(
      screen
        .getByRole("button", { name: "Sign in to join" })
        .hasAttribute("data-signin-intent"),
    ).toBe(true);

    cleanup();
    authFlags.configured = false;
    renderCta();
    expect(
      screen
        .getByRole("link", { name: "Sign in to join" })
        .hasAttribute("data-signin-intent"),
    ).toBe(true);
  });
});
