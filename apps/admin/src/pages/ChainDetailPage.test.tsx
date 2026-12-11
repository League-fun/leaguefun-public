import { prepareBaseTransfer } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, expect, it, vi } from "vitest";
import { adminApi } from "../lib/api";
import { chainFixture } from "../test/chainFixture";
import { ChainDetailPage } from "./ChainDetailPage";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it("shows unknown values when the treasury forecast cannot be read", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({
      status: "read_error",
      allocable: null,
      held_open: null,
      forecast_known: false,
      version_matches_deployment: null,
      forecast: [],
      read_errors: ["database snapshot failed"],
    }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chains/eip155%3A8453"]}>
        <Routes>
          <Route path="/chains/:chainKey" element={<ChainDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findAllByText("Unknown")).toHaveLength(3);
  expect(screen.getByText("Forecast unknown")).toBeTruthy();
  expect(
    screen.getByRole("heading", {
      name: "Treasury forecast estimate · next 7 days",
    }),
  ).toBeTruthy();
  expect(screen.getByText(/open failed-fire retries/)).toBeTruthy();
  expect(
    screen.getByText("Could not verify committed deployment"),
  ).toBeTruthy();
  expect(screen.getAllByText(/database snapshot failed/)).not.toHaveLength(0);
  expect(screen.queryByText("Covered")).toBeNull();
  expect(screen.queryByText(/^0(?:\.0+)? USDC$/)).toBeNull();
});

it("opens a deep-linked operation and prepares exact Base calldata", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture(),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={["/chains/eip155%3A8453/ops/top-up-treasury"]}
      >
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByRole("heading", { name: "Base" })).toBeTruthy();
  const guide = screen.getByText("Top up treasury").closest("details");
  expect(guide?.hasAttribute("open")).toBe(true);
  fireEvent.change(screen.getByLabelText("Treasury top-up (USDC)"), {
    target: { value: "330" },
  });
  expect(screen.getAllByText(/0xa9059cbb/).length).toBeGreaterThan(0);
  expect(guide?.textContent).toContain("Safe Transaction Builder JSON");
  expect(guide?.textContent).toContain("transfer.recipient");
  expect(guide?.textContent).toContain(
    "0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB",
  );
  expect(guide?.textContent).toContain("Developers: raw payloads");
  const tx = prepareBaseTransfer(
    "0x1111111111111111111111111111111111111111",
    "0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB",
    330_000_000n,
  );
  expect(
    screen.getByText(`cast send ${tx.to} ${tx.data} --value ${tx.value}`),
  ).toBeTruthy();
  expect(screen.queryByText(/Sign with my wallet/i)).toBeNull();
});

it("prefills a 1,500 USDC sponsorship without a grouping comma", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture(),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={[
          "/chains/eip155%3A8453/ops/sponsor-league?league=93&amount=1500000000&name=Free%20money%20-%20%231",
        ]}
      >
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByDisplayValue("1500")).toBeTruthy();
  expect(screen.getByDisplayValue("93")).toBeTruthy();
  expect(screen.getByText("Atomic units: 1500000000")).toBeTruthy();
  expect(
    screen.getByText(
      (_, node) =>
        node?.tagName === "P" &&
        node.textContent ===
          "Sponsor Free money - #1 with 1500 USDC. If the league is cancelled, you get it back.",
    ),
  ).toBeTruthy();
  const sponsorGuide = screen.getByText("Sponsor a league").closest("details");
  expect(sponsorGuide?.textContent).toContain("approve.spender");
  expect(sponsorGuide?.textContent).toContain(
    "0xc62D6349D3564BD06acE93F1c1Ab6De30eDd85EB",
  );
  const rareGuide = screen.getByText("Rare admin calls").closest("details");
  expect(rareGuide?.querySelector(".bg-bg-deep")).toBeNull();
});

it("does not prepare a Base sponsor transaction for a non-numeric league id", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture(),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={["/chains/eip155%3A8453/ops/sponsor-league"]}
      >
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: "Base" });
  fireEvent.change(screen.getByLabelText("Sponsor amount (USDC)"), {
    target: { value: "150" },
  });
  fireEvent.change(screen.getByLabelText("League ID"), {
    target: { value: "not-a-number" },
  });
  expect(screen.queryByText("Sponsor league")).toBeNull();
});

it("shows the IDL account names and resolved Solana addresses", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({
      key: "solana:devnet",
      family: "solana",
      addresses: [
        { role: "Config PDA", address: "Config111", note: "", check: "match" },
        { role: "Payment mint", address: "Mint111", note: "", check: "match" },
        { role: "Treasury", address: "Treasury111", note: "", check: "match" },
        {
          role: "Token program",
          address: "Token111",
          note: "",
          check: "match",
        },
        {
          role: "Event authority",
          address: "Event111",
          note: "",
          check: "match",
        },
        {
          role: "Program ID",
          address: "Program111",
          note: "",
          check: "unverified",
        },
      ],
    }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={["/chains/solana%3Adevnet/ops/top-up-treasury"]}
      >
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: "Base" });
  fireEvent.change(screen.getByLabelText("Treasury top-up (USDC)"), {
    target: { value: "25" },
  });
  expect(screen.getByText("treasury_vault")).toBeTruthy();
  expect(screen.getByText("Treasury111")).toBeTruthy();
  expect(screen.getAllByText("event_authority").length).toBeGreaterThan(0);
  expect(screen.getAllByText("Program111").length).toBeGreaterThan(0);
  const guide = screen.getByText("Top up treasury").closest("details");
  expect(guide?.textContent).toContain("vault transaction builder");
  expect(
    screen.getAllByText("signer: yes; writable: no").length,
  ).toBeGreaterThan(0);
  expect(guide?.textContent).toContain("Accounts in IDL order");
  expect(guide?.querySelectorAll("button").length).toBeGreaterThan(0);
});

