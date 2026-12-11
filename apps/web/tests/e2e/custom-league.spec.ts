import { expect, test } from "@playwright/test";
import {
  dialogLayer,
  dismissOnboarding,
  expectPressable,
  openLeagues,
  signInAsAnvil,
} from "./stack";

/**
 * The custom-league sheet, in a real browser at both widths.
 *
 * What can go wrong on this surface is presentation: wording, the shape of
 * the rules list, the entry code. None of that is something the API suite can
 * see, and only half of it is something jsdom can — jsdom has no layout, so it
 * cannot tell a readable sheet from one whose CTA is off the screen.
 *
 * So this spec pins two different things:
 *
 *   1. THE COPY, which is the parity with production; a reworded bullet is a
 *      regression against league.fun even though nothing throws. The unit
 *      test pins the same strings — this one proves they survive to a real
 *      render.
 *   2. THE GEOMETRY, which is what this suite exists for. A dialog can be
 *      rendered, accessible and unit tested while being physically
 *      unclickable, because a glass ancestor captured its `position: fixed`
 *      layer. This sheet opens inside that glass.
 *
 * It is the first spec here that needs an account: the sheet shows a sign-in
 * prompt to anonymous visitors, so there is no form to look at without one.
 */

const ENTRY_CODE = /^[A-Z]{4}[0-9]{2}$/;

async function openCustomLeague(page: import("@playwright/test").Page) {
  await signInAsAnvil(page);
  await openLeagues(page);
  await dismissOnboarding(page);
  await page.getByRole("button", { name: "Create league" }).click();
  const sheet = page.getByRole("dialog");
  await expect(sheet).toBeVisible();
  return sheet;
}

test.describe("custom league sheet", () => {
  test("owns the viewport, and Confirm can actually be pressed", async ({
    page,
  }) => {
    const sheet = await openCustomLeague(page);

    // The regression guard from join.spec, applied to the other dialog that
    // opens off this page. The layer IS the viewport, or a glass ancestor has
    // captured it and the sheet is drawn inside a card.
    const viewport = page.viewportSize();
    if (viewport === null) throw new Error("no viewport");
    const layer = await dialogLayer(sheet).boundingBox();
    expect(layer, "the sheet's fixed layer").not.toBeNull();
    expect(
      { width: layer?.width, height: layer?.height, x: layer?.x, y: layer?.y },
      "the sheet's fixed layer must cover the viewport, not a league card",
    ).toEqual({ width: viewport.width, height: viewport.height, x: 0, y: 0 });

    // The form is long and the sheet body scrolls, which is correct for a
    // phone — so the CTA is scrolled to first and only THEN required to be
    // hit-testable. Asserting it is on screen unscrolled would be asserting
    // something false about a legitimate design; asserting it can be reached
    // and pressed is the actual usability claim.
    const cta = sheet.getByRole("button", { name: "Confirm and start" });
    await cta.scrollIntoViewIfNeeded();
    await expectPressable(cta, "Confirm and start");
    await expect(cta).toBeEnabled();

    // Nothing pushes the page sideways at any width — 320px is checked by
    // mobile.spec; here the concern is this sheet's own two-column row.
    const overflow = await page.evaluate(
      () =>
        document.documentElement.scrollWidth >
        document.documentElement.clientWidth,
    );
    expect(overflow, "the sheet must not force horizontal scrolling").toBe(
      false,
    );
  });

  test("shows production's copy, not a paraphrase of it", async ({ page }) => {
    const sheet = await openCustomLeague(page);

    await expect(
      sheet.getByText("Custom league", { exact: true }),
    ).toBeVisible();
    await expect(
      sheet.getByText(
        "Private leagues with standard rules. Only people with the entry code can join.",
      ),
    ).toBeVisible();

    // "Join with a code" — a bare "Join" reads as a verb for the button next
    // to it on the grid, which does something else.
    for (const label of ["Create", "Join with a code"]) {
      await expect(sheet.getByRole("button", { name: label })).toBeVisible();
    }

    for (const bullet of [
      "Custom leagues follow standard league rules.",
      "Only people with the entry code can join.",
      "About 30% of participants share the prize pool.",
      "Enrollment stays open for 48 hours, then the league starts.",
    ]) {
      await expect(
        sheet.getByRole("listitem").filter({ hasText: bullet }),
      ).toBeVisible();
    }

    await expect(sheet.getByText("0/25 characters")).toBeVisible();
    // A duration, not a clock time ("24:00").
    await expect(
      sheet
        .getByLabel("League length")
        .getByRole("option", { name: "24 hours" }),
    ).toBeAttached();
    await expect(
      sheet.getByText(
        "Everyone must draft 3 reserves and can swap them in mid-league.",
      ),
    ).toBeVisible();

    await sheet
      .getByRole("switch", { name: "Use a fixed prize split" })
      .click();
    await expect(sheet.getByLabel("1st place (%)")).toHaveValue("50");
    await expect(sheet.getByLabel("2nd place (%)")).toHaveValue("30");
    await expect(sheet.getByLabel("3rd place (%)")).toHaveValue("20");
    await sheet.getByRole("button", { name: "Winner takes all" }).click();
    await expect(sheet.getByLabel("1st place (%)")).toHaveValue("100");
  });

  test("hands over a usable entry code before anything is submitted", async ({
    page,
  }) => {
    const sheet = await openCustomLeague(page);

    // The code exists on OPEN. Production shows the player the code they are
    // about to share while they are still filling the form, rather than
    // revealing it after the league is already on-chain.
    // By ROLE, not by label: "Generate a new entry code" contains "Entry code"
    // too, so a label lookup resolves to the field AND the re-roll button. The
    // field is an `<output>`, whose implicit role is status.
    const field = sheet.getByRole("status", { name: "Entry code" });
    await expect(field).toBeVisible();
    const first = (await field.textContent())?.trim() ?? "";
    expect(
      first,
      "the pre-generated code must be valid without typing",
    ).toMatch(ENTRY_CODE);

    // Both actions sit beside the code, below the fold at 390px until the
    // sheet body is scrolled — the same long-form situation as the CTA, so
    // they are scrolled to before being required to be hit-testable.
    const reroll = sheet.getByRole("button", {
      name: "Generate a new entry code",
    });
    const copy = sheet.getByRole("button", { name: "Copy" });
    await reroll.scrollIntoViewIfNeeded();
    await expectPressable(reroll, "New");
    await expectPressable(copy, "Copy");

    // One roll can repeat by chance out of 45,697,600; five in a row cannot.
    let changed = false;
    for (let round = 0; round < 5 && !changed; round += 1) {
      await reroll.click();
      const next = (await field.textContent())?.trim() ?? "";
      expect(next, "every rolled code must still be valid").toMatch(ENTRY_CODE);
      changed = next !== first;
    }
    expect(changed, "New must roll a different code").toBe(true);
  });
});
