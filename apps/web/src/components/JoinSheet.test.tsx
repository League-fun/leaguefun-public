import {
  type JoinBlocker,
  JoinError,
  type JoinState,
  type League,
  summarizeLeague,
} from "@leaguefun/core";
import { ToastProvider } from "@leaguefun/ui";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import {
  MemoryRouter,
  Route,
  Routes,
  useLocation,
  useNavigate,
} from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { joinedLeagueFrom } from "../hooks/useRevealJoinedLeague";
import { JoinSheet } from "./JoinSheet";

/**
 * The join sheet's error rendering, from the outside. The sequence itself is
 * covered in core's join/machine.test.ts — here the concern is that a kind
 * core throws maps to the copy this component owns, that a non-retryable
 * failure never grows a retry button, and that a wallet BLOCKER outranks both:
 * an empty wallet gets a deposit surface, not "try again".
 */

// Stubbed so this test does not drag the mini-app hook (and its host
// detection) into the import graph. It renders a control because the done
// body is where a player presses one, and that press must not navigate.
vi.mock("./MiniAppNotifications", () => ({
  AddMiniAppPrompt: () => (
    <button type="button" data-testid="prompt-control">
      Get notified
    </button>
  ),
}));

const WALLET = "0x00000000000000000000000000000000000000aa" as const;

// A vi.mock factory hoists above every const, so the address is a literal here.
const authMock = vi.hoisted(() => ({
  walletAddress: "0x00000000000000000000000000000000000000aa" as
    | `0x${string}`
    | null,
  solanaWalletAddress: null as string | null,
  // The `done` footer mounts WebPushPrompt, which asks the host what kind it
  // is. Every other step stops short of it.
  isAuthenticated: true,
  ready: true,
  host: { kind: "web" } as { kind: string; signTypedData?: unknown },
  linkedExternalWallets: [] as { address: `0x${string}`; connected: boolean }[],
  // The account has its League.fun wallet; only its connector can lag.
  embeddedWallets: [{ address: "0x00000000000000000000000000000000000000aa" }],
}));

// The brought wallet's balance, so its pay button can enable.
vi.mock("@leaguefun/core", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@leaguefun/core")>()),
  usdcBalanceQuery: () => ({
    queryKey: ["brought-balance"],
    queryFn: () => Promise.resolve(10_000_000n),
  }),
}));

vi.mock("../host/AuthProvider", () => ({
  useAuth: () => authMock,
}));

function league(overrides: Partial<League> = {}): League {
  const now = Date.now();
  const hours = (n: number) => new Date(now + n * 3_600_000).toISOString();
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "l1",
    name: "Degen Cup",
    entry_code: null,
    enrollment_start: hours(-1),
    enrollment_end: hours(47),
    start_time: hours(47),
    end_time: hours(71),
    entry_fee: 2_000,
    supported_coins: [],
    league_type: "custom",
    sponsor_amount_usdt: 0,
    super_subs: false,
    joined: false,
    revealed: false,
    participant_count: 3,
    prize_pool: "0",
    ...overrides,
  };
}

function renderWithError(error: JoinError) {
  return render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(league(), Date.now())}
            state={{
              leagueId: "l1",
              step: "voucher",
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker: null,
              error,
            }}
            error={error}
            onRetry={vi.fn()}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

/**
 * A blocked join as core emits it: `step: "blocked"` with a blocker AND the
 * JoinError that made `run()` reject. Both are present in real life, which is
 * exactly why the sheet has to decide which one to show.
 */
function renderBlocked(blocker: JoinBlocker, onRetry = vi.fn()) {
  const error =
    blocker.kind === "no_wallet"
      ? new JoinError(
          "unavailable",
          "blocked",
          "Connect a wallet before joining.",
        )
      : new JoinError(
          "insufficient_funds",
          "blocked",
          "Not enough USDC to cover the entry fee.",
        );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(league(), Date.now())}
            state={{
              leagueId: "l1",
              step: "blocked",
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker,
              error,
            }}
            error={error}
            onRetry={onRetry}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return { onRetry };
}

/** What every way out of a finished join announces. */
const EXIT_LABEL = "Back to leagues";

