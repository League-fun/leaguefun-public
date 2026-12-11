import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RedeemPage } from "./RedeemPage";

function stubRedeem(status: number, body: unknown) {
  const fetch = vi.fn(() =>
    Promise.resolve({
      ok: status < 400,
      status,
      json: () => Promise.resolve(body),
      text: () => Promise.resolve(""),
    }),
  );
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

function renderAt(url: string) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[url]}>
        <RedeemPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("RedeemPage", () => {
  it("fills the field from a contest link's ?code=", () => {
    stubRedeem(200, {});
    renderAt("/redeem?code=PRO-ABCDE-12345");
    expect((screen.getByLabelText("PRO code") as HTMLInputElement).value).toBe(
      "PRO-ABCDE-12345",
    );
  });

  it("shows the congrats state once the code is redeemed", async () => {
    const fetch = stubRedeem(200, {
      code: "PRO-ABCDE-12345",
      claimed_badge: "pro",
      referral_code: "ABCD2345",
    });
    renderAt("/redeem?code=pro-abcde-12345");

    fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));

    expect(await screen.findByText("You are now PRO!")).toBeTruthy();
    expect(screen.getByText("PRO-ABCDE-12345")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Play a league" })).toBeTruthy();
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["code_not_found", 404, /can't find that code/],
    ["code_revoked", 409, /no longer valid/],
    ["already_pro", 409, /already permanent/],
  ])("explains %s", async (code, status, copy) => {
    stubRedeem(status, { error: code });
    renderAt("/redeem?code=PRO-ABCDE-12345");

    fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));

    expect(await screen.findByText(copy)).toBeTruthy();
  });
});
