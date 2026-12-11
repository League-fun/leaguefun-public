import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { closeThroughDraftGuard } from "../lib/draftExitGuard";
import { useUnsavedDraftGuard } from "./useUnsavedDraftGuard";

/**
 * The click-interception and overlay-registry halves, driven directly: jsdom
 * has no real navigation, so this is the only way to see `preventDefault`
 * without a browser. The `beforeunload` half and the end-to-end modal are
 * covered from `DraftPage.test.tsx`, where the real anchors live.
 */
function clickAnchor(href: string) {
  const anchor = document.createElement("a");
  anchor.href = href;
  document.body.appendChild(anchor);
  const event = new MouseEvent("click", { bubbles: true, cancelable: true });
  act(() => {
    anchor.dispatchEvent(event);
  });
  document.body.removeChild(anchor);
  return event;
}

describe("useUnsavedDraftGuard", () => {
  afterEach(() => {
    document.body.innerHTML = "";
  });

  it("does nothing when there is no progress", () => {
    const { result, unmount } = renderHook(() => useUnsavedDraftGuard(false));
    const event = clickAnchor("/leagues");
    expect(event.defaultPrevented).toBe(false);
    expect(result.current.pending).toBeNull();
    unmount();
  });

  it("intercepts an in-app link click once there is progress", () => {
    const { result, unmount } = renderHook(() => useUnsavedDraftGuard(true));
    const event = clickAnchor("/leagues");
    expect(event.defaultPrevented).toBe(true);
    expect(result.current.pending?.kind).toBe("href");
    expect(
      result.current.pending?.kind === "href" && result.current.pending.href,
    ).toBe("/leagues");
    unmount();
  });

  it('Exit replays the SAME click rather than navigating raw — so a real "Link" handler still runs it', () => {
    // `navigate(href)` would drop whatever `state` a react-router `Link` bound
    // to the click. A plain listener stands in for that handler here, mimicking
    // `Link`'s own guard (`if (!event.defaultPrevented) { navigate }`):
    // asserting the actual Link/state wiring needs a router, and lives in
    // `DraftPage.test.tsx` and `AppRoutes.test.tsx`.
    const anchor = document.createElement("a");
    anchor.href = "/leagues/l1";
    document.body.appendChild(anchor);
    let linkNavigated = false;
    anchor.addEventListener("click", (event) => {
      if (event.defaultPrevented) return; // exactly what Link checks
      linkNavigated = true;
    });

    const { result, unmount } = renderHook(() => useUnsavedDraftGuard(true));

    const first = new MouseEvent("click", { bubbles: true, cancelable: true });
    act(() => anchor.dispatchEvent(first));
    // The capture listener preempted the click, so the stand-in Link's own
    // guard failed and it did nothing.
    expect(first.defaultPrevented).toBe(true);
    expect(linkNavigated).toBe(false);

    expect(result.current.pending?.kind).toBe("href");
    act(() => {
      if (result.current.pending?.kind === "href") result.current.pending.run();
    });

    // The replay suppressed the capture listener, so THIS click reached the
    // stand-in Link unprevented and it ran.
    expect(linkNavigated).toBe(true);

    document.body.removeChild(anchor);
    unmount();
  });

  it("dismiss clears the pending exit", () => {
    const { result, unmount } = renderHook(() => useUnsavedDraftGuard(true));
    clickAnchor("/leagues");
    expect(result.current.pending).not.toBeNull();
    act(() => result.current.dismiss());
    expect(result.current.pending).toBeNull();
    unmount();
  });

  it("leaves an external link alone", () => {
    const { result, unmount } = renderHook(() => useUnsavedDraftGuard(true));
    const event = clickAnchor("https://example.com");
    expect(event.defaultPrevented).toBe(false);
    expect(result.current.pending).toBeNull();
    unmount();
  });

  it("registers with the overlay's exit registry while there is progress, and only then", () => {
    const { result, rerender, unmount } = renderHook(
      ({ hasProgress }) => useUnsavedDraftGuard(hasProgress),
      { initialProps: { hasProgress: false } },
    );

    // No guard armed yet — the overlay's close runs straight through.
    const proceedWhileEmpty = vi.fn();
    closeThroughDraftGuard(proceedWhileEmpty);
    expect(proceedWhileEmpty).toHaveBeenCalledTimes(1);
    expect(result.current.pending).toBeNull();

    rerender({ hasProgress: true });

    // Now the overlay's close is intercepted rather than run immediately.
    const proceedWithProgress = vi.fn();
    act(() => closeThroughDraftGuard(proceedWithProgress));
    expect(proceedWithProgress).not.toHaveBeenCalled();
    expect(result.current.pending?.kind).toBe("proceed");

    // "Exit" runs the very callback the overlay was going to run.
    act(() => {
      if (result.current.pending?.kind === "proceed") {
        result.current.pending.run();
      }
    });
    expect(proceedWithProgress).toHaveBeenCalledTimes(1);

    unmount();

    // Unmounting un-arms it — nothing left listening.
    const proceedAfterUnmount = vi.fn();
    closeThroughDraftGuard(proceedAfterUnmount);
    expect(proceedAfterUnmount).toHaveBeenCalledTimes(1);
  });

  it("deregisters by IDENTITY, not by clobbering — an older instance's unmount can't disarm a newer one", () => {
    // The registry is a single-slot module global, but the sequence that
    // matters is: A registers, B registers (replacing A), A unmounts. A's
    // `null` must not blow away B's live registration — the same failure
    // `@leaguefun/ui`'s `dialogStack.popDialog(id)` avoids by removing by id.
    const a = renderHook(() => useUnsavedDraftGuard(true));
    const b = renderHook(() => useUnsavedDraftGuard(true));

    a.unmount();

    const proceed = vi.fn();
    act(() => closeThroughDraftGuard(proceed));
    // B is still armed: the close was intercepted, not run straight through.
    expect(proceed).not.toHaveBeenCalled();
    expect(b.result.current.pending?.kind).toBe("proceed");

    b.unmount();
  });
});
