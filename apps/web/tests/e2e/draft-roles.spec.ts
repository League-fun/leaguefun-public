import { expect, test } from "@playwright/test";
import { openDraft, openLeagues } from "./stack";

/**
 * The role buttons on the draft screen, at both widths, against the seeded
 * league: a Starter is a starter, and a roster with no captain can still set one.
 *
 * Both rules live in core (docs/DECISIONS.md, "2026-09-06 — Owner: only the
 * player sets the captain") and are unit tested there. They are measured here
 * too because the draft is reconciled during render, and the roster the
 * player sees is the reconciled one, so a repair that only a render performs
 * is invisible to a test of the reducer alone.
 */

test.describe("draft — the role buttons", () => {
  test("the first Starter stays a starter, not a captain", async ({ page }) => {
    await openLeagues(page);
    await openDraft(page);

    const starter = page.getByRole("button", { name: /^Starter: /i }).first();
    const ticker = ((await starter.getAttribute("aria-label")) ?? "").replace(
      /^Starter: /i,
      "",
    );
    expect(ticker.length).toBeGreaterThan(0);
    await starter.click();

    await expect(starter).toHaveAttribute("aria-pressed", "true");
    await expect(
      page.getByRole("button", { name: `Captain: ${ticker}` }),
    ).toHaveAttribute("aria-pressed", "false");
    await expect(
      page.getByRole("button", {
        name: `Remove ${ticker} from your starter slot`,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /from your captain slot$/ }),
    ).toHaveCount(0);
  });

  test("setting a starter as captain while captainless vacates its slot, and the slot refills", async ({
    page,
  }) => {
    await openLeagues(page);
    await openDraft(page);

    // Capture five tickers first, then click each by name: a positional
    // handle re-resolves after every click and every market re-render, and a
    // missing label must fail with its cause, not with a bare timeout.
    const starters = page.getByRole("button", { name: /^Starter: /i });
    const labels: string[] = [];
    for (let index = 0; index < 5; index += 1) {
      const label = (
        (await starters.nth(index).getAttribute("aria-label")) ?? ""
      ).replace(/^Starter: /i, "");
      expect(
        label.length,
        `Starter button ${index} has no ticker`,
      ).toBeGreaterThan(0);
      labels.push(label);
    }
    for (const label of labels.slice(0, 4)) {
      await page.getByRole("button", { name: `Starter: ${label}` }).click();
    }
    await expect(
      page.getByRole("button", { name: /from your starter slot$/ }),
    ).toHaveCount(4);

    // Captain on the second starter: it leaves its starter slot and nothing
    // takes its place: `players` never holds a null, and the slot refills.
    await page.getByRole("button", { name: `Captain: ${labels[1]}` }).click();
    await expect(
      page.getByRole("button", {
        name: `Remove ${labels[1]} from your captain slot`,
      }),
    ).toBeVisible();
    await expect(
      page.getByRole("button", { name: /from your starter slot$/ }),
    ).toHaveCount(3);

    // The vacated slot takes a fifth coin, which completes the team.
    await page.getByRole("button", { name: `Starter: ${labels[4]}` }).click();
    await expect(
      page.getByRole("button", { name: /from your starter slot$/ }),
    ).toHaveCount(4);
  });
});
