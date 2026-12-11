import { readFileSync } from "node:fs";
import {
  type APIRequestContext,
  expect,
  type Locator,
  type Page,
} from "@playwright/test";

/**
 * How the browser suite finds the local stack, and the assertions that are
 * about USABILITY rather than about content.
 *
 * The addresses are the ones `dev/up.sh` prints and `LOCAL.md` documents. They
 * are constants rather than configuration for the same reason the deno suite
 * hardcodes its ports: the stack is the reality this suite runs against, and a
 * configurable address is a way to run green against something that is not it.
 */
// 127.0.0.1, not `localhost`, for BOTH. When this suite runs inside the tools
// container (dev/e2e-web.sh, and therefore every signoff) each service is reached
// through a socat forwarder that binds IPv4 127.0.0.1 — while `/etc/hosts` in that
// image also maps `localhost` to ::1. glibc happens to prefer the v4 record today
// because the container has no global IPv6 address, so `localhost` worked; that is a
// resolver detail to depend on, not a guarantee.
//
// Both are dialled: playwright.config.ts makes WEB_URL the baseURL, and
// globalSetup.ts probes `${API_URL}/healthz` before any spec runs — through the same
// forwarder, so leaving one of them on `localhost` would have left the trap open on
// the earlier of the two.
export const WEB_URL = "http://127.0.0.1:5173";
export const API_URL = "http://127.0.0.1:8080";

let cachedAdminKey: string | undefined;

/** Read the running stack's admin key only when an admin test needs it. */
export function adminKey(): string {
  if (cachedAdminKey !== undefined) return cachedAdminKey;
  const file = readFileSync(
    new URL("../../../../dev/.state/admin-bearer.txt", import.meta.url),
    "utf8",
  ).trim();
  cachedAdminKey = file.includes(":")
    ? file.slice(file.indexOf(":") + 1)
    : file;
  return cachedAdminKey;
}

export interface AdminLeague {
  id: string;
  name: string;
  contract_league_id: number | null;
  wave_id: string | null;
}

type OneOffOverrides = {
  discord_gate: null | {
    guild_id: string;
    role_ids: string[];
    channel_id: string;
  };
  unlisted: boolean;
  min_xp: number;
  exclude_from_waves: boolean;
};

export async function checked(
  response: Awaited<ReturnType<APIRequestContext["get"]>>,
): Promise<string> {
  const body = await response.text();
  expect(response.ok(), `${response.url()}: ${response.status()} ${body}`).toBe(
    true,
  );
  return body;
}

async function adminLeagueNamed(
  request: APIRequestContext,
  key: string,
  name: string,
): Promise<AdminLeague | undefined> {
  const response = await request.get(
    `${API_URL}/admin/leagues?limit=100&offset=0`,
    { headers: { Authorization: `Bearer ${key}` } },
  );
  const page = JSON.parse(await checked(response)) as {
    leagues: AdminLeague[];
  };
  return page.leagues.find((league) => league.name === name);
}

export async function createOneOffLeague(
  request: APIRequestContext,
  key: string,
  name: string,
  overrides: Partial<OneOffOverrides> = {},
): Promise<AdminLeague> {
  const created = await request.post(`${API_URL}/admin/leagues`, {
    headers: { Authorization: `Bearer ${key}` },
    data: {
      name,
      comment: "",
      enrollment_seconds: 1800,
      league_seconds: 3600,
      round_seconds: 300,
      entry_fee_cents: 500,
      sponsor_amount_cents: 1000,
      coin_pool_size: 10,
      winner_share_bps: 10_000,
      payout_alpha_bps: 6500,
      fixed_prize_split_bps: [],
      deployment_id: null,
      discord_gate: null,
      unlisted: false,
      min_xp: 0,
      exclude_from_waves: false,
      ...overrides,
    },
  });
  const createdBody = JSON.parse(await checked(created)) as {
    schedule_id: string;
  };
  await checked(
    await request.post(
      `http://127.0.0.1:8081/schedule/tick/${createdBody.schedule_id}`,
    ),
  );

  await expect
    .poll(() => adminLeagueNamed(request, key, `${name} - #1`))
    .toMatchObject({ contract_league_id: expect.any(Number) });
  const league = await adminLeagueNamed(request, key, `${name} - #1`);
  if (!league) throw new Error(`${name} did not reach the chain`);
  return league;
}

