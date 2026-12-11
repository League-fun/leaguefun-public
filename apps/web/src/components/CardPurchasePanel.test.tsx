import { CardError, StubHostAdapter } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CardPurchasePanel } from "./CardPurchasePanel";

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const OTHER = "0x00000000000000000000000000000000000000bb" as const;
const mock = vi.hoisted(() => ({
  config: { enabled: true, isTestnet: true },
  configFailure: false,
  attempt: null as unknown,
  readError: null as unknown,
  start: vi.fn(),
  refresh: vi.fn(),
  reset: vi.fn(),
  dispose: vi.fn(),
  navigate: vi.fn(),
  auth: {
    ready: true,
    did: "did:privy:test",
    isAuthenticated: true,
    walletAddress: "" as string,
    host: null as unknown,
  },
}));

vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  cardConfigQuery: () => ({
    queryKey: ["card-config"],
    queryFn: async () => {
      if (mock.configFailure) throw new Error("offline");
      return mock.config;
    },
  }),
  createCardFlow: () => ({
    readAttempt: () => {
      if (mock.readError) throw mock.readError;
      return mock.attempt;
    },
    start: mock.start,
    refresh: mock.refresh,
    reset: mock.reset,
    dispose: mock.dispose,
  }),
}));
vi.mock("../host/AuthProvider", () => ({ useAuth: () => mock.auth }));
vi.mock("./CardWidgetFrame", () => ({
  CardWidgetFrame: (props: { onClose: () => void; onFallback: () => void }) => (
    <section aria-label="Pay by card">
      <button type="button" onClick={props.onClose}>
        Close payment
      </button>
      <button type="button" onClick={props.onFallback}>
        Fallback
      </button>
    </section>
  ),
}));
vi.mock("../lib/cardStore", () => ({
  browserCardStore: {},
  openCardPage: (url: string) => mock.navigate(url),
}));

beforeEach(() => {
  vi.clearAllMocks();
  mock.config = { enabled: true, isTestnet: true };
  mock.configFailure = false;
  localStorage.clear();
  mock.attempt = null;
  mock.readError = null;
  const host = new StubHostAdapter({ walletAddress: WALLET });
  mock.auth = {
    ready: true,
    did: "did:privy:test",
    isAuthenticated: true,
    walletAddress: WALLET,
    host,
  };
  mock.refresh.mockResolvedValue(null);
  Object.defineProperty(navigator, "locks", {
    configurable: true,
    value: { request: vi.fn() },
  });
});
afterEach(() => {
  cleanup();
  window.history.replaceState({}, "", "/");
});

function mount() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const ui = (
    <QueryClientProvider client={client}>
      <CardPurchasePanel walletAddress={WALLET} />
    </QueryClientProvider>
  );
  return { ...render(ui), ui, client };
}

