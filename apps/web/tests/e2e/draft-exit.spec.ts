import { expect, type Page, test } from "@playwright/test";
import { expectPressable, openDraft, openLeagues } from "./stack";

/**
 * "Leave the draft?" (Figma 354:428) — the guard added around the
 * draft screen so a picked coin isn't lost to leaving mid-draft.
 *
 * The two widths exit through genuinely different mechanisms, which is why
 * this is a browser suite and not just `DraftPage.test.tsx`/`AppRoutes.test.tsx`:
 *
 *  - On a PHONE the draft is a routed page, so leaving is a click on an
 *    in-app `<a>` — the bottom tab bar here. Caught by a capture-phase click
 *    listener (`useUnsavedDraftGuard`).
 *  - At DESKTOP width the draft is drawn inside the league overlay
 *    (`AppRoutes.tsx`'s `LeagueOverlay`), so the header nav sits BEHIND the
 *    dialog's scrim and is not reachable at all — confirmed by this file
 *    before the guard existed, where clicking it simply timed out. Leaving is
 *    Escape, which the overlay already owns; the guard reaches it through
 *    `lib/draftExitGuard`'s registry rather than a click listener.
 *
 * Both are real browser mechanics (focus-trapped dialogs, capture-phase
 * event races) that jsdom cannot stand in for.
 *
 * `stack.ts`'s `openExitGuard` opens the SAME dialog through a third route —
 * the draft header's "League details" link, which exists in both
 * presentations — because the other specs measure the dialog's own rules
 * (touch targets, the scroll lock, the three dismissals) and need one gesture
 * that works at either width. This file keeps its own per-width mechanisms on
 * purpose: they are its subject.
 */

async function reachDraft(page: Page) {
  await openLeagues(page);
  // `openDraft` waits for the coin picker, which is this screen's own proof
  // of arrival.
  await openDraft(page);
}

async function fillCaptain(page: Page) {
  await page
    .getByRole("button", { name: /^Captain: /i })
    .first()
    .click();
}

/** Confirm dialog, or the request to leave, depending on width. */
async function attemptLeave(page: Page, isMobile: boolean) {
  if (isMobile) {
    await page.getByRole("link", { name: "Leaderboard" }).click();
  } else {
    await page.keyboard.press("Escape");
  }
}

test.describe("draft screen — leaving with an unsaved team", () => {
  test("an empty draft leaves without asking", async ({ page, isMobile }) => {
    await reachDraft(page);

    await attemptLeave(page, isMobile);

    await expect(page.getByText("Leave the draft?")).toHaveCount(0);
    if (isMobile) {
      await expect(page).toHaveURL(/\/leaderboard/);
    } else {
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
  });

  test("a filled slot is asked about, and both actions are pressable", async ({
    page,
    isMobile,
  }) => {
    await reachDraft(page);
    await fillCaptain(page);

    await attemptLeave(page, isMobile);

    const dialog = page.getByRole("dialog", {
      name: "Leave the draft?",
    });
    await expect(dialog).toBeVisible();
    // Nothing navigated — the draft is still underneath.
    await expect(page).toHaveURL(/\/draft$/);

    const exit = dialog.getByRole("button", { name: "Exit" });
    const keep = dialog.getByRole("button", { name: "Keep Building" });
    await expectPressable(exit, "Exit");
    await expectPressable(keep, "Keep Building");

    await keep.click();
    await expect(dialog).toHaveCount(0);
    await expect(
      page.getByRole("searchbox", { name: /search coins/i }),
    ).toBeVisible();
  });

  test("Exit lets the deferred navigation through", async ({
    page,
    isMobile,
  }) => {
    await reachDraft(page);
    await fillCaptain(page);
    await attemptLeave(page, isMobile);
    await page
      .getByRole("dialog", { name: "Leave the draft?" })
      .getByRole("button", { name: "Exit" })
      .click();

    if (isMobile) {
      await expect(page).toHaveURL(/\/leaderboard/);
    } else {
      // Escape on the overlay closes back to the grid it was opened from.
      await expect(page).toHaveURL(/\/leagues$/);
      await expect(page.getByRole("dialog")).toHaveCount(0);
    }
  });
});
