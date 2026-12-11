import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TutorialPage } from "./TutorialPage";

/**
 * How to play. The page renders, the CTA follows the landing policy
 * (invite, login, leagues), and the copy teaches the rules the code enforces.
 */

const authMock = vi.hoisted(() => ({ isAuthenticated: false }));
vi.mock("../host/AuthProvider", () => ({
  useAuth: () => ({
    ready: true,
    did: authMock.isAuthenticated ? "did:privy:test" : null,
    isAuthenticated: authMock.isAuthenticated,
    walletAddress: null,
  }),
}));

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="tutorial" element={<TutorialPage />} />
      </Routes>
    </MemoryRouter>,
  );
}

afterEach(() => {
  cleanup();
  localStorage.clear();
  authMock.isAuthenticated = false;
});

describe("TutorialPage — routing", () => {
  it("serves /tutorial", () => {
    renderAt("/tutorial");
    expect(
      screen.getByRole("heading", { level: 1, name: /master fantasy crypto/i }),
    ).toBeTruthy();
  });
});

describe("TutorialPage — the CTA follows the landing policy", () => {
  it("sends a signed-out visitor to /login, not v1's dead /waitlist", () => {
    renderAt("/tutorial");
    expect(
      screen.getByRole("link", { name: "Play now" }).getAttribute("href"),
    ).toBe("/login");
  });

  it("sends a signed-in player to /leagues", () => {
    authMock.isAuthenticated = true;
    renderAt("/tutorial");
    expect(
      screen.getByRole("link", { name: "Play now" }).getAttribute("href"),
    ).toBe("/leagues");
  });
});

describe("TutorialPage — teaches v2's rules, not v1's", () => {
  it("renders all seven steps in join-flow order", () => {
    renderAt("/tutorial");
    const steps = [
      "Sign in",
      "Pick your league",
      "Draft your starting five",
      "Fill the bench — all or nothing",
      "Pay the entry & join",
      "Compete",
      "Win, claim, progress",
    ];
    const headings = screen
      .getAllByRole("heading", { level: 2 })
      .map((h) => h.textContent);
    for (const [index, step] of steps.entries()) {
      expect(headings[index]).toBe(step);
    }
  });

  it("describes the v2 draft: 1 captain + 4 players, no points budget", () => {
    renderAt("/tutorial");
    expect(
      screen.getByText(
        /pick 1 captain and 4 players from the league's coin pool/i,
      ),
    ).toBeTruthy();
    // The draft has no points budget.
    expect(screen.queryByText(/500 points|100 points/)).toBeNull();
  });

  it("describes the all-or-nothing bench, not v1's 'up to 5 reserves'", () => {
    renderAt("/tutorial");
    expect(
      screen.getByText(/PRO players must submit exactly 3 reserves/i),
    ).toBeTruthy();
    expect(screen.queryByText(/up to 5 reserve/i)).toBeNull();
  });

  it("describes v2 scoring, not the 1 PM UTC daily calc", () => {
    renderAt("/tutorial");
    expect(screen.getByText(/snapshotted every 10 minutes/i)).toBeTruthy();
    expect(screen.queryByText(/1 PM UTC/i)).toBeNull();
    // A bye is worth a full point.
    expect(screen.getByText(/worth a full point, same as a win/i)).toBeTruthy();
  });

  it("explains the default ladder and fixed-place alternative", () => {
    renderAt("/tutorial");
    expect(
      screen.getByText(/95% of all entry fees form the prize pool/i),
    ).toBeTruthy();
    expect(screen.getByText(/at least the entry fee back/i)).toBeTruthy();
    expect(screen.getAllByText(/admin or player creator/i)).toHaveLength(2);
    expect(screen.getAllByText(/no entry-fee minimum/i)).toHaveLength(2);
  });

  it("promises no v1 fee amounts or fixed league duration", () => {
    renderAt("/tutorial");
    expect(screen.queryByText(/\$20|\$50|\$100/)).toBeNull();
    expect(screen.queryByText(/7 days|48h/i)).toBeNull();
  });
});

describe("TutorialPage — restored step art", () => {
  it("shows the ported podium and player-badge art on their matching steps, sized and lazy", () => {
    renderAt("/tutorial");
    const playerBadge = document.querySelector(
      'img[src="/tutorial/player-badge.svg"]',
    );
    const podium = document.querySelector(
      'img[src="/tutorial/winners-podium.svg"]',
    );
    expect(playerBadge).toBeTruthy();
    expect(podium).toBeTruthy();
    for (const img of [playerBadge, podium]) {
      expect(img?.getAttribute("loading")).toBe("lazy");
      expect(img?.getAttribute("aria-hidden")).toBe("true");
      expect(img?.getAttribute("alt")).toBe("");
      expect(img?.hasAttribute("width")).toBe(true);
      expect(img?.hasAttribute("height")).toBe(true);
    }
  });

  it("keeps decorative art off the five steps that have none", () => {
    renderAt("/tutorial");
    const images = document.querySelectorAll('ol img[src^="/tutorial/"]');
    expect(images).toHaveLength(2);
  });
});