// Playwright's bundled Chromium trails Chrome's security fixes and launches with
// --no-sandbox by default. On a developer Mac, use the updated system Chrome with
// its sandbox on. The tools container keeps the bundled browser: it can refuse the
// sandbox, and the container is the boundary there.
export const LAUNCH_OPTIONS =
  process.platform === "darwin"
    ? { channel: "chrome", chromiumSandbox: true }
    : {};

interface ListedLeague {
  id: string;
  entry_fee: number;
  entry_code?: string | null;
  min_xp?: number;
  discord_gate?: unknown;
}

/** `GET /leagues`, which has no order. */
async function listLeagues(page: Page): Promise<ListedLeague[]> {
  const response = await page.request.get(`${API_URL}/leagues`);
  expect(
    response.ok(),
    `GET ${API_URL}/leagues answered ${response.status()} — is the stack up?`,
  ).toBe(true);
  return (await response.json()) as ListedLeague[];
}

/**
 * The id of the first league whose draft an anonymous viewer can open. A
 * gated league shows "Sign in to check eligibility" instead of the draft. The
 * seeded free leagues are gated: they need 100 XP (docs/DECISIONS.md,
 * 2026-11-20, row 1).
 */
export async function openLeagueId(page: Page): Promise<string> {
  const id = (await listLeagues(page)).find(
    (league) => !league.min_xp && !league.discord_gate,
  )?.id;
  expect(
    id,
    "the API served no league without an XP or Discord gate — this suite boots a stack whose scheduler seeds a paid one (LOCAL.md §4)",
  ).toBeTruthy();
  return id as string;
}

/** The seeded free scheduled league, "Free Local" (LOCAL.md §4). */
export async function freeLeagueId(page: Page): Promise<string> {
  const id = (await listLeagues(page)).find(
    (league) => league.entry_fee === 0 && !league.entry_code,
  )?.id;
  expect(
    id,
    "no free public league on the stack — dev/up.sh seeds Free Local",
  ).toBeTruthy();
  return id as string;
}

/** The leagues dashboard, loaded and settled. */
export async function openLeagues(page: Page): Promise<void> {
  await page.goto("/leagues", { waitUntil: "domcontentloaded" });
  // The section, not its heading: the heading reads "Upcoming".
  await expect(
    page.getByRole("region", { name: "Upcoming leagues" }),
  ).toBeVisible();
}

/**
 * Signs in as one of the local dev stack's anvil accounts (LOCAL.md §3) — the
 * login screen's own picker, not a Privy flow. `label` matches the button's
 * visible text ("anvil #1 · 0x7099…"), defaulting to the first account offered
 * so callers that don't care which account they get can omit it. The account is
 * registered with the API on the first authenticated request, the same as a
 * real player's first visit.
 *
 * It waits for the URL to leave /login and NOTHING MORE. `LoginPage` renders
 * `<Navigate to="/leagues" replace>` once the session exists, so that redirect
 * is a real signed-in signal, and the caller's own `goto` supersedes it before
 * the grid's data arrives.
 *
 * It deliberately does not wait for the leagues grid to be POPULATED: every
 * caller is a test whose subject is another page, and an API round trip they
 * immediately navigate away from puts them within a few seconds of
 * `playwright.config.ts`'s 20s budget, where a busy machine tips them over and
 * they read as regressions. A test that wants the grid calls `openLeagues`
 * itself, as the join, draft and mobile specs do.
 */
export async function signInAsAnvil(
  page: Page,
  label: RegExp = /^anvil/,
): Promise<void> {
  await page.goto("/login", { waitUntil: "domcontentloaded" });
  const account = page.getByRole("button", { name: label }).first();
  await expect(
    account,
    "no dev anvil account offered — is this a build with Privy configured instead of dev/up.sh's local keypair?",
  ).toBeVisible();
  await account.click();
  await page.waitForURL((url) => !url.pathname.startsWith("/login"));
}

