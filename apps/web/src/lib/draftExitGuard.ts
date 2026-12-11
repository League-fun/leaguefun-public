/**
 * Bridges the draft screen's "Exit" confirmation to the desktop overlay's own
 * close path.
 *
 * At >=768px `/leagues/:id/draft` renders inside `@leaguefun/ui`'s `Overlay`
 * (`AppRoutes.tsx`'s `LeagueOverlay`), whose Escape and scrim click both run
 * one `onClose` that `AppRoutes` calls directly — there is no prop between the
 * two to intercept it with. `useUnsavedDraftGuard`'s click-capture only sees
 * `<a>` clicks, which covers the header nav and the tab bar but not Escape or
 * the scrim.
 *
 * The browser's Back button is covered by neither, at either width: popping
 * history past the background stops rendering `LeagueOverlay` without calling
 * `close`. See `useUnsavedDraftGuard` for why fixing that needs a data router.
 *
 * A module-scoped registry rather than React context: the draft screen and
 * `LeagueOverlay` are siblings in the tree `AppRoutes` builds, so a context
 * between them would have to be threaded through `AppRoutes` itself for one
 * narrow purpose.
 */
type ExitRequest = (proceed: () => void) => void;

let current: { token: symbol; request: ExitRequest } | null = null;

/**
 * Called by the draft screen. `request: null` un-arms the guard, but only if
 * `token` still owns the slot: an unmount that loses a register/unregister
 * race would otherwise clobber a newer registration and leave the overlay
 * permanently unclosable.
 */
export function setDraftExitGuard(
  token: symbol,
  request: ExitRequest | null,
): void {
  if (request === null) {
    if (current?.token === token) current = null;
    return;
  }
  current = { token, request };
}

/**
 * Called in place of a close or navigate action. Runs `proceed` immediately
 * when nothing is guarding; otherwise hands it to the guard, which decides
 * when or whether to run it.
 */
export function closeThroughDraftGuard(proceed: () => void): void {
  if (current) current.request(proceed);
  else proceed();
}
