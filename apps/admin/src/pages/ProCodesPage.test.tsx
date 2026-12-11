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
import type { ProCode, ProCodeBatchSummary } from "../lib/api";
import { proCodeLink, proCodesToCsv } from "../lib/csv";
import { batchIssue } from "../lib/proCodes";
import { ProCodesPage } from "./ProCodesPage";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function code(overrides: Partial<ProCode>): ProCode {
  return {
    code: "PRO-AAAAA-AAAAA",
    batch_id: "b1",
    batch_label: "CCG contest",
    status: "free",
    created_by: "ops@league.fun",
    created_at: "2026-11-26T10:00:00Z",
    redeemed_by: null,
    redeemed_username: null,
    redeemed_at: null,
    revoked_by: null,
    revoked_at: null,
    ...overrides,
  };
}

const FREE = code({});
const USED = code({
  code: "PRO-BBBBB-BBBBB",
  status: "redeemed",
  redeemed_by: "did:privy:winner",
  redeemed_username: "winner",
  redeemed_at: "2026-11-27T09:30:00Z",
});
const OTHER = code({
  code: "PRO-CCCCC-CCCCC",
  batch_id: "b2",
  batch_label: "Discord giveaway",
  status: "revoked",
  revoked_by: "ops@league.fun",
  revoked_at: "2026-11-27T11:00:00Z",
});

const BATCHES: ProCodeBatchSummary[] = [
  {
    batch_id: "b1",
    batch_label: "CCG contest",
    created_at: "2026-11-26T10:00:00Z",
    total: 2,
    free: 1,
    redeemed: 1,
    revoked: 0,
  },
  {
    batch_id: "b2",
    batch_label: "Discord giveaway",
    created_at: "2026-11-25T10:00:00Z",
    total: 1,
    free: 0,
    redeemed: 0,
    revoked: 1,
  },
];

