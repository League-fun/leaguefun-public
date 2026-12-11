import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { SchedulesPage } from "./SchedulesPage";

/**
 * The page exists to make two invariants visible and hard to break by accident.
 *
 * A league's "#N" continues the name's own history, so the form must never
 * offer a number field. A player's streak counts waves through
 * `leagues.wave_id`, so an edit that takes a schedule out of its siblings' wave
 * has to be shown to the operator rather than saved — the API answers 409 with
 * the names it would split from, and this is where that is read and answered.
 */

const DEPLOYMENTS = [
  {
    id: "evm-base",
    chain: "eip155:8453",
    chain_name: "Base",
    name: "evm-8453-gateway",
    default: true,
    schedulable: true,
  },
  {
    id: "solana-devnet-id",
    chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    chain_name: "Solana devnet",
    name: "solana-devnet",
    default: false,
    schedulable: true,
  },
];

const CHAINS = [
  {
    key: "eip155:8453",
    name: "Base",
    explorer_tx: "https://basescan.org/tx/{}",
    explorer_address: "https://basescan.org/address/{}",
  },
  {
    key: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
    name: "Solana devnet",
    explorer_tx: "https://explorer.solana.com/tx/{}?cluster=devnet",
    explorer_address: "https://explorer.solana.com/address/{}?cluster=devnet",
  },
];

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

/**
 * A fetch mock that answers by route.
 *
 * The form previews what it is about to save, so opening it calls two reads
 * beside the list. A blanket mockResolvedValue answers those with a schedules
 * payload, and the panel then renders a body that is not the shape it asked
 * for — which is a bug in the test, not in the page.
 */
function mockFetch(
  schedules: unknown[],
  onWrite?: (input: string, init?: RequestInit) => Response | undefined,
  deployments: unknown[] = DEPLOYMENTS,
) {
  return vi.fn().mockImplementation((input: string, init?: RequestInit) => {
    const url = String(input);
    if (init?.method !== undefined && init.method !== "GET") {
      const answered = onWrite?.(url, init);
      if (answered !== undefined) return Promise.resolve(answered);
    }
    if (url.includes("/schedules/preview")) {
      return Promise.resolve(
        jsonResponse(200, {
          runs: [
            {
              league_name: "Preview - #1",
              fire_at: "2026-09-13T14:00:00Z",
              enrollment_end: "2026-09-15T02:00:00Z",
              start_time: "2026-09-15T02:00:00Z",
              end_time: "2026-09-18T02:00:00Z",
              wave_id: "abcdef01-0000-4000-8000-000000000000",
              hours_until_first: 12,
            },
          ],
        }),
      );
    }
    if (url.includes("/payout-preview")) {
      return Promise.resolve(
        jsonResponse(200, {
          players: 100,
          winners: 30,
          top: [{ rank: 1, bps: 1060, percent: "10.6%" }],
          last_winner: { rank: 30, bps: 210, percent: "2.1%" },
          summary: "Of 100 players, the top 30 are paid.",
        }),
      );
    }
    if (url.includes("/cron-presets")) {
      return Promise.resolve(
        jsonResponse(200, { presets: [], timezone: "UTC" }),
      );
    }
    if (url.includes("/deployments")) {
      return Promise.resolve(
        jsonResponse(200, { deployments, chains: CHAINS }),
      );
    }
    if (url.endsWith("/discord/invite-url")) {
      return Promise.resolve(
        jsonResponse(200, { url: "https://discord.com/install" }),
      );
    }
    if (url.endsWith("/discord/guilds")) {
      return Promise.resolve(
        jsonResponse(200, [{ id: "guild-1", name: "League Club", icon: "" }]),
      );
    }
    if (url.endsWith("/discord/guilds/guild-1/roles")) {
      return Promise.resolve(
        jsonResponse(200, [{ id: "role-1", name: "Member", managed: false }]),
      );
    }
    if (url.endsWith("/discord/guilds/guild-1/channels")) {
      return Promise.resolve(
        jsonResponse(200, [{ id: "channel-1", name: "league", type: 0 }]),
      );
    }
    return Promise.resolve(jsonResponse(200, { schedules }));
  });
}

