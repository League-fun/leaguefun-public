import {
  type HostAdapter,
  queryKeys,
  REGISTRATION_RETRY_DELAYS_MS,
  type User,
} from "@leaguefun/core";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { cleanup, render, waitFor } from "@testing-library/react";
import { StrictMode } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { registrationStatus } from "../lib/registrationStatus";
import { AuthProvider, type AuthState, type XLink } from "./AuthProvider";

/**
 * `XHandleBridge` — the reconciliation that keeps the backend's `x_handle` in
 * step with the X account Privy reports (issue #61 A3/B3).
 *
 * The decision is core's (`planXHandleSync`, tested there against every
 * combination). What is tested here is when it is safe to ask.
 */

const ME = "did:privy:me";

function user(overrides: Partial<User> = {}): User {
  return {
    privy_user_id: ME,
    username: "player_one",
    created_at: "2026-01-01T00:00:00Z",
    updated_at: "2026-01-01T00:00:00Z",
    claimed_badge: null,
    claimed_at: null,
    pfp_index: 0,
    status: null,
    x_handle: null,
    rank_change: null,
    onboarded_at: null,
    total_volume: 0,
    xp: 0,
    global_rank: 1,
    leagues_won: 0,
    leagues_lost: 0,
    win_rate: null,
    ...overrides,
  };
}