/** Answers the batch counts and one page of codes; `other` gets the rest. */
function stubCodesApi(
  codes: ProCode[],
  total = codes.length,
  other?: (url: string, init?: RequestInit) => Response | undefined,
) {
  const fetchMock = vi.fn((url: string, init?: RequestInit) => {
    const answer = other?.(url, init);
    if (answer) return Promise.resolve(answer);
    if (url === "/api/admin/pro-codes/batches") {
      return Promise.resolve(jsonResponse(200, BATCHES));
    }
    if (url.startsWith("/api/admin/pro-codes?")) {
      return Promise.resolve(jsonResponse(200, { total, codes }));
    }
    return Promise.resolve(jsonResponse(404, { error: "not stubbed" }));
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ProCodesPage />
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("batchIssue", () => {
  it.each([
    [0, "x", /from 1 to 500/],
    [501, "x", /from 1 to 500/],
    [2.5, "x", /from 1 to 500/],
    [5, "  ", /Name the campaign/],
    [5, "x".repeat(81), /80 characters/],
  ])("refuses %s codes named %j", (count, label, issue) => {
    expect(batchIssue(count, label)).toMatch(issue);
  });

  it("accepts a preset and a custom size", () => {
    expect(batchIssue(20, "CCG")).toBeNull();
    expect(batchIssue(137, "CCG")).toBeNull();
  });
});

describe("proCodesToCsv", () => {
  it("writes the contest link and keeps a formula-like label as text", () => {
    const csv = proCodesToCsv(
      [code({ batch_label: "=HYPERLINK(1)" })],
      "https://league.fun/",
    );
    const [, row] = csv.split("\r\n");
    expect(row).toContain("https://league.fun/redeem?code=PRO-AAAAA-AAAAA");
    expect(row).toContain("'=HYPERLINK(1)");
  });

  it("builds the redeem link on the player app", () => {
    expect(proCodeLink("https://test.league.fun", "PRO-AAAAA-AAAAA")).toBe(
      "https://test.league.fun/redeem?code=PRO-AAAAA-AAAAA",
    );
  });
});

describe("ProCodesPage", () => {
  it("shows when a code was redeemed and by whom", async () => {
    stubCodesApi([FREE, USED, OTHER]);
    renderPage();

    const row = await screen.findByTestId("pro-code-PRO-BBBBB-BBBBB");
    expect(within(row).getByText("Redeemed")).toBeTruthy();
    expect(within(row).getByText(/by winner/)).toBeTruthy();
    // Only an unused code can be revoked.
    expect(within(row).queryByRole("button", { name: "Revoke" })).toBeNull();
    expect(
      within(screen.getByTestId("pro-code-PRO-AAAAA-AAAAA")).getByRole(
        "button",
        { name: "Revoke" },
      ),
    ).toBeTruthy();
  });

  it("generates a batch of the chosen size and shows its codes", async () => {
    const fetchMock = stubCodesApi([], 0, (url, init) => {
      if (url === "/api/admin/pro-codes" && init?.method === "POST") {
        expect(JSON.parse(String(init.body))).toEqual({
          count: 20,
          label: "CCG contest",
        });
        return jsonResponse(201, {
          batch_id: "b1",
          label: "CCG contest",
          codes: [FREE],
        });
      }
      return undefined;
    });
    renderPage();

    fireEvent.change(screen.getByLabelText("Campaign"), {
      target: { value: " CCG contest " },
    });
    fireEvent.click(screen.getByRole("button", { name: "20" }));
    fireEvent.click(screen.getByRole("button", { name: "Generate 20 codes" }));

    const codes = await screen.findByTestId("new-batch-codes");
    expect(codes.textContent).toContain("PRO-AAAAA-AAAAA");
    expect(codes.textContent).toContain("/redeem?code=PRO-AAAAA-AAAAA");
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.filter(([, init]) => init?.method === "POST"),
      ).toHaveLength(1),
    );
  });

  it("revokes an unused code only after the confirmation", async () => {
    const fetchMock = stubCodesApi([FREE], 1, (url, init) => {
      if (url === "/api/admin/pro-codes/PRO-AAAAA-AAAAA/revoke") {
        expect(init?.method).toBe("POST");
        return jsonResponse(200, { ...FREE, status: "revoked" });
      }
      return undefined;
    });
    renderPage();

    fireEvent.click(
      within(await screen.findByTestId("pro-code-PRO-AAAAA-AAAAA")).getByRole(
        "button",
        { name: "Revoke" },
      ),
    );
    expect(
      fetchMock.mock.calls.some(([url]) => String(url).endsWith("/revoke")),
    ).toBe(false);
    fireEvent.click(
      within(await screen.findByRole("dialog")).getByRole("button", {
        name: "Revoke",
      }),
    );
    await waitFor(() =>
      expect(
        fetchMock.mock.calls.some(([url]) => String(url).endsWith("/revoke")),
      ).toBe(true),
    );
  });

  it("counts each batch on the server and pages the codes", async () => {
    const fetchMock = stubCodesApi([FREE], 120);
    renderPage();

    // The batch counts come from the server, not from the loaded page.
    const table = await screen.findByRole("table");
    expect(within(table).getByText("Discord giveaway")).toBeTruthy();
    expect(await screen.findByText("Showing 1–50 of 120")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Previous" })).toHaveProperty(
      "disabled",
      true,
    );

    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(await screen.findByText("Showing 51–100 of 120")).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("limit=50&offset=50"),
      ),
    ).toBe(true);

    // A new filter goes back to page one and reaches the server.
    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "winner" },
    });
    expect(await screen.findByText("Showing 1–50 of 120")).toBeTruthy();
    expect(
      fetchMock.mock.calls.some(([url]) =>
        String(url).includes("offset=0&q=winner"),
      ),
    ).toBe(true);
  });

  // While a new search loads, the rows on screen are the last search's. The
  // export reads the new search, so it must not run against rows it does
  // not match.
  it("holds the export and paging while a new search loads", async () => {
    const fetchMock = vi.fn((url: string) => {
      if (url === "/api/admin/pro-codes/batches") {
        return Promise.resolve(jsonResponse(200, BATCHES));
      }
      if (url.includes("q=winner")) return new Promise<Response>(() => {});
      if (url.startsWith("/api/admin/pro-codes?")) {
        return Promise.resolve(
          jsonResponse(200, { total: 120, codes: [FREE] }),
        );
      }
      return Promise.resolve(jsonResponse(404, { error: "not stubbed" }));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderPage();

    const download = await screen.findByRole("button", {
      name: "Download 120 as CSV",
    });
    expect(download).toHaveProperty("disabled", false);
    fireEvent.change(screen.getByLabelText("Search"), {
      target: { value: "winner" },
    });

    expect(
      screen.getByRole("button", { name: "Download 120 as CSV" }),
    ).toHaveProperty("disabled", true);
    expect(screen.getByRole("button", { name: "Next" })).toHaveProperty(
      "disabled",
      true,
    );
  });
});
