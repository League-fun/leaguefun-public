import { expect, type Page, test } from "@playwright/test";
import { expectPressable, signInAsAnvil, WEB_URL } from "./stack";

// The local signer and rendered UI are real. League.fun API fixtures stand in
// for the card routes, so no browser request reaches Aurea except the hosted page.
const SESSION = "444417bc-0675-4d3a-8831-bd1cbedc9738";
const LINK_TOKEN = "hosted_secret_never_store_1234567890";
const WIDGET = {
  clientSecret: "cos_test000001_secret_fixture1",
  publishableKey: "pk_test_fixture",
};

async function cardFixture(
  page: Page,
  options: {
    missingPair?: boolean;
    unsupported?: boolean;
    loseFirstCreate?: boolean;
    solana?: boolean;
    widget?: boolean;
  } = {},
) {
  const state = {
    status: "initialized",
    creates: [] as { address: string; idempotencyKey: string }[],
    apiCalls: 0,
    providerCalls: 0,
    lost: false,
  };
  const headers = {
    "Access-Control-Allow-Origin": WEB_URL,
    "Access-Control-Allow-Headers": "authorization,content-type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  };
  const session = (address: string) => ({
    id: SESSION,
    environment: "sandbox",
    status: state.status,
    address,
    amounts: {
      sourceCurrency: "usd",
      sourceAmount: "50.00",
      destinationAmount:
        state.status === "fulfillment_complete" ? "49.00" : null,
    },
    transactionId:
      state.status === "fulfillment_complete" ? `0x${"a".repeat(64)}` : null,
    failureCode: null,
  });
  await page.route(
    (url) => url.pathname.startsWith("/card/"),
    async (route) => {
      const request = route.request();
      if (request.method() === "OPTIONS")
        return route.fulfill({ status: 204, headers });
      const path = new URL(request.url()).pathname;
      if (path === "/card/config")
        return route.fulfill({
          headers,
          json: {
            enabled: true,
            isTestnet: true,
            solana: options.solana === true,
          },
        });
      state.apiCalls++;
      expect(request.headers().authorization).toMatch(/^Bearer /);
      if (request.method() === "POST" && path === "/card/purchases") {
        const body = request.postDataJSON();
        state.creates.push(body);
        if (options.missingPair || options.unsupported)
          return route.fulfill({
            status: 403,
            headers,
            json: {
              error: options.unsupported
                ? "card_customer_unsupported"
                : "card_pair_unavailable",
            },
          });
        if (options.loseFirstCreate && !state.lost) {
          state.lost = true;
          return route.abort("failed");
        }
        return route.fulfill({
          headers,
          json: {
            session: session(body.address),
            hostedUrl: `https://api.aureahub.com/v1/ramp/card/hosted#${LINK_TOKEN}`,
            widget: options.widget ? WIDGET : null,
          },
        });
      }
      if (request.method() === "GET" && path === `/card/purchases/${SESSION}`)
        return route.fulfill({
          headers,
          json: { session: session(state.creates[0]?.address ?? "") },
        });
      return route.fulfill({ status: 404, headers, json: {} });
    },
  );
  await page.route("https://api.aureahub.com/**", async (route) => {
    if (route.request().resourceType() === "document")
      return route.fulfill({
        contentType: "text/html",
        body: "<h1>Hosted card fixture</h1>",
      });
    state.providerCalls++;
    return route.abort("blockedbyclient");
  });
  return state;
}

/**
 * Stands in for the provider's scripts. The iframe carries the provider's own
 * inline sizing, read from `crypto-onramp-outer.js`, so the layout under test
 * is the one a phone gets.
 */
async function stubCardWidget(page: Page) {
  await page.route("https://js.stripe.com/**", (route) =>
    route.fulfill({ contentType: "text/javascript", body: "" }),
  );
  await page.route("https://crypto-js.stripe.com/**", (route) =>
    route.fulfill({
      contentType: "text/javascript",
      body: `window.StripeOnramp = () => ({
        createSession: () => {
          const session = {
            addEventListener: () => session,
            mount: (target) => {
              const frame = document.createElement("iframe");
              Object.assign(frame.style, {
                border: "none", display: "block", width: "100%",
                minWidth: "320px", maxWidth: "500px", minHeight: "480px",
                aspectRatio: "2 / 3",
              });
              target.appendChild(frame);
              return session;
            },
          };
          return session;
        },
      });`,
    }),
  );
}

async function openDeposit(page: Page) {
  await signInAsAnvil(page);
  await page.goto("/wallet");
  await page.getByRole("button", { name: "Deposit", exact: true }).click();
  // No saved attempt yet, so the chooser opens on the network, then its
  // options.
  await page.getByRole("button", { name: "Base", exact: true }).click();
  await page.getByRole("button", { name: /^Card/ }).click();
  await expect(
    page.getByRole("button", { name: "Continue with card" }),
  ).toBeVisible();
}

async function storedCardData(page: Page) {
  return page.evaluate(() =>
    Object.keys(localStorage)
      .filter((key) => key.startsWith("leaguefun.card."))
      .map((key) => localStorage.getItem(key))
      .join("\n"),
  );
}

test("card consent, hosted navigation and verified return", async ({
  page,
}) => {
  // Three full page loads in one test; the default 20s covers one.
  test.slow();
  const state = await cardFixture(page);
  await openDeposit(page);
  expect(state.apiCalls).toBe(0);
  await expect(page.getByText(/Test mode only/)).toBeVisible();
  await expectPressable(
    page.getByRole("button", { name: "Continue with card" }),
    "card purchase action",
  );
  await expectPressable(
    page.getByRole("button", { name: "Done", exact: true }),
    "deposit footer",
  );
  const overflow = await page
    .getByRole("dialog", { name: "Deposit" })
    .evaluate((dialog) => ({
      body: document.documentElement.scrollWidth > window.innerWidth,
      panel: dialog.scrollWidth > dialog.clientWidth,
    }));
  expect(overflow).toEqual({ body: false, panel: false });
  await page.getByRole("button", { name: "Continue with card" }).click();
  await expect(
    page.getByRole("heading", { name: "Hosted card fixture" }),
  ).toBeVisible();
  state.status = "fulfillment_processing";
  await page.goto(
    `/wallet?onrampSession=${SESSION}&status=fulfillment_complete`,
  );
  await expect(
    page.getByText("Payment received. USDC delivery is pending."),
  ).toBeVisible();
  await expect(page.getByText("Test purchase completed.")).toHaveCount(0);
  const persisted = await storedCardData(page);
  expect(persisted).toContain(SESSION);
  expect(persisted).not.toContain(LINK_TOKEN);
  state.status = "fulfillment_complete";
  await page.getByRole("button", { name: "Check purchase status" }).click();
  await expect(page.getByText("Test purchase completed.")).toBeVisible();
  expect(state.creates).toHaveLength(1);
  expect(state.providerCalls).toBe(0);
});

test("the inline payment form stays inside the deposit dialog", async ({
  page,
}) => {
  await cardFixture(page, { widget: true });
  await stubCardWidget(page);
  await openDeposit(page);
  await page.getByRole("button", { name: "Continue with card" }).click();
  const frame = page.getByTestId("card-widget").locator("iframe");
  await expect(frame).toBeVisible();
  const card = page.getByRole("region", { name: "Buy USDC with card" });
  const [frameBox, cardBox] = await Promise.all([
    frame.boundingBox(),
    card.boundingBox(),
  ]);
  if (!frameBox || !cardBox) throw new Error("payment form has no layout");
  expect(frameBox.x).toBeGreaterThanOrEqual(cardBox.x);
  expect(frameBox.x + frameBox.width).toBeLessThanOrEqual(
    cardBox.x + cardBox.width,
  );
  const overflow = await page
    .getByRole("dialog", { name: "Deposit" })
    .evaluate((dialog) => ({
      body: document.documentElement.scrollWidth > window.innerWidth,
      panel: [dialog, ...dialog.querySelectorAll("*")].some(
        (el) =>
          el.scrollWidth > el.clientWidth + 1 &&
          getComputedStyle(el).overflowX !== "visible",
      ),
    }));
  expect(overflow).toEqual({ body: false, panel: false });
});

test("a Solana purchase names the Solana wallet and resumes on return", async ({
  page,
}) => {
  // Three full page loads in one test; the default 20s covers one.
  test.slow();
  const state = await cardFixture(page, { solana: true });
  await signInAsAnvil(page);
  await page.goto("/wallet");
  await page.getByRole("button", { name: "Deposit", exact: true }).click();
  await page.getByRole("button", { name: "Solana", exact: true }).click();
  await page.getByRole("button", { name: /^Card/ }).click();
  await expect(page.getByText(/receive USDC on Solana/)).toBeVisible();

  await page.getByRole("button", { name: "Continue with card" }).click();
  await page.waitForURL("https://api.aureahub.com/**");
  expect(state.creates[0]?.address).toMatch(/^[1-9A-HJ-NP-Za-km-z]{32,44}$/);

  await page.goto(`/wallet?onrampSession=${SESSION}&status=initialized`);
  await expect(page.getByText(/receive USDC on Solana/)).toBeVisible();
});

test("missing USDC Base stays unavailable without another pair", async ({
  page,
}) => {
  const state = await cardFixture(page, { missingPair: true });
  await openDeposit(page);
  await page.getByRole("button", { name: "Continue with card" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "USDC on this network is not available",
  );
  // The status read of the saved attempt replays its key; it never mints a second one.
  expect(new Set(state.creates.map((c) => c.idempotencyKey)).size).toBe(1);
});

test("a lost creation response replays its saved key after reload", async ({
  page,
}) => {
  // Three full page loads in one test; the default 20s covers one.
  test.slow();
  const state = await cardFixture(page, { loseFirstCreate: true });
  await openDeposit(page);
  await page.getByRole("button", { name: "Continue with card" }).click();
  await expect(page.getByRole("alert")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: "Deposit", exact: true }).click();
  await page.getByRole("button", { name: "Resume card purchase" }).click();
  await expect(
    page.getByRole("heading", { name: "Hosted card fixture" }),
  ).toBeVisible();
  expect(state.creates.length).toBeGreaterThanOrEqual(2);
  expect(new Set(state.creates.map((c) => c.idempotencyKey)).size).toBe(1);
});

test("a region refusal ends in a local discard, not a dead end", async ({
  page,
}) => {
  const state = await cardFixture(page, { unsupported: true });
  await openDeposit(page);
  await page.getByRole("button", { name: "Continue with card" }).click();
  await expect(page.getByRole("alert")).toContainText(
    "not available in your region",
  );
  await expect(
    page.getByRole("button", {
      name: /Continue with card|Resume card purchase/,
    }),
  ).toHaveCount(0);
  const calls = state.apiCalls;
  await page.getByRole("button", { name: "Discard saved purchase" }).click();
  await expect(
    page.getByText(/does not cancel a payment at Aurea/),
  ).toBeVisible();
  await expectPressable(
    page.getByRole("button", { name: "Discard purchase" }),
    "discard confirmation",
  );
  await page.getByRole("button", { name: "Discard purchase" }).click();
  await expect(
    page.getByRole("button", { name: "Continue with card" }),
  ).toBeVisible();
  expect(state.apiCalls).toBe(calls);
  expect(await storedCardData(page)).toBe("");
});

test("a return URL for a purchase this browser never saved opens nothing", async ({
  page,
  isMobile,
}) => {
  // It asserts that nothing opens, so width has no bearing on it.
  test.skip(isMobile, "the desktop project covers it");
  const state = await cardFixture(page);
  await signInAsAnvil(page);
  await page.goto(
    "/wallet?onrampSession=99999999-0675-4d3a-8831-bd1cbedc9738&status=fulfillment_complete",
  );
  await expect(
    page.getByRole("button", { name: "Deposit", exact: true }),
  ).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Deposit" })).toHaveCount(0);
  expect(state.apiCalls).toBe(0);
});
