import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";

/**
 * public/push-sw.js — the notification handlers spliced into the generated
 * service worker.
 *
 * It is the ONE file in this app outside the bundle: no TypeScript, no
 * imports, nothing else type-checks it, and `pnpm check` would not notice if
 * it stopped parsing. It is also the file that turns a server-authored payload
 * into a navigation, which makes it the last place that should go untested.
 *
 * So these tests read and evaluate the REAL shipped file rather than a copy.
 * A rewrite that renames or drops a function fails here.
 *
 * The property that matters: a notification click can only ever land on our
 * own origin. `sameOriginTarget` is the whole of that guarantee.
 */

const SOURCE = readFileSync(
  join(__dirname, "..", "..", "public", "push-sw.js"),
  "utf8",
);

const ORIGIN = "https://league.fun";

interface WorkerScope {
  sameOriginTarget: (url: unknown) => URL;
  openApp: (target: URL) => Promise<void>;
  showNotification: (event: { data?: { json(): unknown } }) => Promise<void>;
  shown: { title: string; options: Record<string, unknown> }[];
  openedWindows: string[];
  navigatedTo: string[];
  focused: number;
}

/**
 * Evaluate push-sw.js against a fake worker global.
 *
 * The top-level `self.addEventListener` calls run for real — a fake `self`
 * records them — which is what makes a syntax error or a renamed handler fail
 * this test rather than reaching a browser.
 */
function loadWorker(options: { existingClients?: string[] } = {}): WorkerScope {
  const shown: WorkerScope["shown"] = [];
  const openedWindows: string[] = [];
  const navigatedTo: string[] = [];
  let focused = 0;

  const listeners: Record<string, (event: unknown) => void> = {};
  const self = {
    location: { origin: ORIGIN },
    addEventListener: (type: string, fn: (event: unknown) => void) => {
      listeners[type] = fn;
    },
    registration: {
      showNotification: vi.fn(async (title: string, opts: object) => {
        shown.push({ title, options: opts as Record<string, unknown> });
      }),
    },
  };

  const clients = {
    matchAll: async () =>
      (options.existingClients ?? []).map((url) => ({
        url,
        navigate: async (href: string) => {
          navigatedTo.push(href);
          return { focus: async () => void focused++ };
        },
        focus: async () => void focused++,
      })),
    openWindow: async (href: string) => {
      openedWindows.push(href);
    },
  };

  // `self` and `clients` are the only globals the worker touches; everything
  // else it needs (URL) is a real built-in.
  const factory = new Function(
    "self",
    "clients",
    `${SOURCE}\n;return { sameOriginTarget, openApp, showNotification };`,
  );
  const exported = factory(self, clients);

  // Both handlers must have registered, or the worker is inert in a way no
  // other test would notice.
  expect(Object.keys(listeners).sort()).toEqual(["notificationclick", "push"]);

  return {
    ...exported,
    shown,
    openedWindows,
    navigatedTo,
    get focused() {
      return focused;
    },
  } as WorkerScope;
}

