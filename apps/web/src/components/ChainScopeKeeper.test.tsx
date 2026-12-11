import { cleanup, fireEvent, render, waitFor } from "@testing-library/react";
import { Link, MemoryRouter, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession } from "../test/authSession";
import { ChainScopeKeeper } from "./ChainScopeKeeper";

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";

let current = "";
function Where() {
  const location = useLocation();
  current = `${location.pathname}${location.search}`;
  return <Link to="/profile">profile</Link>;
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <ChainScopeKeeper />
      <Where />
    </MemoryRouter>,
  );
}

beforeEach(() => {
  authSession.reset();
  window.sessionStorage.clear();
});

afterEach(() => {
  cleanup();
});

describe("ChainScopeKeeper", () => {
  it("keeps the chain the page was opened with across in-app navigation", async () => {
    const view = renderAt(`/leagues?chain=${SOLANA_KEY}`);
    fireEvent.click(view.getByText("profile"));
    await waitFor(() =>
      expect(current).toBe(`/profile?chain=${encodeURIComponent(SOLANA_KEY)}`),
    );
  });

  it("leaves an unscoped session alone", async () => {
    const view = renderAt("/leagues");
    fireEvent.click(view.getByText("profile"));
    await waitFor(() => expect(current).toBe("/profile"));
  });

  it("scopes the Farcaster mini app to Base whatever the URL says", () => {
    authSession.host = { kind: "farcaster" };
    renderAt(`/leagues?chain=${SOLANA_KEY}`);
    expect(current).toMatch(/^\/leagues\?chain=eip155%3A\d+$/);
  });
});