/** Records every request, so the assertions can be about what was sent. */
function stubApi(routes: Record<string, unknown>) {
  const calls: { path: string; method: string; body: unknown }[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? "GET";
      const path = new URL(url).pathname;
      calls.push({
        path,
        method,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const body = routes[`${method} ${path}`] ?? routes[path];
      return Promise.resolve({
        ok: body !== undefined,
        status: body !== undefined ? 200 : 404,
        json: () => Promise.resolve(body ?? { error: "no stub" }),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

const host = {
  kind: "web",
  getAuthToken: () => Promise.resolve("token"),
} as unknown as HostAdapter;

function state(overrides: Partial<AuthState> = {}): AuthState {
  return {
    ready: true,
    did: ME,
    isAuthenticated: true,
    email: null,
    walletAddress: null,
    embeddedWallets: [],
    linkedExternalWallets: [],
    login: () => Promise.resolve(),
    logout: () => Promise.resolve(),
    host,
    farcaster: null,
    x: null,
    discord: null,
    ...overrides,
  };
}

function xLink(overrides: Partial<XLink> = {}): XLink {
  return {
    linked: true,
    handle: "satoshi",
    link: () => {},
    linkInNewTab: () => {},
    error: null,
    ...overrides,
  };
}

function renderAuth(auth: AuthState) {
  const queryClient = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={queryClient}>
      <AuthProvider state={auth}>
        <div />
      </AuthProvider>
    </QueryClientProvider>,
  );
}

/** Every POST /users/self this render produced. */
function selfWrites(calls: { path: string; method: string; body: unknown }[]) {
  return calls.filter(
    (c) => c.method === "POST" && c.path === "/users/self/x/sync",
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("XHandleBridge", () => {
  it("asks the server to reconcile when Privy reports a handle the backend lacks", async () => {
    const calls = stubApi({
      "/users/self": user({ x_handle: null }),
      "POST /users/self/x/sync": user({ x_handle: "satoshi" }),
    });
    renderAuth(state({ x: xLink({ handle: "satoshi" }) }));

    await waitFor(() => expect(selfWrites(calls)).toHaveLength(1));
    // No body: the handle names players on a public leaderboard, so it may
    // only come from Privy, server-side. Posting it here would let any
    // authenticated caller be @satoshi.
    expect(selfWrites(calls)[0]?.body).toBeUndefined();
  });

  it("does NOT clear a stored handle while the auth SDK is still settling", async () => {
    // `x === null` means "Privy has not answered", not "nothing linked".
    const calls = stubApi({ "/users/self": user({ x_handle: "satoshi" }) });
    renderAuth(state({ x: null }));

    await waitFor(() =>
      expect(calls.some((c) => c.path === "/users/self")).toBe(true),
    );
    expect(selfWrites(calls)).toHaveLength(0);
  });

  it("asks to reconcile once Privy says nothing is linked", async () => {
    const calls = stubApi({
      "/users/self": user({ x_handle: "satoshi" }),
      "POST /users/self/x/sync": user({ x_handle: null }),
    });
    renderAuth(state({ x: xLink({ linked: false, handle: null }) }));

    await waitFor(() => expect(selfWrites(calls)).toHaveLength(1));
  });

  it("does NOT ask when the account is linked but Privy gives no handle", async () => {
    // Privy types `twitter_oauth.username` as `string | null`, so linked with
    // no handle is reachable. Passing only the handle reads as unlinked and
    // wipes a good stored handle while the profile row says "Connected".
    const calls = stubApi({ "/users/self": user({ x_handle: "satoshi" }) });
    renderAuth(state({ x: xLink({ linked: true, handle: null }) }));

    await waitFor(() =>
      expect(calls.some((c) => c.path === "/users/self")).toBe(true),
    );
    expect(selfWrites(calls)).toHaveLength(0);
  });

  it("writes nothing when the two already agree", async () => {
    const calls = stubApi({ "/users/self": user({ x_handle: "satoshi" }) });
    renderAuth(state({ x: xLink({ handle: "satoshi" }) }));

    await waitFor(() =>
      expect(calls.some((c) => c.path === "/users/self")).toBe(true),
    );
    expect(selfWrites(calls)).toHaveLength(0);
  });

  it("writes nothing for the overwhelming majority: no handle either side", async () => {
    const calls = stubApi({ "/users/self": user({ x_handle: null }) });
    renderAuth(state({ x: xLink({ linked: false, handle: null }) }));

    await waitFor(() =>
      expect(calls.some((c) => c.path === "/users/self")).toBe(true),
    );
    expect(selfWrites(calls)).toHaveLength(0);
  });

  it("keeps its latch after a FAILED sync, so a 500 cannot become a POST loop", async () => {
    // Unlatching on failure means another POST on the very next snapshot, not
    // on the next identity change: Privy hands back a new `x` object on most
    // renders and that object is in the effect deps.
    const calls = stubApi({
      "/users/self": user({ x_handle: null }),
      // No stub for the sync route means a 404. Any non-ok response works.
    });
    const { rerender } = renderAuth(state({ x: xLink({ handle: "satoshi" }) }));

    await waitFor(() => expect(selfWrites(calls)).toHaveLength(1));

    // Three more snapshots, each a fresh `x` object with identical values,
    // which is what Privy does on re-render.
    for (let i = 0; i < 3; i += 1) {
      const queryClient = new QueryClient({
        defaultOptions: { queries: { retry: false } },
      });
      rerender(
        <QueryClientProvider client={queryClient}>
          <AuthProvider state={state({ x: xLink({ handle: "satoshi" }) })}>
            <div />
          </AuthProvider>
        </QueryClientProvider>,
      );
      await waitFor(() => expect(selfWrites(calls).length).toBeGreaterThan(0));
    }

    expect(selfWrites(calls)).toHaveLength(1);
  });

  it("attempts once per handle, so a re-render cannot become a POST loop", async () => {
    const calls = stubApi({
      "/users/self": user({ x_handle: null }),
      "POST /users/self/x/sync": user({ x_handle: null }),
    });
    const auth = state({ x: xLink({ handle: "satoshi" }) });
    const { rerender } = renderAuth(auth);

    await waitFor(() => expect(selfWrites(calls)).toHaveLength(1));

    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    rerender(
      <QueryClientProvider client={queryClient}>
        <AuthProvider state={auth}>
          <div />
        </AuthProvider>
      </QueryClientProvider>,
    );

    await waitFor(() => expect(selfWrites(calls).length).toBeGreaterThan(0));
    expect(selfWrites(calls)).toHaveLength(1);
  });

  it("does nothing at all for a signed-out visitor", async () => {
    const calls = stubApi({});
    renderAuth(
      state({ did: null, isAuthenticated: false, x: xLink({ handle: "s" }) }),
    );

    await Promise.resolve();
    expect(selfWrites(calls)).toHaveLength(0);
  });
});

/**
 * `RegistrationBridge` — the account behind the identity. Signup is open, so a
 * player with no code registers like any other (docs/DECISIONS.md, 2026-10-06).
 */

/**
 * A fetch stub that can answer a real status and error body. `/users/self`
 * answers `self`, or 404 for an account that does not exist yet.
 */
function stubRegister(
  responses: { status: number; body: unknown }[],
  self?: User,
): { path: string; body: unknown }[] {
  const calls: { path: string; body: unknown }[] = [];
  let next = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { method?: string; body?: string }) => {
      const path = new URL(url).pathname;
      if (path === "/users/self" && self) {
        return Promise.resolve({
          ok: true,
          status: 200,
          json: () => Promise.resolve(self),
          text: () => Promise.resolve(""),
        });
      }
      if (path !== "/auth/register") {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: "not stubbed" }),
          text: () => Promise.resolve(""),
        });
      }
      calls.push({
        path,
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const answer =
        responses[Math.min(next, responses.length - 1)] ??
        responses[responses.length - 1];
      next += 1;
      if (!answer) throw new Error("stubRegister needs at least one response");
      return Promise.resolve({
        ok: answer.status < 400,
        status: answer.status,
        json: () => Promise.resolve(answer.body),
        text: () => Promise.resolve(""),
      });
    }),
  );
  return calls;
}

/** Renders the provider, and returns a way to switch the identity in place. */
function renderSwitchable(auth: AuthState) {
  const queryClient = new QueryClient();
  const tree = (next: AuthState) => (
    <QueryClientProvider client={queryClient}>
      <AuthProvider state={next}>
        <div />
      </AuthProvider>
    </QueryClientProvider>
  );
  const { rerender } = render(tree(auth));
  return (next: AuthState) => rerender(tree(next));
}

const SIGNED_OUT = { did: null, isAuthenticated: false } as const;

const RETRY_BUDGET_MS = REGISTRATION_RETRY_DELAYS_MS.reduce((a, b) => a + b, 0);

/** A register stub that holds every request until the test answers it. */
function stubRegisterHeld() {
  const calls: unknown[] = [];
  const pending: ((response: unknown) => void)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: { body?: string }) => {
      if (new URL(url).pathname !== "/auth/register") {
        return Promise.resolve({
          ok: false,
          status: 404,
          json: () => Promise.resolve({ error: "not stubbed" }),
          text: () => Promise.resolve(""),
        });
      }
      calls.push(init?.body ? JSON.parse(init.body) : undefined);
      return new Promise((resolve) => pending.push(resolve));
    }),
  );
  return {
    calls,
    answer(status: number, body: unknown) {
      pending.shift()?.({
        ok: status < 400,
        status,
        json: () => Promise.resolve(body),
        text: () => Promise.resolve(""),
      });
    },
  };
}

