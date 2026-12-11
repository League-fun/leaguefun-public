import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  forceReloadOntoLatestBuild,
  isStaleChunkError,
  recoverFromStaleChunk,
  releaseWaitingBuildOnBoot,
  reloadOntoLatestBuild,
} from "./staleBuild";

/**
 * The stale-build recovery. After a deploy, a client holding the old shell
 * fails with:
 *
 *     TypeError: Failed to fetch dynamically imported module:
 *     https://<host>/assets/LeagueDetailPage-<hash>.js
 *
 * Properties, each a separate half of the recovery: recognising
 * the error at all, reloading in a way that actually lands on the new build —
 * INCLUDING when `update()` has only got as far as starting the install —
 * force-reloading when that was not enough, and stopping.
 */

const reload = vi.fn();

beforeEach(() => {
  reload.mockClear();
  window.sessionStorage.clear();
  // jsdom's `location.reload` is not configurable; replacing the whole object
  // is the only way to observe it.
  Object.defineProperty(window, "location", {
    configurable: true,
    value: { ...window.location, reload },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "serviceWorker");
});

/** A worker sitting in `installing`, with its `statechange` listener captured. */
function installingWorker() {
  const worker = {
    state: "installing",
    postMessage: vi.fn(),
    addEventListener: (_type: string, listener: () => void) => {
      worker.announce = listener;
    },
    announce: undefined as (() => void) | undefined,
  };
  return worker;
}

/** Everything `navigator.serviceWorker` is asked for, in one place. */
function stubServiceWorker(registration: Record<string, unknown>) {
  const controllerChange: { announce?: () => void } = {};
  Object.defineProperty(navigator, "serviceWorker", {
    configurable: true,
    value: {
      getRegistration: () => Promise.resolve(registration),
      getRegistrations: () => Promise.resolve([registration]),
      addEventListener: (_type: string, listener: () => void) => {
        controllerChange.announce = listener;
      },
    },
  });
  return controllerChange;
}

describe("isStaleChunkError", () => {
  // Every engine phrases it differently, and all of them are plain TypeErrors,
  // so the message is the only thing there is to match on.
  it.each([
    "Failed to fetch dynamically imported module: https://league.fun/assets/LeagueDetailPage-EIVNwg2r.js",
    'Failed to load module script: Expected a JavaScript module script but the server responded with a MIME type of "text/html".',
    "error loading dynamically imported module",
    // Firefox's other wording, seen in production traffic: no "module
    // script" in it, so it needs its own entry rather than reusing the
    // phrase above.
    "'text/html' is not a valid JavaScript MIME type.",
    "Importing a module script failed.",
    "Unable to preload CSS for /assets/LeagueDetailPage-EIVNwg2r.css",
  ])("recognises %s", (message) => {
    expect(isStaleChunkError(new TypeError(message))).toBe(true);
  });

  it("leaves a real bug alone, so it still reaches Sentry", () => {
    expect(isStaleChunkError(new TypeError("x is not a function"))).toBe(false);
    expect(isStaleChunkError(undefined)).toBe(false);
    expect(isStaleChunkError("nope")).toBe(false);
  });
});

describe("reloadOntoLatestBuild", () => {
  it("reloads when there is no service worker at all", async () => {
    await reloadOntoLatestBuild();
    expect(reload).toHaveBeenCalledOnce();
  });

  /**
   * Why a plain reload is useless:
   * `skipWaiting: false` leaves the new worker WAITING while the old one keeps
   * serving the shell that points at the chunk which just failed. Reloading
   * without releasing it lands on the identical failure.
   */
  it("releases a waiting worker and waits for it before reloading", async () => {
    const postMessage = vi.fn();
    const update = vi.fn().mockResolvedValue(undefined);
    const controllerChange = stubServiceWorker({
      update,
      waiting: { postMessage },
    });

    const done = reloadOntoLatestBuild();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());

    expect(update).toHaveBeenCalledOnce();
    expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" });
    // Activation is asynchronous. Reloading before it lands would be served by
    // the OLD worker, which is the whole failure again.
    expect(reload).not.toHaveBeenCalled();

    controllerChange.announce?.();
    await done;
    expect(reload).toHaveBeenCalledOnce();
  });

  /**
   * `update()` resolves when the new worker STARTS installing, so at that
   * instant `waiting` is null and the worker to release is in `installing`.
   * Reading only `waiting` finds nothing, reloads, and lands on the stale
   * shell.
   */
  it("waits for a worker that update() left installing", async () => {
    const worker = installingWorker();
    const controllerChange = stubServiceWorker({
      update: vi.fn().mockResolvedValue(undefined),
      waiting: null,
      installing: worker,
    });

    const done = reloadOntoLatestBuild();
    await vi.waitFor(() => expect(worker.announce).toBeTypeOf("function"));
    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();

    worker.state = "installed";
    worker.announce?.();
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled());

    controllerChange.announce?.();
    await done;
    expect(reload).toHaveBeenCalledOnce();
  });

  it("stops waiting on an install that fails, rather than hanging", async () => {
    const worker = installingWorker();
    stubServiceWorker({
      update: vi.fn().mockResolvedValue(undefined),
      waiting: null,
      installing: worker,
    });

    const done = reloadOntoLatestBuild();
    await vi.waitFor(() => expect(worker.announce).toBeTypeOf("function"));

    worker.state = "redundant";
    worker.announce?.();
    await done;

    expect(worker.postMessage).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("reloads anyway when the worker never answers", async () => {
    vi.useFakeTimers();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: {
        getRegistration: () => new Promise(() => {}),
        addEventListener: () => {},
      },
    });

    const done = reloadOntoLatestBuild();
    await vi.advanceTimersByTimeAsync(5_000);
    await done;

    expect(reload).toHaveBeenCalledOnce();
    vi.useRealTimers();
  });
});