/**
 * The anvil account this suite makes PRO, and nobody else touches.
 *
 * It is NOT the default one. `signInAsAnvil(page)` takes the first account,
 * every other spec signs in as that, and several of them depend on it NOT
 * being PRO — the draft's bench is locked for exactly that reason
 * (`draft-autopick.spec.ts`). Promoting the shared account would unlock the
 * bench underneath them.
 *
 * A high index, so it stays clear of `dev/up.sh`'s own seeded players.
 */
const PRO_ACCOUNT = /^anvil #9/;

/**
 * Sign in as the dedicated PRO account, with the badge already granted.
 *
 * `POST /dev/user/become_pro` is the API's own fixture seam (registered only
 * under `cfg.DevAPI`, and what the deno suite uses). It grants the badge AND
 * issues the referral code in one atomic write, and stamps `pro_via_dev`, so
 * the scheduler's wave-close demotion leaves the fixture alone.
 *
 * The token is minted the way the app mints its own — `mintDevJwt` out of
 * `src/host/devLogin.ts`, reached through the dev server's module graph,
 * which is what the web service runs (dev/compose.yaml). Signing the request
 * any other way would be a second definition of who this viewer is.
 *
 * It waits for the account's users row before promoting it; the evaluate
 * below says why that is not optional.
 *
 * Idempotent: the endpoint bypasses the no-downgrade rules, so a re-run on a
 * stack that already promoted this account is a no-op write.
 */
export async function signInAsPro(page: Page): Promise<void> {
  await signInAsAnvil(page, PRO_ACCOUNT);
  const granted = await devPost(page, 9, "/dev/user/become_pro");
  expect(
    granted,
    "could not grant the PRO badge. A 401 from /users/self means the JWT this app mints is not the one this API verifies; a 404 from become_pro means the stack is booted without the dev API (cfg.DevAPI)",
  ).toBe(true);
  // The badge is on the account, not in the page's cache: reload so
  // `/users/self` is read again and the gated surfaces mount.
  await page.reload({ waitUntil: "domcontentloaded" });
}

/**
 * POST to a dev API seam as anvil account `index`, once its users row exists.
 * Returns true, or the reason it failed.
 */
export async function devPost(
  page: Page,
  index: number,
  path: string,
  body?: unknown,
): Promise<true | string> {
  /**
   * The module path travels as an ARGUMENT, not a literal: it is a URL the
   * dev server serves, not a module this file can resolve, and a literal
   * specifier is one `tsc` tries to typecheck.
   */
  return page.evaluate(
    async ({ api, modulePath, index, path, body, timeoutMs }) => {
      const login = (await import(/* @vite-ignore */ modulePath)) as {
        devAccounts: () => { index: number }[];
        devDid: (account: { index: number }) => string;
        mintDevJwt: (did: string) => Promise<string | null>;
      };
      const account = login
        .devAccounts()
        .find((entry) => entry.index === index);
      if (!account) return `no anvil #${index} in dev-login.json`;
      const token = await login.mintDevJwt(login.devDid(account));
      if (!token) return "could not mint a dev token";
      const auth = { Authorization: `Bearer ${token}` };

      /**
       * Every dev seam is behind `Authenticated()`, which resolves the token's
       * subject to a USERS ROW. Leaving /login only means `selectDevAccount`
       * ran — the app registers the DID from an effect after that paint, so
       * calling straight through races the insert and 401s on a stack that
       * has never seen this account. A clean signoff boots exactly that
       * stack.
       *
       * So: register here too (`devSession.ts` does the same, for the same
       * race), then WAIT for the row rather than trust either insert. The
       * status of this POST is deliberately not the gate — two simultaneous
       * inserts can answer 201, 409 or worse, and the next step asks the
       * question that actually matters.
       */
      await fetch(`${api}/auth/register`, {
        method: "POST",
        headers: { ...auth, "Content-Type": "application/json" },
        body: JSON.stringify({ username: `anvil-dev-${index}`, pfp_index: 0 }),
      }).catch(() => undefined);

      let last = "no answer";
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const me = await fetch(`${api}/users/self`, { headers: auth }).catch(
          () => null,
        );
        if (me?.ok) {
          const answer = await fetch(`${api}${path}`, {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          });
          return answer.ok ? true : `${path} answered ${answer.status}`;
        }
        last = me ? `HTTP ${me.status}` : "fetch failed";
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
      return `the users row never resolved (/users/self: ${last})`;
    },
    {
      api: API_URL,
      modulePath: "/src/host/devLogin.ts",
      index,
      path,
      body,
      timeoutMs: 6000,
    },
  );
}