it("leaves a Solana guide empty for an amount beyond u64 instead of crashing", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({ key: "solana:devnet", family: "solana" }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={["/chains/solana%3Adevnet/ops/top-up-treasury"]}
      >
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: "Base" });
  fireEvent.change(screen.getByLabelText("Treasury top-up (USDC)"), {
    target: { value: "20000000000000" },
  });
  expect(screen.getByLabelText("Treasury top-up (USDC)")).toBeTruthy();
  expect(screen.queryByText("fund_treasury instruction data")).toBeNull();
});

it("keeps maintainer upgrade proposals out of Safe batches", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({
      pending_upgrade: {
        implementation: "0x2222222222222222222222222222222222222222",
        data: "0x",
        data_hash: "0xempty",
      },
    }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chains/eip155%3A8453/ops/upgrade"]}>
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  await screen.findByRole("heading", { name: "Base" });
  fireEvent.change(screen.getByLabelText("New implementation"), {
    target: { value: "0x3333333333333333333333333333333333333333" },
  });
  expect(screen.getByText(/Do not import it as a Safe batch/)).toBeTruthy();
  const proposalGuide = screen.getByText("Propose upgrade").closest("details");
  expect(proposalGuide?.textContent).not.toContain(
    "Safe Transaction Builder JSON",
  );
  const approvalGuide = screen
    .getByText("Approve or cancel pending upgrade")
    .closest("details");
  expect(
    approvalGuide?.textContent?.match(/Safe Transaction Builder JSON/g),
  ).toHaveLength(2);
  expect(screen.queryByText(/Download Safe/)).toBeNull();
});

it("links every open sponsorship gap and explains live contract conditions", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({
      paused: true,
      sponsored_leagues: [
        {
          id: "league-one",
          name: "Free money - #1",
          native_reference: "93",
          state: "open",
          requested: "150000000",
          applied: "0",
          missing: "150000000",
          players: 3,
          enrollment_end: "2026-11-06T00:00:00Z",
        },
      ],
    }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chains/eip155%3A8453?tab=sponsorship"]}>
        <Routes>
          <Route path="/chains/:chainKey" element={<ChainDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  const sponsor = await screen.findByRole("link", { name: "Sponsor" });
  expect(sponsor.getAttribute("href")).toContain("league=93");

  cleanup();
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter
        initialEntries={["/chains/eip155%3A8453/ops/sponsor-league"]}
      >
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText(/Live paused state:/)).toBeTruthy();
  expect(
    screen.getByText(/league is Active, uses Merkle settlement/),
  ).toBeTruthy();
});

it("shows funding closed without a sponsor guide link after enrollment", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({
      sponsored_open: 0,
      sponsored_underfunded: 0,
      sponsorship_gap: "0",
      sponsored_leagues: [
        {
          id: "closed-league",
          name: "Closed funding",
          native_reference: "93",
          state: "funding_closed",
          requested: "150000000",
          applied: "0",
          missing: "150000000",
          players: 3,
          enrollment_end: "2026-11-05T00:00:00Z",
        },
      ],
    }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chains/eip155%3A8453?tab=sponsorship"]}>
        <Routes>
          <Route path="/chains/:chainKey" element={<ChainDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Funding closed")).toBeTruthy();
  expect(screen.queryByRole("link", { name: "Sponsor" })).toBeNull();
});

it("renders address badges only from the explicit check state", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({
      addresses: [
        {
          role: "PRO price",
          address: null,
          value: "10000000",
          note: "Atomic USDC",
          check: "match",
        },
        {
          role: "Pending upgrade",
          address: null,
          note: "None proposed",
          check: "unverified",
        },
        {
          role: "Signer",
          address: null,
          note: "Live read failed",
          check: "read_failed",
        },
      ],
    }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chains/eip155%3A8453?tab=addresses"]}>
        <Routes>
          <Route path="/chains/:chainKey" element={<ChainDetailPage />} />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(await screen.findByText("Matches committed")).toBeTruthy();
  expect(screen.getByText("Unverified")).toBeTruthy();
  expect(screen.getByText("Read failed")).toBeTruthy();
  expect(screen.queryByText("Unavailable")).toBeNull();
});

it("renders the Squads program upgrade menu path without mojibake", async () => {
  vi.spyOn(adminApi, "chain").mockResolvedValue({
    ok: true,
    data: chainFixture({ family: "solana", key: "solana:devnet" }),
  });
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={["/chains/solana%3Adevnet/ops/upgrade"]}>
        <Routes>
          <Route
            path="/chains/:chainKey/ops/:op"
            element={<ChainDetailPage />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  expect(
    await screen.findByText("Programs › Upgrade", { exact: false }),
  ).toBeTruthy();
});
