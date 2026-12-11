import { BADGE_LADDER, formatMultiplier } from "@leaguefun/core";
import { Badge, CheckIcon } from "@leaguefun/ui";

const PRO_MULTIPLIER =
  BADGE_LADDER.find((rung) => rung.tier === "pro")?.multiplier ?? 2;

/**
 * The congrats state after a redeemed code. Unlike a purchase, the badge is
 * already active: the redeem writes it in the same request.
 */
export function ProCodeSuccess({ code }: { code: string }) {
  return (
    <div className="flex flex-col gap-4" role="status">
      <div className="flex flex-col items-center gap-3 text-center">
        <img
          src="/pro-badge-congrats.svg"
          alt="PRO badge"
          width={210}
          height={132}
          className="h-auto w-[min(210px,70vw)]"
          draggable={false}
        />
        <p className="text-sm text-text-secondary">You are now PRO!</p>
      </div>
      <div className="flex items-start gap-3 rounded-md border border-accent bg-surface-bright/60 p-3">
        <span
          aria-hidden="true"
          className="mt-0.5 inline-flex size-6 shrink-0 items-center justify-center rounded-full bg-accent"
        >
          <CheckIcon className="size-3.5 text-text-inverse" strokeWidth={2.5} />
        </span>
        <p className="text-sm text-text-secondary">
          From now on you'll earn {formatMultiplier(PRO_MULTIPLIER)} XP on every
          paid league, plus reserve slots on scheduled leagues and your own
          referral code. Your PRO badge is permanent.
        </p>
      </div>
      <div className="flex flex-wrap items-center gap-3">
        <Badge tone="pro">PRO</Badge>
        <Badge tone="success">Code redeemed</Badge>
        <span className="min-w-0 break-all font-mono text-xs text-text-muted">
          {code}
        </span>
      </div>
    </div>
  );
}