/**
 * Clear the first-run onboarding carousel, which opens OVER /leagues for a
 * newly signed-in account and holds the pointer until it is dismissed.
 *
 * Only signed-in specs meet it — the join journey browses anonymously.
 *
 * Escape is the player's own exit, not a test-only backdoor:
 * `OnboardingCarousel` completes the once-per-account stamp on EVERY dismissal
 * route (last slide, scrim, Escape), so this leaves the same state a real
 * first visit does.
 */
export async function dismissOnboarding(page: Page): Promise<void> {
  const carousel = page.getByRole("dialog");
  // NOT rendered on mount: `FirstRunOnboarding` decides it is due only after
  // the /users/self query resolves, so an immediate count() check races the
  // fetch and can pass just before the dialog opens over the page. Give it a
  // short window to appear — against the local stack that query settles in
  // milliseconds — while still allowing it to be absent (an account that has
  // already seen it), hence the swallowed timeout rather than a hard wait
  // that would fail on the second visit.
  try {
    await carousel.waitFor({ state: "visible", timeout: 2000 });
  } catch {
    return;
  }
  await page.keyboard.press("Escape");
  await expect(
    carousel,
    "the onboarding carousel did not close on Escape — it covers the page and every later click would land on its scrim",
  ).toHaveCount(0);
}

/**
 * The join CTA on the seeded paid league ("Local League", 5 USDC — see
 * LOCAL.md §4). A LINK, not a `<Button>` opening a confirm dialog: the card's
 * CTA goes straight to the draft screen.
 *
 * `dev/e2e-web.sh` boots with LF_DEV_SEED_PLAY=0 so this really is the paid
 * league: on a stack booted the ordinary way, the playable seed has taken it
 * out of enrollment and left the FREE one open instead, which is why `--dirty`
 * is not a fixture and never a signoff.
 */
export function joinLink(page: Page): Locator {
  // The first card with no XP gate: a fresh account has no XP, and a free
  // public league needs 100 XP (docs/DECISIONS.md, 2026-11-20).
  return page
    .locator("[data-league-id]")
    .filter({ hasNotText: /\+ XP/ })
    .getByRole("link", { name: "Pick your team" })
    .first();
}

/**
 * Grid → draft, in the ONE click a player spends. Fails with the reason
 * rather than a bare timeout, because the overwhelmingly likely cause is a
 * stack that has been up longer than the seeded enrollment window rather than
 * a broken CTA.
 */
export async function openDraft(
  page: Page,
  join: Locator = joinLink(page),
): Promise<void> {
  await expect(
    join,
    "No joinable league on the grid. This suite boots a stack whose two seeded leagues have a 30-minute enrollment window, so one that has been up longer has nothing to join — reboot it (this is why dev/e2e-web.sh boots its own, rather than reusing yours).",
  ).toBeVisible();
  await join.click();
  await expect(
    page.getByRole("searchbox", { name: /search coins/i }),
  ).toBeVisible();
}

/**
 * The draft screen's exit guard, open — and the dialog this suite's
 * dialog-behaviour rules are measured on.
 *
 * The rules are not about any one modal: a dialog covers the viewport, its
 * actions are thumb-sized and hit-testable, the page behind it does not move,
 * and it closes three ways. `ExitDraftModal` is the dialog a player actually
 * meets on the journey, it is opened from inside the glass ancestry that can
 * break a fixed layer (the desktop overlay's `contain: paint` panel), and it
 * is reached at BOTH widths by the same gesture — a pick, then a click on an
 * in-app link — which is what lets one helper serve every spec.
 *
 * "League details" rather than the tab bar or Escape: those two are
 * width-specific (`draft-exit.spec.ts` covers each on purpose), while the
 * draft header's link is present and clickable in both presentations.
 */
