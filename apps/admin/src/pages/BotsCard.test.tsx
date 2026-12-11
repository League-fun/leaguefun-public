import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { BotAllocation } from "../lib/api";
import { BotsCard } from "./BotsCard";

const LEAGUE_ID = "22222222-2222-4222-8222-222222222222";
const PATH = `/api/admin/bots/league/${LEAGUE_ID}`;

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function allocation(overrides: Partial<BotAllocation> = {}): BotAllocation {
  return {
    game_mode: "league",
    competition_id: LEAGUE_ID,
    target_count: 0,
    bots_joined: 0,
    bots_planned: 0,
    real_players: 7,
    refusal: "",
    can_remove_joined: true,
    max_bots: 500,
    updated_by: null,
    updated_at: null,
    ...overrides,
  };
}

function renderCard() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <BotsCard gameMode="league" competitionId={LEAGUE_ID} />
    </QueryClientProvider>,
  );
}

describe("BotsCard", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the counts of real players and bots", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(
            200,
            allocation({ target_count: 30, bots_joined: 12, bots_planned: 18 }),
          ),
        ),
    );
    renderCard();
    expect(await screen.findByText("Real players")).toBeTruthy();
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("12")).toBeTruthy();
    expect(screen.getByText("18")).toBeTruthy();
    expect(screen.getByText("30")).toBeTruthy();
  });

  it("asks for a confirmation, then saves a preset", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      Promise.resolve(
        jsonResponse(
          200,
          init?.method === "PUT"
            ? allocation({ target_count: 20, bots_planned: 20 })
            : allocation(),
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "20" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(screen.getByText(/Adds 20 bots/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        PATH,
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ target_count: 20, expected_count: 0 }),
        }),
      ),
    );
    await waitFor(() => expect(screen.queryByText(/Adds 20 bots/)).toBeNull());
  });

  it("removes every bot with a target of 0", async () => {
    const fetchMock = vi.fn((_url: string, init?: RequestInit) =>
      Promise.resolve(
        jsonResponse(
          200,
          init?.method === "PUT"
            ? allocation()
            : allocation({ target_count: 10, bots_planned: 10 }),
        ),
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderCard();
    fireEvent.click(
      await screen.findByRole("button", { name: "Remove all bots" }),
    );
    expect(screen.getByText(/Removes 10 bots/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        PATH,
        expect.objectContaining({
          method: "PUT",
          body: JSON.stringify({ target_count: 0, expected_count: 10 }),
        }),
      ),
    );
  });

  it("blocks a raise in a league that cannot take bots", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse(200, allocation({ refusal: "enrollment_closed" })),
        ),
    );
    renderCard();
    expect(await screen.findByText(/Enrollment has closed/)).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "50" }));
    expect(
      (screen.getByRole("button", { name: "Apply" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it("names a refusal the API returns", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) =>
        Promise.resolve(
          init?.method === "PUT"
            ? jsonResponse(409, { error: "not_xp_only" })
            : jsonResponse(200, allocation()),
        ),
      ),
    );
    renderCard();
    fireEvent.click(await screen.findByRole("button", { name: "10" }));
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm" }));
    expect(await screen.findByRole("alert")).toHaveProperty(
      "textContent",
      expect.stringMatching(/XP-only leagues/),
    );
  });
});
