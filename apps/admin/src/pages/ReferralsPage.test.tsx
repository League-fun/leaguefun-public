import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ReferralRow } from "../lib/api";
import { ReferralsPage, todayIsoDate } from "./ReferralsPage";

/**
 * Covers the reward-period range control: preset buttons forward `last`, the
 * custom date input forwards `since`, and "All time" clears both. The client-
 * side param building itself is covered in ../lib/api.test.ts — this file is
 * about the page wiring the control's state to the two queries.
 */

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function fetchRouter() {
  return vi.fn().mockImplementation((input: string) => {
    if (input.startsWith("/api/admin/referrals/summary")) {
      return Promise.resolve(
        jsonResponse(200, {
          total_fees_generated: "0",
          total_fees_generated_decimal: "0.00",
          total_paid_out_in_splits: "0",
          total_paid_out_in_splits_decimal: "0.00",
        }),
      );
    }
    if (input.startsWith("/api/admin/referrals")) {
      return Promise.resolve(jsonResponse(200, []));
    }
    return Promise.reject(new Error(`unexpected fetch ${input}`));
  });
}

function renderReferralsPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ReferralsPage />
    </QueryClientProvider>,
  );
}

describe("ReferralsPage — reward period control", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("loads all-time (no range params) by default", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderReferralsPage();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/referrals",
        expect.anything(),
      );
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/referrals/summary",
      expect.anything(),
    );
  });

  it("forwards `last` to both endpoints when a preset is selected", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderReferralsPage();

    await waitFor(() => screen.getByRole("button", { name: "7d" }));
    fireEvent.click(screen.getByRole("button", { name: "7d" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/referrals?last=7d",
        expect.anything(),
      );
    });
    expect(fetchMock).toHaveBeenCalledWith(
      "/api/admin/referrals/summary?last=7d",
      expect.anything(),
    );
  });

  it("forwards `since` as an explicit RFC3339 midnight-UTC timestamp when a custom date is picked", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderReferralsPage();

    await waitFor(() => screen.getByLabelText(/since/i));
    fireEvent.change(screen.getByLabelText(/since/i), {
      target: { value: "2026-07-01" },
    });

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/referrals?since=2026-07-01T00%3A00%3A00Z",
        expect.anything(),
      );
    });
  });

  it('returns to all-time when "All time" is clicked after a preset', async () => {
    // The "all" range was already fetched fresh at mount (staleTime 30s), so
    // clicking back to it may serve from cache rather than hitting the
    // network again — assert on which preset reads as active instead of on a
    // second network call.
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderReferralsPage();

    const thirtyDayButton = await waitFor(() =>
      screen.getByRole("button", { name: "30d" }),
    );
    fireEvent.click(thirtyDayButton);
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/referrals?last=30d",
        expect.anything(),
      );
    });
    expect(thirtyDayButton.className).toContain("bg-accent");

    const allTimeButton = screen.getByRole("button", { name: "All time" });
    fireEvent.click(allTimeButton);

    await waitFor(() => {
      expect(allTimeButton.className).toContain("bg-accent");
    });
    expect(thirtyDayButton.className).not.toContain("bg-accent");
  });
});

describe("todayIsoDate", () => {
  it("formats the LOCAL date, not the UTC date (Copilot review, PR #42)", () => {
    // Constructed from local y/m/d/h/m/s components, so this Date object
    // reads as Jan 1 00:30 LOCAL time on every machine regardless of its
    // actual timezone — exactly the case where `toISOString().slice(0, 10)`
    // would wrongly read back "Dec 31" (the UTC date) for anyone east of UTC.
    const localNewYear = new Date(2026, 0, 1, 0, 30, 0);
    expect(todayIsoDate(localNewYear)).toBe("2026-01-01");
  });

  it("zero-pads single-digit months and days", () => {
    const earlyInYear = new Date(2026, 2, 5, 12, 0, 0); // March 5
    expect(todayIsoDate(earlyInYear)).toBe("2026-03-05");
  });
});

