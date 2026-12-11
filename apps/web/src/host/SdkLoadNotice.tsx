import { Button, cx, glassSurface } from "@leaguefun/ui";
import { reloadOntoLatestBuild } from "../lib/staleBuild";

/**
 * What the user sees when the wallet SDK chunk does not arrive: offline, a
 * flaky connection, or a 404 because the deploy that produced this filename
 * has been replaced while the tab stayed open. A sign-in button that silently
 * does nothing is the failure this exists to prevent.
 *
 * It lives in the provider layer because that is what knows the load failed,
 * and it renders as a sibling of the app so nothing below is disturbed.
 *
 * Two remedies, in order of cost:
 *  - Retry re-imports. Fixes a dropped connection.
 *  - Reload goes through `lib/staleBuild`, which first releases a service
 *    worker waiting to take over. Without that step a redeployed build leaves
 *    the old worker serving the old shell, which points at the chunk that just
 *    failed, so reloading alone lands on the same failure. Route pages hit the
 *    same wall on a navigation, which is why that reload lives in `lib/`.
 */
export function SdkLoadNotice({
  failed,
  attempts,
  onRetry,
}: {
  /** True on a rejected import; false when it is merely taking too long. */
  failed: boolean;
  /** Retries so far. A second failure is a stale build until proven otherwise. */
  attempts: number;
  onRetry: () => void;
}) {
  return (
    <div
      role="alert"
      className={cx(
        "fixed inset-x-0 bottom-[calc(var(--lf-tabbar-height)+var(--lf-safe-bottom))] z-50 mx-auto flex max-w-md flex-col gap-2 rounded-lg border border-line-strong p-4 sm:bottom-4",
        glassSurface.shell,
      )}
    >
      <p className="text-sm font-semibold text-text">
        {failed ? "Sign-in didn't load" : "Sign-in is taking a while"}
      </p>
      <p className="text-xs text-text-muted">
        {failed
          ? "The wallet code couldn't be downloaded. Browsing still works."
          : "Still fetching the wallet code. Browsing still works."}
      </p>
      {/* `md` and up are the honest touch sizes; this banner is the only thing
          to press, so it may not use the row-inset `sm`. */}
      <div className="flex flex-wrap gap-2">
        <Button size="md" variant="primary" onClick={onRetry}>
          Try again
        </Button>
        {attempts > 0 ? (
          <Button
            size="md"
            variant="quiet"
            onClick={() => void reloadOntoLatestBuild()}
          >
            Reload the app
          </Button>
        ) : null}
      </div>
    </div>
  );
}
