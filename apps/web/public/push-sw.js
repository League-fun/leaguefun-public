/**
 * Web Push handlers, imported into the generated service worker.
 *
 * # Why this is a plain script in public/ rather than app code
 *
 * vite-plugin-pwa runs in `generateSW` mode: workbox writes the worker, and
 * vite.config.ts's `workbox.importScripts` splices this file into it. That
 * makes it the ONE part of the app outside the bundle — it cannot import
 * `@leaguefun/core`, so it cannot derive a notification's wording.
 *
 * Which is why it doesn't try. The server sends copy already rendered
 * (apps/api/pkg/push renders it), and this file's whole job is to display what
 * it was given and route the tap. That split is deliberate rather than
 * reluctant: lock-screen copy is not the inbox's copy — one line, no icon, no
 * timestamp, no surrounding page — so the two surfaces would not share wording
 * even if they could.
 *
 * The alternative, switching the PWA to `injectManifest` so a bundled worker
 * could import core, would mean hand-porting ~150 lines of carefully-tuned
 * precache and runtime-caching config that currently works. Not worth it for
 * seven strings.
 */

/* global self, clients */

/**
 * A push arrived.
 *
 * `event.waitUntil` is not optional: the worker is killed the moment the
 * handler returns, and a notification promise that has not settled by then
 * simply never shows. Every browser that supports push ALSO requires a visible
 * notification per push — failing to show one gets the subscription revoked,
 * so the catch below still notifies rather than returning silently.
 */
self.addEventListener("push", (event) => {
  event.waitUntil(showNotification(event));
});

async function showNotification(event) {
  let payload = {};
  try {
    payload = event.data ? event.data.json() : {};
  } catch {
    // A malformed payload is our bug, not the user's. Fall through to the
    // generic notification below rather than dropping the push — a silent
    // push is what gets a subscription revoked.
  }

  const title = payload.title || "League.fun";
  await self.registration.showNotification(title, {
    body: payload.body || "",
    icon: "/icons/icon-192.png",
    badge: "/icons/icon-192.png",
    // Collapses re-notifications about the same subject: a second push about
    // one league replaces the first rather than stacking.
    tag: payload.tag || undefined,
    // The tap target, read back in the click handler below. Notification data
    // is the only state that survives the worker being killed between the push
    // and the tap, which may be hours later.
    // Stored raw and sanitised at CLICK time by sameOriginTarget, so the
    // origin check is the last thing that runs before a navigation — not
    // something a stored value could have been written around.
    data: { url: payload.url },
  });
}

/**
 * A notification was tapped.
 *
 * Focus an existing tab when there is one, rather than opening a new tab per
 * notification — someone who taps three match results should end up with one
 * app, not three.
 */
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  event.waitUntil(openApp(sameOriginTarget(event.notification.data?.url)));
});

async function openApp(target) {
  const windows = await clients.matchAll({
    type: "window",
    // Includes tabs the worker does not yet control — a page loaded before
    // this worker activated is still the user's open app, and opening a
    // second one alongside it is the wrong answer.
    includeUncontrolled: true,
  });

  for (const client of windows) {
    if (new URL(client.url).origin !== target.origin) continue;
    // Navigate the existing tab to the notification's destination, then focus
    // it. `navigate` is unavailable in some browsers, so focusing is the
    // fallback — landing on the app is better than landing nowhere.
    if ("navigate" in client) {
      try {
        const navigated = await client.navigate(target.href);
        await (navigated || client).focus();
        return;
      } catch {
        // Cross-origin or disallowed navigation; fall through to focus.
      }
    }
    await client.focus();
    return;
  }

  await clients.openWindow(target.href);
}

/**
 * Turn the payload's URL into a resolved, PROVABLY same-origin target.
 *
 * The payload is server-authored, so this is defence in depth rather than a
 * live threat — but a notification is a click the user has already committed
 * to, and "open whatever URL the body says" is exactly the primitive that must
 * never exist.
 *
 * Two layers, because the first one is not sufficient on its own:
 *
 *  1. Shape checks. A leading "//" is protocol-relative. A BACKSLASH is the
 *     subtle one: the URL parser normalises "\" to "/" for http(s), so
 *     "/\evil.com" starts with a single slash, passes a naive prefix test, and
 *     resolves to https://evil.com/.
 *  2. The resolved origin is COMPARED, and a mismatch falls back. This is the
 *     layer that actually carries the guarantee — it holds whatever the parser
 *     does with a string nobody thought to test, which is the only durable way
 *     to make a claim like this one.
 */
function sameOriginTarget(url) {
  const fallback = new URL("/leagues", self.location.origin);

  if (
    typeof url !== "string" ||
    !url.startsWith("/") ||
    url.startsWith("//") ||
    url.includes("\\")
  ) {
    return fallback;
  }

  let resolved;
  try {
    resolved = new URL(url, self.location.origin);
  } catch {
    return fallback;
  }
  return resolved.origin === self.location.origin ? resolved : fallback;
}
