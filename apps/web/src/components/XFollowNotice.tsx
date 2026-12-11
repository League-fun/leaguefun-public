import { type XFollowBlock, xFollowUrl } from "@leaguefun/core";
import { Button, buttonClasses } from "@leaguefun/ui";
import type { XLink } from "../host/AuthProvider";

/**
 * A free public league needs a follow of League.fun on X. This sits above the
 * draft, so a player meets the gate before building a team. A refusal with no
 * remedy on this page shows in the footer, next to "Check my X account again".
 */
export function XFollowNotice({
  block,
  x,
  checking,
  onRecheck,
}: {
  block: XFollowBlock;
  /** null where this build cannot link X: the dev stack. */
  x: XLink | null;
  checking: boolean;
  onRecheck: () => void;
}) {
  const handle = `@${block.handle}`;

  return (
    <div
      role="status"
      data-testid="x-follow-notice"
      className="flex flex-col gap-3 rounded-md bg-accent/10 p-3 sm:flex-row sm:items-center"
    >
      <div className="min-w-0 flex-1">
        <p className="text-sm font-semibold text-text">
          Free leagues are for {handle} followers
        </p>
        <p className="mt-1 text-xs text-text-secondary">
          {block.status === "x_not_linked"
            ? x
              ? `Connect your X account, then follow ${handle} to join.`
              : `Open League.fun in a browser to connect your X account, then follow ${handle}.`
            : `Follow ${handle} on X, then come back to join.`}
        </p>
        {x?.error ? (
          <p className="mt-1 text-xs text-danger">{x.error}</p>
        ) : null}
      </div>
      <div className="flex flex-col-reverse gap-2 sm:flex-row">
        {block.status === "x_not_following" ? (
          <>
            <Button variant="ghost" loading={checking} onClick={onRecheck}>
              I followed
            </Button>
            <a
              href={xFollowUrl(block.handle)}
              target="_blank"
              rel="noreferrer"
              className={buttonClasses()}
            >
              Follow {handle}
            </a>
          </>
        ) : x ? (
          <Button onClick={x.linkInNewTab}>Connect X</Button>
        ) : null}
      </div>
    </div>
  );
}