const DEGEN = {
  id: "11111111-1111-4111-8111-111111111111",
  display_name: "Degen Summer",
  comment: "Slot 0 of the 108-hour wave.",
  enabled: true,
  kind: "interval" as const,
  cron_expr: null,
  timezone: null,
  anchor_at: "2026-09-01T02:00:00Z",
  interval_seconds: 108 * 3600,
  wave_key: "default",
  wave_window_seconds: 108 * 3600,
  next_index: 17,
  enrollment_seconds: 36 * 3600,
  league_seconds: 72 * 3600,
  round_seconds: 12 * 3600,
  winner_share_bps: 3000,
  payout_alpha_bps: 6500,
  payout_summary: "top 30% paid, #1 takes 10.6%",
  entry_fee_cents: 500,
  sponsor_amount_cents: 0,
  bot_count: 0,
  deployment_id: "evm-base",
  chain: "eip155:8453",
  chain_name: "Base",
  last_fire_at: "2026-09-09T02:00:00Z",
  next_fire_at: "2026-09-13T14:00:00Z",
  next_wave_id: "abcdef01-0000-4000-8000-000000000000",
  next_league_name: "Degen Summer - #17",
  fire_count: 96,
  deletable: false,
  exclude_from_waves: false,
};

const FLASH = {
  ...DEGEN,
  id: "22222222-2222-4222-8222-222222222222",
  display_name: "Flash League",
  comment: "",
  enabled: false,
  interval_seconds: 24 * 3600,
  // The one seeded schedule with its own prize shape: a short format pays a
  // different slice of the table.
  winner_share_bps: 1000,
  payout_alpha_bps: 10000,
  payout_summary: "top 10% paid, #1 takes 31.6%",
  wave_key: "flash",
  next_index: 1,
  next_league_name: "Flash League - #1",
  fire_count: 0,
  deletable: true,
};