/**
 * The three ways out of a finished join. They share one accessible name
 * because they are one action: the header ✕ and the scrim navigate too, and a
 * control that says "Close" while changing the page is the surprise the
 * one-named-exit decision removes.
 *
 * The scrim sits outside the dialog's own element, so it is the one match
 * `within` the dialog does not see. Inside, the ✕ precedes the footer action.
 */
function exits() {
  const dialog = screen.getByRole("dialog", { name: "You're in!" });
  const all = screen.getAllByRole("button", { name: EXIT_LABEL });
  const inDialog = within(dialog).getAllByRole("button", { name: EXIT_LABEL });
  return {
    all,
    scrim: all[0] as HTMLElement,
    close: inDialog[0] as HTMLElement,
    action: inDialog[1] as HTMLElement,
  };
}

afterEach(() => {
  authMock.walletAddress = WALLET;
  authMock.solanaWalletAddress = null;
  authMock.host = { kind: "web" };
  authMock.linkedExternalWallets = [];
  cleanup();
  vi.unstubAllGlobals();
});

const BROUGHT = "0x00000000000000000000000000000000000000bb" as const;

function renderFunding(
  state: Partial<JoinState>,
  error: JoinError | null = null,
  payingFromWallet = true,
) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(league(), Date.now())}
            state={{
              leagueId: "l1",
              step: "preflight",
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker: null,
              error,
              ...state,
            }}
            error={error}
            onRetry={vi.fn()}
            payingFromWallet={payingFromWallet}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

it("shows the gate action when the voucher is refused", () => {
  const onRetry = vi.fn();
  const error = new JoinError(
    "unavailable",
    "refused",
    "discord role required",
    true,
    "discord_missing_role",
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(
              league({
                discordGate: {
                  guildName: "League.fun Club",
                  roleNames: ["Diamond Hands"],
                  inviteUrl: "https://discord.gg/leaguefun",
                },
              }),
              Date.now(),
            )}
            state={{
              leagueId: "l1",
              step: "refused",
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker: null,
              error,
            }}
            error={error}
            onRetry={onRetry}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(
    screen.getByText("You need the Diamond Hands role in League.fun Club."),
  ).toBeTruthy();
  expect(screen.queryByText("Something went wrong")).toBeNull();
});

it("shows the XP requirement when an XP-only league refuses the voucher", () => {
  const error = new JoinError(
    "api",
    "refused",
    "You need 100 XP to enter this league.",
    false,
    "xp_too_low",
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(
              league({ discordGate: null, min_xp: 100 }),
              Date.now(),
            )}
            state={{
              leagueId: "l1",
              step: "refused",
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker: null,
              error,
            }}
            error={error}
            onRetry={vi.fn()}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  expect(
    screen.getByText(
      "You need 100 XP to enter this league. Play public leagues to earn XP.",
    ),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  expect(screen.queryByText("Something went wrong")).toBeNull();
});

it("refetches eligibility without retrying the paid join", async () => {
  const onRetry = vi.fn();
  const fetchMock = vi.fn((_input: RequestInfo | URL) =>
    Promise.resolve({
      ok: true,
      status: 200,
      json: () =>
        Promise.resolve({ eligible: false, refusal: "discord_unavailable" }),
      text: () => Promise.resolve(""),
    }),
  );
  vi.stubGlobal("fetch", fetchMock);
  const error = new JoinError(
    "unavailable",
    "refused",
    "discord unavailable",
    true,
    "discord_unavailable",
  );
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(
              league({
                discordGate: {
                  guildName: "League.fun Club",
                  roleNames: [],
                  inviteUrl: null,
                },
              }),
              Date.now(),
            )}
            state={{
              leagueId: "l1",
              step: "refused",
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker: null,
              error,
            }}
            error={error}
            onRetry={onRetry}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );

  const eligibilityCalls = () =>
    fetchMock.mock.calls.filter(([url]) =>
      String(url).includes("/leagues/l1/eligibility"),
    );
  await waitFor(() => expect(eligibilityCalls()).toHaveLength(1));
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(eligibilityCalls()).toHaveLength(2));
  expect(onRetry).not.toHaveBeenCalled();
});

const SOLANA_KEY = "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp";
const SOLANA_WALLET = "7xKXtg2CW87d97TXJSDpbD5jBkheTqA83TZRuJosgAsU";

