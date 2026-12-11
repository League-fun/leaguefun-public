import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Link, MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useLandingCta } from "./useLandingCta";

/**
 * Play now opens Privy's modal over the landing page. It must not send the
 * visitor to /login, a page whose only content is a button that opens the
 * same modal.
 */

const auth = vi.hoisted(() => ({
  isAuthenticated: false,
  login: vi.fn(async (_options?: { returnTo?: string }) => {}),
}));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({ isAuthenticated: auth.isAuthenticated, login: auth.login }),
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
  auth.isAuthenticated = false;
  auth.login.mockClear();
  authFlags.configured = true;
});

function PlayNow() {
  const { link } = useLandingCta();
  return <Link {...link}>Play now</Link>;
}

function renderLanding() {
  return render(
    <MemoryRouter initialEntries={["/"]}>
      <Routes>
        <Route path="/" element={<PlayNow />} />
        <Route path="/leagues" element={<p>Leagues page</p>} />
        <Route path="/login" element={<p>Login page</p>} />
      </Routes>
    </MemoryRouter>,
  );
}

const playNow = () => screen.getByRole("link", { name: "Play now" });

describe("useLandingCta", () => {
  it("opens the sign-in modal in place for a visitor", () => {
    renderLanding();
    expect(playNow().getAttribute("href")).toBe("/leagues");
    expect(playNow().hasAttribute("data-signin-intent")).toBe(true);

    fireEvent.click(playNow());

    // X's full-page redirect returns to the destination, not to the landing.
    expect(auth.login).toHaveBeenCalledWith({ returnTo: "/leagues" });
    expect(screen.queryByText("Leagues page")).toBeNull();
    expect(screen.queryByText("Login page")).toBeNull();
  });

  it("goes to /leagues once the modal signs the visitor in", () => {
    const view = renderLanding();
    fireEvent.click(playNow());

    auth.isAuthenticated = true;
    view.rerender(
      <MemoryRouter initialEntries={["/"]}>
        <Routes>
          <Route path="/" element={<PlayNow />} />
          <Route path="/leagues" element={<p>Leagues page</p>} />
        </Routes>
      </MemoryRouter>,
    );

    expect(screen.getByText("Leagues page")).toBeTruthy();
  });

  it("leaves a new-tab click to the browser", () => {
    renderLanding();
    fireEvent.click(playNow(), { metaKey: true });
    expect(auth.login).not.toHaveBeenCalled();
  });

  it("is a plain link to /leagues for a signed-in player", () => {
    auth.isAuthenticated = true;
    renderLanding();
    expect(playNow().hasAttribute("data-signin-intent")).toBe(false);

    fireEvent.click(playNow());

    expect(auth.login).not.toHaveBeenCalled();
    expect(screen.getByText("Leagues page")).toBeTruthy();
  });

  // /login holds the dev account picker on a build with no Privy app id.
  it("links to /login when the build has no sign-in modal", () => {
    authFlags.configured = false;
    renderLanding();

    fireEvent.click(playNow());

    expect(auth.login).not.toHaveBeenCalled();
    expect(screen.getByText("Login page")).toBeTruthy();
  });
});
