import type {
  CoinDirection,
  DraftCoin,
  DraftRole,
  DraftRoleOption,
} from "@leaguefun/core";
import { cx, Sparkline } from "@leaguefun/ui";
import { CoinAvatar } from "./CoinAvatar";
import { RoleGlyph } from "./RoleGlyph";

/**
 * One coin in the picker, with its three role buttons.
 *
 * `draftRoleOptions` in core decides which buttons are enabled, and whether a
 * disabled one stays pressable so it can explain itself. This file renders.
 *
 * The 24h trend line wraps rather than hiding at a breakpoint. At 320px the row
 * has 78px left for ticker, price and trend once the avatar, the gaps and the
 * three 44px touch targets are paid for — 320 − 24 (`px-3` in `Layout`) − 20
 * (`p-2.5`) − 198 — and "$ 64,000.00" is most of that. So the price line is
 * `flex-wrap` and the layout decides: a hardcoded breakpoint has to be
 * re-guessed the first time the row grows another element.
 *
 * The direction sub-row (Figma 2264:2373 "Prediction") appears under the price
 * line only while the coin holds a role: a direction with no pick behind it is
 * a decision about nothing, and `setDirection` in core refuses it. It is a
 * second line rather than more furniture on the first, which keeps the width
 * arithmetic above intact. Below `sm` the question and the two pills stack.
 */

// Figma's "Build your team" (354:428) labels the two non-captain pills
// "Starter" and "Super Sub". The internal DraftRole stays player/reserve —
// draft.ts, the join API and HandleJoinLeague all key off those names.
//
// Below `sm` the word is dropped and the button is its `RoleGlyph` alone:
// three words do not fit beside a price, and the abbreviations that used to
// stand in ("St", "SS") read as nothing. The glyph is explained on the same
// screen twice over — beside each counter in "Your team", and in the sticky
// toolbar's legend — which is what makes an icon-only button fair.
const ROLE_LABELS: Record<DraftRole, string> = {
  captain: "Captain",
  player: "Starter",
  reserve: "Super Sub",
};

export interface DraftCoinRowProps {
  coin: DraftCoin;
  options: readonly DraftRoleOption[];
  onRole: (coinId: string, role: DraftRole) => void;
  /** Called when a locked role is pressed — the UI answers with a reason. */
  onLocked: (coinId: string, role: DraftRole) => void;
  /** This coin's direction on the team. Meaningless until it is picked. */
  direction: CoinDirection;
  onDirection: (coinId: string, direction: CoinDirection) => void;
}

export function DraftCoinRow({
  coin,
  options,
  onRole,
  onLocked,
  direction,
  onDirection,
}: DraftCoinRowProps) {
  const picked = options.some((option) => option.selected);

  return (
    <li
      data-slot="draft-coin-row"
      data-picked={picked || undefined}
      className={cx(
        "flex flex-col gap-2.5 rounded-lg border p-2.5 transition-colors sm:gap-3 sm:p-4",
        picked
          ? "border-accent/40 bg-glass-modal"
          : "border-line bg-surface hover:bg-surface-bright",
      )}
    >
      <div className="flex items-center gap-3 sm:gap-4">
        <CoinAvatar
          coinId={coin.id}
          label={coin.label}
          imageUrl={coin.image}
          size="row"
        />

        <div className="flex min-w-0 flex-1 flex-col">
          <span className="truncate font-display text-sm font-semibold uppercase tracking-[0.04em] text-text sm:text-base">
            {coin.label}
          </span>
          <span className="flex flex-wrap items-baseline gap-x-2 gap-y-0.5 text-xs sm:gap-x-3 sm:text-sm">
            <span className="text-text-secondary tabular-nums">
              {formatPrice(coin.price)}
            </span>
            {coin.change24h === undefined ? null : (
              <span
                className={cx(
                  "flex items-center gap-1.5 tabular-nums sm:gap-2",
                  coin.change24h >= 0 ? "text-accent" : "text-danger",
                )}
              >
                {formatChange(coin.change24h)}
              </span>
            )}
            {coin.change24h === undefined ? null : (
              // Its own flex item, so `flex-wrap` can put it on the next line at
              // 320px. The color class is repeated rather than shared with the
              // percentage: one span holding both could not wrap between them.
              <span
                className={cx(
                  "flex items-center",
                  coin.change24h >= 0 ? "text-accent" : "text-danger",
                )}
              >
                {/* The chart is `aria-hidden`; this sentence is all a screen
                  reader gets from it. */}
                <span className="sr-only">
                  {trendDescription(coin.change24h, coin.sparkline24h)}
                </span>
                <Sparkline values={coin.sparkline24h ?? []} />
              </span>
            )}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
          {options.map((option) => (
            <RoleButton
              key={option.role}
              option={option}
              coinLabel={coin.label}
              onClick={() =>
                option.lockedReason
                  ? onLocked(coin.id, option.role)
                  : onRole(coin.id, option.role)
              }
            />
          ))}
        </div>
      </div>

      {picked ? (
        <DirectionRow
          coinLabel={coin.label}
          direction={direction}
          onDirection={(next) => onDirection(coin.id, next)}
        />
      ) : null}
    </li>
  );
}