/**
 * The escape hatch for the state a soft reload cannot leave: the worker is
 * serving a shell whose chunks the server no longer has, and reloading keeps
 * the client alive, so the pending worker never gets to take over. Leaving
 * nothing on the origin that can answer from disk is what a force reload does
 * by hand.
 */
describe("forceReloadOntoLatestBuild", () => {
  it("unregisters every worker and deletes every cache before reloading", async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    stubServiceWorker({ unregister });
    const remove = vi.fn().mockResolvedValue(true);
    vi.stubGlobal("caches", {
      keys: () => Promise.resolve(["workbox-precache-v2", "leaguefun-covers"]),
      delete: remove,
    });

    await forceReloadOntoLatestBuild();

    expect(unregister).toHaveBeenCalledOnce();
    expect(remove).toHaveBeenCalledWith("workbox-precache-v2");
    expect(remove).toHaveBeenCalledWith("leaguefun-covers");
    expect(reload).toHaveBeenCalledOnce();
  });

  it("still reloads where there is nothing to drop", async () => {
    await forceReloadOntoLatestBuild();
    expect(reload).toHaveBeenCalledOnce();
  });
});

describe("recoverFromStaleChunk", () => {
  it("reloads onto the newest build the first time", async () => {
    expect(recoverFromStaleChunk(1_000)).toBe(true);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
  });

  /**
   * The property that makes the failure survivable without the user knowing
   * a keyboard shortcut: a reload that lands on the SAME failure is
   * the same incident, so the second attempt is the force reload rather than
   * a repeat of the one that just did nothing.
   */
  it("escalates to a force reload when the reload did not help", async () => {
    const unregister = vi.fn().mockResolvedValue(true);
    stubServiceWorker({
      unregister,
      update: vi.fn().mockResolvedValue(undefined),
    });

    expect(recoverFromStaleChunk(1_000)).toBe(true);
    await vi.waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(unregister).not.toHaveBeenCalled();

    expect(recoverFromStaleChunk(3_000)).toBe(true);
    await vi.waitFor(() => expect(unregister).toHaveBeenCalledOnce());
  });

  /**
   * And then it stops. There is nothing stronger left to try from inside the
   * page, so the user must get the error screen instead of a tab that
   * refreshes forever.
   */
  it("refuses a third attempt inside the window", () => {
    expect(recoverFromStaleChunk(1_000)).toBe(true);
    expect(recoverFromStaleChunk(3_000)).toBe(true);
    expect(recoverFromStaleChunk(5_000)).toBe(false);
    expect(recoverFromStaleChunk(30_999)).toBe(false);
  });

  it("heals again for a tab left open across two deploys", () => {
    expect(recoverFromStaleChunk(1_000)).toBe(true);
    expect(recoverFromStaleChunk(3_000)).toBe(true);
    expect(recoverFromStaleChunk(5_000)).toBe(false);
    // A new deploy is a new incident, and it gets the whole escalation back.
    expect(recoverFromStaleChunk(35_001)).toBe(true);
    expect(recoverFromStaleChunk(36_001)).toBe(true);
    expect(recoverFromStaleChunk(37_001)).toBe(false);
  });

  it("recovers even where sessionStorage throws (Safari private mode)", () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    expect(recoverFromStaleChunk(1_000)).toBe(true);
    vi.restoreAllMocks();
  });

  it("ignores a stored record it cannot read, rather than refusing to heal", () => {
    window.sessionStorage.setItem(
      "leaguefun.stale-build-reload.v2",
      "not json",
    );
    expect(recoverFromStaleChunk(1_000)).toBe(true);
  });
});

