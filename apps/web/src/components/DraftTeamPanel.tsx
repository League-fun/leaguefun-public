import type {
  CoinDirection,
  DraftCoin,
  DraftRole,
  DraftSlot,
  DraftValidation,
  ReservePolicy,
} from "@leaguefun/core";
import { Badge, cx, glassSurface, Title } from "@leaguefun/ui";
import { CoinAvatar } from "./CoinAvatar";
import { Crown } from "./Crown";
import { RoleGlyph } from "./RoleGlyph";

/**
 * The team preview panel: three counter rows, then the crowned captain, the
 * four starters and the three reserves.
 *
 * Filled slots are buttons that remove the coin — the alternative is finding
 * the coin again in a 200-row list and pressing its role button twice.
 *
 * One markup compacted with breakpoints, never a JS branch on viewport width,
 * which grows a second tree that drifts.
 *
 * Row labels say "Starters" and "Super Sub" — Figma's words (354:428) — while
 * the internal `DraftSlotKind` stays player/reserve.
 */

export interface DraftTeamPanelProps {
  /** Every coin in the league's pool, by id — slots hold ids, not coins. */
  coinsById: Map<string, DraftCoin>;
  slots: readonly DraftSlot[];
  validation: DraftValidation;
  policy: ReservePolicy;
  onRemove: (coinId: string) => void;
  /** Opens the "why is the bench locked" explanation. */
  onExplainLock: () => void;
  /** Up or Down for one coin, as the draft currently holds it. */
  directionOfCoin: (coinId: string) => CoinDirection;
  className?: string;
}

export function DraftTeamPanel({
  coinsById,
  slots,
  validation,
  policy,
  onRemove,
  onExplainLock,
  directionOfCoin,
  className,
}: DraftTeamPanelProps) {
  const captain = slots.find((slot) => slot.kind === "captain");
  const players = slots.filter((slot) => slot.kind === "player");
  const reserves = slots.filter((slot) => slot.kind === "reserve");

  return (
    <section
      aria-label="Your team"
      data-slot="draft-team-panel"
      className={cx(
        "flex flex-col gap-2.5 rounded-lg border border-line p-3 sm:gap-6 sm:p-5",
        glassSurface.modal,
        className,
      )}
    >
      <Title as="h2" level="panel">
        Your team
      </Title>

      <div className="flex flex-col gap-2 sm:gap-2.5">
        <CounterRow
          draftRole="captain"
          label="Captain"
          filled={captain?.coinId ? 1 : 0}
          required={1}
          note="Scores double"
        />
        <CounterRow
          draftRole="player"
          label="Starters"
          filled={validation.startersFilled - (captain?.coinId ? 1 : 0)}
          required={players.length}
        />
        <CounterRow
          draftRole="reserve"
          label="Super Sub"
          filled={validation.reservesFilled}
          required={validation.reservesRequired}
          locked={!policy.allowed}
          badge={
            policy.lockedReason === "needs_pro" ? (
              <Badge tone="pro">PRO</Badge>
            ) : null
          }
          onExplain={policy.allowed ? undefined : onExplainLock}
        />
      </div>

      {/* Alone, larger and crowned: three signals for the one fact this panel
          most has to carry, which coin scores double. */}
      <div className="flex justify-center pt-2 sm:pt-4">
        <div className="relative">
          <Crown />
          <Slot
            slot={captain}
            coin={captain?.coinId ? coinsById.get(captain.coinId) : undefined}
            size="captain"
            label="Captain"
            onRemove={onRemove}
            directionOfCoin={directionOfCoin}
          />
        </div>
      </div>

      <div className="flex flex-col gap-2.5 sm:gap-4">
        <SlotRow
          slots={players}
          coinsById={coinsById}
          label="Starter"
          onRemove={onRemove}
          directionOfCoin={directionOfCoin}
        />
        <div className="h-px bg-line" />
        <SlotRow
          slots={reserves}
          coinsById={coinsById}
          label="Super Sub"
          onRemove={onRemove}
          directionOfCoin={directionOfCoin}
        />
      </div>

      {!policy.allowed ? (
        <p className="text-center text-xs text-text-muted">
          {policy.lockedReason === "needs_pro"
            ? "Super Sub needs PRO."
            : "This league runs without Super Sub."}{" "}
          {/* Inline in a sentence, so the 44px target is a pseudo-element
              around the word rather than padding that would break the line. */}
          <button
            type="button"
            onClick={onExplainLock}
            className="relative rounded-sm font-semibold text-accent underline underline-offset-2 before:absolute before:-inset-x-2 before:-inset-y-4 before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            Why?
          </button>
        </p>
      ) : null}
    </section>
  );
}

function SlotRow({
  slots,
  coinsById,
  label,
  onRemove,
  directionOfCoin,
}: {
  slots: readonly DraftSlot[];
  coinsById: Map<string, DraftCoin>;
  label: string;
  onRemove: (coinId: string) => void;
  directionOfCoin: (coinId: string) => CoinDirection;
}) {
  return (
    <ul className="flex flex-nowrap items-center justify-center gap-2 sm:gap-3">
      {slots.map((slot) => (
        <li key={`${slot.kind}-${slot.index}`}>
          <Slot
            slot={slot}
            coin={slot.coinId ? coinsById.get(slot.coinId) : undefined}
            size="slot"
            label={label}
            onRemove={onRemove}
            directionOfCoin={directionOfCoin}
          />
        </li>
      ))}
    </ul>
  );
}

const EMPTY_SIZES = {
  captain: "size-14 sm:size-[72px]",
  slot: "size-11 sm:size-12",
} as const;

