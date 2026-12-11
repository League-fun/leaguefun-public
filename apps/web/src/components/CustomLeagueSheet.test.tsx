import { CreateError, type CreateState, type League } from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UseCreateLeague } from "../hooks/useCreateLeague";
import { authSession, FARCASTER_ACCOUNT } from "../test/authSession";
import { CustomLeagueSheet } from "./CustomLeagueSheet";

/**
 * The custom-league sheet, from the outside: the create form's gate, the
 * step-by-step progress render, and the join-by-code resolution including the
 * redaction workaround (the typed code must travel in the draft URL).
 *
 * The creation sequence itself is covered in core's create/machine.test.ts —
 * here the flow is a hand-rolled stub of the hook's public shape.
 */

vi.mock("../host/AuthProvider", async () => ({
  useAuth: (await import("../test/authSession")).useAuth,
}));

// A shipped build has a Privy app id; vitest's environment does not, and the
// sign-in prompt branches on it. Tested as it ships — `SignInCta.test.tsx`
// covers the unconfigured branch.
vi.mock("../env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../env")>()),
  authConfigured: true,
}));

function createHook(overrides: Partial<UseCreateLeague> = {}): UseCreateLeague {
  return {
    state: null,
    error: null,
    busy: false,
    start: vi.fn().mockResolvedValue(undefined),
    retry: vi.fn().mockResolvedValue(undefined),
    resume: vi.fn().mockResolvedValue(undefined),
    pending: vi.fn().mockReturnValue([]),
    abandon: vi.fn(),
    reset: vi.fn(),
    ...overrides,
  };
}

function league(overrides: Partial<League> = {}): League {
  const now = Date.now();
  const hours = (n: number) => new Date(now + n * 3_600_000).toISOString();
  return {
    chain: "eip155:8453",
    chain_name: "Base",
    deployment_id: "base-deployment",
    id: "custom-1",
    name: "Friends Cup",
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
    participant_count: 1,
    prize_pool: "0",
    ...overrides,
  };
}

function renderSheet(
  create: UseCreateLeague,
  options: { onClose?: () => void } = {},
) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={["/leagues"]}>
        <Routes>
          <Route
            path="/leagues"
            element={
              <CustomLeagueSheet
                open
                onClose={options.onClose ?? vi.fn()}
                create={create}
              />
            }
          />
          <Route
            path="/leagues/:id/draft"
            element={<p data-testid="draft-route" />}
          />
        </Routes>
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  authSession.reset();
});

describe("CustomLeagueSheet — access", () => {
  it("asks anonymous visitors to sign in instead of showing the form", () => {
    authSession.isAuthenticated = false;
    renderSheet(createHook());

    expect(screen.getByRole("button", { name: "Sign in" })).toBeTruthy();
    expect(screen.queryByLabelText("League name")).toBeNull();
  });

  it("signs them in over the open sheet rather than routing away from it", () => {
    // The sheet is where they were going. Privy's modal opens on top of it, so
    // the form is already there once the DID lands.
    authSession.isAuthenticated = false;
    renderSheet(createHook());

    fireEvent.click(screen.getByRole("button", { name: "Sign in" }));

    expect(authSession.login).toHaveBeenCalledTimes(1);
    expect(screen.getByRole("dialog", { name: "Custom league" })).toBeTruthy();
  });

  it("lets a Farcaster account on the web create a league with its League.fun wallet", () => {
    authSession.farcaster = FARCASTER_ACCOUNT;
    authSession.walletAddress = "0x00000000000000000000000000000000000000ee";
    const create = createHook();
    renderSheet(create);

    expect(screen.queryByText(/mini app/)).toBeNull();
    fireEvent.change(screen.getByLabelText("League name"), {
      target: { value: "Friends Cup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and start" }));
    expect(create.start).toHaveBeenCalledTimes(1);
  });
});