/** Figma's own words (2264:2373). */
const DIRECTION_QUESTION = "Are you bullish or bearish?";
const DIRECTION_EXPLAINER =
  "You are choosing the asset's direction in your team.";

const DIRECTION_LABELS: Record<CoinDirection, string> = {
  up: "Up",
  down: "Down",
};

/**
 * Two `aria-pressed` toggles rather than a radio group, the same idiom as the
 * role pills above. There is no unselected state: every coin on a team has a
 * direction, and Up is the default.
 */
function DirectionRow({
  coinLabel,
  direction,
  onDirection,
}: {
  coinLabel: string;
  direction: CoinDirection;
  onDirection: (direction: CoinDirection) => void;
}) {
  return (
    <div
      data-slot="draft-direction"
      className="flex flex-wrap items-center gap-x-3 gap-y-2 border-line border-t pt-2.5 sm:justify-between sm:pt-3"
    >
      {/* `basis-full` below `sm` puts the pills on their own line: there is no
          spare width beside a sentence at 320px. From `sm` up the two share
          one line, which is Figma's frame. */}
      <div className="flex min-w-0 basis-full flex-col sm:basis-auto">
        <span className="text-text text-xs font-semibold sm:text-sm">
          {DIRECTION_QUESTION}
        </span>
        <span className="text-text-muted text-[0.65rem] leading-snug sm:text-xs">
          {DIRECTION_EXPLAINER}
        </span>
      </div>

      <div className="flex shrink-0 items-center gap-1.5 sm:gap-2">
        {(["up", "down"] as const).map((value) => (
          <DirectionButton
            key={value}
            value={value}
            coinLabel={coinLabel}
            selected={direction === value}
            onClick={() => onDirection(value)}
          />
        ))}
      </div>
    </div>
  );
}

function DirectionButton({
  value,
  coinLabel,
  selected,
  onClick,
}: {
  value: CoinDirection;
  coinLabel: string;
  selected: boolean;
  onClick: () => void;
}) {
  const label = DIRECTION_LABELS[value];
  return (
    <button
      type="button"
      onClick={onClick}
      aria-pressed={selected}
      aria-label={`${label}: ${coinLabel}`}
      className={cx(
        // The same 44px floor as the role pills: side by side, a narrow pill
        // is a mis-tap.
        "inline-flex min-h-11 items-center justify-center gap-1 rounded-full px-3 text-xs font-medium transition-colors sm:min-h-10 sm:px-4 sm:text-sm",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        // Soft fills, one step below the role pills' solid ones: solid means
        // role, soft means direction, so a green Captain and a green Up on
        // one row do not read as the same thing (docs/DECISIONS.md,
        // 2026-09-07). Green and red stay because they mean direction on the
        // avatar badge and the 24h change too.
        selected && value === "up"
          ? "border border-accent bg-accent-soft font-bold text-accent"
          : selected
            ? "border border-danger bg-danger-soft font-bold text-danger"
            : "border border-line-strong bg-surface text-text hover:bg-surface-bright",
      )}
    >
      <DirectionGlyph down={value === "down"} />
      {label}
    </button>
  );
}