describe("RegistrationBridge", () => {
  afterEach(() => {
    window.localStorage.clear();
    registrationStatus.clear(ME);
  });

  it("sends no POST for an account that exists, and drops a stored code", async () => {
    window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
    const calls = stubRegister(
      [{ status: 409, body: { error: "User already exists" } }],
      user(),
    );

    renderAuth(state());

    await waitFor(() =>
      expect(window.localStorage.getItem("leaguefun.invite.pendingCode")).toBe(
        null,
      ),
    );
    expect(calls).toHaveLength(0);
  });

  it("registers a player who holds no code, without a referrer_code key", async () => {
    const calls = stubRegister([{ status: 200, body: { privy_user_id: ME } }]);

    renderAuth(state());

    await waitFor(() => expect(calls.length).toBe(1));
    expect(calls[0]?.body).not.toHaveProperty("referrer_code");
  });

  it("waits out an API from before open sign-up, then registers with the code", async () => {
    // During a deploy the new web build can reach the old API for a few
    // minutes. Its refusal must not leave the player without an account.
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
      const calls = stubRegister([
        { status: 400, body: { error: "referral_code_required" } },
        { status: 200, body: { privy_user_id: ME } },
      ]);

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toHaveLength(2);
      expect(
        (calls[1]?.body as { referrer_code?: string } | undefined)
          ?.referrer_code,
      ).toBe("FRIEND");
      expect(
        window.localStorage.getItem("leaguefun.invite.pendingCode"),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("registers without the code when a retry finds the code dead", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
      const calls = stubRegister([
        { status: 500, body: { error: "internal" } },
        { status: 400, body: { error: "unknown_referrer_code" } },
        { status: 201, body: { privy_user_id: ME } },
      ]);

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toHaveLength(3);
      expect(calls[1]?.body).toHaveProperty("referrer_code", "FRIEND");
      expect(calls[2]?.body).not.toHaveProperty("referrer_code");
      expect(
        window.localStorage.getItem("leaguefun.invite.pendingCode"),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("runs again when the same DID signs back in during a retry wait", async () => {
    vi.useFakeTimers();
    try {
      const calls = stubRegister([
        { status: 500, body: { error: "internal" } },
        { status: 201, body: { privy_user_id: ME } },
      ]);
      const switchTo = renderSwitchable(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(1);

      switchTo(state(SIGNED_OUT));
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toHaveLength(1);

      switchTo(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends nothing more for a DID that signed out while its request was in flight", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
      const held = stubRegisterHeld();

      const switchTo = renderSwitchable(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(held.calls).toHaveLength(1);

      switchTo(state(SIGNED_OUT));
      held.answer(400, { error: "unknown_referrer_code" });
      await vi.advanceTimersByTimeAsync(RETRY_BUDGET_MS);

      expect(held.calls).toHaveLength(1);
      expect(window.localStorage.getItem("leaguefun.invite.pendingCode")).toBe(
        "FRIEND",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("sends a code that a link stored while a refused code was in flight", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "OLD");
      const held = stubRegisterHeld();

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);
      window.localStorage.setItem("leaguefun.invite.pendingCode", "NEW");
      held.answer(400, { error: "unknown_referrer_code" });
      await vi.advanceTimersByTimeAsync(0);

      expect(held.calls).toHaveLength(2);
      expect(held.calls[1]).toHaveProperty("referrer_code", "NEW");
      expect(window.localStorage.getItem("leaguefun.invite.pendingCode")).toBe(
        "NEW",
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a refused code and registers without one when storage still holds it", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "OLD");
      const held = stubRegisterHeld();

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);
      held.answer(400, { error: "unknown_referrer_code" });
      await vi.advanceTimersByTimeAsync(0);

      expect(held.calls).toHaveLength(2);
      expect(held.calls[1]).not.toHaveProperty("referrer_code");
      expect(
        window.localStorage.getItem("leaguefun.invite.pendingCode"),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("re-reads storage once per attempt, so dead codes cannot loop", async () => {
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "OLD");
      const held = stubRegisterHeld();

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);
      window.localStorage.setItem("leaguefun.invite.pendingCode", "NEW");
      held.answer(400, { error: "unknown_referrer_code" });
      await vi.advanceTimersByTimeAsync(0);
      window.localStorage.setItem("leaguefun.invite.pendingCode", "THIRD");
      held.answer(400, { error: "unknown_referrer_code" });
      await vi.advanceTimersByTimeAsync(0);

      expect(held.calls).toHaveLength(3);
      expect(held.calls[2]).not.toHaveProperty("referrer_code");
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a code that a link stored while the request was in flight", async () => {
    // Nothing sends a code once the account exists. A kept code would
    // attribute the next sign-up in this browser.
    vi.useFakeTimers();
    try {
      window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
      const held = stubRegisterHeld();

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);
      window.localStorage.setItem("leaguefun.invite.pendingCode", "NEWLINK");
      held.answer(201, { privy_user_id: ME });
      await vi.advanceTimersByTimeAsync(0);

      expect(
        window.localStorage.getItem("leaguefun.invite.pendingCode"),
      ).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes the same run when the DID signs out and back in inside one wait", async () => {
    vi.useFakeTimers();
    try {
      const calls = stubRegister([
        { status: 500, body: { error: "internal" } },
        { status: 201, body: { privy_user_id: ME } },
      ]);

      const switchTo = renderSwitchable(state());
      await vi.advanceTimersByTimeAsync(0);
      switchTo(state(SIGNED_OUT));
      await vi.advanceTimersByTimeAsync(5_000);
      switchTo(state());
      await vi.advanceTimersByTimeAsync(5_000);

      expect(calls).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it("stops the first run for a DID that signs in again after another DID", async () => {
    vi.useFakeTimers();
    try {
      const calls = stubRegister([
        { status: 500, body: { error: "internal" } },
      ]);
      const OTHER = "did:privy:other";

      const switchTo = renderSwitchable(state());
      await vi.advanceTimersByTimeAsync(0);
      switchTo(state({ did: OTHER }));
      await vi.advanceTimersByTimeAsync(0);
      switchTo(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(calls).toHaveLength(3);

      // Only the newest run for ME retries. The first run for ME and the run
      // for OTHER both stop.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(calls).toHaveLength(4);
    } finally {
      vi.useRealTimers();
    }
  });

  it("marks the DID failed when the retries run out, and runs again on the next sign-in", async () => {
    vi.useFakeTimers();
    try {
      const failures = REGISTRATION_RETRY_DELAYS_MS.map(() => ({
        status: 500,
        body: { error: "internal" },
      }));
      stubRegister([
        { status: 500, body: { error: "internal" } },
        ...failures,
        { status: 201, body: { privy_user_id: ME } },
      ]);

      const switchTo = renderSwitchable(state());
      await vi.advanceTimersByTimeAsync(RETRY_BUDGET_MS);
      expect(registrationStatus.failureKey(ME)).not.toBeNull();

      // The latch is released, so the next sign-in starts a run, and the run
      // clears the failure.
      switchTo(state(SIGNED_OUT));
      switchTo(state());
      await vi.advanceTimersByTimeAsync(0);
      expect(registrationStatus.failureKey(ME)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("clears a recorded failure as soon as a new run starts", async () => {
    // The toast offers a reload that starts registration. While a run is
    // already trying, that offer is wrong.
    vi.useFakeTimers();
    try {
      registrationStatus.markFailed(ME);
      const held = stubRegisterHeld();

      renderAuth(state());
      await vi.advanceTimersByTimeAsync(0);

      expect(held.calls).toHaveLength(1);
      expect(registrationStatus.failureKey(ME)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the result under StrictMode, which cancels the first effect run", async () => {
    // A dropped result would leave a spent code stored, to be sent again.
    window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
    stubRegister([{ status: 409, body: { error: "User already exists" } }]);

    render(
      <StrictMode>
        <QueryClientProvider client={new QueryClient()}>
          <AuthProvider state={state()}>
            <div />
          </AuthProvider>
        </QueryClientProvider>
      </StrictMode>,
    );

    await waitFor(() =>
      expect(window.localStorage.getItem("leaguefun.invite.pendingCode")).toBe(
        null,
      ),
    );
  });

  it("sends a code captured from a referral link, then clears it", async () => {
    window.localStorage.setItem("leaguefun.invite.pendingCode", "FRIEND");
    const calls = stubRegister([{ status: 200, body: { privy_user_id: ME } }]);

    renderAuth(state());

    await waitFor(() => expect(calls.length).toBe(1));
    const body = calls[0]?.body as { referrer_code?: string } | undefined;
    expect(body?.referrer_code).toBe("FRIEND");
    await waitFor(() =>
      expect(window.localStorage.getItem("leaguefun.invite.pendingCode")).toBe(
        null,
      ),
    );
  });
});

describe("AuthTokenBridge", () => {
  function renderWithClient(auth: AuthState) {
    const queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    const tree = (next: AuthState) => (
      <QueryClientProvider client={queryClient}>
        <AuthProvider state={next}>
          <div />
        </AuthProvider>
      </QueryClientProvider>
    );
    const { rerender } = render(tree(auth));
    return { queryClient, switchTo: (next: AuthState) => rerender(tree(next)) };
  }

  it("clears user-scoped data a late write left after sign-out, before the next account reads it", () => {
    stubApi({});
    const { queryClient, switchTo } = renderWithClient(state(SIGNED_OUT));
    // A rollback of the previous account's mutation, landing after sign-out.
    const key = queryKeys.notifications.list(true);
    queryClient.setQueryData(key, [{ id: "previous-account" }]);

    switchTo(state({ did: "did:privy:b" }));

    expect(queryClient.getQueryData(key)).toBeUndefined();
  });

  it("clears user-scoped data on a switch from one account to another", () => {
    stubApi({});
    const deleteCache = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", { delete: deleteCache });
    const { queryClient, switchTo } = renderWithClient(state());
    const key = queryKeys.users.self();
    queryClient.setQueryData(key, user());
    expect(deleteCache).not.toHaveBeenCalled();

    switchTo(state({ did: "did:privy:b" }));

    expect(queryClient.getQueryData(key)).toBeUndefined();
    // The service worker's API cache is account-blind, so it goes too.
    expect(deleteCache).toHaveBeenCalledWith("leaguefun-api");
  });
});