describe("CustomLeagueSheet — the create form", () => {
  it("pre-fills a valid entry code and starts the flow with the typed form", () => {
    const create = createHook();
    renderSheet(create);

    // The code is generated, not typed — it must already be valid.
    const code = screen.getByLabelText("Entry code").textContent ?? "";
    expect(code).toMatch(/^[A-Z]{4}[0-9]{2}$/);

    fireEvent.change(screen.getByLabelText("League name"), {
      target: { value: "Friends Cup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and start" }));

    expect(create.start).toHaveBeenCalledWith({
      name: "Friends Cup",
      entryCode: code,
      entryFeeUsdc: 20,
      durationHours: 24,
      superSubs: false,
    });
  });

  /**
   * The copy IS the parity, so it is pinned rather than left to eyeballing.
   * Every string here was read off the production modal; a reworded bullet or
   * a "Join" that loses "with a code" is a regression against league.fun even
   * though nothing breaks.
   */
  it("carries production's copy, and the rules as four plain list items", () => {
    renderSheet(createHook());

    expect(screen.getByText("Custom league")).toBeTruthy();
    expect(
      screen.getByText(
        "Private leagues with standard rules. Only people with the entry code can join.",
      ),
    ).toBeTruthy();
    for (const label of ["Create", "Join with a code"]) {
      expect(screen.getByRole("button", { name: label })).toBeTruthy();
    }

    // Four bullets, as list items — not prose, and not a boxed callout.
    const bullets = screen.getAllByRole("listitem").map((li) => li.textContent);
    expect(bullets).toEqual([
      "Custom leagues follow standard league rules.",
      "Only people with the entry code can join.",
      "About 30% of participants share the prize pool.",
      "Enrollment stays open for 48 hours, then the league starts.",
    ]);

    // The counter reads as a sentence about characters, not a settings key.
    expect(screen.getByText("0/25 characters")).toBeTruthy();
    expect(screen.getByText("League name*")).toBeTruthy();
    expect(screen.getByText("Entry fee (USDC)*")).toBeTruthy();
    expect(screen.getByText("League length")).toBeTruthy();

    // Durations read as durations. "24:00" is a clock time, not a length.
    const durations = Array.from(
      screen.getByLabelText("League length").querySelectorAll("option"),
    ).map((option) => option.textContent);
    expect(durations).toEqual(["24 hours", "48 hours", "72 hours", "7 days"]);

    expect(
      screen.getByText(
        "Everyone must draft 3 reserves and can swap them in mid-league.",
      ),
    ).toBeTruthy();
    expect(
      screen.getByText("Share this code — it is how people join your league."),
    ).toBeTruthy();
    expect(
      screen.getByRole("button", { name: "Confirm and start" }),
    ).toBeTruthy();
  });

  it("submits on Enter — the create pane is a real form, the CTA its submit button", () => {
    const create = createHook();
    renderSheet(create);

    const nameField = screen.getByLabelText("League name");
    fireEvent.change(nameField, { target: { value: "Friends Cup" } });

    const form = nameField.closest("form");
    expect(form, "the create fields must sit inside a form").not.toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Confirm and start" })
        .getAttribute("type"),
    ).toBe("submit");
    // Copy / re-roll / the switch must NOT be submit buttons, or Enter-adjacent
    // clicks would start a league creation.
    for (const name of ["Copy", "Generate a new entry code"]) {
      expect(screen.getByRole("button", { name }).getAttribute("type")).toBe(
        "button",
      );
    }

    fireEvent.submit(form as HTMLFormElement);
    expect(create.start).toHaveBeenCalledTimes(1);
  });

  /**
   * The double-submit defects. `pending_leagues.name` is unique, so a second
   * run 409s and paints its error over the first run's LIVE wallet prompt —
   * the user is told the creation failed while signing the one that works.
   */
  it("refuses a second submit while a creation is running", () => {
    const create = createHook({ busy: true });
    renderSheet(create);

    fireEvent.change(screen.getByLabelText("League name"), {
      target: { value: "Friends Cup" },
    });
    const form = screen.getByLabelText("League name").closest("form");
    fireEvent.submit(form as HTMLFormElement);

    expect(create.start).not.toHaveBeenCalled();
  });

  it("disables the CTA and says so while a creation is running", () => {
    renderSheet(createHook({ busy: true }));

    // The spinner contributes its own "Working" label, so match on the copy.
    const cta = screen.getByRole("button", { name: /Creating…/ });
    expect(cta).toHaveProperty("disabled", true);
    expect(cta.getAttribute("aria-busy")).toBe("true");
    expect(
      screen.queryByRole("button", { name: "Confirm and start" }),
    ).toBeNull();
  });

  it("shows the field's own error instead of starting with a bad form", () => {
    const create = createHook();
    renderSheet(create);

    // No name typed. The CTA must surface the issue, not call start().
    fireEvent.click(screen.getByRole("button", { name: "Confirm and start" }));

    expect(create.start).not.toHaveBeenCalled();
    expect(screen.getByText("Give your league a name.")).toBeTruthy();
  });

  it("re-rolls the entry code on demand", () => {
    renderSheet(createHook());
    const before = screen.getByLabelText("Entry code").textContent;

    // One roll can collide (36^4-ish space, but a same-value roll is
    // possible); ten rolls colliding every time is not a working button.
    let changed = false;
    for (let round = 0; round < 10 && !changed; round += 1) {
      fireEvent.click(
        screen.getByRole("button", { name: "Generate a new entry code" }),
      );
      changed = screen.getByLabelText("Entry code").textContent !== before;
    }
    expect(changed).toBe(true);
  });

  it("flips super subs through the switch", () => {
    const create = createHook();
    renderSheet(create);

    fireEvent.click(screen.getByRole("switch", { name: /Super subs/ }));
    fireEvent.change(screen.getByLabelText("League name"), {
      target: { value: "Subs league" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and start" }));

    expect(create.start).toHaveBeenCalledWith(
      expect.objectContaining({ superSubs: true }),
    );
  });

  it("submits a fixed top-three split in basis points", () => {
    const create = createHook();
    renderSheet(create);

    fireEvent.click(
      screen.getByRole("switch", { name: "Use a fixed prize split" }),
    );
    expect(
      screen.getByText(
        "Fixed place weights: 1st 50%, 2nd 30%, 3rd 20%. There is no entry-fee minimum. Tied players share their places, and filled places receive any unused share.",
      ),
    ).toBeTruthy();
    fireEvent.change(screen.getByLabelText("League name"), {
      target: { value: "Podium Cup" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and start" }));

    expect(create.start).toHaveBeenCalledWith(
      expect.objectContaining({ fixedPrizeSplitBps: [5_000, 3_000, 2_000] }),
    );
  });

  it("shows a fixed-split validation issue before starting", () => {
    const create = createHook();
    renderSheet(create);

    fireEvent.click(
      screen.getByRole("switch", { name: "Use a fixed prize split" }),
    );
    fireEvent.change(screen.getByLabelText("2nd place (%)"), {
      target: { value: "20" },
    });
    fireEvent.change(screen.getByLabelText("3rd place (%)"), {
      target: { value: "30" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Confirm and start" }));

    expect(create.start).not.toHaveBeenCalled();
    expect(screen.getByText(/same as or less/)).toBeTruthy();
  });

  it("adds and labels a fourth paid place", () => {
    renderSheet(createHook());

    fireEvent.click(
      screen.getByRole("switch", { name: "Use a fixed prize split" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Add paid place" }));

    expect(screen.getByLabelText("4th place (%)")).toBeTruthy();
  });

  it("keeps the place a half-typed percentage would otherwise zero", () => {
    const create = createHook();
    renderSheet(create);

    fireEvent.click(
      screen.getByRole("switch", { name: "Use a fixed prize split" }),
    );
    fireEvent.change(screen.getByLabelText("1st place (%)"), {
      target: { value: "50." },
    });

    const first = screen.getByLabelText("1st place (%)") as HTMLInputElement;
    expect(first.value).toBe("50");
    expect(screen.getByText(/1st 50%, 2nd 30%, 3rd 20%/)).toBeTruthy();
  });

  it("offers to finish a parked creation before starting a new one", () => {
    const create = createHook({
      pending: vi.fn().mockReturnValue([
        {
          pendingLeagueId: "p1",
          name: "Parked Cup",
          entryCode: "ABCD12",
          walletAddress: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
          voucher: {
            caller: "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266",
            leagueId: "1",
            functionSelector: "0x11223344",
            nonce: "0",
            deadline: 1_800_000_000,
            expectedValue: "0",
            initialPrizepool: "0",
            referrer: "0x0000000000000000000000000000000000000000",
            referralBps: "0",
            digest: "0xdead",
            signature: "0xbeef",
          },
          step: "create",
          createHash: null,
          savedAt: Date.now(),
        },
      ]),
    });
    renderSheet(create);

    expect(screen.getByText("Parked Cup")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Finish creating" }));
    expect(create.resume).toHaveBeenCalledWith("p1");
  });
});

describe("CustomLeagueSheet — progress and done", () => {
  const midCreate: CreateState = {
    pendingLeagueId: "p1",
    name: "Friends Cup",
    entryCode: "ABCD12",
    step: "create",
    voucher: null,
    createHash: null,
    league: null,
    error: null,
  };

  it("renders each step by name while the flow runs", () => {
    renderSheet(createHook({ state: midCreate, busy: true }));

    expect(screen.getByText("Reserving your league")).toBeTruthy();
    expect(screen.getByText("Creating on-chain")).toBeTruthy();
    // The wallet step says out loud that creation is free.
    expect(screen.getByText(/no USDC moves/)).toBeTruthy();
  });

  it("renders the wallet-ownership copy for a wallet_not_owned failure", () => {
    // The kind comes from core's create flow; this map owns the words. The
    // copy must name the fix (sign in with the linked wallet) — the generic
    // "Something went wrong" is exactly what the kind exists to replace.
    renderSheet(
      createHook({
        state: { ...midCreate, step: "voucher" },
        error: new CreateError(
          "wallet_not_owned",
          "voucher",
          "A creation pass can only be issued for a wallet linked to your account.",
          false,
        ),
      }),
    );

    expect(
      screen.getByText("That wallet isn't linked to your account"),
    ).toBeTruthy();
    expect(
      screen.getByText(/Sign in with the wallet you want to host with/),
    ).toBeTruthy();
  });

  it("tells an entry-code collision from a name clash, and offers no retry", () => {
    // Both arrive as 409. "That name is taken" would send the player to
    // rename a league whose name was fine — the fix is a new CODE, and the
    // copy has to say which.
    renderSheet(
      createHook({
        state: { ...midCreate, step: "voucher" },
        error: new CreateError(
          "entry_code_taken",
          "voucher",
          "Another open league is already using this entry code.",
          false,
        ),
      }),
    );

    expect(screen.getByText("That entry code is already in use")).toBeTruthy();
    expect(screen.queryByText("That name is taken")).toBeNull();
    // Retrying re-sends the same code and can only collide again.
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
    expect(screen.getByRole("button", { name: "Back" })).toBeTruthy();
  });

  it("names the daily Solana create cap and offers no retry", () => {
    renderSheet(
      createHook({
        state: { ...midCreate, step: "voucher" },
        error: new CreateError(
          "solana_create_limit",
          "voucher",
          "You created today's maximum of Solana leagues.",
          false,
        ),
      }),
    );

    expect(
      screen.getByText("You've created today's Solana leagues"),
    ).toBeTruthy();
    expect(screen.getByText(/3 Solana leagues a day/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Try again" })).toBeNull();
  });

  it("hands out a fresh entry code when the player comes back from an error", () => {
    // This is what makes the collision copy's promise true: the error pane
    // unmounts the form, so returning to it re-runs `generateEntryCode` and
    // the player cannot resubmit the code that just collided.
    const create = createHook({
      state: { ...midCreate, step: "voucher" },
      error: new CreateError(
        "entry_code_taken",
        "voucher",
        "Another open league is already using this entry code.",
        false,
      ),
    });
    const { rerender } = renderSheet(create);

    // While erroring, the form — and its code — are not on screen at all.
    expect(screen.queryByLabelText("Entry code")).toBeNull();

    // "Back" resets the hook; re-render with the cleared state as the real
    // hook would, and the form comes back with a freshly rolled code.
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(create.reset).toHaveBeenCalled();

    rerender(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <MemoryRouter initialEntries={["/leagues"]}>
          <CustomLeagueSheet
            open
            onClose={vi.fn()}
            create={createHook({ state: null, error: null })}
          />
        </MemoryRouter>
      </QueryClientProvider>,
    );

    const code = screen.getByLabelText("Entry code").textContent ?? "";
    expect(code).toMatch(/^[A-Z]{4}[0-9]{2}$/);
  });

  it("shows the entry code and a draft link once confirmed", () => {
    renderSheet(
      createHook({
        state: {
          ...midCreate,
          step: "done",
          league: league({ id: "custom-1" }),
        },
      }),
    );

    expect(screen.getByText("ABCD12")).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "Draft your team" })
        .getAttribute("href"),
    ).toBe("/leagues/custom-1/draft");
    // The code is fixed once the league exists — no re-roll on this screen.
    expect(
      screen.queryByRole("button", { name: "Generate a new entry code" }),
    ).toBeNull();
  });
});

describe("CustomLeagueSheet — join by code", () => {
  function openJoinTab() {
    fireEvent.click(screen.getByRole("button", { name: "Join with a code" }));
  }

  function stubByCode(response: League | { status: number; error: string }) {
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        if (!url.includes("/leagues/by-code/")) {
          throw new Error(`unexpected request ${url}`);
        }
        if ("status" in response && "error" in response) {
          return Promise.resolve({
            ok: false,
            status: response.status,
            json: () => Promise.resolve({ error: response.error }),
            text: () => Promise.resolve(""),
          });
        }
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(response),
          text: () => Promise.resolve(""),
        });
      }),
    );
  }

  it("rejects a malformed code before calling the API", async () => {
    renderSheet(createHook());
    openJoinTab();

    fireEvent.change(screen.getByLabelText("Invite code"), {
      // A decoy literal, not a code.
      target: { value: "DEGEN2025".slice(0, 6) },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find league" }));

    expect(
      await screen.findByText(
        "Entry codes are 4 letters followed by 2 digits, like ABCD12.",
      ),
    ).toBeTruthy();
  });

  it("navigates to the draft with the code in the URL — the response redacts it", async () => {
    // GET /leagues/by-code/:code strips entry_code, and the detail endpoint
    // 404s for outsiders. The typed code in the URL is what lets the draft
    // page attach it to the join payload.
    stubByCode(league({ entry_code: null }));
    const onClose = vi.fn();
    renderSheet(createHook(), { onClose });
    openJoinTab();

    fireEvent.change(screen.getByLabelText("Invite code"), {
      target: { value: "abcd12" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find league" }));

    await waitFor(() => expect(screen.getByTestId("draft-route")).toBeTruthy());
    expect(onClose).toHaveBeenCalled();
  });

  it("says so when no league matches the code", async () => {
    stubByCode({ status: 404, error: "League not found" });
    renderSheet(createHook());
    openJoinTab();

    fireEvent.change(screen.getByLabelText("Invite code"), {
      target: { value: "ZZZZ99" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find league" }));

    expect(
      await screen.findByText("No league found for this code."),
    ).toBeTruthy();
  });

  it("submits on Enter — the code field is a real form, Find league its submit button", async () => {
    stubByCode(league({ entry_code: null }));
    const onClose = vi.fn();
    renderSheet(createHook(), { onClose });
    openJoinTab();

    const codeField = screen.getByLabelText("Invite code");
    fireEvent.change(codeField, { target: { value: "abcd12" } });

    const form = codeField.closest("form");
    expect(form, "the code field must sit inside a form").not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Find league" }).getAttribute("type"),
    ).toBe("submit");

    fireEvent.submit(form as HTMLFormElement);

    await waitFor(() => expect(screen.getByTestId("draft-route")).toBeTruthy());
    expect(onClose).toHaveBeenCalled();
  });

  it("drops a lookup answer for a code the player has since changed", async () => {
    let answer: (value: unknown) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(
        () =>
          new Promise((resolve) => {
            answer = resolve;
          }),
      ),
    );
    renderSheet(createHook());
    openJoinTab();

    const codeField = screen.getByLabelText("Invite code");
    fireEvent.change(codeField, { target: { value: "ABCD12" } });
    fireEvent.click(screen.getByRole("button", { name: "Find league" }));
    await waitFor(() => expect(fetch).toHaveBeenCalled());
    fireEvent.change(codeField, { target: { value: "WXYZ34" } });
    await act(async () => {
      answer({
        ok: true,
        status: 200,
        json: () => Promise.resolve(league({ joined: true })),
        text: () => Promise.resolve(""),
      });
    });

    expect(screen.queryByText("You're already in this league.")).toBeNull();
  });

  it("offers the league view instead of the draft when already joined", async () => {
    stubByCode(league({ joined: true }));
    renderSheet(createHook());
    openJoinTab();

    fireEvent.change(screen.getByLabelText("Invite code"), {
      target: { value: "ABCD12" },
    });
    fireEvent.click(screen.getByRole("button", { name: "Find league" }));

    expect(
      await screen.findByText("You're already in this league."),
    ).toBeTruthy();
    expect(
      screen
        .getByRole("link", { name: "View your league" })
        .getAttribute("href"),
    ).toBe("/leagues/custom-1");
  });
});