function renderChain(overrides: Partial<League>, step: JoinState["step"]) {
  render(
    <QueryClientProvider client={new QueryClient()}>
      <MemoryRouter>
        <ToastProvider>
          <JoinSheet
            open
            onClose={vi.fn()}
            summary={summarizeLeague(league(overrides), Date.now())}
            state={{
              leagueId: "l1",
              step,
              voucher: null,
              approveHash: null,
              applyHash: null,
              blocker: null,
              error: null,
            }}
            error={null}
            onRetry={vi.fn()}
          />
        </ToastProvider>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

describe("JoinSheet — the league's chain", () => {
  it("names Base, its logo and the paying wallet before money moves", () => {
    renderChain({}, "voucher");
    expect(screen.getByText(/^Entry fee .* on Base\.$/)).toBeTruthy();
    const row = document.querySelector('[data-slot="join-chain"]');
    expect(row?.querySelector('[data-chain-logo="base"]')).toBeTruthy();
    expect(row?.textContent).toContain(
      "Paid from your Base wallet 0x0000…00aa",
    );
    const rows = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(rows).toEqual([
      "Reserving your spotGetting a signed entry pass from League.fun.",
      "Checking your Base wallet",
      "Approving USDC on Base",
      "Entering the league on Base",
      "Confirming on Base",
    ]);
  });

  it("names Solana and its wallet, and lists no approve step", () => {
    authMock.solanaWalletAddress = SOLANA_WALLET;
    renderChain({ chain: SOLANA_KEY, chain_name: "Solana" }, "apply");
    const row = document.querySelector('[data-slot="join-chain"]');
    expect(row?.querySelector('[data-chain-logo="solana"]')).toBeTruthy();
    expect(row?.textContent).toContain(
      "Paid from your Solana wallet 7xKX…gAsU",
    );
    expect(screen.queryByText(/Approving USDC/)).toBeNull();
    expect(screen.getByText("Entering the league on Solana")).toBeTruthy();
    expect(screen.getByText("Sending your entry to Solana.")).toBeTruthy();
    expect(screen.getByText("Step 3 of 4")).toBeTruthy();
  });
});

describe("JoinSheet — pay from your wallet", () => {
  it("shows the fund step first and marks it active before the voucher", () => {
    renderFunding({ step: "preflight" });
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]?.textContent).toContain("Paying from your wallet");
    expect(rows[0]?.textContent).toContain("Sign once in your wallet.");
    expect(screen.getByText("Step 1 of 6")).toBeTruthy();
  });

  it("keeps a normal join's preflight row active before its voucher", () => {
    renderFunding({ step: "preflight" }, null, false);
    expect(screen.queryByText("Paying from your wallet")).toBeNull();
    expect(screen.getByText("Checking your Base wallet")).toBeTruthy();
    expect(screen.getByText(/Balance, network and allowance/)).toBeTruthy();
  });

  it("marks the fund step done once the voucher is requested", () => {
    renderFunding({ step: "voucher" });
    expect(screen.getByText("Step 2 of 6")).toBeTruthy();
  });

  it("shows no fund step for a join that does not pay from a wallet", () => {
    renderWithError(new JoinError("rejected", "apply", "cancelled"));
    expect(screen.queryByText("Paying from your wallet")).toBeNull();
  });

  it.each([
    ["insufficient_funds", "fund", true, "Not enough USDC in your wallet"],
    ["undeployed_smart_wallet", "fund", false, "This wallet is not active yet"],
    ["invalid_wallets", "fund", false, "Choose another wallet"],
    ["domain_mismatch", "fund", false, "Signature format mismatch"],
    ["authorization_expired", "fund", true, "The signature expired"],
    ["wrong_chain", "fund", true, "Wrong network"],
  ] as const)("explains %s", (kind, step, retryable, title) => {
    renderFunding(
      { step: "fund" },
      new JoinError(kind, step, "raw", retryable),
    );
    expect(screen.getByText(title)).toBeTruthy();
    // Each refuses before money moves, so the double-spend warning is wrong.
    expect(
      screen.queryByText("Don't retry — check your wallet first"),
    ).toBeNull();
  });

  it("sends an undeployed smart wallet to another method", () => {
    renderFunding(
      { step: "fund" },
      new JoinError("undeployed_smart_wallet", "fund", "raw", false),
    );
    expect(
      screen.getByText(
        "This wallet is not active yet on Base. Pay with another method.",
      ),
    ).toBeTruthy();
  });

  it("says where the USDC is when the transfer landed and the join failed", () => {
    const funded = {
      hash: null,
      from: BROUGHT,
      to: WALLET,
      amount: 2_000_000n,
    };
    renderFunding(
      { step: "apply", funded, voucher: {} as JoinState["voucher"] },
      new JoinError("rejected", "apply", "cancelled"),
    );
    expect(
      screen.getByText("Your USDC is in your League.fun wallet. Join again."),
    ).toBeTruthy();
  });

  it("pays the shortfall from the brought wallet, funding up to the entry fee", async () => {
    authMock.host = { kind: "web", signTypedData: vi.fn() };
    authMock.linkedExternalWallets = [{ address: BROUGHT, connected: true }];
    const onPayFromWallet = vi.fn();
    const error = new JoinError("insufficient_funds", "blocked", "short");
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ToastProvider>
            <JoinSheet
              open
              onClose={vi.fn()}
              summary={summarizeLeague(league(), Date.now())}
              state={{
                leagueId: "l1",
                step: "blocked",
                voucher: null,
                approveHash: null,
                applyHash: null,
                blocker: {
                  kind: "insufficient_funds",
                  required: 2_000_000n,
                  balance: 750_000n,
                  shortfall: 1_250_000n,
                },
                error,
              }}
              error={error}
              onRetry={vi.fn()}
              onPayFromWallet={onPayFromWallet}
            />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    const tile = await screen.findByRole("button", {
      name: /^Pay from your wallet/,
    });
    fireEvent.click(tile);
    expect(screen.getByText(BROUGHT)).toBeTruthy();
    await screen.findByText("Balance: 10.00 USDC");
    fireEvent.click(screen.getByRole("button", { name: "Pay 1.25 USDC" }));
    expect(onPayFromWallet).toHaveBeenCalledWith(BROUGHT, 2_000_000n);
  });
});

