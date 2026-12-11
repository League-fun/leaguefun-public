import { expect, type Page, test } from "@playwright/test";
import {
  dialogLayer,
  dismissOnboarding,
  expectPressable,
  joinLink,
  openDraft,
  openExitGuard,
  openLeagues,
  signInAsAnvil,
} from "./stack";

/**
 * The join journey, at both widths: grid → "Pick your team" → the draft.
 *
 * ONE click (owner, 2026-09-03). A dialog rendered inside `LeagueCard`, whose
 * glass panel carries
 * `backdrop-filter`, gets that panel as the containing block for its
 * `position: fixed` layer — correct in every way a unit test can check and
 * unusable in every way that matters, with no way to touch its button.
 *
 * So the rule pinned here is "a dialog's fixed layer is the VIEWPORT, not an
 * ancestor's box", measured on whichever dialog is outermost on the journey
 * at this width.
 */

test.describe("the join journey", () => {
  test("one click from the grid reaches the draft screen", async ({
    page,
    isMobile,
  }) => {
    await openLeagues(page);
    // The first card with no XP gate can sit below the fold at 390x844. A
    // player scrolls the grid to it; the centre keeps it clear of the tab bar.
    await joinLink(page).evaluate((el) =>
      el.scrollIntoView({ block: "center" }),
    );

    // Pressable BEFORE it is clicked: Playwright's own `click()` scrolls an
    // element into view first, so a click that works proves nothing about
    // whether a player could have reached it.
    await expectPressable(joinLink(page), "Pick your team");
    await joinLink(page).click();

    await expect(page).toHaveURL(/\/leagues\/[^/]+\/draft/);
    await expect(
      page.getByRole("searchbox", { name: /search coins/i }),
    ).toBeVisible();

    // No confirmation step in between — nothing to dismiss, and at ≥768px the
    // ONLY dialog on screen is the draft's own overlay presentation. Getting
    // this right is how the two presentations stay tested: on a phone the
    // draft is a routed page and there is no dialog at all.
    await expect(
      page.getByRole("dialog", { name: "Build your team" }),
    ).toHaveCount(isMobile ? 0 : 1);
    await expect(page.getByRole("dialog")).toHaveCount(isMobile ? 0 : 1);
  });

  test("the outermost dialog's fixed layer covers the viewport, not a card", async ({
    page,
    isMobile,
  }) => {
    // THE regression, on the dialog that is top-level at this width:
    //  - ≥768px the draft itself is drawn in `Overlay` over the grid;
    //  - on a phone the draft is a page, so the exit guard is the outermost
    //    dialog on the journey.
    // Both go through `dialogPortal`, which is the mechanism that broke.
    // (A dialog NESTED inside the overlay is deliberately NOT lifted — the
    // panel's `contain: paint` is what keeps the draft's `fixed` join bar
    // pinned to the panel instead of to the viewport behind the scrim — which
    // is why this asserts on the outermost one rather than on any dialog.)
    await openLeagues(page);
    let dialog = page.getByRole("dialog", { name: "Build your team" });
    if (isMobile) {
      dialog = await openExitGuard(page);
    } else {
      await openDraft(page);
    }
    await expect(dialog).toBeVisible();

    const viewport = page.viewportSize();
    if (viewport === null) throw new Error("no viewport");
    const layer = await dialogLayer(dialog).boundingBox();
    expect(layer, "the dialog's fixed layer").not.toBeNull();
    expect(
      { width: layer?.width, height: layer?.height, x: layer?.x, y: layer?.y },
      "the dialog's fixed layer must cover the viewport, not a card",
    ).toEqual({ width: viewport.width, height: viewport.height, x: 0, y: 0 });

    // The dialog itself fits on screen — no part of it clipped away. A card's
    // `overflow: hidden` can clip a fixed layer it has captured just above
    // the primary action.
    const panel = await dialog.boundingBox();
    expect(panel).not.toBeNull();
    expect(panel?.y ?? -1).toBeGreaterThanOrEqual(0);
    expect((panel?.y ?? 0) + (panel?.height ?? 0)).toBeLessThanOrEqual(
      viewport.height,
    );
  });
});