describe("ReferralsPage — search and campaign filter", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  function row(overrides: Partial<ReferralRow>): ReferralRow {
    const username = overrides.username ?? "alice";
    return {
      user_id: `did:privy:${username}`,
      username,
      referral_code: "ALICE01",
      is_influencer: false,
      note: "",
      referees_count: 3,
      fees_generated: "1000000",
      fees_generated_decimal: "1.00",
      fees_assigned: "1000000",
      fees_assigned_decimal: "1.00",
      fees_pending: "400000",
      fees_pending_decimal: "0.40",
      fees_claimed: "600000",
      fees_claimed_decimal: "0.60",
      current_split_bps: 3000,
      referrals_to_next_split: 7,
      ...overrides,
    };
  }

  function renderWithRows(rows: ReferralRow[]) {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string) => {
        if (input.startsWith("/api/admin/referrals/summary")) {
          return Promise.resolve(
            jsonResponse(200, {
              total_fees_generated: "0",
              total_fees_generated_decimal: "0.00",
              total_paid_out_in_splits: "0",
              total_paid_out_in_splits_decimal: "0.00",
            }),
          );
        }
        if (input.startsWith("/api/admin/referrals")) {
          return Promise.resolve(jsonResponse(200, rows));
        }
        return Promise.reject(new Error(`unexpected fetch ${input}`));
      }),
    );
    renderReferralsPage();
  }

  async function tableBody() {
    const table = await screen.findByRole("table", { name: "Referrers" });
    return within(table).getAllByRole("row").slice(1);
  }

  it("search matches username, code or note", async () => {
    renderWithRows([
      row({ username: "alice", referral_code: "ALICE01", note: "KOL batch" }),
      row({ username: "bob", referral_code: "BOB02", note: "" }),
    ]);

    await tableBody();
    fireEvent.change(screen.getByLabelText("Search referrers"), {
      target: { value: "kol" },
    });

    // "KOL batch" matches alice's note; bob's empty note does not.
    const body = await tableBody();
    expect(body).toHaveLength(1);
    expect(within(body[0] as HTMLElement).getByText("alice")).toBeTruthy();
    expect(screen.getByText(/1 referrer · 3 referees/)).toBeTruthy();
    // Alice's atomic 1000000 reads as 1.00 USDC, summed as bigint.
    expect(screen.getByText(/1\.00 USDC fees/)).toBeTruthy();
  });

  it("sums the visible slice as atomic bigint, skipping malformed rows", async () => {
    renderWithRows([
      row({ username: "alice", fees_generated: "1500000" }),
      row({ username: "bob", fees_generated: "1234567" }),
      row({ username: "carol", fees_generated: "not-a-number" }),
    ]);

    await tableBody();
    fireEvent.change(screen.getByLabelText("Search referrers"), {
      target: { value: "a" },
    });

    // 1.50 + 1.234567 + nothing = 2.734567: exact under bigint, where a
    // float sum of six-decimal values drifts.
    // Cents only (docs/DECISIONS.md, 2026-09-09): 2.734567 prints as 2.73.
    expect(await screen.findByText(/2\.73 USDC fees/)).toBeTruthy();
  });

  it("clears a campaign filter the new rows no longer carry", async () => {
    let liveRows = [
      row({ username: "alice", note: "KOL batch" }),
      row({ username: "bob", note: "LatAm" }),
    ];
    vi.stubGlobal(
      "fetch",
      vi.fn().mockImplementation((input: string) => {
        if (input.startsWith("/api/admin/referrals/summary")) {
          return Promise.resolve(
            jsonResponse(200, {
              total_fees_generated: "0",
              total_fees_generated_decimal: "0.00",
              total_paid_out_in_splits: "0",
              total_paid_out_in_splits_decimal: "0.00",
            }),
          );
        }
        if (input.startsWith("/api/admin/referrals")) {
          return Promise.resolve(jsonResponse(200, liveRows));
        }
        return Promise.reject(new Error(`unexpected fetch ${input}`));
      }),
    );
    renderReferralsPage();

    await tableBody();
    const select = screen.getByLabelText("Filter by campaign");
    fireEvent.change(select, { target: { value: "LatAm" } });
    expect((await tableBody()).length).toBe(1);

    // The new period's rows carry no "LatAm": the filter must clear itself
    // rather than strand on "No referrers match" with nothing selected.
    liveRows = [row({ username: "alice", note: "KOL batch" })];
    fireEvent.click(screen.getByRole("button", { name: "7d" }));

    await waitFor(() => {
      expect(
        (screen.getByLabelText("Filter by campaign") as HTMLSelectElement)
          .value,
      ).toBe("");
    });
    expect((await tableBody()).length).toBe(1);
    expect(
      within((await tableBody())[0] as HTMLElement).getByText("alice"),
    ).toBeTruthy();
  });

  it("the campaign dropdown lists each note in use and filters exactly", async () => {
    renderWithRows([
      row({ username: "alice", note: "KOL batch" }),
      row({ username: "bob", note: "LatAm" }),
    ]);

    await tableBody();
    const select = screen.getByLabelText("Filter by campaign");
    expect(
      within(select).getByRole("option", { name: "KOL batch" }),
    ).toBeTruthy();
    fireEvent.change(select, { target: { value: "LatAm" } });

    const body = await tableBody();
    expect(body).toHaveLength(1);
    expect(within(body[0] as HTMLElement).getByText("bob")).toBeTruthy();
  });

  it("shows an empty state when nothing matches, not an empty table", async () => {
    renderWithRows([row({ username: "alice" })]);

    await tableBody();
    fireEvent.change(screen.getByLabelText("Search referrers"), {
      target: { value: "nobody" },
    });

    await screen.findByText("No referrers match");
    expect(screen.queryByRole("table", { name: "Referrers" })).toBeNull();
  });

  it("a row action targets the row's user id, not its username", async () => {
    const rows = [
      row({ username: "alice", user_id: "did:privy:first" }),
      row({ username: "alice", user_id: "did:privy:second" }),
    ];
    const fetchMock = vi
      .fn()
      .mockImplementation((input: string, init?: RequestInit) => {
        if (input === "/api/admin/users/influencer") {
          return Promise.resolve(
            jsonResponse(200, JSON.parse(String(init?.body))),
          );
        }
        if (input.startsWith("/api/admin/referrals/summary")) {
          return Promise.resolve(jsonResponse(200, {}));
        }
        if (input.startsWith("/api/admin/referrals")) {
          return Promise.resolve(jsonResponse(200, rows));
        }
        return Promise.reject(new Error(`unexpected fetch ${input}`));
      });
    vi.stubGlobal("fetch", fetchMock);
    renderReferralsPage();

    const body = await tableBody();
    fireEvent.click(
      within(body[1] as HTMLElement).getByRole("button", { name: "No" }),
    );

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(
        ([input]) => input === "/api/admin/users/influencer",
      );
      expect(call).toBeDefined();
      expect(JSON.parse(String(call?.[1]?.body))).toEqual({
        user_id: "did:privy:second",
        is_influencer: true,
      });
    });
  });
});
