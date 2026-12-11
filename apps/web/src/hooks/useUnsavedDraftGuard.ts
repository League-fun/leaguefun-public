import { useEffect, useRef, useState } from "react";
import { setDraftExitGuard } from "../lib/draftExitGuard";

/**
 * What triggered the guard. Both kinds expose the same `run()`, so the caller
 * (`ExitDraftModal`'s "Exit") never needs to know which one it holds.
 */
export type PendingDraftExit =
  /** An in-app `<a>` click. `href` is display-only; the navigation happens by
   *  re-dispatching the click on the SAME anchor — see `run` below. */
  | { kind: "href"; href: string; run: () => void }
  /** The desktop overlay's own close (Escape / scrim) — `run` is
   *  `LeagueOverlay`'s close action, handed back unchanged. */
  | { kind: "proceed"; run: () => void };

/**
 * "Leave the draft?" (Figma 354:428). The draft has TWO shapes — a routed page
 * on a phone, a dialog over the grid at >=768px — so there is no single "close"
 * callback to wrap.
 *
 * What this covers:
 *
 *  - A same-tab click on an in-app `<a>`, intercepted in the CAPTURE phase
 *    with both `preventDefault()` (cancels the browser's navigation) and
 *    `stopPropagation()`. `preventDefault()` alone does not stop an ancestor's
 *    `onClick` — including the anchor's own `Link` handler — from running.
 *
 *    Confirming "Exit" does NOT call `navigate(href)`: that drops whatever
 *    `state` the original `<Link>` carried, such as the overlay's
 *    `{ state: overlayState }` (see `hooks/useLeagueOverlay.ts`). It replays
 *    the SAME click with the capture listener suppressed for that one
 *    dispatch, so react-router's `Link` handler runs with its state intact.
 *
 *  - At >=768px, Escape or a scrim click closing the overlay. Both funnel
 *    through one function, reached via the `draftExitGuard` registry rather
 *    than a prop (see that file for why).
 *
 *  - Either way, the tab being closed or reloaded (`beforeunload`).
 *
 * What it does not cover: the browser's Back/Forward button, which needs a data
 * router (see `draftExitGuard.ts`), and a programmatic `navigate()` that is not
 * an anchor click — `NotificationsPanel`'s row tap is a button, so tapping a
 * notification mid-draft drops the lineup with no confirm.
 *
 * An anchor is all this hook can see, so a control that CONTINUES the flow must
 * not be one. `<Link to="/login">` in the draft footer raised this confirm over
 * a click that was never about leaving, and the only way forward discarded the
 * team. `components/SignInCta.tsx` is the pattern: it opens Privy's modal in
 * place, so nothing navigates and nothing has to be guarded.
 *
 * Every covered case is a read-only interception: nothing navigates until the
 * caller acts on the returned `pending.run()`.
 *
 * `hasProgress` must go false once the draft is PAID for: a completed join is
 * not unsaved work, and the success sheet navigates on a timer, so the guard
 * would raise a confirm over a navigation nobody clicked. That gating lives in
 * the caller (`DraftPage`) because "done" is a fact about the join flow this
 * hook has no reason to import.
 */
export function useUnsavedDraftGuard(hasProgress: boolean) {
  const [pending, setPending] = useState<PendingDraftExit | null>(null);
  const suppressRef = useRef(false);
  const tokenRef = useRef<symbol | null>(null);
  if (tokenRef.current === null) tokenRef.current = Symbol("draft-exit-guard");

  useEffect(() => {
    if (!hasProgress) return;

    const onClick = (event: MouseEvent) => {
      if (suppressRef.current) return; // our own replay — let it through
      if (
        event.defaultPrevented ||
        event.button !== 0 ||
        event.metaKey ||
        event.ctrlKey ||
        event.shiftKey ||
        event.altKey
      ) {
        return;
      }
      const anchor = (
        event.target as HTMLElement | null
      )?.closest<HTMLAnchorElement>("a[href]");
      if (!anchor) return;
      if (
        anchor.hasAttribute("target") &&
        anchor.getAttribute("target") !== "_self"
      ) {
        return;
      }
      if (anchor.hasAttribute("download")) return;
      // The anchor's own parsed properties, not the raw attribute string: the
      // browser resolves `origin`/`protocol` against the document base, which
      // also excludes a protocol-relative `//host` link and a `mailto:`/`tel:`
      // one that a `startsWith("http")` check on the attribute would miss.
      if (anchor.protocol !== "http:" && anchor.protocol !== "https:") return;
      if (anchor.origin !== window.location.origin) return;
      const href = anchor.pathname + anchor.search + anchor.hash;
      if (href === "") return;
      event.preventDefault();
      // `preventDefault()` cancels only the browser's own navigation; the
      // event keeps propagating. React delegates its synthetic events from the
      // root on the BUBBLE phase, after this capture listener, so without
      // `stopPropagation()` a `<Link>`'s `onClick` and every ancestor
      // `onClick` — several of which dismiss their own dialog — still fire
      // while the confirm is up.
      event.stopPropagation();
      setPending({
        kind: "href",
        href,
        run: () => {
          suppressRef.current = true;
          anchor.click();
          suppressRef.current = false;
        },
      });
    };

    // Capture phase: react-router's Link handler runs on bubble, so this has
    // to see the click first to cancel it.
    document.addEventListener("click", onClick, true);
    return () => document.removeEventListener("click", onClick, true);
  }, [hasProgress]);

  useEffect(() => {
    const token = tokenRef.current;
    if (token === null) return;
    if (!hasProgress) {
      setDraftExitGuard(token, null);
      return;
    }
    setDraftExitGuard(token, (proceed) =>
      setPending({ kind: "proceed", run: proceed }),
    );
    return () => setDraftExitGuard(token, null);
  }, [hasProgress]);

  useEffect(() => {
    if (!hasProgress) return;
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", onBeforeUnload);
    return () => window.removeEventListener("beforeunload", onBeforeUnload);
  }, [hasProgress]);

  return {
    pending,
    dismiss: () => setPending(null),
  };
}
