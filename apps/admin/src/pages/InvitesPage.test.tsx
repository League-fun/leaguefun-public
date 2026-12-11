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
import type { InviteVoid } from "../lib/api";
import { InvitesPage } from "./InvitesPage";
import { RepostPostPanel } from "./RepostPostPanel";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderWithClient(node: React.ReactNode) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
  );
}

const VOID: InviteVoid = {
  friend_user_id: "did:privy:friend",
  friend_username: "fede",
  inviter_user_id: "did:privy:inviter",
  inviter_username: "gino",
  reason: "same_funder",
  evidence: { funder: "0x3333333333333333333333333333333333333333" },
  voided_at: "2026-11-21T10:00:00Z",
  overridden_at: null,
  overridden_by: "",
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("InvitesPage", () => {
  it("lists a void invite and approves it only after the confirmation", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/admin/invites?status=void") {
        return Promise.resolve(jsonResponse(200, [VOID]));
      }
      if (url === "/api/admin/invites/did%3Aprivy%3Afriend/approve") {
        expect(init?.method).toBe("POST");
        return Promise.resolve(
          jsonResponse(200, { inviter_user_id: "did:privy:inviter", xp: 100 }),
        );
      }
      return Promise.resolve(jsonResponse(404, { error: url }));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithClient(<InvitesPage />);

    const row = await screen.findByTestId("invite-did:privy:friend");
    expect(within(row).getByText("gino invited fede")).toBeTruthy();
    expect(within(row).getByText("Same funding source")).toBeTruthy();
    expect(row.textContent).toContain("0x3333");

    fireEvent.click(within(row).getByRole("button", { name: "Approve" }));
    const approveCalls = () =>
      fetchMock.mock.calls.filter(([url]) => String(url).endsWith("/approve"));
    expect(approveCalls()).toHaveLength(0);
    const pay = screen.getByRole("button", { name: "Approve and pay" });
    // A double click sends one approval.
    fireEvent.click(pay);
    fireEvent.click(pay);
    await waitFor(() => expect(approveCalls()).toHaveLength(1));
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: "Approve and pay" }),
      ).toBeNull(),
    );
    expect(approveCalls()).toHaveLength(1);
  });

  it("names the list it shows", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(jsonResponse(200, []))),
    );
    renderWithClient(<InvitesPage />);
    expect(await screen.findByText("Invites in review")).toBeTruthy();
    fireEvent.click(screen.getByRole("switch", { name: "Show approved" }));
    expect(await screen.findByText("Approved invites")).toBeTruthy();
  });
});

describe("RepostPostPanel", () => {
  it("shows the current post and sets a new one", async () => {
    const fetchMock = vi.fn((url: string, init?: RequestInit) => {
      if (url === "/api/admin/repost-post" && init?.method === "PUT") {
        return Promise.resolve(
          jsonResponse(200, {
            post: {
              tweet_id: "2",
              url: "https://x.com/Leaguedotfun/status/2",
              source: "admin",
              activated_at: "2026-11-21T11:00:00Z",
              set_by: "ops@league.fun",
            },
          }),
        );
      }
      return Promise.resolve(
        jsonResponse(200, {
          post: {
            tweet_id: "1",
            url: "https://x.com/Leaguedotfun/status/1",
            source: "auto",
            activated_at: "2026-11-21T10:00:00Z",
            set_by: "",
          },
        }),
      );
    });
    vi.stubGlobal("fetch", fetchMock);
    renderWithClient(<RepostPostPanel />);

    expect(
      await screen.findByText("https://x.com/Leaguedotfun/status/1"),
    ).toBeTruthy();
    expect(screen.getByText(/Found by the scheduler/)).toBeTruthy();
    fireEvent.change(screen.getByLabelText("Post link"), {
      target: { value: " https://x.com/Leaguedotfun/status/2 " },
    });
    fireEvent.click(screen.getByRole("button", { name: "Set post" }));

    expect(
      await screen.findByText("https://x.com/Leaguedotfun/status/2"),
    ).toBeTruthy();
    const put = fetchMock.mock.calls.find(([, i]) => i?.method === "PUT");
    expect(JSON.parse(String(put?.[1]?.body))).toEqual({
      url: "https://x.com/Leaguedotfun/status/2",
    });
  });
});
