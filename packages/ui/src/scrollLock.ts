/**
 * The page scroll lock, shared by every open dialog.
 *
 * Reference counted: the page scrolls again only when the last open dialog
 * lets go, in whatever order the dialogs close.
 *
 * On release it removes only its own values, and never restores a value it
 * found. Privy's login modal (Headless UI) locks the root with
 * `overflow: hidden` and clears the property when it closes. A lock that saved
 * and restored what it found put Privy's `hidden` back after Privy had gone,
 * so the page stayed locked with nothing on screen
 * (`docs/DECISIONS.md`, 2026-12-09, dApp Store review). A value that is not
 * ours at release belongs to a lock that is still open, so it stays.
 *
 * The lock goes on the root element, not only the body. The viewport takes
 * its overflow from the root and falls back to the body only while the
 * root's own overflow is `visible` in both axes. `apps/web/src/index.css`
 * sets `html, body { overflow-x: clip }`, so the body lock alone is a no-op.
 *
 * `overflow-y: clip` on the root, not `hidden`: CSS coerces the stylesheet's
 * `overflow-x: clip` to `hidden` alongside a `hidden` y axis, which makes the
 * root a scroll container and disables `position: sticky` for the whole page.
 * Neither value loses the scroll offset.
 *
 * The body lock stays: it costs nothing and is the correct lock again the day
 * the root element goes back to `visible`.
 */

const ROOT_LOCK = "clip";
const BODY_LOCK = "hidden";

let holders = 0;

/** Locks page scrolling. Call the returned function once to let go. */
export function acquireScrollLock(): () => void {
  const { body, documentElement: root } = document;
  holders += 1;
  body.style.overflow = BODY_LOCK;
  root.style.overflowY = ROOT_LOCK;

  let released = false;
  return () => {
    if (released) return;
    released = true;
    holders -= 1;
    if (holders > 0) return;
    if (root.style.overflowY === ROOT_LOCK) root.style.overflowY = "";
    if (body.style.overflow === BODY_LOCK) body.style.overflow = "";
  };
}
