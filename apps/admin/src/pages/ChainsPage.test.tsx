import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { adminApi } from "../lib/api";
import { chainFixture } from "../test/chainFixture";
import { ChainsPage } from "./ChainsPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("lists configured chains and treasury runway", async () => {
  vi.spyOn(adminApi, "chains").mockResolvedValue({
    ok: true,
    data: { chains: [chainFixture()], has_alerts: false },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChainsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Base")).toBeTruthy();
  expect(screen.getByText("Covered 7 days")).toBeTruthy();
  expect(screen.getByText(/sponsor-wallet gap/)).toBeTruthy();
  expect(screen.getByRole("link", { name: /Base/ }).getAttribute("href")).toBe(
    "/chains/eip155%3A8453",
  );
});

it("shows unknown treasury values and the read error", async () => {
  vi.spyOn(adminApi, "chains").mockResolvedValue({
    ok: true,
    data: {
      chains: [
        chainFixture({
          status: "read_error",
          allocable: null,
          held_open: null,
          forecast_known: false,
          read_errors: ["database snapshot failed"],
        }),
      ],
      has_alerts: true,
    },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChainsPage />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findAllByText("Unknown")).not.toHaveLength(0);
  expect(screen.getAllByText(/database snapshot failed/)).not.toHaveLength(0);
  expect(screen.queryByText("Covered 7 days")).toBeNull();
});
