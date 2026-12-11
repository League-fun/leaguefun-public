import { expect, test } from "@playwright/test";
import { openLeagues } from "./stack";

/**
 * Why a friend's username needs its own line on a phone.
 *
 * `ReferralPage`'s friends list is a `ListRow`: a leading avatar, the
 * username as the title, and a trailing block of figures. `ListRow` gives
 * the title `min-w-0 flex-1` and the trailing block `shrink-0`, so the
 * trailing block takes what it needs and the title takes what is left — and
 * when the trailing block carried leagues, XP and volume, what was left at
 * 320px was **0px**. The name, the one thing a friends list exists to show,
 * rendered as nothing.
 *
 * The fix moved leagues-and-XP into the subtitle below `sm`, leaving the
 * volume alone in the trailing block.
 *
 * MEASURED HERE RATHER THAN ON THE PAGE, deliberately. The friends list only
 * renders for a PRO viewer who also HAS a referee, and a referee is another
 * account signing up with this one's code — a write this suite's shared,
 * `fullyParallel` stack should not carry for a geometry check. So this
 * builds both arrangements out of `ListRow`'s own classes against the app's
 * real stylesheet, and measures them.
 *
 * What that costs: the markup below is a COPY, so `ListRow` could change
 * without this noticing. What it buys: the rule is measured on every
 * signoff instead of skipped on every signoff.
 */

/** `ListRow`'s own classes, copied verbatim from packages/ui/src/ListRow.tsx. */
const ROW = {
  root: "flex w-full min-h-14 items-center gap-3 rounded-md bg-transparent px-3 py-2 transition-colors",
  leading: "shrink-0",
  content: "flex min-w-0 flex-1 flex-col text-left",
  title: "text-sm font-semibold text-text truncate",
  subtitle: "truncate text-xs text-text-muted",
  trailing: "shrink-0 text-right text-sm text-text-secondary",
};

test.describe("a friend's row at 320px", () => {
  test("the username keeps its width once the figures move under it", async ({
    page,
  }) => {
    await openLeagues(page);
    await page.setViewportSize({ width: 320, height: 844 });

    const widths = await page.evaluate((row) => {
      const mount = document.createElement("div");
      // The referral card's own measure at 320px: the page's 12px gutters
      // and the card's 20px padding, both sides.
      mount.style.width = `${320 - 24 - 40}px`;
      document.body.appendChild(mount);

      /** One row. `trailing` is the block competing with the name. */
      const build = (subtitle: string, trailing: string) => {
        const el = document.createElement("div");
        el.className = row.root;
        el.innerHTML = `
          <span class="${row.leading}"><span style="display:block;width:32px;height:32px"></span></span>
          <span class="${row.content}">
            <span class="${row.title}" data-probe="title">cryptoqueen_2024</span>
            <span class="${row.subtitle}">${subtitle}</span>
          </span>
          <span class="${row.trailing}">${trailing}</span>`;
        mount.appendChild(el);
        return el;
      };

      // Before: three figures beside the name, the name's own line empty of
      // them. After: leagues and XP under the name, volume alone beside it.
      const before = build(
        "Invited 2 September 2026",
        `<span class="flex items-center gap-3 text-right text-xs tabular-nums">
           <span>12 leagues · 980.00 XP</span>
           <span class="font-semibold text-text">60.00 USDC</span>
         </span>`,
      );
      const after = build(
        "12 leagues · 980.00 XP",
        `<span class="flex items-center gap-3 text-right text-xs tabular-nums">
           <span class="font-semibold text-text">60.00 USDC</span>
         </span>`,
      );

      const width = (el: Element) =>
        el.querySelector("[data-probe='title']")?.getBoundingClientRect()
          .width ?? -1;
      const measured = { before: width(before), after: width(after) };
      mount.remove();
      return measured;
    }, ROW);

    // The arrangement this replaced, kept as the control: it is what makes
    // the number below a fix rather than a coincidence of this viewport.
    expect(
      widths.before,
      "the control: three figures beside the name leave it nothing",
    ).toBeLessThan(60);

    expect(
      widths.after,
      "the username has room once its figures move under it",
    ).toBeGreaterThan(90);
  });
});
