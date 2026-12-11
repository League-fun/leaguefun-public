import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { OAuthReturnGate } from "./OAuthReturnGate";
import {
  consumeOAuthReturnPath,
  rememberOAuthReturnPath,
} from "./oauthReturnPath";

const auth = vi.hoisted(() => ({ ready: false, isAuthenticated: false }));
vi.mock("./AuthProvider", () => ({ useAuth: () => auth }));

const OAUTH_RETURN =
  "/?privy_oauth_code=abc&privy_oauth_state=xyz&privy_oauth_provider=twitter";

afterEach(() => {
  cleanup();
  window.sessionStorage.clear();
  window.history.replaceState(null, "", "/");
  auth.ready = false;
  auth.isAuthenticated = false;
});

describe("OAuthReturnGate", () => {
  it("shows progress until Privy settles, then restores the page and router index", async () => {
    window.history.replaceState(null, "", OAUTH_RETURN);
    rememberOAuthReturnPath("/profile?ref=campaign");
    const app = render(
      <BrowserRouter>
        <OAuthReturnGate>
          <span>profile page</span>
        </OAuthReturnGate>
      </BrowserRouter>,
    );

    expect(screen.getByRole("status").textContent).toContain(
      "Finishing sign-in",
    );
    expect(screen.queryByText("profile page")).toBeNull();
    expect(window.history.state.idx).toBe(0);

    auth.ready = true;
    auth.isAuthenticated = true;
    app.rerender(
      <BrowserRouter>
        <OAuthReturnGate>
          <span>profile page</span>
        </OAuthReturnGate>
      </BrowserRouter>,
    );

    await waitFor(() =>
      expect(`${window.location.pathname}${window.location.search}`).toBe(
        "/profile?ref=campaign",
      ),
    );
    expect(screen.getByText("profile page")).toBeTruthy();
    expect(window.history.state.idx).toBe(0);
    expect(consumeOAuthReturnPath()).toBe("/leagues");
  });

  it("returns failed social sign-in to the retry page", async () => {
    window.history.replaceState(null, "", OAUTH_RETURN);
    rememberOAuthReturnPath("/leagues/42", "/login");
    auth.ready = true;

    render(
      <BrowserRouter>
        <OAuthReturnGate>
          <span>login page</span>
        </OAuthReturnGate>
      </BrowserRouter>,
    );

    await waitFor(() => expect(window.location.pathname).toBe("/login"));
    expect(window.history.state.idx).toBe(0);
    expect(consumeOAuthReturnPath(false)).toBe("/login");
  });
});
