import { isOAuthRedirectReturn } from "../host/authRuntime";

/**
 * The one place that knows what a stale deploy looks like from inside a
 * running tab, and what to do about it.
 *
 * `AppRoutes` puts most pages behind `lazy()`, so a page's chunk is fetched on
 * the navigation that needs it, minutes or hours after the tab loaded
 * index.html. A deploy in between renames every hashed file, and
 * `public/_redirects` ends in a catch-all that serves index.html for anything
 * with no file behind it. A missing chunk is therefore not a 404: it is
 * index.html, `content-type: text/html`, HTTP 200. The module loader refuses
 * that on MIME type, `import()` rejects, and React turns the rejection into a
 * render-time throw that only `AppErrorBoundary` catches — so one dead chunk
 * replaces the whole app with the crash screen. It has happened on
 * test.league.fun, minutes after a merge to main:
 *
 *     TypeError: Failed to fetch dynamically imported module:
 *     https://test.league.fun/assets/LeagueDetailPage-EIVNwg2r.js
 *
 * while the deployment being served carried `LeagueDetailPage-BhD1dwh6.js`.
 * `/registerSW.js` on the same host demonstrates the mechanism live, without
 * waiting for a deploy: nothing emits that file, and it answers 200 with
 * `content-type: text/html`.
 *
 * A plain reload cannot fix it. `skipWaiting: false` in vite.config.ts is
 * deliberate (a silent worker takeover mid-join would interrupt a wallet flow
 * with money in it), so the worker holding the new shell sits pending while
 * the old one keeps serving the old index.html and its dead chunk. Every
 * reload in this app therefore releases the pending worker first, through
 * {@link reloadOntoLatestBuild} or {@link releaseWaitingBuildOnBoot}.
 *
 * Releasing is not sufficient on its own, for two reasons:
 *
 *   - `registration.update()` resolves when the new worker starts installing,
 *     not when it is installed: the spec settles the update job's promise from
 *     inside the Install algorithm, before installation finishes. This app
 *     precaches ~100 files, so for the seconds that takes
 *     `registration.waiting` is still null and the worker to release is in
 *     `registration.installing`.
 *   - A waiting worker is not activated by reloading either. It takes over
 *     when the last client using the old one goes away, and a reload keeps the
 *     client alive across the navigation — which is why the browser's own
 *     reload button cannot fix this and a force reload can.
 *
 * So recovery escalates: release the pending worker and reload; if the next
 * load hits the same dead chunk, {@link forceReloadOntoLatestBuild}
 * unregisters every worker on this origin and deletes every cache, leaving
 * nothing that can serve the old build, and only then reloads. The PWA
 * reinstalls itself on the next load.
 */

/**
 * How each engine says "the module didn't load". Matched on the message
 * because every one of them is a plain `TypeError`. Deliberately broad: a
 * false positive costs one guarded reload, a false negative costs the user the
 * crash screen.
 */
const STALE_CHUNK_MESSAGES = [
  // Chromium — the fetch failure and the MIME refusal both surface here.
  "failed to fetch dynamically imported module",
  "failed to load module script",
  // Firefox. It carries both wordings in production traffic — the second is
  // its plain MIME-type refusal, without "module script" in it at all.
  "error loading dynamically imported module",
  "is not a valid javascript mime type",
  // Safari.
  "importing a module script failed",
  "unable to load module script",
  // Vite's preload helper, which wraps the CSS half of the same fetch.
  "unable to preload css",
];

/** Is this the deploy having moved out from under us, rather than a bug? */
export function isStaleChunkError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error ?? "");
  const lowered = message.toLowerCase();
  return STALE_CHUNK_MESSAGES.some((phrase) => lowered.includes(phrase));
}

/**
 * Long enough to cover a reload, far shorter than the gap between two deploys.
 * A failure inside the window is the same incident, so the next attempt
 * escalates rather than repeating; a tab left open across two genuine deploys
 * still heals both times.
 */
const RECOVERY_WINDOW_MS = 30_000;

const RECOVERY_KEY = "leaguefun.stale-build-reload.v2";

/**
 * Reload onto the latest build, then force-reload. Nothing stronger can be
 * tried from inside the page, so a third failure is the error boundary's.
 */
const MAX_RECOVERY_ATTEMPTS = 2;

/**
 * Bounded so a service worker that never answers cannot hang the reload. Sized
 * for an install, not a message round-trip: the pending worker is usually
 * still precaching when `update()` resolves, and cutting that short lands on
 * the stale shell again.
 */