/**
 * One slot. Filled, empty and locked stay distinct without relying on color:
 * the coin, a dashed ring, a solid ring with a padlock.
 */
function Slot({
  slot,
  coin,
  size,
  label,
  onRemove,
  directionOfCoin,
}: {
  slot: DraftSlot | undefined;
  coin: DraftCoin | undefined;
  size: keyof typeof EMPTY_SIZES;
  label: string;
  onRemove: (coinId: string) => void;
  directionOfCoin: (coinId: string) => CoinDirection;
}) {
  if (slot?.locked) {
    return (
      <span
        data-slot="draft-slot-locked"
        title={`${label} slot — locked`}
        className={cx(
          "inline-flex items-center justify-center rounded-full border border-line bg-bg-deep/55 text-text-muted",
          EMPTY_SIZES[size],
        )}
      >
        <LockGlyph />
        <span className="sr-only">{label} slot locked</span>
      </span>
    );
  }

  if (!slot?.coinId || !coin) {
    return (
      <span
        data-slot="draft-slot-empty"
        className={cx(
          "inline-flex items-center justify-center rounded-full border border-dashed border-line-strong bg-bg-deep/55 text-center text-[0.6rem] font-medium uppercase tracking-wide text-text-muted",
          EMPTY_SIZES[size],
        )}
      >
        <span className="sr-only">Empty {label} slot</span>
        <span aria-hidden="true">{size === "captain" ? "Empty" : ""}</span>
      </span>
    );
  }

  const direction = directionOfCoin(coin.id);
  return (
    <button
      type="button"
      data-slot="draft-slot-filled"
      onClick={() => onRemove(coin.id)}
      // `aria-label` replaces the avatar's own sr-only word, so the direction
      // is named here. Only Down: Up is the default on every coin.
      aria-label={`Remove ${coin.label} from your ${label.toLowerCase()} slot${
        direction === "down" ? " — running Down" : ""
      }`}
      // Pops on mount: a slot goes from a dashed ring to this button the
      // moment a coin lands in it, and the pop is what says "it landed".
      className="group relative animate-(--lf-anim-pop) rounded-full transition-transform active:scale-95 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
    >
      <CoinAvatar
        coinId={coin.id}
        label={coin.label}
        imageUrl={coin.image}
        size={size === "captain" ? "captain" : "slot"}
        direction={direction}
        className="transition-opacity group-hover:opacity-60"
      />
      <span
        aria-hidden="true"
        className="absolute -right-0.5 -top-0.5 hidden size-4 items-center justify-center rounded-full bg-danger text-text group-hover:flex group-focus-visible:flex"
      >
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="4"
          strokeLinecap="round"
          className="size-2.5"
        >
          <path d="M18 6 6 18M6 6l12 12" />
        </svg>
      </span>
    </button>
  );
}

function CounterRow({
  draftRole,
  label,
  filled,
  required,
  note,
  locked = false,
  badge,
  onExplain,
}: {
  // Not `role`: biome reads a prop of that name as an ARIA role.
  draftRole: DraftRole;
  label: string;
  filled: number;
  required: number;
  note?: string;
  locked?: boolean;
  badge?: React.ReactNode;
  onExplain?: () => void;
}) {
  const complete = !locked && required > 0 && filled === required;
  return (
    <div className="flex items-center justify-between gap-2">
      <div className="flex min-w-0 items-center gap-2">
        {/* The word and its glyph together: this row is what teaches the
            icon-only role buttons in the coin list below. */}
        <RoleGlyph
          role={draftRole}
          filled={complete}
          className={cx(
            "size-4",
            complete ? "text-accent" : "text-text-secondary",
          )}
        />
        <span className="truncate text-sm font-light text-text sm:text-base">
          {label}
        </span>
        {badge}
        {note ? (
          <span className="hidden text-xs text-text-muted sm:inline">
            {note}
          </span>
        ) : null}
      </div>
      <div className="flex shrink-0 items-center gap-2">
        <span
          className={cx(
            "text-sm font-medium tabular-nums",
            complete ? "text-accent" : "text-text-secondary",
          )}
        >
          {locked ? "Locked" : `${filled}/${required}`}
        </span>
        {locked ? (
          <button
            type="button"
            onClick={onExplain}
            aria-label={`Why are ${label.toLowerCase()} locked?`}
            // An 18px glyph with a 46px target: the pseudo-element takes the
            // tap, and the visible circle keeps the row's height. The inset
            // is measured from the padding box, so the 1px border eats 2px
            // of it — 15px, not 13, is what clears 44.
            className="relative inline-flex size-[18px] items-center justify-center rounded-full border border-line-strong text-[0.6rem] font-bold text-text-secondary before:absolute before:-inset-[15px] before:content-[''] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent"
          >
            ?
          </button>
        ) : (
          <StatusDot complete={complete} />
        )}
      </div>
    </div>
  );
}

function StatusDot({ complete }: { complete: boolean }) {
  return (
    <span
      aria-hidden="true"
      data-slot={complete ? "status-complete" : "status-pending"}
      className={cx(
        "inline-flex size-[18px] shrink-0 items-center justify-center rounded-full transition-colors",
        complete
          ? "animate-(--lf-anim-pop) bg-accent shadow-glow-hover"
          : "border border-line-strong bg-text/10",
      )}
    >
      {complete ? (
        <svg
          aria-hidden="true"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="3.5"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="size-2.5 text-text-inverse"
        >
          <path d="M20 6 9 17l-5-5" />
        </svg>
      ) : null}
    </span>
  );
}

function LockGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.75"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-4"
    >
      <rect x="4" y="10" width="16" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}
