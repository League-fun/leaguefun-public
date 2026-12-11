import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NewLeagueForm } from "./NewLeagueForm";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function renderBlankForm(onSubmit = vi.fn()) {
  vi.stubGlobal(
    "fetch",
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify({ deployments: [], chains: [] }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      ),
    ),
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <NewLeagueForm
        pending={false}
        problem={null}
        onCancel={vi.fn()}
        onSubmit={onSubmit}
      />
    </QueryClientProvider>,
  );
}

describe("NewLeagueForm", () => {
  it("says why Open the league is disabled, and enables it once named", async () => {
    renderBlankForm();

    const open = screen.getByRole<HTMLButtonElement>("button", {
      name: "Open the league",
    });
    expect(open.disabled).toBe(true);
    expect(screen.getByText("Name the league to open it.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Community Cup" },
    });
    expect(open.disabled).toBe(false);
    expect(screen.getByText(/It runs once/)).toBeTruthy();
  });

  it("submits a gated unlisted one-off", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        const url = String(input);
        let body: unknown = { deployments: [], chains: [] };
        if (url.endsWith("/discord/invite-url")) {
          body = { url: "https://discord.com/install" };
        } else if (url.endsWith("/discord/guilds")) {
          body = [{ id: "guild-1", name: "League Club", icon: "" }];
        } else if (url.endsWith("/discord/guilds/guild-1/roles")) {
          body = [{ id: "role-1", name: "Member", managed: false }];
        } else if (url.endsWith("/discord/guilds/guild-1/channels")) {
          body = [{ id: "channel-1", name: "league", type: 0 }];
        } else if (url.includes("payout-preview")) {
          body = {
            players: 100,
            winners: 30,
            top: [],
            last_winner: { rank: 30, bps: 100, percent: "1.0%" },
            summary: "Of 100 players, the top 30 are paid.",
          };
        }
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );
    const onSubmit = vi.fn();
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <NewLeagueForm
          pending={false}
          problem={null}
          onCancel={vi.fn()}
          onSubmit={onSubmit}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Community Cup" },
    });
    const gateSwitch = await screen.findByRole<HTMLButtonElement>("switch", {
      name: "Discord gate",
    });
    await waitFor(() => expect(gateSwitch.disabled).toBe(false));
    fireEvent.click(gateSwitch);
    fireEvent.click(await screen.findByRole("checkbox", { name: "Member" }));
    fireEvent.change(await screen.findByLabelText("Post channel"), {
      target: { value: "channel-1" },
    });
    fireEvent.click(screen.getByRole("switch", { name: "Unlisted" }));
    fireEvent.click(screen.getByRole("button", { name: "Open the league" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        discord_gate: {
          guild_id: "guild-1",
          role_ids: ["role-1"],
          channel_id: "channel-1",
        },
        unlisted: true,
      }),
    );
  });

  it("opens now by default and sends no opening time", () => {
    const onSubmit = vi.fn();
    renderBlankForm(onSubmit);
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Community Cup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open the league" }));

    expect(onSubmit.mock.calls[0]?.[0]).not.toHaveProperty("opens_at");
  });

  it("schedules the opening from an Italian wall time", () => {
    const onSubmit = vi.fn();
    renderBlankForm(onSubmit);
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Community Cup" },
    });
    fireEvent.change(screen.getByLabelText("Opens"), {
      target: { value: "later" },
    });
    expect(screen.getByText("Set the opening date and time.")).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Opening date and time"), {
      target: { value: "2099-12-01T18:00" },
    });
    fireEvent.change(screen.getByLabelText("Time zone"), {
      target: { value: "Europe/Rome" },
    });
    expect(
      screen.getByText(/Players can join from Dec 1, 17:00 UTC/),
    ).toBeTruthy();

    fireEvent.click(
      screen.getByRole("button", { name: "Schedule the league" }),
    );
    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ opens_at: "2099-12-01T17:00:00.000Z" }),
    );
  });

  it("refuses an opening in the past", () => {
    renderBlankForm();
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Community Cup" },
    });
    fireEvent.change(screen.getByLabelText("Opens"), {
      target: { value: "later" },
    });
    fireEvent.change(screen.getByLabelText("Opening date and time"), {
      target: { value: "2020-01-01T10:00" },
    });

    expect(screen.getByText("The opening time is in the past.")).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", {
        name: "Schedule the league",
      }).disabled,
    ).toBe(true);
  });

  it("submits the minimum XP, and refuses a negative one", () => {
    const onSubmit = vi.fn();
    vi.stubGlobal(
      "fetch",
      vi.fn(() =>
        Promise.resolve(
          new Response(JSON.stringify({ deployments: [], chains: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        ),
      ),
    );
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <NewLeagueForm
          pending={false}
          problem={null}
          onCancel={vi.fn()}
          onSubmit={onSubmit}
        />
      </QueryClientProvider>,
    );
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Veterans Cup" },
    });
    const open = screen.getByRole<HTMLButtonElement>("button", {
      name: "Open the league",
    });

    fireEvent.change(screen.getByLabelText("Minimum XP"), {
      target: { value: "-1" },
    });
    expect(open.disabled).toBe(true);
    expect(
      screen.getByText("Minimum XP must be a whole number, 0 or more."),
    ).toBeTruthy();

    fireEvent.change(screen.getByLabelText("Minimum XP"), {
      target: { value: "100" },
    });
    fireEvent.click(open);

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Veterans Cup",
        min_xp: 100,
        exclude_from_waves: true,
      }),
    );
  });

  it("keeps the operator's wave choice after they touch it", () => {
    const onSubmit = vi.fn();
    renderBlankForm(onSubmit);
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Wave Cup" },
    });
    const exclusion = screen.getByRole("switch", {
      name: "Exclude from waves",
    });
    fireEvent.click(exclusion);
    fireEvent.click(exclusion);
    fireEvent.change(screen.getByLabelText("Minimum XP"), {
      target: { value: "100" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Open the league" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({ min_xp: 100, exclude_from_waves: false }),
    );
  });

  it("submits the fixed split selected by an operator", () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: string) => {
        const body = input.includes("payout-preview")
          ? {
              players: 100,
              winners: 3,
              top: [],
              last_winner: { rank: 3, bps: 2_000, percent: "20.0%" },
              summary: "Of 100 players, the top 3 are paid.",
            }
          : { deployments: [], chains: [] };
        return Promise.resolve(
          new Response(JSON.stringify(body), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          }),
        );
      }),
    );
    const onSubmit = vi.fn();
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    render(
      <QueryClientProvider client={queryClient}>
        <NewLeagueForm
          pending={false}
          problem={null}
          onCancel={vi.fn()}
          onSubmit={onSubmit}
        />
      </QueryClientProvider>,
    );

    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Podium Special" },
    });
    fireEvent.click(
      screen.getByRole("switch", { name: "Use fixed paid places" }),
    );
    expect(
      (screen.getByLabelText("Winner share (bps)") as HTMLInputElement)
        .disabled,
    ).toBe(true);
    expect(
      (
        screen.getByLabelText(
          "Payout steepness (alpha bps)",
        ) as HTMLInputElement
      ).disabled,
    ).toBe(true);
    expect(screen.getByText(/fixed split replaces/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Open the league" }));

    expect(onSubmit).toHaveBeenCalledWith(
      expect.objectContaining({
        name: "Podium Special",
        fixed_prize_split_bps: [5_000, 3_000, 2_000],
      }),
    );
  });
});
