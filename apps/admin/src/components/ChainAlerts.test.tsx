import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { adminApi } from "../lib/api";
import { chainFixture } from "../test/chainFixture";
import { ChainAlerts } from "./ChainAlerts";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows treasury and signer actions from the chain summary", async () => {
  const chain = chainFixture({
    alerts: [
      {
        kind: "treasury_short",
        level: "critical",
        at: "2026-11-06T00:00:00Z",
        seed: "50000000",
        allocable: "10000000",
        seven_day_total: "80000000",
        minimum_top_up: "70000000",
      },
    ],
  });
  vi.spyOn(adminApi, "chains").mockResolvedValue({
    ok: true,
    data: { chains: [chain], has_alerts: true },
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        <ChainAlerts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Treasury short")).toBeTruthy();
  expect(screen.getByText(/minimum top-up 70.00 USDC/)).toBeTruthy();
  expect(screen.getByText(/100 ops/)).toBeTruthy();
});

it("states when every chain covers the alert window", async () => {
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
        <ChainAlerts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("No chain falls short in the next 7 days."),
  ).toBeTruthy();
});

it("reports an unknown forecast and signer when RPC reads fail", async () => {
  vi.spyOn(adminApi, "chains").mockResolvedValue({
    ok: true,
    data: {
      chains: [
        chainFixture({
          status: "read_error",
          forecast_known: false,
          read_errors: ["Base RPC is unavailable"],
          signer: {
            ...chainFixture().signer,
            configured: false,
            level: "unknown",
          },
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
        <ChainAlerts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Could not read Base/)).toBeTruthy();
  expect(screen.getByText("Forecast unknown")).toBeTruthy();
  expect(screen.getByText("Unknown")).toBeTruthy();
  expect(
    screen.queryByText("No chain falls short in the next 7 days."),
  ).toBeNull();
});

it("keeps a known forecast when only an address read fails", async () => {
  vi.spyOn(adminApi, "chains").mockResolvedValue({
    ok: true,
    data: {
      chains: [
        chainFixture({
          status: "read_error",
          forecast_known: true,
          read_errors: ["Admin role read failed"],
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
        <ChainAlerts />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Read error")).toBeTruthy();
  expect(screen.queryByText("Forecast unknown")).toBeNull();
  expect(screen.getByText(/treasury forecast is still known/)).toBeTruthy();
});