function DirectionGlyph({ down }: { down: boolean }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2.5"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3.5 shrink-0 sm:size-4"
    >
      {down ? (
        <path d="M6 6l12 12M18 8v10H8" />
      ) : (
        <path d="M6 18 18 6M8 6h10v10" />
      )}
    </svg>
  );
}

function RoleButton({
  option,
  coinLabel,
  onClick,
}: {
  option: DraftRoleOption;
  coinLabel: string;
  onClick: () => void;
}) {
  const label = ROLE_LABELS[option.role];
  // A locked role stays pressable so it can say why. A merely unavailable one
  // (four players already picked) is disabled: the counters already explain it.
  const disabled = !option.enabled && option.lockedReason === null;

  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      aria-pressed={option.selected}
      aria-label={`${label}: ${coinLabel}`}
      title={option.lockedReason ? `${label} — locked` : label}
      className={cx(
        // 44px square on a phone: these three sit side by side, so a narrower
        // pill mis-taps. Desktop drops to a 40px pill with the label spelled out.
        "inline-flex min-h-11 min-w-11 select-none items-center justify-center gap-1.5 rounded-full px-2 text-xs font-medium sm:min-h-10 sm:min-w-0 sm:px-4 sm:text-sm",
        "transition-[color,background-color,border-color,box-shadow,transform] active:scale-95",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        "disabled:cursor-not-allowed disabled:opacity-40",
        // The pop runs when the class arrives, i.e. on the tap that selects.
        option.selected && "animate-(--lf-anim-pop)",
        option.selected && option.role === "captain"
          ? "bg-accent font-bold text-text-inverse shadow-glow-hover"
          : option.selected
            ? "bg-brand font-bold text-text shadow-glow"
            : "border border-line-strong bg-surface text-text hover:bg-surface-bright",
      )}
    >
      {option.lockedReason ? <LockGlyph /> : null}
      <RoleGlyph
        role={option.role}
        filled={option.selected}
        className="size-[18px] sm:size-4"
      />
      <span className="hidden sm:inline">{label}</span>
    </button>
  );
}

/** "$ 64,000.00" for majors, four decimals under a dollar, "—" with no data. */
function formatPrice(price: number | undefined): string {
  if (price === undefined) return "—";
  const digits = price < 1 ? 4 : 2;
  return `$ ${price.toLocaleString("en-US", {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function formatChange(change: number): string {
  return `${change >= 0 ? "+" : ""}${change.toFixed(2)}%`;
}

/**
 * The sparkline's text alternative. It states the direction in words rather
 * than leaving it to the color, and with no history it says there is no chart
 * rather than describing a line nobody drew.
 */
function trendDescription(
  change: number,
  sparkline: readonly number[] | undefined,
): string {
  const magnitude = `${Math.abs(change).toFixed(2)}%`;
  if (!sparkline || sparkline.length < 2) {
    return `24h trend: no chart available, ${change >= 0 ? "up" : "down"} ${magnitude}`;
  }
  return `24h trend: ${change >= 0 ? "up" : "down"} ${magnitude}`;
}

function LockGlyph() {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      className="size-3 shrink-0 sm:size-3.5"
    >
      <rect x="4" y="10" width="16" height="11" rx="2" />
      <path d="M8 10V7a4 4 0 0 1 8 0v3" />
    </svg>
  );
}
