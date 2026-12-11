import { expect, type Page, test } from "@playwright/test";
import {
  expectPressable,
  openDraft,
  openExitGuard,
  openLeagues,
  signInAsAnvil,
} from "./stack";

/**
 * The phone pass. These are `apps/web`'s own stated mobile rules, measured:
 *
 *   - touch targets ≥44px, and on screen (apps/web/CLAUDE.md, packages/ui)
 *   - no horizontal body scroll, down to 320px (index.css's `overflow-x: clip`)
 *   - a dialog locks the page behind it (`useDialogSurface`)
 *
 * Mobile only. The desktop project would pass the touch-target rule for
 * uninteresting reasons and the scroll-lock one by accident: at 1280x800 the
 * grid is often already scrolled to its end, where a broken scroll lock is
 * invisible.
 */
/**
 * The dialog that opens OVER the grid, without leaving it — what the scroll
 * lock needs, and what the join CTA (a link to the draft) is not. Anonymous
 * on purpose: the sheet's chrome is what these tests measure, and its form is
 * `custom-league.spec.ts`'s subject.
 */
async function openCreateLeagueSheet(page: Page) {
  await page.getByRole("button", { name: /create league/i }).click();
  await expect(page.getByRole("dialog")).toBeVisible();
}

test.describe("mobile", () => {
  test.skip(
    ({ isMobile }) => !isMobile,
    "these are the phone presentation's own rules",
  );

  test("a dialog's actions are thumb-sized and on screen", async ({ page }) => {
    // Measured on the draft's exit guard: a rule has to be measured on a
    // dialog a player actually reaches, and `openExitGuard` is that dialog —
    // see stack.ts.
    await openLeagues(page);
    const dialog = await openExitGuard(page);

    for (const name of ["Exit", "Keep Building"]) {
      const hit = await expectPressable(
        dialog.getByRole("button", { name }),
        name,
      );
      expect(hit.height, `${name} is a touch target`).toBeGreaterThanOrEqual(
        44,
      );
    }

    // The close affordance in the header is an icon button and has the same
    // obligation — it is the smallest thing in the dialog.
    const close = dialog.getByRole("button", { name: "Close" });
    const hit = await expectPressable(close, "Close");
    expect(Math.min(hit.width, hit.height)).toBeGreaterThanOrEqual(44);
  });

  test("the page behind the dialog does not scroll", async ({ page }) => {
    await openLeagues(page);
    // Somewhere with room to move in both directions, so a failure cannot hide
    // behind the page already being at its end.
    await page.evaluate(() => window.scrollTo(0, 300));
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(0);

    // The create-league sheet, and NOT the exit guard the other dialog rules
    // use: this rule is about the page BEHIND a dialog, so it has to be a
    // dialog that opens over a page mid-scroll. The join CTA navigates, which
    // would leave this test measuring the draft screen from the top of its
    // own scroll.
    await openCreateLeagueSheet(page);
    const before = await page.evaluate(() => window.scrollY);

    // Opening the sheet scrolled its button into view, and "Create league" is the
    // LAST thing on the grid — so the page is probably at its end now, where a wheel
    // DOWN proves nothing. Wheel both ways and check after each: whichever direction
    // has room is the one a broken lock would move in, and at least one of them
    // always has room because the grid is taller than the phone.
    expect(
      await page.evaluate(
        () => document.documentElement.scrollHeight > window.innerHeight,
      ),
      "the grid must be taller than the viewport for this test to mean anything",
    ).toBe(true);

    // `body { overflow: hidden }` alone is a no-op here, because
    // `html { overflow-x: clip }` stops the viewport taking its overflow from
    // the body — the grid slides around under the dialog.
    for (const delta of [600, -600]) {
      await page.mouse.wheel(0, delta);
      await page.waitForTimeout(300);
      expect(
        await page.evaluate(() => window.scrollY),
        `the page moved underneath an open dialog (wheel ${delta})`,
      ).toBe(before);
    }
  });

  test("the page scrolls again once the dialog is dismissed", async ({
    page,
  }) => {
    // The other half: a lock nobody releases is worse than no lock.
    await openLeagues(page);
    await openCreateLeagueSheet(page);
    await page.keyboard.press("Escape");
    await expect(page.getByRole("dialog")).toHaveCount(0);

    // "Create league" is the last thing on the grid, so opening the sheet left
    // the page at its END, where a wheel-down moves nothing. Put the page back
    // at the top first. That does not pre-answer the question: programmatic scrolling
    // works even under a lock; only the wheel below can prove it was released.
    await page.evaluate(() => window.scrollTo(0, 0));
    await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0);

    await page.mouse.wheel(0, 400);
    await expect
      .poll(() => page.evaluate(() => window.scrollY))
      .toBeGreaterThan(0);
  });

  test("the leagues grid never scrolls sideways", async ({ page }) => {
    await openLeagues(page);

    const overflow = await page.evaluate(() => ({
      scrollWidth: document.documentElement.scrollWidth,
      innerWidth: window.innerWidth,
    }));
    expect(
      overflow.scrollWidth,
      "something on the grid is wider than the phone",
    ).toBeLessThanOrEqual(overflow.innerWidth);

    // And it survives the app's narrowest supported width, which is where the
    // dashboard's `-mx-4` bleed and the card's fixed hero band both bite.
    await page.setViewportSize({ width: 320, height: 844 });
    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      )
      .toBeLessThanOrEqual(0);
  });

  test("the header collapses to logo, bell and account control — Invite Friends is not on screen", async ({
    page,
  }) => {
    // `buttonClasses()`'s own unconditional `inline-flex` and a header
    // `hidden sm:inline-flex` on the SAME element via the non-deduping `cx()`
    // (see its doc comment) let Tailwind's generated stylesheet order, not
    // the class string's order, pick the winner — which keeps "Invite
    // Friends" on screen below 640px, overlapping the logo
    // (apps/web/CLAUDE.md: "Below 640px the header keeps just the logo, the
    // bell and the account control"). jsdom has no layout, so Nav.test.tsx
    // asserting the class NAMES are present cannot catch this — only a real
    // browser computing the cascade can.
    //
    // SIGNED IN, deliberately. Invite Friends is gated on authentication (a
    // referral link is minted from an account), so a signed-out phone simply
    // does not render the element and this test would pass without measuring
    // anything. The cascade bug it exists for can only appear on a page that
    // renders the button, and that is a signed-in one.
    await signInAsAnvil(page);
    await openLeagues(page);

    const header = page.getByRole("banner").first();
    await expect(
      header.getByRole("link", { name: "Invite Friends" }),
    ).toBeHidden();

    // The logo has to actually be readable, not just present — "league.f"
    // clipped by a button it should not have to share room with.
    const logo = header.getByRole("link", { name: "League.fun" });
    await expect(logo).toBeVisible();
    const box = await logo.boundingBox();
    expect(
      box?.width,
      "the wordmark has room to render in full",
    ).toBeGreaterThan(60);
  });

  test("an inline control keeps a 44px target through its pseudo-element", async ({
    page,
  }) => {
    // The draft's "Why?" sits inside a sentence and its "?" is an 18px glyph;
    // neither can grow without breaking its row, so each takes its target
    // from a `before:` pseudo-element. A bounding box cannot see that — only
    // a hit test beside the glyph can, which is what a thumb does.
    await openLeagues(page);
    await openDraft(page);

    const controls = [
      page.getByRole("button", { name: "Why?" }),
      page.getByRole("button", { name: /^Why are .* locked\?$/ }),
    ];
    for (const control of controls) {
      await control.scrollIntoViewIfNeeded();
      const box = await control.boundingBox();
      if (!box) throw new Error("the control has no box");
      const cx = box.x + box.width / 2;
      const cy = box.y + box.height / 2;
      // 21px above and below the centre: inside a 44px target, outside the
      // glyph itself.
      for (const dy of [-21, 21]) {
        const hitsControl = await control.evaluate(
          (el, point) => document.elementFromPoint(point.x, point.y) === el,
          { x: cx, y: cy + dy },
        );
        expect(hitsControl, `a tap ${dy}px from the glyph's centre`).toBe(true);
      }
    }
  });

  test("a sheet's entrance leaves no transform behind once it has settled", async ({
    page,
  }) => {
    // The recipe fills backwards on purpose: a lingering `translate(0)` would
    // make the panel the containing block for any `position: fixed`
    // descendant, and the draft screen pins its join bar with `fixed`. This
    // measures the rule where the animation actually runs.
    await openLeagues(page);
    await openCreateLeagueSheet(page);
    const dialog = page.getByRole("dialog");

    expect(
      await dialog.evaluate((el) => getComputedStyle(el).animationName),
      "the bottom sheet rises in",
    ).toBe("lf-sheet-up");

    await dialog.evaluate((el) =>
      Promise.all(el.getAnimations().map((animation) => animation.finished)),
    );
    expect(await dialog.evaluate((el) => getComputedStyle(el).transform)).toBe(
      "none",
    );
  });

  test("an open sheet does not scroll sideways at 320px either", async ({
    page,
  }) => {
    // The grid was covered; a DIALOG at the narrowest width was not, and a
    // sheet that overflows cannot be scrolled back into view because the page
    // behind it is locked.
    //
    // Scope, stated honestly: this suite is session-free, and CustomLeagueSheet
    // renders a sign-in prompt when !isAuthenticated — so what is measured here
    // is the SHEET'S OWN CHROME at 320px (panel, header, close control, safe
    // areas), not the form inside it. The Switch on the signed-in branch is
    // NOT covered by this test.
    await openLeagues(page);
    await page.setViewportSize({ width: 320, height: 844 });
    await openCreateLeagueSheet(page);

    await expect
      .poll(() =>
        page.evaluate(
          () => document.documentElement.scrollWidth - window.innerWidth,
        ),
      )
      .toBeLessThanOrEqual(0);
  });

  test("the section pills start at the left edge, and never clip the first one", async ({
    page,
  }) => {
    // The dashboard's pill row is a horizontal scroller that starts at the
    // left edge, so the first pill is reachable at every width. jsdom has no
    // layout, and the document-overflow rule above stays green while a pill
    // is clipped inside the row's own scroller.
    await openLeagues(page);
    const nav = page.getByRole("navigation", {
      name: "Jump to a league section",
    });
    const pills = nav.getByRole("button");

    /** The first pill's offset inside the nav's own box. */
    const leftGap = async () => {
      const box = await nav.boundingBox();
      const first = await pills.first().boundingBox();
      if (!box || !first) throw new Error("the pill row is missing");
      return first.x - box.x;
    };

    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 844 });
      const gap = await leftGap();
      expect(
        Math.abs(gap),
        `All leagues is ${gap}px from the left of its scroller at ${width}px`,
      ).toBeLessThanOrEqual(0.5);
    }
  });
});