describe("sameOriginTarget", () => {
  it("passes a legitimate in-app deep link through untouched", () => {
    const worker = loadWorker();
    expect(worker.sameOriginTarget("/leagues/abc#match-history").href).toBe(
      `${ORIGIN}/leagues/abc#match-history`,
    );
    expect(worker.sameOriginTarget("/rewards").href).toBe(`${ORIGIN}/rewards`);
  });

  /**
   * The backslash case. `"/\\evil.com"` starts with a single slash, so a naive
   * prefix check passes it — and then the URL parser normalises the backslash
   * to a slash for http(s) and resolves it to https://evil.com/. A notification
   * is a click the user has already committed to, so that is a real
   * cross-origin navigation out of a payload.
   */
  it("refuses every shape that resolves off-origin", () => {
    const worker = loadWorker();
    for (const hostile of [
      "//evil.com",
      "/\\evil.com",
      "/\\\\evil.com",
      "/\\/evil.com",
      "https://evil.com/steal",
      "http://evil.com",
      "javascript:alert(1)",
      "data:text/html,<script>alert(1)</script>",
      "mailto:x@y.z",
      "\\\\evil.com",
    ]) {
      const target = worker.sameOriginTarget(hostile);
      expect(target.origin, `${hostile} escaped to ${target.href}`).toBe(
        ORIGIN,
      );
      expect(target.href, `${hostile} should fall back`).toBe(
        `${ORIGIN}/leagues`,
      );
    }
  });

  it("falls back for anything that is not a usable string", () => {
    const worker = loadWorker();
    for (const junk of [undefined, null, 42, {}, [], "", "leagues"]) {
      expect(worker.sameOriginTarget(junk).href).toBe(`${ORIGIN}/leagues`);
    }
  });

  /**
   * The shape checks are layer one; this is layer two. Whatever a future URL
   * parser does with a string nobody thought to test, the resolved origin is
   * compared before anything navigates — that comparison is what makes the
   * guarantee durable rather than a list of known-bad prefixes.
   */
  it("never returns an off-origin URL, whatever it is handed", () => {
    const worker = loadWorker();
    const fuzz = [
      "/\t/evil.com",
      "/\n//evil.com",
      "/%2f%2fevil.com",
      "/..//evil.com",
      "/\\\t/evil.com",
      "/@evil.com",
      "/:/evil.com",
    ];
    for (const value of fuzz) {
      expect(worker.sameOriginTarget(value).origin, `${value} escaped`).toBe(
        ORIGIN,
      );
    }
  });
});

describe("openApp", () => {
  it("opens a new window when the app is not already open", async () => {
    const worker = loadWorker();
    await worker.openApp(new URL("/leagues/abc", ORIGIN));
    expect(worker.openedWindows).toEqual([`${ORIGIN}/leagues/abc`]);
  });

  // Three taps should not leave three copies of the app open.
  it("navigates an existing tab instead of opening another", async () => {
    const worker = loadWorker({ existingClients: [`${ORIGIN}/profile`] });
    await worker.openApp(new URL("/leagues/abc", ORIGIN));

    expect(worker.navigatedTo).toEqual([`${ORIGIN}/leagues/abc`]);
    expect(worker.openedWindows).toEqual([]);
  });

  it("ignores a tab on another origin", async () => {
    const worker = loadWorker({
      existingClients: ["https://elsewhere.test/x"],
    });
    await worker.openApp(new URL("/leagues/abc", ORIGIN));

    expect(worker.navigatedTo).toEqual([]);
    expect(worker.openedWindows).toEqual([`${ORIGIN}/leagues/abc`]);
  });
});

describe("the push handler", () => {
  it("shows what the server rendered", async () => {
    const worker = loadWorker();
    await worker.showNotification({
      data: {
        json: () => ({
          title: "Round 3 won",
          body: "You beat satoshi, +12.4% to +9.1%. Degen Summer.",
          tag: "match:abc:3",
          url: "/leagues/abc#match-history",
        }),
      },
    });

    expect(worker.shown).toHaveLength(1);
    expect(worker.shown[0]?.title).toBe("Round 3 won");
    expect(worker.shown[0]?.options.tag).toBe("match:abc:3");
  });

  /**
   * Every browser revokes a subscription that receives a push and shows
   * nothing, so a malformed payload must still produce a notification. Silence
   * is the one outcome that costs the user future notifications too.
   */
  it("still notifies when the payload is unusable", async () => {
    const worker = loadWorker();
    await worker.showNotification({
      data: {
        json: () => {
          throw new SyntaxError("not json");
        },
      },
    });
    expect(worker.shown).toHaveLength(1);
    expect(worker.shown[0]?.title).toBe("League.fun");

    await worker.showNotification({});
    expect(worker.shown).toHaveLength(2);
  });
});