/** The first Edit button. Indexing is checked, so name the narrowing once. */
function editButton(): HTMLElement {
  const buttons = screen.getAllByRole("button", { name: "Edit" });
  const first = buttons[0];
  if (!first) throw new Error("no Edit button rendered");
  return first;
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <SchedulesPage />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("SchedulesPage", () => {
  it("shows when a schedule creates no wave", async () => {
    vi.stubGlobal("fetch", mockFetch([{ ...DEGEN, exclude_from_waves: true }]));
    renderPage();

    await screen.findByText("Degen Summer - #17");
    expect(screen.getByText(/no wave/)).toBeTruthy();
  });

  it("shows the schedule bot count and refuses bots on a paid schedule", async () => {
    vi.stubGlobal("fetch", mockFetch([{ ...DEGEN, bot_count: 20 }]));
    renderPage();
    await screen.findByText("Degen Summer - #17");
    expect(screen.getByText(/20 bots/)).toBeTruthy();

    fireEvent.click(editButton());
    expect(await screen.findByLabelText("Bots per league")).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Bots per league"), {
      target: { value: "10" },
    });
    expect(screen.getByText(/XP-only leagues/)).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Save" }).disabled,
    ).toBe(true);
  });

  it("submits a gated unlisted schedule", async () => {
    const fetchMock = mockFetch([DEGEN], (url, init) =>
      init?.method === "POST" && url === "/api/admin/schedules"
        ? jsonResponse(201, DEGEN)
        : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(screen.getByRole("button", { name: "New schedule" }));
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
    fireEvent.change(screen.getByLabelText("Minimum XP"), {
      target: { value: "100" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => {
      const write = fetchMock.mock.calls.find(
        ([url, init]) =>
          url === "/api/admin/schedules" &&
          (init as RequestInit | undefined)?.method === "POST",
      );
      const body = JSON.parse(
        String((write?.[1] as RequestInit | undefined)?.body),
      );
      expect(body.discord_gate).toEqual({
        guild_id: "guild-1",
        role_ids: ["role-1"],
        channel_id: "channel-1",
      });
      expect(body.unlisted).toBe(true);
      expect(body.min_xp).toBe(100);
      expect(body.exclude_from_waves).toBe(true);

      const previews = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("/schedules/preview"),
      );
      const previewBody = JSON.parse(
        String((previews.at(-1)?.[1] as RequestInit | undefined)?.body),
      );
      expect(previewBody.min_xp).toBe(100);
      expect(previewBody.exclude_from_waves).toBe(true);
    });
  });

  it("refuses a fractional minimum XP before the API sees it", async () => {
    const fetchMock = mockFetch([DEGEN]);
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(screen.getByRole("button", { name: "New schedule" }));
    fireEvent.change(await screen.findByLabelText("Minimum XP"), {
      target: { value: "1.5" },
    });

    expect(
      screen.getByText("Minimum XP must be a whole number, 0 or more."),
    ).toBeTruthy();
    expect(
      screen.getByRole<HTMLButtonElement>("button", { name: "Create" })
        .disabled,
    ).toBe(true);
    await waitFor(() => {
      const previews = fetchMock.mock.calls.filter(([url]) =>
        String(url).includes("/schedules/preview"),
      );
      const previewBody = JSON.parse(
        String((previews.at(-1)?.[1] as RequestInit | undefined)?.body),
      );
      expect(previewBody.min_xp).toBe(0);
    });
  });

  it("keeps a schedule's minimum XP through an edit, and lists it", async () => {
    const gated = { ...DEGEN, min_xp: 250, exclude_from_waves: false };
    const fetchMock = mockFetch([gated], (_url, init) =>
      init?.method === "PATCH" ? jsonResponse(200, gated) : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");
    expect(screen.getByText(/250\+ XP/)).toBeTruthy();

    fireEvent.click(editButton());
    expect(
      (await screen.findByLabelText<HTMLInputElement>("Minimum XP")).value,
    ).toBe("250");
    expect(
      screen
        .getByRole("switch", { name: "Exclude from waves" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const write = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
      );
      const body = JSON.parse(
        String((write?.[1] as RequestInit | undefined)?.body),
      );
      expect(body.min_xp).toBe(250);
      expect(body.exclude_from_waves).toBe(false);
    });
  });

  it("defaults wave exclusion when an edit adds a minimum XP", async () => {
    const fetchMock = mockFetch([DEGEN], (_url, init) =>
      init?.method === "PATCH" ? jsonResponse(200, DEGEN) : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    fireEvent.change(await screen.findByLabelText("Minimum XP"), {
      target: { value: "500" },
    });
    expect(
      screen
        .getByRole("switch", { name: "Exclude from waves" })
        .getAttribute("aria-checked"),
    ).toBe("true");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const write = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
      );
      const body = JSON.parse(
        String((write?.[1] as RequestInit | undefined)?.body),
      );
      expect(body.min_xp).toBe(500);
      expect(body.exclude_from_waves).toBe(true);
    });
  });

  it("keeps a touched wave choice when an edit adds a minimum XP", async () => {
    const row = { ...DEGEN, min_xp: 0, exclude_from_waves: true };
    const fetchMock = mockFetch([row], (_url, init) =>
      init?.method === "PATCH" ? jsonResponse(200, row) : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    fireEvent.click(
      await screen.findByRole("switch", { name: "Exclude from waves" }),
    );
    fireEvent.change(screen.getByLabelText("Minimum XP"), {
      target: { value: "500" },
    });
    expect(
      screen
        .getByRole("switch", { name: "Exclude from waves" })
        .getAttribute("aria-checked"),
    ).toBe("false");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const write = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
      );
      const body = JSON.parse(
        String((write?.[1] as RequestInit | undefined)?.body),
      );
      expect(body.min_xp).toBe(500);
      expect(body.exclude_from_waves).toBe(false);
    });
  });

  it("shows no wave badges or split warning for excluded preview runs", async () => {
    const fetchMock = mockFetch(
      [{ ...DEGEN, exclude_from_waves: true, next_wave_id: null }],
      (url) =>
        url.includes("/schedules/preview")
          ? jsonResponse(200, {
              runs: [
                {
                  league_name: "Preview - #1",
                  fire_at: "2026-09-13T14:00:00Z",
                  enrollment_end: "2026-09-15T02:00:00Z",
                  start_time: "2026-09-15T02:00:00Z",
                  end_time: "2026-09-18T02:00:00Z",
                  wave_id: null,
                  hours_until_first: 12,
                },
                {
                  league_name: "Preview - #2",
                  fire_at: "2026-09-18T02:00:00Z",
                  enrollment_end: "2026-09-19T14:00:00Z",
                  start_time: "2026-09-19T14:00:00Z",
                  end_time: "2026-09-22T14:00:00Z",
                  wave_id: null,
                  hours_until_first: 120,
                },
              ],
            })
          : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    await screen.findByText("ends Sep 22, 14:00");
    expect(screen.queryByText(/^wave \d+$/)).toBeNull();
    expect(screen.queryByText(/These runs fall in/)).toBeNull();
  });

  it("sends null when an operator clears a Discord gate", async () => {
    const gated = {
      ...DEGEN,
      discord_gate: {
        guild_id: "guild-1",
        guild_name: "League Club",
        role_ids: ["role-1"],
        role_names: ["Member"],
        channel_id: "channel-1",
        invite_url: "https://discord.gg/league",
      },
    };
    const fetchMock = mockFetch([gated], (_url, init) =>
      init?.method === "PATCH" ? jsonResponse(200, gated) : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    const gateSwitch = await screen.findByRole<HTMLButtonElement>("switch", {
      name: "Discord gate",
    });
    await waitFor(() => expect(gateSwitch.disabled).toBe(false));
    fireEvent.click(gateSwitch);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const write = fetchMock.mock.calls.find(
        ([, init]) => (init as RequestInit | undefined)?.method === "PATCH",
      );
      const body = JSON.parse(
        String((write?.[1] as RequestInit | undefined)?.body),
      );
      expect(body.discord_gate).toBeNull();
    });
  });

  it("shows the next league name and the wave its next fire lands in", async () => {
    vi.stubGlobal("fetch", mockFetch([DEGEN, FLASH]));
    renderPage();

    // The two columns that exist for the invariants, not for decoration.
    expect(await screen.findByText("Degen Summer - #17")).toBeDefined();
    expect(screen.getByText("Flash League - #1")).toBeDefined();
    expect(screen.getByText("key default")).toBeDefined();
    expect(screen.getByText("key flash")).toBeDefined();
  });

  it("prints schedule times in UTC, the zone the anchor is typed in", async () => {
    vi.stubEnv("TZ", "Europe/Rome");
    try {
      vi.stubGlobal("fetch", mockFetch([DEGEN]));
      renderPage();

      expect(await screen.findByText("Sep 13, 14:00 UTC")).toBeDefined();
      fireEvent.click(editButton());
      expect(
        await screen.findByText("joinable until Sep 15, 02:00"),
      ).toBeDefined();
      expect(screen.getByText("ends Sep 18, 02:00")).toBeDefined();
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("reads a schedule that has fired as paused-not-deleted", async () => {
    vi.stubGlobal("fetch", mockFetch([DEGEN, FLASH]));
    renderPage();
    await screen.findByText("Degen Summer - #17");

    const deletes = screen.getAllByRole<HTMLButtonElement>("button", {
      name: "Delete",
    });
    // Degen Summer has 96 fires; Flash League has none.
    expect(deletes[0]?.disabled).toBe(true);
    expect(deletes[1]?.disabled).toBe(false);
  });

  // The number is never a field. Offering one is how "#1" lands beside "#92".
  it("offers no way to type the league number", async () => {
    vi.stubGlobal("fetch", mockFetch([DEGEN]));
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());

    await screen.findByLabelText("Name");
    expect(screen.queryByLabelText(/next index/i)).toBeNull();
    expect(screen.queryByLabelText(/number/i)).toBeNull();
  });

  // The refusal is a decision, not an error: the operator is shown who it
  // separates and can then say they meant it.
  it("shows who an edit would split the wave from, and saves once acknowledged", async () => {
    const fetchMock = mockFetch([DEGEN], (_url, init) => {
      if (init?.method !== "PATCH") return undefined;
      const body = JSON.parse(String(init.body)) as {
        acknowledge_wave_split?: boolean;
      };
      if (body.acknowledge_wave_split) return jsonResponse(200, DEGEN);
      return jsonResponse(409, {
        error: "this schedule would leave the wave its siblings are in",
        splits_from: ["Moonshot League", "Send It Season"],
        why: "jobs under one wave key agree on wave numbers only while they agree on their period",
        to_proceed: "send acknowledge_wave_split: true",
        wave_key: "default",
        acknowledgeable: true,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));

    // The refusal names the siblings rather than showing a bare 409.
    expect(
      await screen.findByText(/Moonshot League, Send It Season/),
    ).toBeDefined();

    const proceed = screen.getByRole("button", {
      name: "Split the wave and save",
    });
    fireEvent.click(proceed);

    await waitFor(() => {
      const acknowledged = fetchMock.mock.calls.some((call) => {
        const init = call[1] as RequestInit | undefined;
        return (
          init?.method === "PATCH" &&
          JSON.parse(String(init.body)).acknowledge_wave_split === true
        );
      });
      expect(acknowledged).toBe(true);
    });
  });

  it("says what the prize ladder pays, not the numbers that set it", async () => {
    vi.stubGlobal("fetch", mockFetch([DEGEN, FLASH]));
    renderPage();

    // The cell says what the ladder PAYS. Two basis-point numbers, or the word
    // "standard", tell an operator nothing they can act on.
    expect(
      await screen.findByText("top 30% paid, #1 takes 10.6%"),
    ).toBeDefined();
    expect(
      await screen.findByText("top 10% paid, #1 takes 31.6%"),
    ).toBeDefined();
  });

  it("sends the prize ladder when an operator changes it", async () => {
    const fetchMock = mockFetch([DEGEN]);
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    await screen.findAllByRole("button", { name: "Edit" });
    fireEvent.click(editButton());
    const share = await screen.findByLabelText(/Winner share/);
    fireEvent.change(share, { target: { value: "1500" } });
    const alpha = await screen.findByLabelText(/Payout steepness/);
    fireEvent.change(alpha, { target: { value: "9000" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const sent = fetchMock.mock.calls.some((call) => {
        const init = call[1] as RequestInit | undefined;
        if (init?.method !== "PATCH") return false;
        const body = JSON.parse(String(init.body));
        return body.winner_share_bps === 1500 && body.payout_alpha_bps === 9000;
      });
      expect(sent).toBe(true);
    });
  });

  it("sends a fixed top-three split from the schedule form", async () => {
    const fetchMock = mockFetch([DEGEN]);
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    await screen.findAllByRole("button", { name: "Edit" });
    fireEvent.click(editButton());
    fireEvent.click(
      await screen.findByRole("switch", { name: "Use fixed paid places" }),
    );
    expect(
      (screen.getByLabelText(/Winner share/) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(
      (screen.getByLabelText(/Payout steepness/) as HTMLInputElement).disabled,
    ).toBe(true);
    expect(screen.getByText(/fixed split replaces/i)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));

    await waitFor(() => {
      const sent = fetchMock.mock.calls.some((call) => {
        const init = call[1] as RequestInit | undefined;
        if (init?.method !== "PATCH") return false;
        const body = JSON.parse(String(init.body));
        return (
          JSON.stringify(body.fixed_prize_split_bps) === "[5000,3000,2000]"
        );
      });
      expect(sent).toBe(true);
    });
  });

  // An ordinary save refusal — a bad duration, a bad bps — is not a wave split.
  // It used to render behind the open modal, and not at all when the list was
  // empty, which is the first schedule an operator ever creates.
  it("shows a save refusal inside the form, not behind it", async () => {
    const fetchMock = mockFetch([DEGEN], (_url, init) => {
      if (init?.method !== "PATCH") return undefined;
      return jsonResponse(400, { error: "round_seconds must be positive" });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    fireEvent.click(await screen.findByRole("button", { name: "Save" }));

    // Inside the dialog, beside the field the operator is looking at.
    const message = await screen.findByText("round_seconds must be positive");
    expect(message.closest("[role=dialog]")).not.toBeNull();
    // And the form is still open, so the value can be corrected.
    expect(screen.getByLabelText("Name")).toBeDefined();
  });

  it("renders the empty state when nothing is scheduled", async () => {
    vi.stubGlobal("fetch", mockFetch([]));
    renderPage();
    expect(await screen.findByText("No schedules")).toBeDefined();
  });

  it("renders the error state, and the retry actually refetches", async () => {
    // A fresh Response per call: a body is consumed once, so a single
    // mockResolvedValue cannot serve the retry it claims to test.
    const fetchMock = vi
      .fn()
      .mockImplementation(() =>
        Promise.resolve(jsonResponse(500, { error: "boom" })),
      );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    await screen.findByText(/Schedules failed to load/);
    const before = fetchMock.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThan(before);
    });
  });

  // A schedule belongs to one deployment (docs/DECISIONS.md 2026-09-23 #11).
  it("creates a schedule on the chosen chain", async () => {
    const fetchMock = mockFetch([DEGEN], (url, init) =>
      init?.method === "POST" && !url.includes("preview")
        ? jsonResponse(201, DEGEN)
        : undefined,
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(screen.getByRole("button", { name: "New schedule" }));
    const chain = await screen.findByLabelText<HTMLSelectElement>("Chain");
    await screen.findByRole("option", { name: "Solana devnet" });
    expect(chain.value).toBe("evm-base");
    expect(chain.disabled).toBe(false);
    fireEvent.change(chain, { target: { value: "solana-devnet-id" } });
    fireEvent.change(screen.getByLabelText("Name"), {
      target: { value: "Solana Summer" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));

    await waitFor(() => {
      const sent = fetchMock.mock.calls.some((call) => {
        const init = call[1] as RequestInit | undefined;
        return (
          String(call[0]) === "/api/admin/schedules" &&
          init?.method === "POST" &&
          JSON.parse(String(init.body)).deployment_id === "solana-devnet-id"
        );
      });
      expect(sent).toBe(true);
    });
  });

  it("disables a chain this server cannot create schedules on", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch([DEGEN], undefined, [
        DEPLOYMENTS[0],
        { ...DEPLOYMENTS[1], schedulable: false },
      ]),
    );
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(screen.getByRole("button", { name: "New schedule" }));
    const option = await screen.findByRole<HTMLOptionElement>("option", {
      name: "Solana devnet (not available on this server)",
    });
    expect(option.disabled).toBe(true);
  });

  it("names each schedule's chain in the list", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch([
        DEGEN,
        {
          ...FLASH,
          deployment_id: "solana-devnet-id",
          chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
          chain_name: "Solana devnet",
        },
      ]),
    );
    renderPage();
    await screen.findByText("Degen Summer - #17");

    expect(screen.getByText("Solana devnet")).toBeTruthy();
    expect(screen.getAllByText("Base").length).toBeGreaterThan(0);
  });

  it("shows an edited schedule's chain read-only", async () => {
    vi.stubGlobal(
      "fetch",
      mockFetch([
        {
          ...DEGEN,
          deployment_id: "solana-devnet-id",
          chain: "solana:EtWTRABZaYq6iMfeYKouRu166VU2xqa1",
          chain_name: "Solana devnet",
        },
      ]),
    );
    renderPage();
    await screen.findByText("Degen Summer - #17");

    fireEvent.click(editButton());
    const chain = await screen.findByLabelText<HTMLSelectElement>("Chain");
    await screen.findByRole("option", { name: "Solana devnet" });
    expect(chain.value).toBe("solana-devnet-id");
    expect(chain.disabled).toBe(true);
  });
});
