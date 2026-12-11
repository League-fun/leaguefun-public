import {
  buildLeagueReveal,
  ClaimError,
  type ClaimResult,
  type LeagueLeaderboardEntry,
  type LeagueRevealInput,
} from "@leaguefun/core";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { UseClaim } from "../hooks/useClaim";
import { markPrizeUncovered } from "../lib/uncoveredPrizes";
import { RevealWinnersSheet } from "./RevealWinnersSheet";

/**
 * The winners reveal, from the outside — and above all the four states its
 * claim button can be in. Idle offers the money, pending says which step is
 * running, success shows a receipt instead of a second button, and a failure
 * that MAY have been broadcast must not offer a retry. The verdict
 * comes from core; this asserts the UI honours it.
 */

afterEach(cleanup);

const LEAGUE = {
  name: "Wave 42",
  end_time: "2026-08-10T00:00:00Z",
  participant_count: 6,
  entry_fee: 500,
};

function entry(
  overrides: Partial<LeagueLeaderboardEntry> & { id: string; rank: number },
): LeagueLeaderboardEntry {
  return {
    username: `player-${overrides.id}`,
    x_handle: null,
    pfp_index: 1,
    captain: "bitcoin",
    players: ["bitcoin", "ethereum"],
    lp: 0,
    expected_payout_usdt: "0",
    expected_payout_usdt_decimal: "0.00",
    claimed_badge: null,
    ...overrides,
  };
}

const BOARD: LeagueLeaderboardEntry[] = [
  entry({ id: "u1", rank: 1, lp: 100, expected_payout_usdt: "3000000" }),
  entry({ id: "u2", rank: 2, lp: 90, expected_payout_usdt: "2000000" }),
  entry({ id: "u3", rank: 3, lp: 80, expected_payout_usdt: "1000000" }),
  entry({ id: "u4", rank: 4, lp: 70 }),
  entry({ id: "u5", rank: 5, lp: 60 }),
  entry({ id: "u6", rank: 6, lp: -20 }),
];

function revealOf(overrides: Partial<LeagueRevealInput> = {}) {
  return buildLeagueReveal({
    league: LEAGUE,
    leaderboard: BOARD,
    selfId: "u1",
    reward: {
      kind: "reward",
      reward: {
        league_id: "l1",
        user_id: "u1",
        wallet_address: "0x00000000000000000000000000000000000000aa",
        amount_bps: 3000,
        amount_usdt: "12500000",
        amount_usdt_decimal: "12.500000",
        claimed: false,
        claimed_at: null,
        claimed_tx_hash: null,
      },
    },
    badge: null,
    ...overrides,
  });
}

function claimState(overrides: Partial<UseClaim> = {}): UseClaim {
  return {
    step: null,
    error: null,
    result: null,
    busy: false,
    signer: "unknown",
    run: vi.fn(async () => {}),
    reset: vi.fn(),
    ...overrides,
  };
}

let sheetSeq = 0;

/**
 * Renders the sheet with its foil already scratched off, which is what most
 * of these tests are about. `foil: true` keeps the foil on. Each render takes
 * a new league id, because the foil's latch outlives a render.
 */
function renderSheet(
  props: Partial<Parameters<typeof RevealWinnersSheet>[0]> = {},
  { foil = false }: { foil?: boolean } = {},
) {
  sheetSeq += 1;
  const merged = {
    open: true,
    onClose: vi.fn(),
    leagueId: `sheet-${sheetSeq}`,
    reveal: revealOf(),
    claimable: null,
    claim: claimState(),
    chainConfigured: true,
    ...props,
  };
  if (!foil) markPrizeUncovered(merged.leagueId);
  const view = render(<RevealWinnersSheet {...merged} />);
  return { ...merged, rerender: view.rerender };
}

/* ------------------------------ what it shows ----------------------------- */

