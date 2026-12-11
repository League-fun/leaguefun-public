import { HostTxError, StubHostAdapter } from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { decodeFunctionData, erc20Abi } from "viem";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { BuyProModal } from "./BuyProModal";

/**
 * The purchase modal from the outside: the price is the contract's, the two
 * transactions go through the HostAdapter in order after the backend init, and
 * an ambiguous buy failure never grows a "buy again" button, because buyPRO
 * resent is PRO bought twice at full price.
 */

const WALLET = "0x00000000000000000000000000000000000000aa" as const;
const GATEWAY = "0x1111111111111111111111111111111111111111" as const;
const USDC = "0x2222222222222222222222222222222222222222" as const;
const PRICE = "10000000"; // 10.00 USDC

const chainMock = vi.hoisted(() => ({
  allowances: [0n] as bigint[],
  paused: false,
  balance: 10_000_000n,
  price: 10_000_000n,
}));

vi.mock("../lib/chain", () => ({
  publicClient: {
    readContract: (args: { functionName: string }) => {
      switch (args.functionName) {
        case "proPrice":
          return Promise.resolve(chainMock.price);
        case "paymentToken":
          return Promise.resolve("0x2222222222222222222222222222222222222222");
        case "paused":
          return Promise.resolve(chainMock.paused);
        case "balanceOf":
          return Promise.resolve(chainMock.balance);
        case "allowance":
          return Promise.resolve(
            chainMock.allowances.length > 1
              ? chainMock.allowances.shift()
              : chainMock.allowances[0],
          );
        default:
          return Promise.reject(new Error(`unexpected ${args.functionName}`));
      }
    },
    getChainId: () => Promise.resolve(31337),
    getCode: () => Promise.resolve("0x"),
  },
  gatewayAddress: "0x1111111111111111111111111111111111111111",
  usdcAddress: "0x2222222222222222222222222222222222222222",
  chainConfigured: true,
  explorerTxUrl: (hash: string) => `https://scan.test/tx/${hash}`,
  explorerAddressUrl: () => null,
}));

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