describe("card purchase consent and recovery", () => {
  it("offers a config retry without provisioning an account", async () => {
    mock.configFailure = true;
    mount();
    const retry = await screen.findByRole("button", {
      name: "Retry card availability",
    });
    expect(mock.start).not.toHaveBeenCalled();
    mock.configFailure = false;
    fireEvent.click(retry);
    await screen.findByRole("button", { name: "Continue with card" });
  });

  it("offers a purchase to a wallet that cannot sign messages", async () => {
    mock.auth.host = new StubHostAdapter({ walletAddress: WALLET });
    mount();
    await screen.findByRole("button", { name: "Continue with card" });
    expect(screen.queryByText(/sign an ownership message/)).toBeNull();
  });

  it("offers a local discard after a region refusal, with honest copy", async () => {
    mock.start.mockImplementation(async () => {
      mock.attempt = { sessionId: "saved" };
      throw new CardError("unsupported_customer");
    });
    mock.refresh.mockRejectedValue(new CardError("unsupported_customer"));
    mock.reset.mockImplementation(async () => {
      mock.attempt = null;
    });
    mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await screen.findByText(/not available in your region/);
    expect(
      screen.queryByRole("button", {
        name: /Continue with card|Resume card purchase/,
      }),
    ).toBeNull();
    fireEvent.click(
      await screen.findByRole("button", { name: "Discard saved purchase" }),
    );
    await screen.findByText(/does not cancel a payment at Aurea/);
    fireEvent.click(screen.getByRole("button", { name: "Discard purchase" }));
    await waitFor(() =>
      expect(mock.reset).toHaveBeenCalledWith({ force: true }),
    );
    await screen.findByRole("button", { name: "Continue with card" });
    expect(mock.start).toHaveBeenCalledTimes(1);
    expect(mock.navigate).not.toHaveBeenCalled();
  });

  it("names a corrupt saved purchase and lets the player discard it", async () => {
    mock.readError = new CardError("corrupt_attempt");
    mock.reset.mockImplementation(async () => {
      mock.readError = null;
    });
    mount();
    await screen.findByText(/saved card purchase cannot be read/);
    fireEvent.click(
      await screen.findByRole("button", { name: "Discard saved purchase" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Discard purchase" }));
    await screen.findByRole("button", { name: "Continue with card" });
    expect(mock.reset).toHaveBeenCalledWith({ force: true });
    expect(mock.refresh).not.toHaveBeenCalled();
  });

  it("names blocked storage without offering a discard it cannot do", async () => {
    mock.readError = new CardError("storage_unavailable");
    mount();
    await screen.findByText(/Enable browser storage/);
    expect(
      screen.queryByRole("button", { name: "Discard saved purchase" }),
    ).toBeNull();
  });

  it("keeps a status the app does not know checkable and discardable", async () => {
    mock.attempt = { sessionId: "saved" };
    mock.refresh.mockResolvedValue({
      kind: "pending",
      session: { status: "a_status_added_later" },
    });
    mount();
    await screen.findByText(/still processing/);
    expect(
      screen.getByRole("button", { name: "Check purchase status" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Discard saved purchase" }),
    ).toBeTruthy();
  });

  it("starts another purchase after a final failure through the confirmed reset", async () => {
    mock.attempt = { sessionId: "saved" };
    mock.refresh.mockResolvedValue({
      kind: "failed",
      session: { status: "refunded" },
      failureCode: null,
    });
    mock.reset.mockImplementation(async () => {
      mock.attempt = null;
    });
    mount();
    await screen.findByText(/payment was returned to your card/);
    fireEvent.click(
      screen.getByRole("button", { name: "Start another purchase" }),
    );
    await waitFor(() =>
      expect(mock.reset).toHaveBeenCalledWith({ force: false }),
    );
    await screen.findByRole("button", { name: "Continue with card" });
  });

  it("reports another tab holding the purchase and stays retryable", async () => {
    mock.start.mockRejectedValue(new CardError("busy"));
    mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await screen.findByText(/Another tab is using this card purchase/);
    expect(
      screen
        .getByRole("button", { name: "Continue with card" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });

  it("starts one purchase for a double click", async () => {
    let finish = (_: unknown) => {};
    mock.start.mockImplementation(
      () =>
        new Promise((done) => {
          finish = done;
        }),
    );
    mount();
    const button = await screen.findByRole("button", {
      name: "Continue with card",
    });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(mock.start).toHaveBeenCalledTimes(1);
    finish({ result: { kind: "pending", session: {} }, hostedUrl: null });
    await screen.findByText(/still processing/);
  });

  it("opens the payment page through the Farcaster host and reports a refusal", async () => {
    const openUrl = vi.fn().mockRejectedValueOnce(new Error("dismissed"));
    mock.auth.host = Object.assign(mock.auth.host as object, {
      kind: "farcaster",
      openUrl,
    });
    const url = "https://api.aureahub.com/v1/ramp/card/hosted#secret";
    mock.start.mockResolvedValue({
      result: { kind: "payable", session: { status: "initialized" } },
      hostedUrl: url,
    });
    mount();
    await screen.findByText(/payment page opens in your browser/);
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await screen.findByText(/payment page did not open/);
    expect(openUrl).toHaveBeenCalledWith(url);
    expect(mock.navigate).not.toHaveBeenCalled();
    openUrl.mockResolvedValueOnce(undefined);
    fireEvent.click(screen.getByRole("button", { name: "Continue with card" }));
    await waitFor(() => expect(openUrl).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
  });

  it("opens the hosted page in Farcaster even when the session has a widget", async () => {
    const openUrl = vi.fn().mockResolvedValue(undefined);
    mock.auth.host = Object.assign(mock.auth.host as object, {
      kind: "farcaster",
      openUrl,
    });
    const url = "https://api.aureahub.com/v1/ramp/card/hosted#secret";
    mock.start.mockResolvedValue({
      result: { kind: "payable", session: { status: "initialized" } },
      hostedUrl: url,
      widget: { clientSecret: "cos_a_secret_b", publishableKey: "pk_test_x" },
    });
    mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await waitFor(() => expect(openUrl).toHaveBeenCalledWith(url));
    expect(screen.queryByRole("region", { name: "Pay by card" })).toBeNull();
  });

  it("does not provision access or read provider state before explicit consent", async () => {
    mount();
    await screen.findByRole("button", { name: "Continue with card" });
    expect(mock.start).not.toHaveBeenCalled();
    expect(mock.refresh).not.toHaveBeenCalled();
    expect(screen.getByText(/Test mode only/)).toBeTruthy();
  });

  it("opens a hosted page only after consent and never caches its secret link", async () => {
    const url = "https://api.aureahub.com/card-onramp#token=secret";
    mock.start.mockResolvedValue({
      result: { kind: "payable", session: { status: "initialized" } },
      hostedUrl: url,
    });
    const { client } = mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await waitFor(() => expect(mock.navigate).toHaveBeenCalledWith(url));
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain("secret");
  });

  it("mounts the payment widget in place, keeps its secret out of the cache, and checks on close", async () => {
    const url = "https://api.aureahub.com/card-onramp#token=secret";
    mock.start.mockResolvedValue({
      result: { kind: "payable", session: { status: "initialized" } },
      hostedUrl: url,
      widget: { clientSecret: "cos_a_secret_b", publishableKey: "pk_test_x" },
    });
    const { client } = mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await screen.findByRole("region", { name: "Pay by card" });
    expect(mock.navigate).not.toHaveBeenCalled();
    expect(
      JSON.stringify(
        client
          .getQueryCache()
          .getAll()
          .map((query) => query.state.data),
      ),
    ).not.toContain("secret");
    const checks = mock.refresh.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Close payment" }));
    await waitFor(() =>
      expect(mock.refresh.mock.calls.length).toBeGreaterThan(checks),
    );
    expect(screen.queryByRole("region", { name: "Pay by card" })).toBeNull();
  });

  it("falls back to the hosted page when the widget cannot load", async () => {
    const url = "https://api.aureahub.com/card-onramp#token=secret";
    mock.start.mockResolvedValue({
      result: { kind: "payable", session: { status: "initialized" } },
      hostedUrl: url,
      widget: { clientSecret: "cos_a_secret_b", publishableKey: "pk_test_x" },
    });
    mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Fallback" }));
    await waitFor(() => expect(mock.navigate).toHaveBeenCalledWith(url));
  });

  it("suppresses navigation when the wallet changes during provider work", async () => {
    let resolve = (_: unknown) => {};
    mock.start.mockImplementation(
      () =>
        new Promise((done) => {
          resolve = done;
        }),
    );
    const view = mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    mock.auth = { ...mock.auth, walletAddress: OTHER };
    view.rerender(
      <QueryClientProvider client={view.client}>
        <CardPurchasePanel walletAddress={WALLET} />
      </QueryClientProvider>,
    );
    resolve({
      result: { kind: "payable", session: {} },
      hostedUrl: "https://api.aureahub.com/card-onramp#secret",
    });
    await waitFor(() => expect(mock.dispose).toHaveBeenCalled());
    expect(mock.navigate).not.toHaveBeenCalled();
  });

  it("keeps saved purchases readable when new purchases are disabled", async () => {
    mock.config.enabled = false;
    mock.attempt = { sessionId: "saved" };
    mock.refresh.mockResolvedValue({
      kind: "pending",
      session: { status: "fulfillment_processing" },
    });
    mount();
    await screen.findByText("Payment received. USDC delivery is pending.");
    expect(mock.refresh).toHaveBeenCalled();
    expect(mock.start).not.toHaveBeenCalled();
  });

  it("fails closed when Web Locks are unavailable", async () => {
    Object.defineProperty(navigator, "locks", {
      configurable: true,
      value: undefined,
    });
    mount();
    await screen.findByText(/Card purchases are unavailable in this browser/);
    expect(
      screen.queryByRole("button", { name: "Continue with card" }),
    ).toBeNull();
    expect(mock.start).not.toHaveBeenCalled();
  });

  it("keeps an ambiguous failure retryable without claiming payment succeeded", async () => {
    mock.start.mockRejectedValue(new Error("network"));
    mount();
    fireEvent.click(
      await screen.findByRole("button", { name: "Continue with card" }),
    );
    await screen.findByRole("alert");
    expect(screen.queryByText(/USDC delivered/)).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Continue with card" })
        .hasAttribute("disabled"),
    ).toBe(false);
  });
});