/**
 * The three ways a dialog goes away, on the dialog that is still ON the
 * journey.
 *
 * The rule is the dialog contract in `useDialogSurface`, measured on the
 * draft's exit guard — reached at both widths by the same gesture
 * (`openExitGuard`), and mounted inside the desktop overlay, which is the
 * harder arrangement of the two.
 */
test.describe("dialog dismissal — the draft's exit guard", () => {
  test("Keep Building closes it and leaves the draft where it was", async ({
    page,
  }) => {
    await openLeagues(page);
    const dialog = await openExitGuard(page);

    const keep = dialog.getByRole("button", { name: "Keep Building" });
    const exit = dialog.getByRole("button", { name: "Exit" });
    await expectPressable(keep, "Keep Building");
    await expectPressable(exit, "Exit");
    await keep.click();

    await expect(dialog).toHaveCount(0);
    // The deferred navigation really was cancelled, not merely hidden.
    await expect(page).toHaveURL(/\/draft$/);
    await expect(
      page.getByRole("searchbox", { name: /search coins/i }),
    ).toBeVisible();
  });

  test("Escape closes it", async ({ page }) => {
    await openLeagues(page);
    const dialog = await openExitGuard(page);

    await page.keyboard.press("Escape");

    // Escape reaches the INNER dialog, not the overlay behind it — that is
    // `dialogStack`'s job, decided by DOM containment rather than by
    // registration order, and this is the composition it exists for.
    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/draft$/);
  });

  test("a click on the scrim closes it", async ({ page }) => {
    await openLeagues(page);
    const dialog = await openExitGuard(page);

    // The scrim is a real button covering the layer. Click the midpoint of its
    // TOP EDGE, not a corner: at ≥768px this guard is nested inside the draft
    // overlay, whose panel is `rounded-lg overflow-hidden`, so the nested
    // layer's corner pixels are clipped away and a click there lands on the
    // overlay panel instead ("Build your team" intercepts the pointer at
    // (4,4) and the click times out). The top edge's midpoint is on the scrim at both
    // widths — the guard's own panel is centred well below it — and the
    // straight edge has no corner to clip.
    const scrim = dialogLayer(dialog)
      .getByRole("button", { name: "Close" })
      .first();
    const box = await scrim.boundingBox();
    if (box === null) throw new Error("the scrim has no box to click");
    await scrim.click({ position: { x: Math.round(box.width / 2), y: 8 } });

    await expect(dialog).toHaveCount(0);
    await expect(page).toHaveURL(/\/draft$/);
  });
});

/**
 * How a finished join ends (docs/DECISIONS.md, 2026-09-17): one action, and
 * the list it lands on shows the league just joined.
 *
 * The suite must not pay, because other specs join the same seeded leagues in
 * parallel. So the join reaches `done` the way a lagging indexer makes it:
 * the first attempt fails, a record at step `confirm` is stored, and "Try
 * again" resumes into the confirm poll. The voucher request and the poll are
 * answered here; nothing reaches the chain or the database.
 */