const RELEASE_TIMEOUT_MS = 5_000;

/** How far one incident has escalated, and when it last tried. */
interface Recovery {
  at: number;
  attempts: number;
}

/**
 * Heal a stale-build chunk failure by getting this tab onto the newest build,
 * escalating once per {@link RECOVERY_WINDOW_MS} incident.
 *
 * Returns true when a reload has started, in which case the caller's promise
 * should never settle because the page is going away; false when the
 * escalation is spent and the failure must be surfaced instead.
 */
export function recoverFromStaleChunk(now: number = Date.now()): boolean {
  const spent = spentAttempts(now);
  if (spent >= MAX_RECOVERY_ATTEMPTS) return false;
  writeRecovery({ at: now, attempts: spent + 1 });
  // Cheapest first: the force reload throws away the installed PWA's caches
  // and re-downloads them, which is only the right price for an app that will
  // not load at all.
  void (spent === 0 ? reloadOntoLatestBuild() : forceReloadOntoLatestBuild());
  return true;
}

/**
 * Reload onto the build the server is actually serving. The service-worker
 * step is load-bearing: without it the new worker stays pending while the old
 * one serves the shell that points at the chunk which just failed, and the
 * reload changes nothing.
 */
export async function reloadOntoLatestBuild(): Promise<void> {
  await Promise.race([
    releasePendingWorker().catch(() => {
      // A worker that cannot be reached is not a reason to refuse to reload.
    }),
    delay(RELEASE_TIMEOUT_MS),
  ]);
  window.location.reload();
}

/**
 * The force reload, done from inside the page.
 *
 * Every service-worker registration and every cache on this origin is removed,
 * so the reload has nowhere to get the old build from and must ask the server.
 * It is the one recovery a worker that never reached `waiting` cannot defeat,
 * which is why the escalation ends here.
 *
 * The cost is one re-download of the install payload, so
 * {@link reloadOntoLatestBuild} stays the default. The document is served
 * `max-age=0, must-revalidate`, so the reload revalidates it against the
 * origin; taking the worker out of the loop is the half a page cannot
 * otherwise do for itself.
 */
export async function forceReloadOntoLatestBuild(): Promise<void> {
  await Promise.race([
    dropWorkersAndCaches().catch(() => {
      // Same rule as above: failing to tidy up must not strand the user.
    }),
    delay(RELEASE_TIMEOUT_MS),
  ]);
  window.location.reload();
}

/**
 * How long after boot a pending worker may still take over. A reload inside
 * this window lands before the player can start a flow. Past it, the
 * `UpdatePrompt` toast asks instead.
 */
const BOOT_RELEASE_WINDOW_MS = 4_000;

const BOOT_RELEASE_KEY = "leaguefun.boot-release.v1";

/**
 * Move a page that booted on an old build onto the new one.
 *
 * The old worker serves its precached shell on every soft reload, so at boot
 * this asks for an update, releases a pending worker, and reloads once that
 * worker controls the page. It reloads only inside the boot window, before
 * the player can start a flow, and at most once per tab. A first visit has no
 * old build. An OAuth return is left alone: its authorization code is
 * single-use.
 *
 * Resolves true when a reload has started.
 */
export async function releaseWaitingBuildOnBoot(): Promise<boolean> {
  const container: ServiceWorkerContainer | undefined = navigator.serviceWorker;
  if (!container?.controller || isOAuthRedirectReturn()) return false;
  if (releasedThisTab()) return false;
  const deadline = performance.now() + BOOT_RELEASE_WINDOW_MS;

  const registration = await container.getRegistration().catch(() => null);
  if (!registration) return false;

  const pending = await Promise.race([
    registration
      .update()
      .catch(() => {})
      .then(() => pendingWorker(registration)),
    delay(BOOT_RELEASE_WINDOW_MS).then(() => null),
  ]);
  if (!pending || performance.now() > deadline) return false;

  const controlled = await Promise.race([
    new Promise<boolean>((resolve) => {
      // Only control by the released worker counts, not an earlier change.
      container.addEventListener(
        "controllerchange",
        () => resolve(container.controller === pending),
        { once: true },
      );
      pending.postMessage({ type: "SKIP_WAITING" });
    }),
    delay(RELEASE_TIMEOUT_MS).then(() => false),
  ]);
  // Reloading without the new controller lands on the old shell again.
  if (!controlled || performance.now() > deadline) return false;
  markReleasedThisTab();
  window.location.reload();
  return true;
}