export async function openExitGuard(page: Page): Promise<Locator> {
  await openDraft(page);
  // One filled slot is all `hasDraftProgress` needs; the captain is the first
  // role button on every coin row.
  await page
    .getByRole("button", { name: /^Captain: /i })
    .first()
    .click();
  await page.getByRole("link", { name: "League details" }).click();
  const dialog = page.getByRole("dialog", { name: "Leave the draft?" });
  await expect(
    dialog,
    "the draft's exit guard did not open — a filled slot must make leaving a decision (useUnsavedDraftGuard)",
  ).toBeVisible();
  return dialog;
}

interface Hit {
  readonly inViewport: boolean;
  readonly receivesEvents: boolean;
  readonly width: number;
  readonly height: number;
  readonly rect: { x: number; y: number; right: number; bottom: number };
  readonly covering: string | null;
}

/**
 * What "can the user actually press this" means, measured rather than assumed.
 *
 * Two independent facts, and a captured dialog layer fails a different one at
 * each width — which is why both are checked:
 *
 *  - IN THE VIEWPORT. At 1280x800 a primary action can sit just below the
 *    edge of a card that clips it: on screen by the DOM's reckoning, off it
 *    by the user's. Playwright's own `click()` cannot catch this, because it
 *    scrolls an element into view first — and a dialog whose actions need the
 *    page scrolled is broken anyway, doubly so while scroll is locked.
 *  - RECEIVES THE EVENT. At 390px the buttons can be inside the viewport and
 *    painted underneath the league card's own layers, so a tap lands on the
 *    card. `elementFromPoint` at the centre is the same test the browser does
 *    when routing a click.
 */
async function measureHit(target: Locator): Promise<Hit> {
  return target.evaluate((el) => {
    const r = el.getBoundingClientRect();
    const cx = Math.round(r.left + r.width / 2);
    const cy = Math.round(r.top + r.height / 2);
    const top = document.elementFromPoint(cx, cy);
    const receivesEvents = top !== null && (el === top || el.contains(top));
    return {
      inViewport:
        r.top >= 0 &&
        r.left >= 0 &&
        r.bottom <= window.innerHeight &&
        r.right <= window.innerWidth,
      receivesEvents,
      width: r.width,
      height: r.height,
      rect: { x: r.left, y: r.top, right: r.right, bottom: r.bottom },
      covering: receivesEvents
        ? null
        : `${top?.tagName ?? "nothing"}.${String(top?.className ?? "").slice(0, 60)}`,
    };
  });
}

/** Asserts a control is on screen and would receive a real click or tap. */
export async function expectPressable(
  target: Locator,
  name: string,
): Promise<Hit> {
  await expect(target, `${name} should be visible`).toBeVisible();
  const hit = await measureHit(target);
  expect(
    hit.inViewport,
    `${name} is outside the viewport at ${JSON.stringify(hit.rect)} — the user would have to scroll a locked page to reach it`,
  ).toBe(true);
  expect(
    hit.receivesEvents,
    `${name} is painted over by ${hit.covering} — a click at its centre lands on something else`,
  ).toBe(true);
  return hit;
}

/**
 * The dialog's own `fixed inset-0` layer. If a glass ancestor has captured it
 * this is the card's box rather than the viewport, which is the whole bug.
 */
export function dialogLayer(dialog: Locator): Locator {
  return dialog.locator("xpath=..");
}

const BALANCE_OF = "0x70a08231";

/**
 * Answer every USDC `balanceOf` read with `atomic`. Every other request, the
 * SPA document included, goes through.
 */
export async function answerUsdcBalances(
  page: Page,
  atomic: bigint,
): Promise<void> {
  await page.route(
    () => true,
    (route) => {
      const request = route.request();
      if (request.method() !== "POST") return route.fallback();
      let body: { id?: number; method?: string; params?: [{ data?: string }] };
      try {
        body = request.postDataJSON();
      } catch {
        return route.fallback();
      }
      const data = body?.params?.[0]?.data;
      if (
        body?.method !== "eth_call" ||
        typeof data !== "string" ||
        !data.startsWith(BALANCE_OF)
      )
        return route.fallback();
      return route.fulfill({
        json: {
          jsonrpc: "2.0",
          id: body.id,
          result: `0x${atomic.toString(16).padStart(64, "0")}`,
        },
      });
    },
  );
}

