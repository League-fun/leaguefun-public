import { BADGE_LADDER, formatMultiplier } from "@leaguefun/core";
import { Badge, Modal } from "@leaguefun/ui";

/**
 * "How streaks and badges work", opened by "More info" under the profile's
 * badge ladder (`StreaksAndBadges`).
 *
 * Every threshold and multiplier is read off `BADGE_LADDER` rather than typed
 * here, so this copy cannot disagree with the ladder's tiles or `reveal.ts`'s
 * XP math.
 */
export interface StreaksBadgesInfoModalProps {
  open: boolean;
  onClose: () => void;
}

/** Perks beyond the XP multiplier. Only PRO has any. */
const EXTRA_PERKS: Partial<
  Record<(typeof BADGE_LADDER)[number]["tier"], string>
> = {
  pro: "Also unlocks reserve slots on scheduled leagues and your own referral code. PRO can be bought outright, and a bought badge is permanent — a streak that drops below 16 clears an EARNED PRO, never a purchased one.",
};

export function StreaksBadgesInfoModal({
  open,
  onClose,
}: StreaksBadgesInfoModalProps) {
  return (
    <Modal open={open} onClose={onClose} title="Streaks and badges">
      <div className="flex flex-col gap-5">
        <p className="text-sm text-text-secondary">
          Join scheduled leagues (waves) back-to-back to build your streak. Once
          a wave's enrollment closes without you having joined, the streak
          breaks back to zero. Reaching a rung below earns its badge — claim it
          from this card to start multiplying the XP every paid league you play
          afterward gives you. Free leagues pay XP at ×1.0 and don't count
          toward a streak. A badge only counts toward XP for leagues that end
          after you claim it.
        </p>

        <div className="flex flex-col gap-4">
          {BADGE_LADDER.map((rung) => (
            <div key={rung.tier} className="flex flex-col gap-1.5">
              <div className="flex items-center gap-2">
                <Badge tone={rung.tier}>{rung.tier.toUpperCase()}</Badge>
                <span className="text-sm text-text-muted">
                  {rung.streak}-wave streak
                </span>
              </div>
              <p className="text-sm text-text-secondary">
                {formatMultiplier(rung.multiplier)} XP from every paid league
                you play. {EXTRA_PERKS[rung.tier] ?? ""}
              </p>
            </div>
          ))}
        </div>

        <p className="text-xs text-text-muted">
          Claiming a badge never lowers the tier you already hold — a claim only
          ever raises it. Losing the streak that earned it is a different
          mechanism entirely: it clears your claimed badge outright, not down a
          tier but back to none.
        </p>
      </div>
    </Modal>
  );
}
