import type { HostAdapter, HostKind } from "@leaguefun/core";
import { StubHostAdapter } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { HostAdapterProvider } from "../host/HostProvider";
import { MiniAppNotice } from "./MiniAppNotice";

/**
 * The read-only banner.
 *
 * The property under test is not "does a div appear" — it is that the banner
 * and the send path read the SAME answer. A second copy of the chain gate
 * would drift, and the failure mode of drift is a player tapping Join and
 * watching it fail inside the Farcaster host's own sheet with no explanation.
 */

const CHAIN_ID = 31337;

function hostAdapter(overrides: {
  kind: HostKind;
  canTransact: boolean | Promise<boolean>;
}): HostAdapter {
  const adapter = new StubHostAdapter({
    kind: overrides.kind,
    chainId: CHAIN_ID,
  });
  adapter.canTransact = () => Promise.resolve(overrides.canTransact);
  return adapter;
}

const WALLET = "0x9d98000000000000000000000000000000E680" as const;

function tree(
  adapter: HostAdapter,
  queryClient: QueryClient,
  walletAddress: `0x${string}` | null,
) {
  return (
    <QueryClientProvider client={queryClient}>
      <HostAdapterProvider adapter={adapter}>
        <MiniAppNotice walletAddress={walletAddress} />
      </HostAdapterProvider>
    </QueryClientProvider>
  );
}

function renderNotice(
  adapter: HostAdapter,
  walletAddress: `0x${string}` | null = WALLET,
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const view = render(tree(adapter, queryClient, walletAddress));
  return {
    ...view,
    setWallet: (next: `0x${string}` | null) =>
      view.rerender(tree(adapter, queryClient, next)),
  };
}

afterEach(cleanup);

describe("MiniAppNotice", () => {
  it("says the app is read-only when the host wallet can't sign on our chain", async () => {
    // Base Sepolia is the real case: a legal manifest chain that no Farcaster
    // client wallet can sign on.
    renderNotice(hostAdapter({ kind: "farcaster", canTransact: false }));

    const notice = await screen.findByTestId("miniapp-readonly-notice");
    expect(notice.textContent).toMatch(/read-only/i);
    // The way out has to be on screen, or the player is simply stuck.
    expect(notice.textContent).toMatch(/browser/i);
  });

  it("stays silent when the host CAN sign", async () => {
    renderNotice(hostAdapter({ kind: "farcaster", canTransact: true }));

    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-readonly-notice")).toBeNull(),
    );
  });

  it("never appears on the web surface", async () => {
    // On web, `canTransact` is false whenever the player is signed out —
    // which is not what this banner is about, and would show it to everyone.
    const adapter = hostAdapter({ kind: "web", canTransact: false });
    const spy = vi.spyOn(adapter, "canTransact");
    renderNotice(adapter);

    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-readonly-notice")).toBeNull(),
    );
    // Not merely hidden — never asked, so a signed-out web visitor costs no
    // round trip either.
    expect(spy).not.toHaveBeenCalled();
  });

  it("says nothing while the host is still being asked", async () => {
    // A banner that flashes "read-only" for 100ms on every cold load is worse
    // than one that arrives a beat late.
    let settle: (value: boolean) => void = () => {};
    const pending = new Promise<boolean>((resolve) => {
      settle = resolve;
    });
    renderNotice(hostAdapter({ kind: "farcaster", canTransact: pending }));

    expect(screen.queryByTestId("miniapp-readonly-notice")).toBeNull();

    settle(false);
    expect(await screen.findByTestId("miniapp-readonly-notice")).toBeTruthy();
  });

  it("asks the ADAPTER, so it cannot disagree with the send path", async () => {
    const adapter = hostAdapter({ kind: "farcaster", canTransact: false });
    const spy = vi.spyOn(adapter, "canTransact");
    renderNotice(adapter);

    await screen.findByTestId("miniapp-readonly-notice");
    // The same call, with the same chain id, that `sendTransaction` gates on.
    expect(spy).toHaveBeenCalledWith(CHAIN_ID);
  });

  it("asks again when the League.fun wallet loads after the first answer", async () => {
    // The embedded signer's gate is "has the wallet loaded". A "no" cached
    // before it loaded kept the banner over a wallet that signs.
    const adapter = new StubHostAdapter({
      kind: "farcaster",
      chainId: CHAIN_ID,
    });
    let address: `0x${string}` | null = null;
    adapter.canTransact = () => Promise.resolve(address !== null);
    const { setWallet } = renderNotice(adapter, null);

    await screen.findByTestId("miniapp-readonly-notice");

    address = WALLET;
    setWallet(WALLET);
    await waitFor(() =>
      expect(screen.queryByTestId("miniapp-readonly-notice")).toBeNull(),
    );
  });
});