/**
 * Open the join sheet on an empty wallet, where the deposit chooser shows.
 *
 * Nothing is paid. The voucher is answered here, and the balance read
 * answers zero, so the flow stops at the blocker before any signature.
 */
export async function reachDepositBlocker(page: Page): Promise<void> {
  await signInAsAnvil(page);
  await openLeagues(page);
  await dismissOnboarding(page);
  const { join, leagueId, entryFee } = await paidJoinLink(page);

  const headers = {
    "Access-Control-Allow-Origin": WEB_URL,
    "Access-Control-Allow-Headers": "authorization,content-type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS",
  };
  await page.route(
    (url) => url.pathname === "/card/config",
    (route) =>
      route.request().method() === "OPTIONS"
        ? route.fulfill({ status: 204, headers })
        : route.fulfill({ headers, json: { enabled: true, isTestnet: true } }),
  );
  await page.route(`**/leagues/${leagueId}/join`, async (route) => {
    if (route.request().method() !== "POST") return route.fallback();
    // The flow refuses a voucher for any wallet other than its own.
    const { wallet_address: caller } = route.request().postDataJSON() as {
      wallet_address: string;
    };
    return route.fulfill({
      json: {
        voucher: {
          caller,
          leagueId: "1",
          functionSelector: "0x00000000",
          nonce: "1",
          deadline: Math.floor(Date.now() / 1000) + 3600,
          expectedValue: entryFee.toString(),
          initialPrizepool: "0",
          referrer: "0x0000000000000000000000000000000000000000",
          referralBps: "0",
          digest: `0x${"00".repeat(32)}`,
          signature: `0x${"00".repeat(65)}`,
        },
      },
    });
  });
  await answerUsdcBalances(page, 0n);

  await openDraft(page, join);
  const autoPick = page.getByRole("button", {
    name: "Auto-pick the best performers of the last 24h",
  });
  await expect(autoPick).toBeEnabled({ timeout: 15_000 });
  await autoPick.click();
  await page.getByRole("button", { name: /^Join for / }).click();
  await expect(page.getByText("Ops! Your wallet is empty")).toBeVisible();
}

/**
 * The first joinable league with an entry fee, and that fee in atomic USDC.
 * The join refuses a voucher whose amount differs from the fee on screen.
 */
async function paidJoinLink(
  page: Page,
): Promise<{ join: Locator; leagueId: string; entryFee: bigint }> {
  const links = page.getByRole("link", { name: "Pick your team" });
  await expect(links.first()).toBeVisible();
  for (const join of await links.all()) {
    const href = await join.getAttribute("href");
    const leagueId = href?.match(/^\/leagues\/([^/]+)\/draft$/)?.[1];
    if (!leagueId) continue;
    const league = (await (
      await page.request.get(`${API_URL}/leagues/${leagueId}`)
    ).json()) as { entry_fee: number };
    // The wire carries cents: 1 cent is 10^4 atomic units of 6-decimal USDC.
    if (league.entry_fee > 0) {
      return { join, leagueId, entryFee: BigInt(league.entry_fee) * 10_000n };
    }
  }
  throw new Error("No joinable league with an entry fee on the grid.");
}

/** The named button, scrolled into view and checked as pressable. */
export async function pressable(
  page: Page,
  name: RegExp | string,
): Promise<Locator> {
  const control = page.getByRole("button", { name });
  await control.evaluate((el) => el.scrollIntoView({ block: "center" }));
  await expectPressable(control, String(name));
  return control;
}

export async function noSidewaysScroll(page: Page): Promise<void> {
  await expect
    .poll(() =>
      page.evaluate(
        () => document.documentElement.scrollWidth - window.innerWidth,
      ),
    )
    .toBeLessThanOrEqual(0);
}
