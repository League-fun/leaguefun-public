// The local dev session: which account is active, and the backend calls that
// make it usable.
//
// The ordering test below is not decoration. Declaring a wallet before the DID
// is registered 401s — `/dev/user/wallets` sits behind Authenticated(), which
// resolves the JWT subject to a user ROW.
//
// WHY mintDevJwt IS MOCKED. `ensureDevBackendState` returns early when it has no
// token, and the real `mintDevJwt` needs dev/.state/dev-login.json — a file that
// exists on a machine where the dev stack has booted and NEVER exists in CI.
// Without the mock these tests would pass on such a machine and fail in CI,
// every fetch assertion checking a function that had already returned — and
// dev/ci-local.sh could not catch it, since it runs `pnpm check` on the same
// machine that has the file. A unit test must not read ambient state
// from the developer's disk; the seam is mocked here and the no-token path gets
// its own explicit test below instead of being an accident.

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { inviteStore } from "../lib/inviteStore";
import type { DevAccount } from "./devLogin";
import { mintDevJwt } from "./devLogin";
import {
  clearDevAccount,
  currentDevAccount,
  ensureDevBackendState,
  selectDevAccount,
  subscribeDevSession,
} from "./devSession";

vi.mock("./devLogin", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./devLogin")>();
  return { ...actual, mintDevJwt: vi.fn(async () => "test-jwt") };
});

const ACCOUNT: DevAccount = {
  index: 1,
  role: "anvil #1",
  address: "0x70997970C51812dc3A010C7d01b50e0d17dc79C8",
  privateKey:
    "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d",
};

beforeEach(() => {
  clearDevAccount();
  window.localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
  // "survives storage being unavailable" makes setItem throw.
  vi.restoreAllMocks();
  clearDevAccount();
});

describe("the selection", () => {
  it("becomes the current account and persists the index", () => {
    expect(currentDevAccount()).toBeNull();
    selectDevAccount(ACCOUNT);
    expect(currentDevAccount()).toEqual(ACCOUNT);
    expect(window.localStorage.getItem("leaguefun.dev-account.v1")).toBe("1");
  });

  it("notifies subscribers on select and on clear", () => {
    const seen = vi.fn();
    const unsubscribe = subscribeDevSession(seen);
    selectDevAccount(ACCOUNT);
    clearDevAccount();
    expect(seen).toHaveBeenCalledTimes(2);
    unsubscribe();
    selectDevAccount(ACCOUNT);
    expect(seen).toHaveBeenCalledTimes(2);
  });

  it("clears the stored index, not just the memory", () => {
    selectDevAccount(ACCOUNT);
    clearDevAccount();
    expect(currentDevAccount()).toBeNull();
    expect(window.localStorage.getItem("leaguefun.dev-account.v1")).toBeNull();
  });

  it("survives storage being unavailable", () => {
    // Safari private mode throws on setItem. A dev convenience must never be
    // able to break the app's boot.
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("QuotaExceeded");
    });
    expect(() => selectDevAccount(ACCOUNT)).not.toThrow();
    expect(currentDevAccount()).toEqual(ACCOUNT);
  });
});

describe("ensureDevBackendState", () => {
  it("registers the DID BEFORE declaring the wallet", async () => {
    // The order is the whole point — see the file header.
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        calls.push(new URL(url).pathname);
        return Promise.resolve(new Response("{}", { status: 200 }));
      }),
    );
    await ensureDevBackendState(ACCOUNT);
    expect(calls).toEqual(["/auth/register", "/dev/user/wallets"]);
  });

  it("registers with the pending invite code, so a dev sign-in binds it", async () => {
    window.localStorage.clear();
    inviteStore.writePendingCode("8M89N6");
    const bodies: unknown[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string, init?: RequestInit) => {
        if (new URL(url).pathname === "/auth/register") {
          bodies.push(JSON.parse(init?.body as string));
        }
        return Promise.resolve(new Response("{}", { status: 200 }));
      }),
    );
    await ensureDevBackendState({ ...ACCOUNT, index: ACCOUNT.index + 100 });
    expect(bodies).toEqual([
      expect.objectContaining({ referrer_code: "8M89N6" }),
    ]);
    inviteStore.clearPendingCode();
  });

  it("does the work once per account, not once per render", async () => {
    const fetchMock = vi.fn(() =>
      Promise.resolve(new Response("{}", { status: 200 })),
    );
    vi.stubGlobal("fetch", fetchMock);
    await ensureDevBackendState(ACCOUNT);
    const afterFirst = fetchMock.mock.calls.length;
    await ensureDevBackendState(ACCOUNT);
    expect(fetchMock.mock.calls.length).toBe(afterFirst);
  });

  it("treats a non-2xx as failure, not as done", async () => {
    // `fetch` resolves on 4xx and 5xx. Without an explicit check the account
    // would be memoised as ensured while the wallet was never declared, and
    // every later create and join would 403 forever with no retry — the exact
    // fallback the memo drop exists to provide.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.resolve(new Response("nope", { status: 403 }))),
    );
    await ensureDevBackendState({ ...ACCOUNT, index: 5 });

    const ok = vi.fn(() =>
      Promise.resolve(new Response("{}", { status: 200 })),
    );
    vi.stubGlobal("fetch", ok);
    await ensureDevBackendState({ ...ACCOUNT, index: 5 });
    expect(ok).toHaveBeenCalled();
  });

  it("accepts 409 from register — the DID already exists", async () => {
    // The common path: AuthProvider registered first. Treating that as a
    // failure would abandon the wallet declaration that follows it.
    const calls: string[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((url: string) => {
        const path = new URL(url).pathname;
        calls.push(path);
        return Promise.resolve(
          new Response("{}", { status: path === "/auth/register" ? 409 : 200 }),
        );
      }),
    );
    await ensureDevBackendState({ ...ACCOUNT, index: 6 });
    expect(calls).toEqual(["/auth/register", "/dev/user/wallets"]);
  });

  it("does nothing at all without a token", async () => {
    // The production path in a build with no dev accounts: mintDevJwt returns
    // null and there is nothing to register. Asserting it explicitly is what
    // stops this from silently becoming the state of EVERY test in the file.
    vi.mocked(mintDevJwt).mockResolvedValueOnce(null);
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await ensureDevBackendState({ ...ACCOUNT, index: 8 });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("stays retryable when the API is not up yet", async () => {
    // A cold boot can reach this before the API answers. Memoising a failure
    // would leave the session permanently unable to create or join, with
    // nothing on screen saying why.
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
    );
    await ensureDevBackendState({ ...ACCOUNT, index: 7 });

    const ok = vi.fn(() =>
      Promise.resolve(new Response("{}", { status: 200 })),
    );
    vi.stubGlobal("fetch", ok);
    await ensureDevBackendState({ ...ACCOUNT, index: 7 });
    expect(ok).toHaveBeenCalled();
  });
});