test.describe("the end of a finished join", () => {
  // Sign-in, the leagues page and the draft load before the done sheet opens; the default 20s covers one.
  test.slow();

  /** The seeded league's id, read off the grid's own join link. */
  async function joinableLeagueId(page: Page): Promise<string> {
    const href = await joinLink(page).getAttribute("href");
    const id = href?.match(/^\/leagues\/([^/]+)\/draft$/)?.[1];
    expect(id, `the join link's href was ${href}`).toBeTruthy();
    return id as string;
  }

  /**
   * Reaches the done sheet without paying: the first attempt fails (the
   * voucher request answered 500), a record at step `confirm` is stored, and
   * "Try again" resumes into the confirm poll, answered 200. Nothing reaches
   * the chain or the database.
   *
   * So these tests prove the EXIT, not the join. The voucher, approve and
   * apply steps are stubbed past; the money path is the API suite's.
   */
  async function reachDoneSheet(page: Page): Promise<string> {
    await signInAsAnvil(page);
    const walletAddress = await page.evaluate(async (modulePath) => {
      const session = (await import(/* @vite-ignore */ modulePath)) as {
        currentDevAccount: () => { address: string } | null;
      };
      return session.currentDevAccount()?.address ?? null;
    }, "/src/host/devSession.ts");
    if (!walletAddress)
      throw new Error("the selected dev account has no wallet");
    expect(walletAddress, "the selected dev account has no wallet").toMatch(
      /^0x[0-9a-fA-F]{40}$/,
    );
    await openLeagues(page);
    await dismissOnboarding(page);
    const leagueId = await joinableLeagueId(page);

    await page.route(`**/leagues/${leagueId}/join`, (route) =>
      route.request().method() === "POST"
        ? route.fulfill({
            status: 500,
            json: { error: "voucher service unavailable" },
          })
        : route.fallback(),
    );
    await page.route(`**/leagues/${leagueId}/teams/me/confirm`, (route) =>
      route.fulfill({ status: 200, json: {} }),
    );

    await openDraft(page);
    const autoPick = page.getByRole("button", {
      name: "Auto-pick the best performers of the last 24h",
    });
    await expect(autoPick).toBeEnabled({ timeout: 15_000 });
    await autoPick.click();
    await page.getByRole("button", { name: /^Join for / }).click();

    // What core writes once the apply has landed and only the confirm is
    // left. `expectedValue` because the resume reads it before the poll.
    // The key carries the account's DID (`joinStore.ts`, `devDid`). Resume
    // requires the exact wallet that started the join.
    await page.evaluate(
      ({ id, wallet }) => {
        const index = localStorage.getItem("leaguefun.dev-account.v1");
        localStorage.setItem(
          `leaguefun.join.did:privy:anvil-${index}:${id}`,
          JSON.stringify({
            leagueId: id,
            walletAddress: wallet,
            voucher: { expectedValue: "5000000" },
            step: "confirm",
            applyHash: `0x${"ab".repeat(32)}`,
            savedAt: Date.now(),
          }),
        );
      },
      { id: leagueId, wallet: walletAddress },
    );
    await page.getByRole("button", { name: "Try again" }).click();
    await expect(
      page.getByRole("dialog", { name: "You're in!" }),
    ).toBeVisible();
    return leagueId;
  }

  test("offers one action, and it lands on the list with the league in view", async ({
    page,
  }) => {
    const leagueId = await reachDoneSheet(page);

    const sheet = page.getByRole("dialog", { name: "You're in!" });
    const footer = sheet.locator('[data-slot="sheet-footer"]');
    await expect(footer.getByRole("button")).toHaveCount(1);
    const exit = footer.getByRole("button", { name: "Back to leagues" });
    await expect(exit).toBeFocused();
    await expectPressable(exit, "Back to leagues");

    await exit.click();

    await expect(page).toHaveURL(/\/leagues$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
    // Most of the card, not a sliver of it under the header or at the edge
    // of the Active carousel.
    await expect(page.locator(`[data-league-id="${leagueId}"]`)).toBeInViewport(
      { ratio: 0.5 },
    );
  });

  test("the scrim takes the same exit as the button", async ({ page }) => {
    // `JoinSheet.test.tsx` pins the scrim to `goToLeagues` in jsdom.
    // This is the check jsdom cannot do: the scrim is a real, clickable
    // element in a real layout. `JoinConfirmModal` shipped with that bug.
    await reachDoneSheet(page);
    const dialog = page.getByRole("dialog", { name: "You're in!" });

    // On a finished join the scrim, the ✕ and the action all announce the
    // exit, because all three take it. Scoping to this dialog's own layer
    // picks this sheet's scrim, and `first` picks it over the ✕ and the
    // action inside the panel.
    // At ≥768px this sheet sits inside the draft's own `Overlay`. That panel
    // is `rounded-lg overflow-hidden`, so a center click lands on its content.
    // The click goes to the scrim's top edge instead, as the exit guard's
    // scrim test above does.
    const scrim = dialogLayer(dialog)
      .getByRole("button", { name: "Back to leagues" })
      .first();
    const box = await scrim.boundingBox();
    if (box === null) throw new Error("the scrim has no box to click");
    await scrim.click({ position: { x: Math.round(box.width / 2), y: 8 } });

    await expect(page).toHaveURL(/\/leagues$/);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });
});
