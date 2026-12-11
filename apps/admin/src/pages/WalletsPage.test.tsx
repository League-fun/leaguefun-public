import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WalletsPage } from "./WalletsPage";

/**
 * Covers limit/offset pagination on GET /admin/wallets/unresolved, wired
 * through unresolvedWalletsQuery. Param-building itself is covered in
 * ../lib/api.test.ts — this file is about the page's Previous/Next wiring.
 */

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const PAGE_ONE_ENTRY = {
  privy_user_id: "did:privy:abc123",
  attempts: 2,
  last_attempt_at: null,
  bucket: "no_embedded_wallet",
};

/** total: 120 → two full pages of 50 plus a partial third, at PAGE_SIZE=50. */
function fetchRouter(total = 120) {
  return vi.fn().mockImplementation((input: string) => {
    if (input.startsWith("/api/admin/wallets/unresolved")) {
      return Promise.resolve(
        jsonResponse(200, {
          total,
          buckets: { no_embedded_wallet: total },
          stuck: 7,
          stuck_attempts: 30,
          entries: [PAGE_ONE_ENTRY],
        }),
      );
    }
    return Promise.reject(new Error(`unexpected fetch ${input}`));
  });
}

/** apps/admin has no jest-dom matchers registered — check the DOM directly. */
function isDisabled(el: HTMLElement): boolean {
  return (el as HTMLButtonElement).disabled;
}

function renderWalletsPage() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <WalletsPage />
    </QueryClientProvider>,
  );
}

describe("WalletsPage — pagination", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("requests the first page (offset=0) at the default page size", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderWalletsPage();

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/wallets/unresolved?limit=50&offset=0",
        expect.anything(),
      );
    });
  });

  it("disables Previous on the first page and enables Next when more rows remain", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderWalletsPage();

    await waitFor(() => screen.getByRole("button", { name: "Previous" }));
    expect(isDisabled(screen.getByRole("button", { name: "Previous" }))).toBe(
      true,
    );
    expect(isDisabled(screen.getByRole("button", { name: "Next" }))).toBe(
      false,
    );
  });

  it("advances to the next page on Next, then back on Previous", async () => {
    const fetchMock = fetchRouter();
    vi.stubGlobal("fetch", fetchMock);
    renderWalletsPage();

    await waitFor(() => screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/wallets/unresolved?limit=50&offset=50",
        expect.anything(),
      );
    });
    await waitFor(() =>
      expect(isDisabled(screen.getByRole("button", { name: "Previous" }))).toBe(
        false,
      ),
    );

    fireEvent.click(screen.getByRole("button", { name: "Previous" }));
    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/wallets/unresolved?limit=50&offset=0",
        expect.anything(),
      );
    });
  });

  it("disables Next on the last page", async () => {
    // total: 60 → page one is rows 1-50 (Next enabled), page two is 51-60 (Next disabled).
    const fetchMock = fetchRouter(60);
    vi.stubGlobal("fetch", fetchMock);
    renderWalletsPage();

    await waitFor(() => screen.getByRole("button", { name: "Next" }));
    fireEvent.click(screen.getByRole("button", { name: "Next" }));

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        "/api/admin/wallets/unresolved?limit=50&offset=50",
        expect.anything(),
      );
    });
    await waitFor(() =>
      expect(isDisabled(screen.getByRole("button", { name: "Next" }))).toBe(
        true,
      ),
    );
  });
});

describe("WalletsPage — stuck users", () => {
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it("shows the count of users at or above the attempt threshold", async () => {
    vi.stubGlobal("fetch", fetchRouter());
    renderWalletsPage();

    const label = await screen.findByText(/30\+ attempts:/);
    expect(label.textContent).toBe("30+ attempts: 7");
  });
});