/** Storage that throws allows the release; a reload needs a pending worker. */
function releasedThisTab(): boolean {
  try {
    return window.sessionStorage.getItem(BOOT_RELEASE_KEY) !== null;
  } catch {
    return false;
  }
}

function markReleasedThisTab(): void {
  try {
    window.sessionStorage.setItem(BOOT_RELEASE_KEY, "1");
  } catch {
    // See releasedThisTab.
  }
}

/**
 * Hand control to the worker that carries the new shell. `update()` first,
 * because the tab may not have noticed it yet, then wait for
 * `controllerchange`: activation is asynchronous, and reloading before it
 * lands is served by the old worker and fails identically. Only waited on when
 * there is a worker to release.
 */
async function releasePendingWorker(): Promise<void> {
  const container: ServiceWorkerContainer | undefined = navigator.serviceWorker;
  if (!container) return;

  const registration = await container.getRegistration();
  if (!registration) return;

  await registration.update();
  const pending = await pendingWorker(registration);
  if (!pending) return;

  const controlled = new Promise<void>((resolve) => {
    container.addEventListener("controllerchange", () => resolve(), {
      once: true,
    });
  });
  pending.postMessage({ type: "SKIP_WAITING" });
  await controlled;
}

/**
 * The worker that is ready to take over, waiting for one that is still
 * installing because that is where `update()` usually leaves it. Resolves null
 * when there is nothing to release: no new worker, a failed install, or one
 * that took over by itself.
 */
function pendingWorker(
  registration: ServiceWorkerRegistration,
): Promise<ServiceWorker | null> {
  if (registration.waiting) return Promise.resolve(registration.waiting);

  const installing = registration.installing;
  if (!installing) return Promise.resolve(null);

  return new Promise((resolve) => {
    installing.addEventListener("statechange", () => {
      if (installing.state === "installed") resolve(installing);
      else if (installing.state !== "installing") resolve(null);
    });
  });
}

/**
 * Leave nothing on this origin that can serve the old build. Every cache is
 * this app's own (the workbox precache plus the runtime caches named in
 * vite.config.ts) and is rebuilt from the network on the next load.
 * Unregistering takes the registration out of the scope map immediately, so
 * the reload's navigation is uncontrolled even though this page keeps its
 * controller until it unloads.
 */
async function dropWorkersAndCaches(): Promise<void> {
  await Promise.all([unregisterEveryWorker(), deleteEveryCache()]);
}

async function unregisterEveryWorker(): Promise<void> {
  const container: ServiceWorkerContainer | undefined = navigator.serviceWorker;
  if (!container) return;
  const registrations = await container.getRegistrations();
  await Promise.all(registrations.map((entry) => entry.unregister()));
}

async function deleteEveryCache(): Promise<void> {
  const store: CacheStorage | undefined = globalThis.caches;
  if (!store) return;
  const keys = await store.keys();
  await Promise.all(keys.map((key) => store.delete(key)));
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    window.setTimeout(resolve, ms);
  });
}

/**
 * How many attempts the current incident has spent. A record older than the
 * window belongs to a previous deploy, and that tab gets the full escalation
 * again.
 */
function spentAttempts(now: number): number {
  const previous = readRecovery();
  if (previous === null || now - previous.at >= RECOVERY_WINDOW_MS) return 0;
  return previous.attempts;
}

/**
 * sessionStorage, not localStorage: the guard is about this tab's reload loop,
 * and it must not outlive the session or leak between tabs that hit different
 * deploys. Both accessors swallow, because a storage failure must degrade to
 * "recover anyway" on the path whose job is recovering from a crash.
 */
function readRecovery(): Recovery | null {
  try {
    const raw = window.sessionStorage.getItem(RECOVERY_KEY);
    if (raw === null) return null;
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== "object" || parsed === null) return null;
    const { at, attempts } = parsed as Partial<Recovery>;
    if (!Number.isFinite(at) || !Number.isFinite(attempts)) return null;
    return { at: at as number, attempts: attempts as number };
  } catch {
    return null;
  }
}

function writeRecovery(recovery: Recovery): void {
  try {
    window.sessionStorage.setItem(RECOVERY_KEY, JSON.stringify(recovery));
  } catch {
    // See above — losing the guard costs at most one extra reload.
  }
}