describe("JoinSheet — error copy", () => {
  it("asks the player to reopen a closed Solana USDC account", () => {
    renderWithError(
      new JoinError(
        "token_account_closed",
        "voucher",
        "Your USDC account on Solana is closed. Nothing was sent.",
        false,
      ),
    );

    expect(
      screen.getByText("Your USDC account on Solana is closed"),
    ).toBeTruthy();
    expect(screen.getByText(/Reopen your USDC account on Solana/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("names a frozen or foreign Solana USDC account and offers no retry", () => {
    renderWithError(
      new JoinError(
        "token_account_unusable",
        "voucher",
        "Your USDC account on Solana can't pay an entry. Nothing was sent.",
        false,
      ),
    );

    expect(
      screen.getByText("Your USDC account on Solana can't pay an entry"),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("asks the player to wait while another entry is open", () => {
    renderWithError(
      new JoinError(
        "token_account_pending",
        "voucher",
        "Your entry into another league is still open. Nothing was sent. Try again in a few minutes.",
        true,
      ),
    );

    expect(screen.getByText("Your other entry is still open")).toBeTruthy();
    expect(screen.getByText(/Try again in a few minutes/)).toBeTruthy();
  });

  it("renders the wallet-ownership copy and never offers a retry", () => {
    // The kind comes from core's join flow; this map owns the words. The
    // copy must name the fix (sign in with the linked wallet) — the generic
    // "Something went wrong" is exactly what the kind exists to replace.
    renderWithError(
      new JoinError(
        "wallet_not_owned",
        "voucher",
        "An entry pass can only be issued for a wallet linked to your account.",
        false,
      ),
    );

    expect(
      screen.getByText("That wallet isn't linked to your account"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Sign in with the wallet you want to play with/),
    ).toBeTruthy();
    // Non-retryable: the same wallet can only be refused again.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    // The double-spend warning belongs to possibly-broadcast transactions,
    // not to a refusal that happened before anything was sent.
    expect(
      screen.queryByText("Don't retry — check your wallet first"),
    ).toBeNull();
  });

  it("offers a retry when the X check has no answer", () => {
    renderWithError(
      new JoinError("x_check_unavailable", "voucher", "refused", true),
    );

    expect(screen.getByText("Try again in a minute")).toBeTruthy();
    expect(screen.queryByText(/Don't retry/)).toBeNull();
  });

  it.each([
    [
      "x_not_linked",
      "Connect your X account",
      /Close this to connect your X account/,
    ],
    [
      "x_not_following",
      "Follow League.fun on X",
      /Close this to follow League.fun/,
    ],
    [
      "x_account_not_eligible",
      "Your X account can't join yet",
      /active, established X account/,
    ],
  ] as const)(
    "sends a %s refusal back to the draft page's notice",
    (kind, title, body) => {
      renderWithError(new JoinError(kind, "voucher", "refused", false));

      expect(screen.getByText(title)).toBeTruthy();
      expect(screen.getByText(body)).toBeTruthy();
      // The same request can only be refused again; the remedy is the notice.
      expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
      // Nothing was sent on a 403 from the voucher step.
      expect(
        screen.queryByText("Don't retry — check your wallet first"),
      ).toBeNull();
    },
  );

  it("names a pending entry from another wallet, with no retry and no double-spend warning", () => {
    // Nothing was sent, and a retry replays the same voucher.
    renderWithError(
      new JoinError(
        "pending_other_wallet",
        "voucher",
        "An earlier entry to this league from another of your wallets is still pending. No entry fee was paid. Try again later.",
        false,
      ),
    );

    expect(screen.getByText("An earlier entry is still pending")).toBeTruthy();
    expect(screen.getByText(/No entry fee was paid/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(
      screen.queryByText("Don't retry — check your wallet first"),
    ).toBeNull();
  });

  it("shows no double-spend warning for a fee the server got wrong, because nothing was sent", () => {
    renderWithError(
      new JoinError(
        "gateway_mismatch",
        "voucher",
        "The server asked for a different entry fee than this page shows, so nothing was sent. Reload the league and try again.",
        false,
      ),
    );

    expect(screen.getByText(/so nothing was sent/)).toBeTruthy();
    expect(
      screen.queryByText("Don't retry — check your wallet first"),
    ).toBeNull();
  });

  it("names a failed gas sponsorship as OUR fault, and keeps the retry", () => {
    // The adapters rename "no funds" to this kind exactly so a sponsored
    // player is never told to buy ETH; a sheet that then printed "Something
    // went wrong" would throw that distinction away.
    renderWithError(
      new JoinError(
        "sponsorship_unavailable",
        "approve",
        "Gas sponsorship didn't apply to this transaction. Nothing was sent — please try again in a moment.",
        true,
      ),
    );
    expect(screen.getByText("Gas sponsorship didn't apply")).toBeTruthy();
    expect(screen.queryByText("Something went wrong")).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("keeps the retry action for kinds a retry can actually fix", () => {
    renderWithError(
      new JoinError("rejected", "apply", "You cancelled the transaction."),
    );

    expect(screen.getByText("You cancelled the transaction")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("tells a warm-up timeout nothing was sent, with a retry", () => {
    // A timeout the wallet raised before broadcast (core marks it
    // retryable): the cautious "may already be on its way" would be wrong,
    // and withholding the retry strands a cold wallet's first click.
    renderWithError(
      new JoinError("timeout", "apply", "wallet timed out", true),
    );

    expect(screen.getByText("Still waiting")).toBeTruthy();
    expect(screen.getByText(/Nothing was sent — try again/)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
  });

  it("keeps the cautious copy for a possibly-broadcast timeout", () => {
    renderWithError(
      new JoinError("timeout", "apply", "wallet timed out", false),
    );

    expect(
      screen.getByText(/the transaction may already be on its way/),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });
});

describe("JoinSheet — the empty-wallet guard", () => {
  it("names the exact shortfall and offers the deposit address inline", async () => {
    // 2.00 entry fee, 0.75 held. The three figures are what turn "not enough
    // USDC" into something a person can act on, and all three come from the
    // machine's blocker in atomic units — formatted here, at the edge.
    renderBlocked({
      kind: "insufficient_funds",
      required: 2_000_000n,
      balance: 750_000n,
      shortfall: 1_250_000n,
    });

    // A PARTIAL balance gets a balance-agnostic headline — "your wallet is
    // empty" would be a lie the very next sentence (which prints 0.75 USDC
    // held) contradicts.
    expect(screen.getByText("Not enough USDC to join")).toBeTruthy();
    const body = screen.getByText(/This league costs/);
    expect(body.textContent).toContain("2.00 USDC");
    expect(body.textContent).toContain("0.75 USDC");
    expect(body.textContent).toContain("1.25 USDC");
    // The design's "right now, or do so later" voice, merged into the same
    // sentence as the concrete shortfall rather than replacing it.
    expect(body.textContent).toContain("right now");
    expect(body.textContent).toContain("or do so later");

    // The deposit surface is the wallet screen's own panel, mounted inline:
    // the address to send to is right here, not one route away.
    expect(await screen.findByText(WALLET)).toBeTruthy();
    expect(document.querySelector('[data-slot="deposit-panel"]')).toBeTruthy();
    // The warning that makes a deposit safe travels WITH the panel.
    expect(screen.getByText(/only supports USDC on/)).toBeTruthy();
  });

  it("reserves the designed headline for a wallet holding NOTHING", () => {
    // The empty-wallet headline Figma 120:16 draws — only
    // true, and only shown, when the balance is actually zero.
    renderBlocked({
      kind: "insufficient_funds",
      required: 2_000_000n,
      balance: 0n,
      shortfall: 2_000_000n,
    });

    expect(screen.getByText("Ops! Your wallet is empty")).toBeTruthy();
    expect(screen.queryByText("Not enough USDC to join")).toBeNull();
  });

  it("waits out a missing wallet in place, and shows no address", () => {
    // Nothing to deposit TO yet — an address block here would be blank or,
    // worse, someone else's. The two states have different remedies and the
    // sheet never merges them. The remedy for this one is time, so the only
    // action is to try again; /wallet would print the same sentence.
    authMock.walletAddress = null;
    renderBlocked({ kind: "no_wallet" });

    expect(screen.getByText("Your wallet isn't ready")).toBeTruthy();
    expect(document.querySelector('[data-slot="deposit-panel"]')).toBeNull();
    expect(screen.getByRole("button", { name: "Try again" })).toBeTruthy();
    expect(screen.queryAllByRole("link")).toHaveLength(0);
  });

  it("retries in place — the persisted voucher is still good", () => {
    const { onRetry } = renderBlocked({
      kind: "insufficient_funds",
      required: 2_000_000n,
      balance: 0n,
      shortfall: 2_000_000n,
    });

    screen.getByRole("button", { name: "I've deposited" }).click();
    expect(onRetry).toHaveBeenCalledTimes(1);
  });

  it("offers Maybe Later as a third action that only closes — the deposit and retry actions stay", () => {
    const onClose = vi.fn();
    render(
      <QueryClientProvider client={new QueryClient()}>
        <MemoryRouter>
          <ToastProvider>
            <JoinSheet
              open
              onClose={onClose}
              summary={summarizeLeague(league(), Date.now())}
              state={{
                leagueId: "l1",
                step: "blocked",
                voucher: null,
                approveHash: null,
                applyHash: null,
                blocker: {
                  kind: "insufficient_funds",
                  required: 2_000_000n,
                  balance: 0n,
                  shortfall: 2_000_000n,
                },
                error: new JoinError(
                  "insufficient_funds",
                  "blocked",
                  "Not enough USDC to cover the entry fee.",
                ),
              }}
              error={null}
              onRetry={vi.fn()}
            />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    // The retry stays beside the dismiss affordance.
    expect(screen.getByRole("button", { name: "I've deposited" })).toBeTruthy();

    screen.getByRole("button", { name: "Maybe Later" }).click();
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("shows the guard INSTEAD of the generic failure panel", () => {
    // core rejects with an `insufficient_funds` JoinError as well as setting
    // the blocker. "Top up your wallet… then try again" is the wrong words to
    // put in front of someone who is being handed an address to top up.
    renderBlocked({
      kind: "insufficient_funds",
      required: 2_000_000n,
      balance: 0n,
      shortfall: 2_000_000n,
    });

    expect(screen.queryByText("Not enough USDC")).toBeNull();
    // The step checklist is noise once the flow has stopped on the player.
    expect(screen.queryByText("Reserving your spot")).toBeNull();
  });
});

describe("JoinSheet — the footer across steps", () => {
  // The `done` footer mounts WebPushPrompt, which reads the query client —
  // the error and blocked steps never get that far, so this is the first
  // harness in the file that needs one.
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });

  function sheet(state: JoinState) {
    return (
      <QueryClientProvider client={queryClient}>
        <MemoryRouter>
          <ToastProvider>
            <JoinSheet
              open
              onClose={vi.fn()}
              summary={summarizeLeague(league(), Date.now())}
              state={state}
              error={state.error}
              onRetry={vi.fn()}
            />
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>
    );
  }

  const base = {
    leagueId: "l1",
    voucher: null,
    approveHash: null,
    applyHash: null,
  } as const;

  it("survives a blocked join resuming to done", () => {
    // The blocked footer returns EARLY, before the "View your team" link. Any
    // hook the footer reads therefore has to run in front of that branch —
    // otherwise the blocked render calls fewer hooks than the done render and
    // React tears the tree down mid-join, with the player's money already
    // spent. The deposit-then-retry path is exactly this transition.
    const { rerender } = render(
      sheet({
        ...base,
        step: "blocked",
        blocker: {
          kind: "insufficient_funds",
          required: 2_000_000n,
          balance: 0n,
          shortfall: 2_000_000n,
        },
        error: new JoinError(
          "insufficient_funds",
          "blocked",
          "Not enough USDC to cover the entry fee.",
        ),
      }),
    );
    expect(screen.getByRole("button", { name: "I've deposited" })).toBeTruthy();

    rerender(sheet({ ...base, step: "done", blocker: null, error: null }));

    expect(exits().action).toBeTruthy();
    expect(screen.queryByRole("button", { name: "I've deposited" })).toBeNull();
  });

  it("moves focus to the exit when the join finishes", () => {
    // The step list that held focus is gone, so focus must land on the one
    // next action, not on nothing.
    const { rerender } = render(
      sheet({ ...base, step: "confirm", blocker: null, error: null }),
    );
    screen.getByRole("button", { name: "Continue in background" }).focus();

    rerender(sheet({ ...base, step: "done", blocker: null, error: null }));

    expect(document.activeElement).toBe(exits().action);
  });
});

/**
 * How a finished join ends (owner, 2026-09-17).
 *
 * One exit, to the leagues list: the button, ✕, the scrim and Escape all take
 * it. Nothing navigates on its own, so the notification prompts in the body
 * stay on screen until the player leaves.
 */
describe("JoinSheet — the exit from a finished join", () => {
  const LEAGUES_PATH = "/leagues";

  function doneSheet(onClose = vi.fn()) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const seen: { pathname: string | null; state: unknown } = {
      pathname: null,
      state: null,
    };
    function LeaguesProbe() {
      const location = useLocation();
      seen.pathname = location.pathname;
      seen.state = location.state;
      return <div data-testid="leagues-route" />;
    }
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/leagues/l1/draft"]}>
          <ToastProvider>
            <Routes>
              <Route
                path="/leagues/:id/draft"
                element={
                  <JoinSheet
                    open
                    onClose={onClose}
                    summary={summarizeLeague(league(), Date.now())}
                    state={{
                      leagueId: "l1",
                      step: "done",
                      voucher: null,
                      approveHash: null,
                      applyHash: null,
                      blocker: null,
                      error: null,
                    }}
                    error={null}
                    onRetry={vi.fn()}
                  />
                }
              />
              <Route path="/leagues" element={<LeaguesProbe />} />
              <Route
                path="/leagues/:id"
                element={<div data-testid="team-route" />}
              />
            </Routes>
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );
    return { onClose, seen };
  }

  // Fake timers so "never navigates on its own" can assert across half a
  // minute without taking half a minute.
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("offers exactly one action, and it names where it goes", () => {
    // The whole fix. "Stay here" asked a player to stay on a screen with
    // nothing left on it, and "Go now" named no destination.
    doneSheet();

    const footer = exits().action.parentElement as HTMLElement;
    expect(within(footer).getAllByRole("button")).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Stay here" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Go now" })).toBeNull();
  });

  it("says where it goes on every way out, not just the action", () => {
    // The ✕ and the scrim navigate here. Announcing "Close" would promise a
    // dismissal and deliver a page change, which is the surprise the
    // one-named-exit decision exists to remove.
    doneSheet();

    expect(exits().all).toHaveLength(3);
    expect(screen.queryAllByRole("button", { name: "Close" })).toHaveLength(0);
  });

  it("goes to the leagues list, and closes the sheet behind it", () => {
    const { onClose, seen } = doneSheet();

    fireEvent.click(exits().action);

    expect(seen.pathname).toBe(LEAGUES_PATH);
    expect(screen.getByTestId("leagues-route")).toBeTruthy();
    // `onClose` resets the flow, so a later reopen does not resume a finished
    // join.
    expect(onClose).toHaveBeenCalled();
  });

  it("names the joined league to the list, so it can bring the card into view", () => {
    const { seen } = doneSheet();

    fireEvent.click(exits().action);

    expect(joinedLeagueFrom(seen.state)).toBe("l1");
  });

  it("takes the same exit from the header ✕", () => {
    const { onClose, seen } = doneSheet();

    fireEvent.click(exits().close);

    expect(seen.pathname).toBe(LEAGUES_PATH);
    expect(onClose).toHaveBeenCalled();
  });

  it("takes the same exit from Escape", () => {
    const { seen } = doneSheet();

    fireEvent.keyDown(document, { key: "Escape" });

    expect(seen.pathname).toBe(LEAGUES_PATH);
  });

  it("takes the same exit from the scrim", () => {
    const { onClose, seen } = doneSheet();

    fireEvent.click(exits().scrim);

    expect(seen.pathname).toBe(LEAGUES_PATH);
    expect(onClose).toHaveBeenCalled();
  });

  it("stays put when the player presses a prompt in the body", () => {
    const { onClose, seen } = doneSheet();

    fireEvent.click(screen.getByTestId("prompt-control"));
    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(seen.pathname).toBeNull();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("never navigates on its own", () => {
    // The success state is also where the notification prompts live. A player
    // reading one is not on a clock.
    const { seen } = doneSheet();

    act(() => {
      vi.advanceTimersByTime(30_000);
    });

    expect(seen.pathname).toBeNull();
    expect(exits().action).toBeTruthy();
  });

  it("says out loud that the join landed", () => {
    // The sheet is already open when the step turns done: its title swaps in
    // place, and a dialog label is announced on open only.
    doneSheet();

    // `role="status"` is a polite live region on its own.
    expect(screen.getByRole("status").textContent).toContain(
      "all set for kickoff",
    );
  });

  it("REPLACES the draft in history, so Back never lands on a joined league's draft", () => {
    // The exit is the draft's exit. A push would leave `/leagues/l1/draft`
    // one Back away, in a fresh DraftPage with its exit guard armed again.
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const seen: { pathname: string | null } = { pathname: null };
    function Probe() {
      const location = useLocation();
      const navigate = useNavigate();
      seen.pathname = location.pathname;
      return (
        <button type="button" onClick={() => navigate(-1)}>
          Back
        </button>
      );
    }
    const done: JoinState = {
      leagueId: "l1",
      step: "done",
      voucher: null,
      approveHash: null,
      applyHash: null,
      blocker: null,
      error: null,
    };
    render(
      <QueryClientProvider client={queryClient}>
        <MemoryRouter initialEntries={["/", "/leagues/l1/draft"]}>
          <ToastProvider>
            <Routes>
              <Route path="/" element={<Probe />} />
              <Route path="/leagues" element={<Probe />} />
              <Route
                path="/leagues/:id/draft"
                element={
                  <JoinSheet
                    open
                    onClose={vi.fn()}
                    summary={summarizeLeague(league(), Date.now())}
                    state={done}
                    error={null}
                    onRetry={vi.fn()}
                  />
                }
              />
            </Routes>
          </ToastProvider>
        </MemoryRouter>
      </QueryClientProvider>,
    );

    fireEvent.click(exits().action);
    expect(seen.pathname).toBe("/leagues");

    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(seen.pathname).toBe("/");
  });
});