/**
 * After a deploy, every soft reload booted the old build: the old worker
 * serves its precached shell and a reload never activates the waiting one.
 * Only a hard reload, which bypasses the worker, reached the new build.
 */
describe("releaseWaitingBuildOnBoot", () => {
  /** A page under an old worker, with `registration` as the update state. */
  function stubBootedUnder(
    controller: object | null,
    registration: Record<string, unknown>,
  ) {
    const update = vi.fn(() => Promise.resolve());
    registration.update ??= update;
    const container = {
      controller,
      getRegistration: () => Promise.resolve(registration),
      addEventListener: (_type: string, listener: () => void) => {
        controllerChange.listen = listener;
      },
    };
    const controllerChange = {
      update,
      listen: undefined as (() => void) | undefined,
      /** The worker it posted to takes control, as the browser announces it. */
      announce: () => {
        const worker = (registration.waiting ?? registration.installing) as
          | object
          | null;
        container.controller = worker;
        controllerChange.listen?.();
      },
    };
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: container,
    });
    return controllerChange;
  }

  it("moves a page booted on the old build onto the waiting one", async () => {
    const postMessage = vi.fn();
    const controllerChange = stubBootedUnder({}, { waiting: { postMessage } });

    const done = releaseWaitingBuildOnBoot();
    await vi.waitFor(() =>
      expect(postMessage).toHaveBeenCalledWith({ type: "SKIP_WAITING" }),
    );
    expect(reload).not.toHaveBeenCalled();

    controllerChange.announce();
    expect(await done).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
    expect(controllerChange.update).toHaveBeenCalled();
  });

  it("takes over from a worker that finishes installing during boot", async () => {
    const worker = installingWorker();
    const controllerChange = stubBootedUnder(
      {},
      { waiting: null, installing: worker },
    );

    const done = releaseWaitingBuildOnBoot();
    await vi.waitFor(() => expect(worker.announce).toBeDefined());
    worker.state = "installed";
    worker.announce?.();
    await vi.waitFor(() => expect(worker.postMessage).toHaveBeenCalled());
    controllerChange.announce();
    expect(await done).toBe(true);
    expect(reload).toHaveBeenCalledOnce();
  });

  it("leaves a first visit alone: no controller means no old build", async () => {
    const postMessage = vi.fn();
    stubBootedUnder(null, { waiting: { postMessage } });

    expect(await releaseWaitingBuildOnBoot()).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
    expect(reload).not.toHaveBeenCalled();
  });

  it("leaves an OAuth return alone: its code is single-use", async () => {
    const postMessage = vi.fn();
    stubBootedUnder({}, { waiting: { postMessage } });
    Object.defineProperty(window, "location", {
      configurable: true,
      value: {
        ...window.location,
        search:
          "?privy_oauth_code=c&privy_oauth_state=s&privy_oauth_provider=twitter",
        reload,
      },
    });

    try {
      expect(await releaseWaitingBuildOnBoot()).toBe(false);
      expect(postMessage).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      // beforeEach spreads the current location, so the query would leak.
      Object.defineProperty(window, "location", {
        configurable: true,
        value: { ...window.location, search: "" },
      });
    }
  });

  it("is wired into the bootstrap", () => {
    // main.tsx runs only against a real DOM root, so read it as text.
    const main = readFileSync(join(process.cwd(), "src/main.tsx"), "utf8");
    expect(main).toContain("void releaseWaitingBuildOnBoot();");
  });

  it("does nothing when the page already runs the latest build", async () => {
    stubBootedUnder({}, { waiting: null, installing: null });

    expect(await releaseWaitingBuildOnBoot()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  it("does nothing without service worker support", async () => {
    expect(await releaseWaitingBuildOnBoot()).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  /** Past the window the player may be mid-flow, so the toast asks instead. */
  it("leaves a slow install to the update prompt", async () => {
    vi.useFakeTimers();
    try {
      const worker = installingWorker();
      stubBootedUnder({}, { waiting: null, installing: worker });

      const done = releaseWaitingBuildOnBoot();
      await vi.advanceTimersByTimeAsync(4_000);
      worker.state = "installed";
      worker.announce?.();

      expect(await done).toBe(false);
      expect(worker.postMessage).not.toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("finds a worker that only the boot update discovers", async () => {
    const postMessage = vi.fn();
    const registration: Record<string, unknown> = { waiting: null };
    const controllerChange = stubBootedUnder({}, registration);
    controllerChange.update.mockImplementation(() => {
      registration.waiting = { postMessage };
      return Promise.resolve();
    });

    const done = releaseWaitingBuildOnBoot();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    controllerChange.announce();
    expect(await done).toBe(true);
  });

  /** Past the window the player may have started a flow. */
  it("does not reload when control arrives after the boot window", async () => {
    const now = vi.spyOn(performance, "now").mockReturnValue(0);
    try {
      const postMessage = vi.fn();
      const controllerChange = stubBootedUnder(
        {},
        { waiting: { postMessage } },
      );

      const done = releaseWaitingBuildOnBoot();
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
      now.mockReturnValue(4_001);
      controllerChange.announce();

      expect(await done).toBe(false);
      expect(reload).not.toHaveBeenCalled();
    } finally {
      now.mockRestore();
    }
  });

  it("reloads at most once per tab", async () => {
    const postMessage = vi.fn();
    const controllerChange = stubBootedUnder({}, { waiting: { postMessage } });
    const first = releaseWaitingBuildOnBoot();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    controllerChange.announce();
    expect(await first).toBe(true);

    postMessage.mockClear();
    expect(await releaseWaitingBuildOnBoot()).toBe(false);
    expect(postMessage).not.toHaveBeenCalled();
    expect(reload).toHaveBeenCalledOnce();
  });

  it("still releases when session storage throws", async () => {
    vi.spyOn(Storage.prototype, "getItem").mockImplementation(() => {
      throw new Error("denied");
    });
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
      throw new Error("denied");
    });
    try {
      const postMessage = vi.fn();
      const controllerChange = stubBootedUnder(
        {},
        { waiting: { postMessage } },
      );
      const done = releaseWaitingBuildOnBoot();
      await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
      controllerChange.announce();
      expect(await done).toBe(true);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("ignores a controller change that is not its own worker", async () => {
    const postMessage = vi.fn();
    const controllerChange = stubBootedUnder({}, { waiting: { postMessage } });

    const done = releaseWaitingBuildOnBoot();
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalled());
    // The controller is still the old worker.
    controllerChange.listen?.();

    expect(await done).toBe(false);
    expect(reload).not.toHaveBeenCalled();
  });

  /** Reloading without the new controller boots the old shell again. */
  it("does not reload when the new worker never takes control", async () => {
    vi.useFakeTimers();
    try {
      const postMessage = vi.fn();
      stubBootedUnder({}, { waiting: { postMessage } });

      const done = releaseWaitingBuildOnBoot();
      await vi.advanceTimersByTimeAsync(5_000);

      expect(await done).toBe(false);
      expect(postMessage).toHaveBeenCalled();
      expect(reload).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});
