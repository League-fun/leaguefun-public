/**
 * Redaction for the documentation site's Sentry events.
 *
 * ## Why this file exists at all
 *
 * `docs/KEYS.md` states that "a `beforeSend` scrubber on each side" stands
 * between an event and Sentry. That was true of `apps/web` and `apps/admin` and
 * false of this app, which shipped with tracing at 100% and no scrubber —
 * relying entirely on the org-level settings as a backstop. A claim in KEYS.md
 * that holds for three of four projects is worse than no claim, because it is
 * the thing a reader checks instead of checking the code.
 *
 * ## Why it is short
 *
 * This app is genuinely different from the other two, and the scrubber is sized
 * to that rather than copied. There is no auth here, no API, no wallet and no
 * chain: nothing mints a token, and no request carries one. What a docs event
 * CAN carry is the URL — and VitePress puts the search query in it — plus
 * whatever the DOM breadcrumbs picked up.
 *
 * So the rules are the two that actually apply, not a transplanted copy of
 * `apps/web`'s. Adding rules for credentials this app never handles would read
 * as defence and function as noise, and would rot silently because no test here
 * could ever exercise them.
 */

/** The shape this module needs, kept dependency-free like the other apps' copies. */
interface ScrubbableEvent {
  request?: {
    url?: string;
    headers?: Record<string, string>;
    cookies?: unknown;
  };
  user?: unknown;
  [key: string]: unknown;
}

/**
 * Strips the query string from a URL, keeping origin and path.
 *
 * A docs URL's path is the whole analytical value — it is the page. The query
 * is where a search term lands (`/?q=...` on the local search), and a search
 * term is the one thing a reader might type here that they would not expect to
 * be recorded.
 */
function stripQuery(url: string): string {
  const cut = url.search(/[?#]/);
  return cut === -1 ? url : url.slice(0, cut);
}

/**
 * `beforeSend` / `beforeSendTransaction` for this app. Both hooks, deliberately:
 * with `tracesSampleRate: 1.0` every pageload is a transaction, so a scrubber
 * wired only into `beforeSend` would cover the rarest events and miss all the
 * common ones.
 */
export function scrubEvent(event: ScrubbableEvent): ScrubbableEvent {
  if (event.request) {
    if (typeof event.request.url === "string") {
      event.request.url = stripQuery(event.request.url);
    }
    // Dropped structurally rather than filtered. Nothing on this site needs
    // them to be debuggable, and a rule that has to RECOGNISE a header in order
    // to remove it is a rule that fails open on the one it has not seen.
    event.request.headers = undefined;
    event.request.cookies = undefined;
  }
  // No accounts here, so anything the SDK inferred as a user (an IP, an id from
  // a cookie) is noise with a privacy cost and no debugging value.
  event.user = undefined;
  return event;
}

/**
 * `beforeBreadcrumb`. Navigation breadcrumbs carry URLs on the same terms as
 * the event itself, so they get the same treatment.
 */
export function scrubBreadcrumb(
  breadcrumb: { data?: Record<string, unknown> } | null,
): { data?: Record<string, unknown> } | null {
  if (!breadcrumb?.data) return breadcrumb;
  for (const key of ["from", "to", "url"]) {
    const value = breadcrumb.data[key];
    if (typeof value === "string") breadcrumb.data[key] = stripQuery(value);
  }
  return breadcrumb;
}
