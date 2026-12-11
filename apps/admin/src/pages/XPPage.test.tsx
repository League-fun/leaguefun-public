import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { GrantForm, grantBodyOf } from "./XPPage";

function jsonResponse(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

function renderGrantForm() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <GrantForm />
    </QueryClientProvider>,
  );
}

function grantBodies(fetchMock: ReturnType<typeof vi.fn>): {
  grant_id: string;
  all_users?: boolean;
}[] {
  return fetchMock.mock.calls
    .filter(([url]) => url === "/api/admin/xp/grants")
    .map(([, init]) => JSON.parse((init as RequestInit).body as string));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("grantBodyOf", () => {
  const base = { userId: "did:privy:a", allUsers: false, xp: "10", note: "" };

  it.each([
    ["XP of 0", { xp: "0" }],
    ["XP under the ledger's unit", { xp: "0.00001" }],
    ["XP over the cap", { xp: "1000000001" }],
    ["no XP", { xp: " " }],
    ["no target", { userId: " " }],
  ])("refuses %s", (_, change) => {
    expect("problem" in grantBodyOf({ ...base, ...change }, "g")).toBe(true);
  });

  it("sends one target, and accepts the ledger's unit", () => {
    expect(grantBodyOf({ ...base, userId: " did:privy:a " }, "g")).toEqual({
      body: { grant_id: "g", user_id: "did:privy:a", xp: 10, note: "" },
    });
    expect(grantBodyOf({ ...base, allUsers: true }, "g")).toEqual({
      body: { grant_id: "g", all_users: true, xp: 10, note: "" },
    });
    expect("body" in grantBodyOf({ ...base, xp: "0.0001" }, "g")).toBe(true);
  });
});

describe("GrantForm", () => {
  it("sends the same grant ID again after a failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValueOnce(jsonResponse(200, { grant_id: "x", paid: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    renderGrantForm();

    fireEvent.change(screen.getByLabelText("Player"), {
      target: { value: "did:privy:a" },
    });
    fireEvent.change(screen.getByLabelText("XP"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await screen.findByText(/Grant failed/);
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await screen.findByText("Paid 1 player.");

    const [first, second] = grantBodies(fetchMock);
    expect(first?.grant_id).toBeTruthy();
    expect(second?.grant_id).toBe(first?.grant_id);
  });

  it("sends one request for a double click", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { grant_id: "x", paid: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    renderGrantForm();

    fireEvent.change(screen.getByLabelText("Player"), {
      target: { value: "did:privy:a" },
    });
    fireEvent.change(screen.getByLabelText("XP"), { target: { value: "2" } });
    const button = screen.getByRole("button", { name: "Grant" });
    fireEvent.click(button);
    fireEvent.click(button);
    await screen.findByText("Paid 1 player.");
    expect(grantBodies(fetchMock)).toHaveLength(1);
  });

  it("sends a new grant ID when the player changes after a failure", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValueOnce(jsonResponse(500, { error: "boom" }))
      .mockResolvedValueOnce(jsonResponse(200, { grant_id: "x", paid: 1 }));
    vi.stubGlobal("fetch", fetchMock);
    renderGrantForm();

    fireEvent.change(screen.getByLabelText("Player"), {
      target: { value: "did:privy:a" },
    });
    fireEvent.change(screen.getByLabelText("XP"), { target: { value: "25" } });
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await screen.findByText(/Grant failed/);
    fireEvent.change(screen.getByLabelText("Note"), {
      target: { value: "typo" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await waitFor(() => expect(grantBodies(fetchMock)).toHaveLength(2));
    await screen.findByText(/Grant failed/);
    fireEvent.change(screen.getByLabelText("Player"), {
      target: { value: "did:privy:b" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    await screen.findByText("Paid 1 player.");

    const [first, noteOnly, otherPlayer] = grantBodies(fetchMock);
    expect(noteOnly?.grant_id).toBe(first?.grant_id);
    expect(otherPlayer?.grant_id).not.toBe(first?.grant_id);
  });

  it("asks before a grant to every player", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValue(jsonResponse(200, { grant_id: "x", paid: 40 }));
    vi.stubGlobal("fetch", fetchMock);
    renderGrantForm();

    fireEvent.click(screen.getByRole("switch", { name: "All players" }));
    fireEvent.change(screen.getByLabelText("XP"), { target: { value: "50" } });
    fireEvent.click(screen.getByRole("button", { name: "Grant" }));
    expect(grantBodies(fetchMock)).toHaveLength(0);

    fireEvent.click(
      await screen.findByRole("button", { name: "Grant to every player" }),
    );
    await waitFor(() => expect(grantBodies(fetchMock)).toHaveLength(1));
    expect(grantBodies(fetchMock)[0]?.all_users).toBe(true);
  });
});
