import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DailyReportRow } from "../lib/api";
import { ReportsPage } from "./ReportsPage";

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function reportRow(overrides: Partial<DailyReportRow> = {}): DailyReportRow {
  const split = { base: 1, solana: 2, total: 3 };
  const money = { base: "10000000", solana: "20000000", total: "30000000" };
  return {
    day: "2026-10-01",
    computed_at: "2026-10-01T08:00:00Z",
    active_dau: 4,
    active_mau: 5,
    transacting_dau: split,
    transacting_mau: split,
    new_signups: 6,
    deposit_count: split,
    deposit_volume: money,
    withdrawal_count: split,
    withdrawal_volume: money,
    net_deposits: money,
    protocol_fee_revenue: money,
    pro_revenue: money,
    total_revenue: money,
    free_entries: split,
    paid_entries: split,
    free_to_paid_conversion_bps: split,
    revenue_per_transacting_user: money,
    page_views: 7,
    visits: 8,
    visits_source: "web_analytics",
    ...overrides,
  };
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ReportsPage />
    </QueryClientProvider>,
  );
}

describe("ReportsPage", () => {
  beforeEach(() => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    vi.setSystemTime(new Date("2026-11-12T10:00:00Z"));
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it.each([
    ["2026-11-01T03:00:00Z", "2026-10"],
    ["2026-11-12T10:00:00Z", "2026-11"],
    ["2027-01-01T00:30:00Z", "2026-12"],
  ])("defaults %s to yesterday's UTC month %s", async (now, month) => {
    vi.setSystemTime(new Date(now));
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse({ month, rows: [], missing: {} }));
    vi.stubGlobal("fetch", fetchMock);
    renderPage();
    expect(
      (screen.getByLabelText("Report month") as HTMLInputElement).value,
    ).toBe(month);
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        `/api/admin/reports/daily?month=${month}`,
        expect.anything(),
      ),
    );
  });

  it("loads yesterday's UTC month and renders report rows with notes", async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        month: "2026-11",
        rows: [reportRow()],
        missing: {
          "2026-10-01": {
            active_dau: "seen data is unavailable",
            wallet_sync_errors: "2",
          },
        },
      }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    expect(
      (screen.getByLabelText("Report month") as HTMLInputElement).value,
    ).toBe("2026-11");
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/reports/daily?month=2026-11",
        expect.anything(),
      );
    });
    expect(await screen.findByText("2026-10-01")).toBeTruthy();
    expect(
      screen.getByText("Active DAU: seen data is unavailable"),
    ).toBeTruthy();
    expect(screen.getByText("Wallet sync errors: 2")).toBeTruthy();
    expect(screen.getByText("Web Analytics")).toBeTruthy();
    expect(screen.getByText("2026-10-01 08:00:00")).toBeTruthy();
  });

  it("lists months from the launch month and loads the chosen one", async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      const month = new URL(url, "http://admin").searchParams.get("month");
      return Promise.resolve(
        jsonResponse({ month, launch_month: "2026-10", rows: [], missing: {} }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    const select = screen.getByLabelText("Report month") as HTMLSelectElement;
    await waitFor(() =>
      expect(Array.from(select.options).map((option) => option.text)).toEqual([
        "November 2026",
        "October 2026",
      ]),
    );
    fireEvent.change(select, { target: { value: "2026-10" } });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/reports/daily?month=2026-10",
        expect.anything(),
      ),
    );
    expect(select.value).toBe("2026-10");
  });

  it("does not treat Object prototype keys as note labels", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          month: "2026-11",
          rows: [reportRow()],
          missing: { "2026-10-01": { toString: "missing source" } },
        }),
      ),
    );
    renderPage();
    expect(await screen.findByText("toString: missing source")).toBeTruthy();
  });

  it("downloads the selected month with the fixed file name", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ month: "2026-10", rows: [reportRow()], missing: {} }),
        ),
    );
    vi.stubGlobal("URL", {
      ...URL,
      createObjectURL: vi.fn().mockReturnValue("blob:report"),
      revokeObjectURL: vi.fn(),
    });
    let downloaded = "";
    vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      downloaded = this.download;
    });
    renderPage();

    const button = await screen.findByRole("button", { name: "Download CSV" });
    await waitFor(() =>
      expect((button as HTMLButtonElement).disabled).toBe(false),
    );
    fireEvent.click(button);
    expect(downloaded).toBe("league-fun-kpi-2026-11.csv");
  });

  it("shows an empty month and disables the download", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValue(
          jsonResponse({ month: "2026-10", rows: [], missing: {} }),
        ),
    );
    renderPage();

    expect(
      await screen.findByText("No report rows for this month"),
    ).toBeTruthy();
    expect(
      (
        screen.getByRole("button", {
          name: "Download CSV",
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
  });

  it("offers no month before the launch month", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jsonResponse({
          month: "2026-11",
          launch_month: "2026-10",
          rows: [],
          missing: {},
          recompute: null,
        }),
      ),
    );
    renderPage();
    await screen.findByText("No report rows for this month");
    const select = screen.getByLabelText("Report month") as HTMLSelectElement;
    await waitFor(() => expect(select.options).toHaveLength(2));
    expect(
      Array.from(select.options).some((option) => option.value === "2026-09"),
    ).toBe(false);
  });

  it("confirms and posts the selected recompute range", async () => {
    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, _init?: RequestInit) => {
        if (String(input).endsWith("/admin/reports/recompute")) {
          return new Response(
            JSON.stringify({
              id: "request-id",
              from: "2026-11-01",
              to: "2026-11-11",
              requested_by: "ops",
              requested_at: "2026-11-12T10:00:00Z",
              started_at: null,
              finished_at: null,
              error: "",
            }),
            { status: 202, headers: { "Content-Type": "application/json" } },
          );
        }
        return jsonResponse({
          month: "2026-11",
          rows: [],
          missing: {},
          recompute: null,
        });
      },
    );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    const open = await screen.findByRole("button", {
      name: "Recalculate this month",
    });
    fireEvent.click(open);
    expect(screen.getByText("2026-11-01 to 2026-11-30")).toBeTruthy();
    expect(screen.getByText(/may take several minutes/i)).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", { name: "Start recalculation" }),
    );

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) =>
        String(url).endsWith("/admin/reports/recompute"),
      );
      expect(call?.[1]).toMatchObject({
        method: "POST",
        body: JSON.stringify({ from: "2026-11-01", to: "2026-11-30" }),
      });
    });
  });

  it("shows the active-request message for a 409", async () => {
    const activeRequest = {
      id: "active-request-id",
      from: "2026-11-01",
      to: "2026-11-11",
      requested_by: "other-ops",
      requested_at: "2026-11-12T09:00:00Z",
      started_at: null,
      finished_at: null,
      error: "",
    };
    let dailyCalls = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input).endsWith("/admin/reports/recompute")
          ? new Response(
              JSON.stringify({ error: "A recalculation is already running." }),
              {
                status: 409,
                headers: { "Content-Type": "application/json" },
              },
            )
          : jsonResponse({
              month: "2026-11",
              rows: [],
              missing: {},
              recompute: dailyCalls++ === 0 ? null : activeRequest,
            }),
      ),
    );
    renderPage();
    fireEvent.click(
      await screen.findByRole("button", { name: "Recalculate this month" }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Start recalculation" }),
    );
    expect(
      await screen.findByText("A recalculation is already running."),
    ).toBeTruthy();
    expect(await screen.findByText("Queued")).toBeTruthy();
  });

  it("polls while queued and stops after completion", async () => {
    const queued = {
      id: "request-id",
      from: "2026-11-01",
      to: "2026-11-11",
      requested_by: "ops",
      requested_at: "2026-11-12T09:00:00Z",
      started_at: null,
      finished_at: null,
      error: "",
    };
    const finished = {
      ...queued,
      started_at: "2026-11-12T09:01:00Z",
      finished_at: "2026-11-12T09:02:00Z",
    };
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        jsonResponse({
          month: "2026-11",
          rows: [],
          missing: {},
          recompute: queued,
        }),
      )
      .mockResolvedValue(
        jsonResponse({
          month: "2026-11",
          rows: [],
          missing: {},
          recompute: finished,
        }),
      );
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    expect(await screen.findByText("Queued")).toBeTruthy();
    await vi.advanceTimersByTimeAsync(15_000);
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(2));
    expect(
      await screen.findByText("Finished at 2026-11-12 09:02:00 UTC"),
    ).toBeTruthy();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});
