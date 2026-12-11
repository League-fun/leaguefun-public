/**
 * Which open dialog owns the keyboard.
 *
 * Every dialog surface installs its Escape/Tab handler on `document`, because
 * a keypress that lands on the page body still has to reach it. With two
 * dialogs open both handlers fire, so one Escape closes the inner sheet and
 * the outer surface under it, and the two traps fight for Tab. Surfaces
 * register here, and only the innermost one responds.
 *
 * Nesting is decided by the DOM, not by registration order. A push/pop stack
 * where last in wins is backwards under React: effects run child-first, so a
 * sheet rendered inside an overlay registers before the overlay that contains
 * it. Asking whether a panel contains another open panel answers correctly
 * whatever order the effects ran in.
 *
 * A module-level registry rather than context, because the listeners are
 * global: a React context answers for one provider tree and says nothing about
 * a portal, a detached root, or a second router on the same `document`.
 *
 * Ids are symbols, so two dialogs can never collide and a stale id from an
 * unmounted surface can never be mistaken for a live one.
 */

/**
 * Read lazily, not captured: a panel mounts after the effect that registers it
 * in some orders, and moves in others.
 */
type PanelSource = () => HTMLElement | null;

interface DialogEntry {
  readonly id: symbol;
  readonly panel: PanelSource;
}

const open: DialogEntry[] = [];

/** Register an open dialog. Idempotent — re-registering refreshes it. */
export function pushDialog(id: symbol, panel: PanelSource): void {
  popDialog(id);
  open.push({ id, panel });
}

/** Deregister. Safe to call for an id that was never registered. */
export function popDialog(id: symbol): void {
  const index = open.findIndex((entry) => entry.id === id);
  if (index !== -1) open.splice(index, 1);
}

/** Is `outer`'s panel an ancestor of `inner`'s? */
function wraps(outer: DialogEntry, inner: DialogEntry): boolean {
  if (outer.id === inner.id) return false;
  const outerPanel = outer.panel();
  const innerPanel = inner.panel();
  if (!outerPanel || !innerPanel || outerPanel === innerPanel) return false;
  return outerPanel.contains(innerPanel);
}

/** A surface with another open surface inside it is not the innermost one. */
function isInnermost(entry: DialogEntry): boolean {
  return !open.some((other) => wraps(entry, other));
}

/**
 * Does `id` own the keyboard right now? The innermost open dialog does. Where
 * several are innermost — two surfaces side by side rather than nested — the
 * most recently registered one wins, which is the one that opened last.
 */
export function isTopDialog(id: symbol): boolean {
  return suspended === 0 && topDialog()?.id === id;
}

let suspended = 0;

/**
 * Hands the keyboard to a layer this stack cannot see, such as a vendor modal
 * portaled to `document.body`. Without it, an Escape in that layer also closes
 * the dialog under it. Returns the release; a second call is a no-op.
 */
export function suspendDialogKeyboard(): () => void {
  suspended += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    suspended -= 1;
  };
}

/**
 * The panel of whichever dialog owns the keyboard, or `null` when none is
 * open. A closing dialog asks this to decide where focus may go: restoring the
 * element focused before it opened is right only while that element is inside
 * the surface now in front, and a focus escape out of a modal otherwise.
 */
export function topDialogPanel(): HTMLElement | null {
  return topDialog()?.panel() ?? null;
}

function topDialog(): DialogEntry | undefined {
  const innermost = open.filter(isInnermost);
  return innermost[innermost.length - 1];
}
