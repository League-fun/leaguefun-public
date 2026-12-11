import { expect, type Page, type Route, test } from "@playwright/test";
import { dismissOnboarding, expectPressable, signInAsAnvil } from "./stack";

/**
 * The profile's "Referral code" card, measured in a browser at both widths.
 *
 * The server sets a referrer once, and both projects sign in as the same anvil
 * account on one stack. A real write in the first project would hide the card
 * from the second. So `/users/self` is the real response with `has_referrer`
 * patched, and the POST is answered here. The API suite exercises the real
 * write (`referral_test.ts`, "set referrer").
 */

function cors(route: Route, methods: string) {
  const headers = route.request().headers();
  return {
    "access-control-allow-origin": headers.origin ?? "*",
    "access-control-allow-headers":
      headers["access-control-request-headers"] ??
      "authorization, content-type",
    "access-control-allow-methods": methods,
  };
}

async function serveReferrerState(page: Page): Promise<() => number> {
  let referrerSet = false;
  let posts = 0;

  await page.route(
    (url) => url.pathname === "/users/self",
    async (route) => {
      const request = route.request();
      if (request.resourceType() === "document" || request.method() !== "GET") {
        await route.continue();
        return;
      }
      const response = await route.fetch();
      const json = { ...(await response.json()), has_referrer: referrerSet };
      await route.fulfill({ response, json });
    },
  );

  await page.route(
    (url) => url.pathname === "/users/self/referrer",
    async (route) => {
      const headers = cors(route, "POST, OPTIONS");
      if (route.request().method() === "OPTIONS") {
        await route.fulfill({ status: 204, headers });
        return;
      }
      posts += 1;
      referrerSet = true;
      await route.fulfill({
        json: { referrer_username: "gatekeeper" },
        headers,
      });
    },
  );

  return () => posts;
}

test.describe("profile — late referral code", () => {
  test("the field and Save are thumb-sized, Enter saves, and the card leaves", async ({
    page,
  }) => {
    const posts = await serveReferrerState(page);
    await signInAsAnvil(page);
    await page.goto("/profile", { waitUntil: "domcontentloaded" });
    await dismissOnboarding(page);

    const field = page.getByRole("textbox", { name: "Referral code" });
    await field.evaluate((el) => el.scrollIntoView({ block: "center" }));
    const save = page.getByRole("button", { name: "Save" });
    for (const [target, name] of [
      [field, "the referral code field"],
      [save, "Save"],
    ] as const) {
      const hit = await expectPressable(target, name);
      expect(hit.height, `${name} is a touch target`).toBeGreaterThanOrEqual(
        44,
      );
    }

    // Return in the field submits: the app-wide check that a field's primary
    // action fires on Enter, which jsdom cannot run.
    await field.fill("testc0de");
    await field.press("Enter");

    await expect(page.getByText(/gatekeeper is your referrer/)).toBeVisible();
    await expect(field).toHaveCount(0);
    expect(posts()).toBe(1);
  });
});
