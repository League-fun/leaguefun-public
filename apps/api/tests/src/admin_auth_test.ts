/**
 * The admin panel's real login: password, then the mandatory second factor.
 *
  * WHY THIS EXISTS. Every other admin test authenticates with the bearer key,
  * which skips 2FA by design, so this is the only end-to-end coverage of the
  * password+TOTP path. Two failure modes only it catches: an admin_totp_enc_key
  * minted per boot while the database persists (the stored secret cannot be
  * decrypted and every code 500s), and a seed that never pins the documented
  * password (the boot prints an ERROR and comes up anyway). Otherwise both are
  * found by a human typing a code into the panel. It logs in with the documented
  * dev credentials and completes the second factor, which is the one thing a
  * developer does with the admin panel before anything else.
 *
 * It asserts against the SEEDED secret rather than enrolling its own, because
 * what needs proving is that dev/up.sh left the stack in a usable state — not
 * merely that the endpoints work when driven perfectly.
 */
import { assert, assertEquals } from "@std/assert";
import { STATUS_CODE } from "@std/http/status";

import * as config from "./config.ts";

// tests/src → repo root is four levels up, matching env.ts.
const REPO_ROOT = new URL("../../../../", import.meta.url).pathname.replace(
  /\/$/,
  "",
);
const SECRET_FILE = `${REPO_ROOT}/dev/.state/admin-totp-secret.txt`;

/** The credentials dev/up.sh seeds and LOCAL.md documents. */
const EMAIL = "admin@league.fun";
const PASSWORD = "password";

function seededSecret(): string | null {
  try {
    const raw = Deno.readTextFileSync(SECRET_FILE).trim();
    return raw === "" ? null : raw;
  } catch {
    return null;
  }
}

/**
 * A code for the seeded secret, from dev/totp.py.
 *
 * Shelling out rather than implementing TOTP here on purpose: a second
 * implementation could agree with itself and disagree with the server, which is
 * the one failure this test must not be capable of hiding. dev/totp.py is what
 * dev/totp.sh gives a developer, so this asserts the same code a human types.
 */
async function currentCode(secret: string): Promise<string> {
  const { code, stdout, stderr } = await new Deno.Command("python3", {
    // The next window's code: the boot seed spent this window's and the next.
    args: [`${REPO_ROOT}/dev/totp.py`, secret, "--ahead"],
    stdout: "piped",
    stderr: "piped",
  }).output();
  assertEquals(
    code,
    0,
    `dev/totp.py failed: ${new TextDecoder().decode(stderr)}`,
  );
  return new TextDecoder().decode(stdout).trim();
}

/** Session cookies from a response, folded into a Cookie header value. */
function cookieHeader(response: Response): string {
  return response.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
}

/**
 * Log in, then complete the second factor — retrying ONLY the verify.
 *
 * /admin/auth/login and /admin/auth/totp/verify share one token bucket keyed by
 * (client IP, email): 5 burst, refilling one token every 12 seconds
 * (handlers.AdminAuth.limiter). The boot seed spends three of them, so a run
 * starting right after it has little margin.
 *
 * WHY THE RETRY REUSES THE SESSION. Retrying the whole pair costs TWO tokens
  * while a 13-second wait refills ONE, so a retry loop that logs in again can
  * never catch up — it digs the hole deeper.
  * Retrying the verify alone costs one token per wait, which is net neutral and
 * recovers as soon as the bucket has anything in it.
 *
 * A fresh code is minted per attempt because the 30-second TOTP window can roll
 * over while waiting.
 */
async function loginAndVerify(
  secret: string,
): Promise<{ status: number; body: string; loginBody: string }> {
  const login = await fetch(`${config.BASE_URL}/admin/auth/login`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: EMAIL, password: PASSWORD }),
  });
  const loginBody = await login.text();
  if (login.status !== STATUS_CODE.OK) {
    return { status: login.status, body: loginBody, loginBody };
  }
  const cookie = cookieHeader(login);

  let status = 0;
  let body = "";
  let waitedForWindow = false;
  for (let attempt = 0; attempt < 4; attempt++) {
    if (attempt > 0 && status === STATUS_CODE.Unauthorized) {
      // A code works once per account. In the boot seed's own window the
      // --ahead code is spent too, so wait for the next window, once.
      await new Promise((resolve) => setTimeout(resolve, (31 - (Math.floor(Date.now() / 1000) % 30)) * 1000));
    } else if (attempt > 0) {
      // One refill interval plus a second of slack.
      await new Promise((resolve) => setTimeout(resolve, 13_000));
    }
    const verify = await fetch(`${config.BASE_URL}/admin/auth/totp/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Cookie: cookie },
      body: JSON.stringify({ code: await currentCode(secret) }),
    });
    status = verify.status;
    body = await verify.text();
    // 429 is retried, and one 401 for the spent window. A second 401 or a 500
    // is the thing this test exists to catch and fails at once.
    if (status === STATUS_CODE.Unauthorized && !waitedForWindow) {
      waitedForWindow = true;
      continue;
    }
    if (status !== STATUS_CODE.TooManyRequests) break;
  }
  return { status, body, loginBody };
}

Deno.test("API - admin panel login: password then TOTP, with the seeded secret", async () => {
  const secret = seededSecret();
  assert(
    secret !== null,
    `no ${SECRET_FILE} — dev/up.sh seeds and enrols the local admin, so its ` +
      `absence means the seed did not complete and the panel cannot be entered`,
  );

  const attempt = await loginAndVerify(secret);

  assertEquals(
    attempt.status,
    STATUS_CODE.OK,
    `admin login did not complete (${attempt.status}): ${attempt.body}\n` +
      `  401 on login — dev/up.sh pins this password; the pin did not take.\n` +
      `  500 on verify — the stored secret cannot be decrypted with the API's\n` +
      `    current admin_totp_enc_key, the drift dev/admin-totp-reset.sh repairs.\n` +
      `  429 — still rate limited after four attempts; something else is\n` +
      `    hammering /admin/auth for ${EMAIL}.`,
  );
  assert(
    attempt.loginBody.includes('"totp_enrolled":true'),
    `the seeded admin is not TOTP-enrolled: ${attempt.loginBody}`,
  );
});