/** Fetch stub recording calls, so init-before-send ordering is assertable. */
function stubApi(
  overrides: {
    init?: { status: number; error: string };
    initAmount?: string;
    redeem?: { status: number; body: unknown };
  } = {},
) {
  const initFailure = overrides.init;
  const calls: { method: string; path: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push({
        method,
        path,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      if (path === "/pro/price") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              price: PRICE,
              price_decimal: "10.00",
              token_decimals: 6,
            }),
          text: () => Promise.resolve(""),
        });
      }
      if (path === "/pro/redeem" && overrides.redeem) {
        const { status, body } = overrides.redeem;
        return Promise.resolve({
          ok: status < 400,
          status,
          json: () => Promise.resolve(body),
          text: () => Promise.resolve(""),
        });
      }
      if (path === "/card/config") {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve({ enabled: true, isTestnet: true }),
          text: () => Promise.resolve(""),
        });
      }
      if (path === "/pro/purchase/init") {
        if (initFailure) {
          return Promise.resolve({
            ok: false,
            status: initFailure.status,
            json: () => Promise.resolve({ error: initFailure.error }),
            text: () => Promise.resolve(""),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () =>
            Promise.resolve({
              amount: overrides.initAmount ?? PRICE,
              gateway_address: GATEWAY,
              token_address: USDC,
            }),
          text: () => Promise.resolve(""),
        });
      }
      return Promise.resolve({
        ok: false,
        status: 404,
        json: () => Promise.resolve({ error: `no stub for ${path}` }),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

function renderModal() {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <MemoryRouter>
          <BuyProModal open onClose={() => {}} />
        </MemoryRouter>
      </ToastProvider>
    </QueryClientProvider>,
  );
}

function signIn(): StubHostAdapter {
  const host = new StubHostAdapter({
    did: "did:privy:me",
    authToken: "token",
    walletAddress: WALLET,
    chainId: 31337,
  });
  authSession.host = host;
  return host;
}

beforeEach(() => {
  authSession.reset({ walletAddress: WALLET });
  chainMock.allowances = [0n];
  chainMock.paused = false;
  chainMock.balance = 10_000_000n;
  chainMock.price = 10_000_000n;
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("BuyProModal", () => {
  it("refuses to sign when the price moved after the player saw it", async () => {
    // Our wallet signs with no Privy prompt, so the button's price is the
    // only confirmation of the charge.
    const host = signIn();
    const calls = stubApi({ initAmount: "20000000" });
    renderModal();

    fireEvent.click(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    );

    expect(await screen.findByText("The price changed")).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
    // The price on screen refreshes, so the next press shows the new charge.
    await waitFor(() =>
      expect(
        calls.filter((call) => call.path === "/pro/price").length,
      ).toBeGreaterThan(1),
    );
  });

  it("prices the button from the contract via /pro/price — never a constant", async () => {
    signIn();
    stubApi();
    renderModal();

    expect(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    ).toBeTruthy();
    expect(screen.getByText("One-time price")).toBeTruthy();
  });

  it("inits with the sending wallet FIRST, then approves, then buys", async () => {
    const host = signIn();
    const calls = stubApi();
    renderModal();

    fireEvent.click(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    );

    await waitFor(() => {
      expect(host.sentTransactions).toHaveLength(2);
    });

    // The backend row must exist before any tx, or the ProBought event has
    // nothing to attribute the purchase to.
    const init = calls.find((call) => call.path === "/pro/purchase/init");
    expect(init?.method).toBe("POST");
    expect(init?.body).toEqual({ wallet_address: WALLET });

    const [approve, buy] = host.sentTransactions;
    expect(approve?.to).toBe(USDC);
    const approveData = decodeFunctionData({
      abi: erc20Abi,
      data: approve?.data as `0x${string}`,
    });
    expect(approveData.args).toEqual([GATEWAY, 10_000_000n]);
    expect(buy?.to).toBe(GATEWAY);
    expect(buy?.intent?.title).toBe("Buy PRO for 10.00 USDC");

    // The copy has to name both phases: paid on-chain now, badge when the
    // indexer catches up.
    expect(await screen.findByText("Paid")).toBeTruthy();
    expect(screen.getByText(/indexer sees the transaction/)).toBeTruthy();
    const txLink = screen.getByRole("link", { name: "View transaction" });
    expect(txLink.getAttribute("href")).toMatch(/^https:\/\/scan\.test\/tx\//);
  });

  it("celebrates a successful purchase with the congrats card — reusing this flow, not a fork", async () => {
    signIn();
    stubApi();
    renderModal();

    fireEvent.click(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    );

    // The same modal's title flips to the celebration: no second dialog.
    expect(await screen.findByText("Congrats!")).toBeTruthy();
    expect(screen.getAllByRole("dialog")).toHaveLength(1);

    const badgeArt = screen.getByAltText("PRO badge") as HTMLImageElement;
    expect(badgeArt.src).toContain("/pro-badge-congrats.svg");

    // The multiplier is BADGE_LADDER's, never a literal in the copy.
    expect(
      screen.getByText(/you'll earn ×2\.0 XP on every paid league/i),
    ).toBeTruthy();
    expect(screen.getByText(/reserve slots on scheduled leagues/)).toBeTruthy();

    // The congrats card is additive: the transaction details stay.
    expect(screen.getByText("Paid")).toBeTruthy();
  });

  it("sends a doomed purchase nowhere when the balance is short, and offers the address here", async () => {
    const host = signIn();
    chainMock.balance = 1_000_000n;
    stubApi();
    renderModal();

    fireEvent.click(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    );

    expect(await screen.findByText("Not enough USDC")).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
    // The remedy is in the dialog, not behind a route change: this modal
    // opens over the draft screen, whose lineup is component state.
    const dialog = screen.getByRole("dialog");
    expect(
      within(dialog).queryByRole("link", { name: "Deposit USDC" }),
    ).toBeNull();
    // The profile's deposit chooser, network step included: PRO is not tied
    // to one chain.
    expect(
      within(dialog)
        .getByRole("button", { name: /^Solana/ })
        .getAttribute("aria-disabled"),
    ).toBe("true");
    fireEvent.click(within(dialog).getByRole("button", { name: "Base" }));
    fireEvent.click(
      await within(dialog).findByRole("button", { name: /^USDC on Base/ }),
    );
    expect(within(dialog).getByText(WALLET)).toBeTruthy();
    expect(
      within(dialog).getByRole("button", { name: "Copy address" }),
    ).toBeTruthy();
    fireEvent.click(
      within(dialog).getByRole("button", { name: "Back to deposit options" }),
    );
    // The card pays inside this dialog; a link away would drop the lineup.
    fireEvent.click(within(dialog).getByRole("button", { name: /^Card/ }));
    expect(
      await within(dialog).findByRole("region", { name: "Buy USDC with card" }),
    ).toBeTruthy();
    expect(within(dialog).queryByRole("link", { name: /wallet/i })).toBeNull();
  });

  it("NEVER offers a re-buy after an unproven timed-out purchase (PR #23)", async () => {
    const host = signIn();
    // Approve succeeds, the buy times out, and the verify re-read still shows
    // the full allowance, so the buy may be in the mempool. The allowance list
    // is the preflight read 0 then the verify read PRICE, set by the approve
    // and not consumed.
    chainMock.allowances = [0n, 10_000_000n];
    const original = host.sendTransaction.bind(host);
    let sends = 0;
    host.sendTransaction = (tx) => {
      sends += 1;
      if (sends === 2) {
        return Promise.reject(new HostTxError("timeout", "wallet timed out"));
      }
      return original(tx);
    };
    stubApi();
    renderModal();

    const buyButton = await screen.findByRole("button", {
      name: "Buy for 10.00 USDC",
    });
    fireEvent.click(buyButton);

    expect(await screen.findByText("Still confirming")).toBeTruthy();
    expect(
      screen.getByText("Don't buy again — check back shortly"),
    ).toBeTruthy();
    // A resend is a second full-price purchase, so the submit stays dead.
    expect((buyButton as HTMLButtonElement).disabled).toBe(true);
    expect(sends).toBe(2);
  });

  it("says nothing was sent, with a live retry, after a warm-up timeout", async () => {
    const host = signIn();
    // Same reads as the test above: the verify re-read still shows the full
    // allowance, so the buy never landed — but the failure proves
    // pre-broadcast, so the verdict is retryable rather than cautious.
    chainMock.allowances = [0n, 10_000_000n];
    const original = host.sendTransaction.bind(host);
    let sends = 0;
    host.sendTransaction = (tx) => {
      sends += 1;
      if (sends === 2) {
        return Promise.reject(
          new HostTxError(
            "timeout",
            "POST /api/v1/wallets/authenticate timed out",
          ),
        );
      }
      return original(tx);
    };
    stubApi();
    renderModal();

    const buyButton = await screen.findByRole("button", {
      name: "Buy for 10.00 USDC",
    });
    fireEvent.click(buyButton);

    expect(await screen.findByText("Still confirming")).toBeTruthy();
    expect(screen.getByText(/Nothing was sent/)).toBeTruthy();
    expect(
      screen.queryByText("Don't buy again — check back shortly"),
    ).toBeNull();
    expect((buyButton as HTMLButtonElement).disabled).toBe(false);
    expect(sends).toBe(2);
  });

  it("explains a wallet the account doesn't own, without inviting a retry", async () => {
    // Init answers 403 wallet_not_owned when it names a wallet the signed-in
    // DID does not own. The kind exists so the copy can name the remedy
    // instead of offering a retry that refuses identically.
    const host = signIn();
    stubApi({ init: { status: 403, error: "wallet_not_owned" } });
    renderModal();

    const buyButton = await screen.findByRole("button", {
      name: "Buy for 10.00 USDC",
    });
    fireEvent.click(buyButton);

    expect(
      await screen.findByText("That wallet isn't linked to your account"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Sign in with the wallet you want to pay with/),
    ).toBeTruthy();
    // Refused at init: no signature asked, nothing charged.
    expect(host.sentTransactions).toHaveLength(0);
    // The same wallet can only be refused again.
    expect((buyButton as HTMLButtonElement).disabled).toBe(true);
    // The mempool-ambiguity warning belongs to possibly-broadcast sends, not
    // to a refusal that happened before anything was sent.
    expect(
      screen.queryByText("Don't buy again — check back shortly"),
    ).toBeNull();
  });

  it("explains a paused contract before asking for any signature", async () => {
    const host = signIn();
    chainMock.paused = true;
    stubApi();
    renderModal();

    fireEvent.click(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    );

    expect(await screen.findByText("Purchases are paused")).toBeTruthy();
    expect(host.sentTransactions).toHaveLength(0);
  });

  it("lets a Farcaster account on the web buy with its League.fun wallet", async () => {
    signIn();
    authSession.farcaster = FARCASTER_ACCOUNT;
    stubApi();
    renderModal();

    expect(
      await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
    ).toBeTruthy();
    expect(screen.queryByText(/mini app/)).toBeNull();
  });

  describe("Have a PRO code?", () => {
    it("redeems a code in place and sends nothing on-chain", async () => {
      const host = signIn();
      const calls = stubApi({
        redeem: {
          status: 200,
          body: {
            code: "PRO-ABCDE-12345",
            claimed_badge: "pro",
            referral_code: "ABCD2345",
          },
        },
      });
      renderModal();

      fireEvent.click(
        await screen.findByRole("button", { name: "Have a PRO code?" }),
      );
      fireEvent.change(screen.getByLabelText("PRO code"), {
        target: { value: "pro abcde 12345" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));

      expect(await screen.findByText("You are now PRO!")).toBeTruthy();
      const redeem = calls.find((call) => call.path === "/pro/redeem");
      expect(redeem?.body).toEqual({ code: "PRO-ABCDE-12345" });
      expect(host.sentTransactions).toHaveLength(0);
    });

    it("refuses a typo without a request", async () => {
      signIn();
      const calls = stubApi();
      renderModal();

      fireEvent.click(
        await screen.findByRole("button", { name: "Have a PRO code?" }),
      );
      fireEvent.change(screen.getByLabelText("PRO code"), {
        target: { value: "PRO-ABC" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));

      expect(
        await screen.findByText(/doesn't look like a PRO code/),
      ).toBeTruthy();
      expect(calls.some((call) => call.path === "/pro/redeem")).toBe(false);
    });

    it("says a used code is used, and Back returns to the purchase", async () => {
      signIn();
      stubApi({ redeem: { status: 409, body: { error: "code_redeemed" } } });
      renderModal();

      fireEvent.click(
        await screen.findByRole("button", { name: "Have a PRO code?" }),
      );
      fireEvent.change(screen.getByLabelText("PRO code"), {
        target: { value: "PRO-ABCDE-12345" },
      });
      fireEvent.click(screen.getByRole("button", { name: "Redeem code" }));

      expect(await screen.findByText(/already been used/)).toBeTruthy();
      fireEvent.click(screen.getByRole("button", { name: "Back" }));
      expect(
        await screen.findByRole("button", { name: "Buy for 10.00 USDC" }),
      ).toBeTruthy();
    });
  });
});