describe("RevealWinnersSheet — the reveal", () => {
  it("leads with the final rank, on the rank plate, out of the field", () => {
    renderSheet();
    expect(screen.getByText("Your final rank")).toBeTruthy();
    // Twice: the hero plate, and the same player's row in the standings.
    expect(screen.getAllByText("#1")).toHaveLength(2);
    expect(screen.getByText("of 6")).toBeTruthy();
    expect(screen.getByText("You won the league")).toBeTruthy();
    // A free league has no wave, so the copy names the league.
    expect(
      screen.getByText(/^First place\. Nobody in this league scored higher\./),
    ).toBeTruthy();
  });

  it("shows the league's fixed payout shape", () => {
    renderSheet({
      reveal: revealOf({
        league: { ...LEAGUE, fixed_prize_split_bps: [5_000, 3_000, 2_000] },
      }),
    });

    expect(screen.getByText(/fixed place weights: 1st 50%/i)).toBeTruthy();
  });

  it("does not name a paid-place count on a podium finish", () => {
    // A two-place split pays rank 2 as a podium, so "top three" would be false.
    renderSheet({
      reveal: revealOf({
        selfId: "u2",
        league: { ...LEAGUE, fixed_prize_split_bps: [6_000, 4_000] },
      }),
    });

    expect(screen.getByText("Podium finish")).toBeTruthy();
    expect(screen.getByText(/^A share of the pool is yours\./)).toBeTruthy();
    expect(screen.queryByText(/top three/i)).toBeNull();
  });

  it("shows the prize, the LP and the XP it converted to", () => {
    renderSheet();
    // The figure is icon + number, with "USDC" carried for a screen reader
    // rather than printed — see RevealWinnersSheet's PrizePanel.
    expect(screen.getByText("12.50")).toBeTruthy();
    expect(
      document.querySelector('img[src="/crypto-icons/usd-coin.webp"]'),
    ).toBeTruthy();
    expect(screen.getByText("League points")).toBeTruthy();
    expect(screen.getByText("+100.00")).toBeTruthy();
    expect(screen.getByText("100.00 XP")).toBeTruthy();
  });

  it("prints a dusty prize as the same cut figure in the panel and the row", () => {
    const dusty = "13395000";
    renderSheet({
      reveal: revealOf({
        leaderboard: BOARD.map((row) =>
          row.id === "u1" ? { ...row, expected_payout_usdt: dusty } : row,
        ),
        reward: {
          kind: "reward",
          reward: {
            league_id: "l1",
            user_id: "u1",
            wallet_address: "0x00000000000000000000000000000000000000aa",
            amount_bps: 3000,
            amount_usdt: dusty,
            amount_usdt_decimal: "13.395000",
            claimed: false,
            claimed_at: null,
            claimed_tx_hash: null,
          },
        },
      }),
    });
    expect(screen.getByText("13.39")).toBeTruthy();
    expect(screen.getByText("$13.39")).toBeTruthy();
    expect(screen.queryByText("$13.40")).toBeNull();
  });

  it("credits a badge that applied, and explains one that didn't", () => {
    renderSheet({
      reveal: revealOf({
        badge: { claimed_badge: "expert", claimed_at: "2026-01-01T00:00:00Z" },
      }),
    });
    expect(screen.getByText("40.00 XP")).toBeTruthy();
    expect(screen.getByText("140.00 XP")).toBeTruthy();
    // The tier gem, on its own line — the same Badge the profile page uses.
    // "expert" is the badge's own text node, so the element getByText finds
    // IS the badge — scope the gradient check to it, not the whole document,
    // so an unrelated linearGradient elsewhere can't false-positive this.
    const badge = screen.getByText("expert");
    expect(badge.querySelector("linearGradient")).toBeTruthy();

    cleanup();
    renderSheet({
      reveal: revealOf({
        badge: { claimed_badge: "expert", claimed_at: "2026-09-01T00:00:00Z" },
      }),
    });
    expect(screen.getByText("Badge bonus (not applied)")).toBeTruthy();
    expect(screen.getByText(/claimed after this league ended/i)).toBeTruthy();
    expect(screen.getByText(/held, not applied/i)).toBeTruthy();
  });

  it("shows no tier gem when the viewer holds no badge", () => {
    renderSheet({ reveal: revealOf({ badge: null }) });
    expect(screen.queryByText(/expert|rookie|master|pro/i)).toBeNull();
  });

  it("draws the top five with mascots, and marks the viewer's row", () => {
    renderSheet();
    expect(screen.getByText("Final standings")).toBeTruthy();
    expect(screen.getAllByText("#1")).toHaveLength(2); // hero plate + row
    expect(screen.getByText("#5")).toBeTruthy();
    expect(screen.queryByText("#6")).toBeNull();
    expect(screen.getByText("(you)")).toBeTruthy();
    expect(document.querySelector('img[src^="/player/"]')).toBeTruthy();
  });

  it("labels the standings columns, and shows LP at exactly one width (#61 C5)", () => {
    renderSheet();

    // Figma labels these columns.
    expect(screen.getByText("Player")).toBeTruthy();
    expect(screen.getByText("LP")).toBeTruthy();
    expect(screen.getByText("Payout")).toBeTruthy();

    // LP is rendered TWICE per row on purpose — once under the name for
    // mobile, once in the labelled column from `sm` up — because a 320px row
    // spends its width on a 76px rank plate, an avatar and the payout before
    // the name gets any. The invariant that makes that safe is that the two
    // copies are exact complements: `sm:hidden` and `hidden sm:inline-block`.
    // Drop one class and the player sees LP twice on a laptop, or nowhere at
    // all on a phone.
    const copies = screen.getAllByText("+100.00 LP");
    expect(copies).toHaveLength(2);
    const mobile = copies.find((node) => node.className.includes("sm:hidden"));
    const desktop = copies.find((node) =>
      node.closest("span.hidden")?.className.includes("sm:inline-block"),
    );
    expect(mobile).toBeTruthy();
    expect(desktop).toBeTruthy();
    expect(mobile).not.toBe(desktop);
  });

  it("names a standing by its X handle, like every other board (#61 B3)", () => {
    // `toStanding` must carry `x_handle`, or the SAME payload reads "@satoshi"
    // during the league and "boring_name" on the final standings.
    renderSheet({
      reveal: revealOf({
        leaderboard: [
          entry({
            id: "u1",
            rank: 1,
            username: "boring_name",
            x_handle: "satoshi",
          }),
          entry({ id: "u2", rank: 2, username: "hal_finney" }),
        ],
      }),
    });

    expect(screen.getByText("@satoshi")).toBeTruthy();
    expect(screen.queryByText("boring_name")).toBeNull();
    expect(screen.getByText("hal_finney")).toBeTruthy();
  });

  it("appends a viewer who finished outside the top five", () => {
    renderSheet({ reveal: revealOf({ selfId: "u6" }) });
    // The hero plate plus the appended row — the top five stop at #5.
    expect(screen.getAllByText("#6")).toHaveLength(2);
    expect(screen.getByText("(you)")).toBeTruthy();
  });

  it("says distribution is still running rather than showing a zero prize", () => {
    renderSheet({ reveal: revealOf({ reward: { kind: "pending" } }) });
    expect(screen.getByText(/distribution is in progress/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("has no claim button at all for a league that paid nothing", () => {
    renderSheet({
      reveal: revealOf({ selfId: "u4", reward: { kind: "none" } }),
    });
    expect(screen.getByText("League finished")).toBeTruthy();
    expect(
      screen.getByText(/about 30% of participants share the prize pool/i),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("does not append the payout shape to an unranked outcome", () => {
    renderSheet({
      reveal: revealOf({ selfId: "missing", reward: { kind: "none" } }),
    });
    expect(
      screen.getByText("You have no finishing position in this league."),
    ).toBeTruthy();
    expect(screen.queryByText(/about 30%/i)).toBeNull();
  });
});

/* ------------------------------- claim states ----------------------------- */

describe("RevealWinnersSheet — the claim button", () => {
  it("idle: offers the amount and runs core's flow when pressed", () => {
    const { claim } = renderSheet();
    const button = screen.getByRole("button", { name: "Claim 12.50 USDC" });
    fireEvent.click(button);
    expect(claim.run).toHaveBeenCalledTimes(1);
  });

  it("names the ON-CHAIN claimable, and says it collects more than this league", () => {
    renderSheet({ claimable: 40_000_000n });
    expect(
      screen.getByRole("button", { name: "Claim 40.00 USDC" }),
    ).toBeTruthy();
    // Gateway.claim() drains the whole accumulator; the button must not imply
    // it is only collecting this league's prize.
    expect(
      screen.getByText(/including winnings from other leagues/i),
    ).toBeTruthy();
  });

  it("stays quiet about other leagues when this prize is all that is owed", () => {
    renderSheet({ claimable: 12_500_000n });
    expect(
      screen.queryByText(/including winnings from other leagues/i),
    ).toBeNull();
  });

  it("does not offer a claim when the resolved on-chain balance is zero", () => {
    renderSheet({ claimable: 0n });
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
    expect(screen.getByText(/no claimable prize/)).toBeTruthy();
  });

  it("keeps the claim disabled when the RPC read fails", () => {
    renderSheet({ sourceUnavailable: true, onRetrySource: vi.fn() });
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
    expect(
      screen.getByRole("button", { name: "Retry on-chain check" }),
    ).toBeTruthy();
  });

  it("shows connect guidance without Retry when there is no wallet to check", () => {
    renderSheet({ sourceMissingWallet: true, onRetrySource: vi.fn() });
    expect(
      screen.getByText(/Connect a wallet linked to your account/),
    ).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Retry on-chain check" }),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("requires the exact external wallet to reconnect", () => {
    renderSheet({
      claimable: 12_500_000n,
      claimWalletLabel: "0x0000…00bb",
      sourceExternal: true,
      sourceConnected: false,
    });
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
    expect(screen.getByText(/Unlock or reconnect 0x0000…00bb/)).toBeTruthy();
  });

  it("names the wallet a prize held elsewhere will be claimed from", () => {
    renderSheet({ claimable: 12_500_000n, claimWalletLabel: "0xbbbb…cccc" });
    expect(
      screen.getByText(/This prize is held by your 0xbbbb…cccc wallet/),
    ).toBeTruthy();
  });

  it("says nothing about wallets in the ordinary single-wallet case", () => {
    renderSheet({ claimable: 12_500_000n });
    expect(screen.queryByText(/This prize is held by your/)).toBeNull();
  });

  it("pending: reports the step it is on and disables re-pressing", () => {
    renderSheet({ claim: claimState({ busy: true, step: "send" }) });
    const button = screen.getByRole("button", { name: /Claiming/ });
    expect(button.hasAttribute("disabled")).toBe(true);
    // A signer the screen cannot place gets the hedge.
    expect(
      screen.getByText("Sending… If you use your own wallet, confirm there."),
    ).toBeTruthy();
  });

  it("pending: never asks the League.fun wallet to confirm a prompt", () => {
    renderSheet({
      claim: claimState({ busy: true, step: "send", signer: "league" }),
    });
    expect(
      screen.getByText("Sending from your League.fun wallet…"),
    ).toBeTruthy();
    expect(screen.queryByText(/Confirm in your wallet/)).toBeNull();
  });

  it("pending: asks a brought wallet to confirm, and says it pays the fee", () => {
    renderSheet({
      claim: claimState({ busy: true, step: "send", signer: "brought" }),
    });
    expect(screen.getByText("Confirm in your wallet…")).toBeTruthy();
    expect(
      screen.getByText("Your wallet pays the network fee in ETH."),
    ).toBeTruthy();
  });

  it("success: replaces the button with a receipt, not a second button", () => {
    const result: ClaimResult = {
      outcome: "claimed",
      amount: 12_500_000n,
      hash: "0xabc",
    };
    renderSheet({ claim: claimState({ result, step: "done" }) });
    expect(screen.getByText("Claimed")).toBeTruthy();
    // The prize panel names it as icon + number; the receipt spells it out.
    expect(screen.getByText("12.50")).toBeTruthy();
    expect(screen.getByText("12.50 USDC")).toBeTruthy();
    expect(screen.getByText(/on its way to your wallet/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
  });

  it("success after a wallet timeout: says the earlier send landed", () => {
    const result: ClaimResult = {
      outcome: "confirmed_after_timeout",
      amount: 12_500_000n,
      hash: null,
    };
    renderSheet({ claim: claimState({ result, step: "done" }) });
    expect(screen.getByText(/already on its way/i)).toBeTruthy();
  });

  it("failure (retryable): offers a retry", () => {
    const error = new ClaimError("rejected", "send", "User rejected", true);
    const { claim } = renderSheet({ claim: claimState({ error }) });
    expect(screen.getByText("You cancelled the transaction")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(claim.run).toHaveBeenCalledTimes(1);
  });

  it("failure (possibly broadcast): offers NO retry — PR #23", () => {
    const error = new ClaimError(
      "timeout",
      "verify",
      "The claim may still be confirming. Check back shortly — do not resend.",
      false,
    );
    renderSheet({ claim: claimState({ error }) });
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByText(/Don't resend/i)).toBeTruthy();
  });

  it("keeps the no-resend warning visible if the next chain read fails", () => {
    const error = new ClaimError(
      "timeout",
      "verify",
      "May still confirm",
      false,
    );
    renderSheet({ claim: claimState({ error }), sourceUnavailable: true });
    expect(screen.getByText(/Don't resend/i)).toBeTruthy();
    expect(
      screen.queryByRole("button", { name: "Retry on-chain check" }),
    ).toBeNull();
  });

  it("already claimed: an inert button, never a second send", () => {
    renderSheet({
      reveal: revealOf({
        reward: {
          kind: "reward",
          reward: {
            league_id: "l1",
            user_id: "u1",
            wallet_address: "0x00000000000000000000000000000000000000aa",
            amount_bps: 3000,
            amount_usdt: "12500000",
            amount_usdt_decimal: "12.500000",
            claimed: true,
            claimed_at: "2026-08-11T00:00:00Z",
            claimed_tx_hash: "0xdead",
          },
        },
      }),
    });
    const button = screen.getByRole("button", { name: "Already claimed" });
    expect(button.hasAttribute("disabled")).toBe(true);
  });

  it("says so rather than offering a button a build cannot honour", () => {
    renderSheet({ chainConfigured: false });
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
    expect(screen.getByText(/aren't configured in this build/i)).toBeTruthy();
  });

  it("hides Claim and says where to claim when this surface cannot sign", () => {
    renderSheet({
      claimNote:
        "Claim this on the League.fun website, where this wallet signs.",
      claimWalletLabel: "0x0000…00cc",
    });
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
    expect(
      screen.getByText(
        /belongs to 0x0000…00cc\. Claim this on the League.fun website/,
      ),
    ).toBeTruthy();
  });
});

/* ------------------------------ the prize foil ----------------------------- */

describe("RevealWinnersSheet — the prize foil", () => {
  it("hides the amount everywhere until the player uncovers it", () => {
    renderSheet({}, { foil: true });
    // The foil's plain path, and no claim that would name the amount.
    expect(
      screen.getByRole("button", { name: "Reveal your prize" }),
    ).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^Claim/ })).toBeNull();
    // The amount under the foil is hidden from assistive technology too.
    expect(screen.getByText(/Your prize is hidden/)).toBeTruthy();
    // The player's own standings row does not give it away.
    expect(screen.queryByText("$12.50")).toBeNull();
    expect(screen.getByText("$?")).toBeTruthy();
    // No share before the reveal: the post names the prize.
    expect(screen.queryByRole("link", { name: "Share on X" })).toBeNull();
  });

  it("names the amount on the claim once uncovered, and remembers it", () => {
    const { leagueId } = renderSheet({}, { foil: true });
    fireEvent.click(screen.getByRole("button", { name: "Reveal your prize" }));

    expect(
      screen.getByRole("button", { name: "Claim 12.50 USDC" }),
    ).toBeTruthy();
    expect(screen.queryByText(/Your prize is hidden/)).toBeNull();

    // A second open of the same league in this tab starts uncovered.
    cleanup();
    renderSheet({ leagueId }, { foil: true });
    expect(
      screen.queryByRole("button", { name: "Reveal your prize" }),
    ).toBeNull();
  });

  it("has no foil over a prize that is already claimed", () => {
    renderSheet(
      {
        reveal: revealOf({
          reward: {
            kind: "reward",
            reward: {
              league_id: "l1",
              user_id: "u1",
              wallet_address: "0x00000000000000000000000000000000000000aa",
              amount_bps: 3000,
              amount_usdt: "12500000",
              amount_usdt_decimal: "12.500000",
              claimed: true,
              claimed_at: "2026-08-11T00:00:00Z",
              claimed_tx_hash: "0xdead",
            },
          },
        }),
      },
      { foil: true },
    );
    expect(
      screen.queryByRole("button", { name: "Reveal your prize" }),
    ).toBeNull();
  });

  it("masks the player's own payout while the prize is not known yet", () => {
    // The foil appears only once the reward answers, but the board already
    // carries the payout. It must not print before the foil can cover it.
    renderSheet({ reveal: revealOf({ reward: undefined }) }, { foil: true });
    // The viewer's board row pays $3.00 in this fixture.
    expect(screen.queryByText("$3.00")).toBeNull();
    expect(screen.getByText("$?")).toBeTruthy();
  });

  it("masks the player's own payout while the prize is distributing", () => {
    // 202 holds until the prize list is published, the longest of the two.
    renderSheet(
      { reveal: revealOf({ reward: { kind: "pending" } }) },
      { foil: true },
    );
    expect(screen.queryByText("$3.00")).toBeNull();
    expect(screen.getByText("$?")).toBeTruthy();
  });

  it("has no foil over a result that paid nothing", () => {
    renderSheet(
      { reveal: revealOf({ reward: { kind: "none" } }) },
      { foil: true },
    );
    expect(
      screen.queryByRole("button", { name: "Reveal your prize" }),
    ).toBeNull();
  });
});

/* ----------------------- a prize on another wallet ------------------------ */

describe("RevealWinnersSheet — a prize owed on another wallet", () => {
  /** The note is a router link, so this block renders inside a router. */
  function renderWithRouter(
    props: Partial<Parameters<typeof RevealWinnersSheet>[0]>,
  ) {
    sheetSeq += 1;
    render(
      <MemoryRouter>
        <RevealWinnersSheet
          open
          onClose={vi.fn()}
          leagueId={`sheet-${sheetSeq}`}
          reveal={revealOf()}
          claimable={null}
          claim={claimState()}
          chainConfigured
          {...props}
        />
      </MemoryRouter>,
    );
  }

  const claimedHere = () =>
    revealOf({
      reward: {
        kind: "reward",
        reward: {
          league_id: "l1",
          user_id: "u1",
          wallet_address: "0x00000000000000000000000000000000000000aa",
          amount_bps: 3000,
          amount_usdt: "12500000",
          amount_usdt_decimal: "12.500000",
          claimed: true,
          claimed_at: "2026-08-11T00:00:00Z",
          claimed_tx_hash: "0xdead",
        },
      },
    });

  it("points to Rewards when this wallet's row is claimed and another is owed", () => {
    // The card offered Claim because the account still owes; the sheet must
    // not end at a dead "Already claimed".
    renderWithRouter({ reveal: claimedHere(), owedElsewhere: true });
    expect(
      screen.getByRole("button", { name: "Already claimed" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("link", { name: "Open Rewards" }).getAttribute("href"),
    ).toBe("/rewards");
  });

  it("says nothing more when nothing else is owed", () => {
    renderWithRouter({ reveal: claimedHere() });
    expect(screen.queryByRole("link", { name: "Open Rewards" })).toBeNull();
  });
});

/* --------------------------------- sharing --------------------------------- */

describe("RevealWinnersSheet — share on X", () => {
  it("links X's compose page with the rank, the prize and the league", () => {
    renderSheet({ leagueId: "share-me" });
    const link = screen.getByRole("link", { name: "Share on X" });
    const url = new URL(link.getAttribute("href") ?? "");
    expect(url.origin + url.pathname).toBe("https://x.com/intent/post");
    expect(url.searchParams.get("text")).toContain("#1 of 6");
    expect(url.searchParams.get("text")).toContain("won $12.50");
    expect(url.searchParams.get("url")).toBe(
      `${window.location.origin}/leagues/share-me`,
    );
    expect(link.getAttribute("target")).toBe("_blank");
  });

  it("hands the link to the host when the host has no new tab", () => {
    const openInHost = vi.fn();
    renderSheet({ openInHost });
    fireEvent.click(screen.getByRole("link", { name: "Share on X" }));
    expect(openInHost).toHaveBeenCalledWith(
      expect.stringContaining("https://x.com/intent/post?"),
    );
  });

  it("offers the share on the receipt after a claim", () => {
    renderSheet({
      claim: claimState({
        result: { outcome: "claimed", amount: 12_500_000n, hash: "0xabc" },
      }),
    });
    // Once, on the receipt: the hero drops its copy while the receipt shows.
    expect(screen.getAllByRole("link", { name: "Share on X" })).toHaveLength(1);
    expect(screen.getByText("Claimed")).toBeTruthy();
  });
});
