import type { DiscordGate, JoinRefusal, LeagueGate } from "@leaguefun/core";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { LeagueGateBadges, LeagueGatePanel } from "./LeagueGatePanel";

const gate: DiscordGate = {
  guildName: "League.fun Club",
  roleNames: ["Diamond Hands"],
  inviteUrl: "https://discord.gg/leaguefun",
};

function renderPanel(
  refusal: JoinRefusal,
  overrides: Partial<DiscordGate> = {},
) {
  const onLinkDiscord = vi.fn(() => Promise.resolve());
  const onRetry = vi.fn(() => Promise.resolve());
  render(
    <LeagueGatePanel
      gate={{ discord: { ...gate, ...overrides }, minXp: 0 }}
      refusal={refusal}
      onLinkDiscord={onLinkDiscord}
      onRetry={onRetry}
    />,
  );
  return { onLinkDiscord, onRetry };
}

afterEach(cleanup);

function renderXpPanel(
  refusal: JoinRefusal,
  minXp: number,
  xp: number | null = null,
) {
  const onRetry = vi.fn(() => Promise.resolve());
  render(
    <LeagueGatePanel
      gate={{ discord: null, minXp }}
      refusal={refusal}
      xp={xp}
      onLinkDiscord={() => Promise.resolve()}
      onRetry={onRetry}
    />,
  );
  return { onRetry };
}

describe("LeagueGatePanel", () => {
  it("links Discord, explains why, then checks eligibility again", async () => {
    const { onLinkDiscord, onRetry } = renderPanel("discord_not_linked");

    expect(screen.getByText("Link your Discord account to join.")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Link Discord" }));

    await waitFor(() => expect(onLinkDiscord).toHaveBeenCalledOnce());
    expect(onRetry).toHaveBeenCalledOnce();
    expect(onLinkDiscord.mock.invocationCallOrder[0]).toBeLessThan(
      onRetry.mock.invocationCallOrder[0] ?? 0,
    );
  });

  it("offers the server invite to a non-member", () => {
    renderPanel("discord_not_member");

    expect(
      screen.getByText("Join the League.fun Club Discord to enter."),
    ).toBeTruthy();
    const link = screen.getByRole("link", { name: "Join the server" });
    expect(link.getAttribute("href")).toBe("https://discord.gg/leaguefun");
  });

  it("keeps the membership instruction when no invite is stored", () => {
    renderPanel("discord_not_member", { inviteUrl: null });

    expect(
      screen.getByText("Join the League.fun Club Discord to enter."),
    ).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Join the server" })).toBeNull();
  });

  it("names the required role", () => {
    renderPanel("discord_missing_role");

    expect(
      screen.getByText("You need the Diamond Hands role in League.fun Club."),
    ).toBeTruthy();
  });

  it("explains an account-age refusal", () => {
    renderPanel("discord_account_too_new");

    expect(
      screen.getByText("Your Discord account is too new for this league."),
    ).toBeTruthy();
  });

  it("explains a Discord-account duplicate", () => {
    renderPanel("discord_already_entered");

    expect(
      screen.getByText("This Discord account already entered this league."),
    ).toBeTruthy();
  });

  it("offers another check when Discord is unavailable", () => {
    const { onRetry } = renderPanel("discord_unavailable");

    expect(
      screen.getByText("We could not check Discord. Try again."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("does not start a retry action when the player returns to the tab", () => {
    const { onRetry } = renderPanel("discord_missing_role");

    fireEvent.focus(window);

    expect(onRetry).not.toHaveBeenCalled();
  });

  it("renders the entry-code refusal returned by the shared policy", () => {
    renderPanel("entry_code_invalid");

    expect(screen.getByText("Invalid or missing entry code.")).toBeTruthy();
  });
});

describe("LeagueGatePanel on an XP gate", () => {
  it("names the XP the league needs and how to earn it", () => {
    renderXpPanel("xp_too_low", 1500);

    expect(
      screen.getByText(
        "You need 1,500 XP to enter this league. Play public leagues to earn XP.",
      ),
    ).toBeTruthy();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("tells the player how much XP they have", () => {
    renderXpPanel("xp_too_low", 1500, 1240.5);

    expect(
      screen.getByText(
        "You need 1,500 XP to enter this league. You have 1,240.50. Play public leagues to earn XP.",
      ),
    ).toBeTruthy();
  });

  it("sends the player of a free public league to the Reward Hub", () => {
    render(
      <MemoryRouter>
        <LeagueGatePanel
          gate={{ discord: null, minXp: 100, freePublic: true }}
          refusal="xp_too_low"
          xp={40}
          onLinkDiscord={() => Promise.resolve()}
          onRetry={() => Promise.resolve()}
        />
      </MemoryRouter>,
    );

    expect(
      screen.getByText(
        "You need 100 XP to enter this league. You have 40.00. Complete Reward Hub quests to earn XP.",
      ),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Earn 100 XP in the Reward Hub" })
        .getAttribute("href"),
    ).toBe("/reward-hub");
  });

  it("offers no Reward Hub link for an operator's XP gate", () => {
    renderXpPanel("xp_too_low", 1500, 40);

    expect(screen.queryByRole("link")).toBeNull();
  });

  it("does not blame Discord when an XP-only check fails", () => {
    const { onRetry } = renderXpPanel("discord_unavailable", 100);

    expect(
      screen.getByText("We could not check your eligibility. Try again."),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });
});

describe("LeagueGateBadges", () => {
  it("names the gated community", () => {
    render(<LeagueGateBadges gate={{ discord: gate, minXp: 0 }} />);

    expect(screen.getByText("Members of League.fun Club")).toBeTruthy();
    expect(screen.queryByText(/XP/)).toBeNull();
  });

  it("shows the XP minimum", () => {
    const xpOnly: LeagueGate = { discord: null, minXp: 100 };
    render(<LeagueGateBadges gate={xpOnly} />);

    expect(screen.getByText("100+ XP")).toBeTruthy();
    expect(screen.queryByText(/Members of/)).toBeNull();
  });

  it("shows both gates", () => {
    render(<LeagueGateBadges gate={{ discord: gate, minXp: 100 }} />);

    expect(screen.getByText("100+ XP")).toBeTruthy();
    expect(screen.getByText("Members of League.fun Club")).toBeTruthy();
  });
});
