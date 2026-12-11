import { CheckIcon } from "./CheckIcon";
import { cx } from "./cx";

/**
 * Switch — an on/off control, from Figma's Toggle specimens (Input 655:568).
 *
 * Figma's construction is not the usual small-circle toggle: a 100x30
 * `bg-field` track holding a 50x26 knob — half the track's width, a slab
 * rather than a dot — with a 24px icon centred in it. The icon is the state,
 * so on/off stays legible without colour, through a red/green colour
 * deficiency or a greyscale screenshot.
 *
 * Knob fills, all four from the file: off is white-40%, off plus disabled
 * white-20%, on is `accent`, on plus disabled is `accent-disabled` — Figma's
 * "Disabled button Primary" swatch, which is what makes that colour a shared
 * token rather than a button one-off.
 *
 * The 30px track is under the 44px touch minimum, so the button is padded to
 * 44px around it and the button is the target.
 *
 * The track carries a hairline that Figma does not draw. Figma places this
 * toggle on the page ground, where `bg-field` reads clearly on its own; its
 * home here is a glass `Card`, whose composited ground is near-isoluminant
 * with the track, so an OFF switch all but vanishes into it. The hairline
 * restores the edge without touching the fill Figma specifies.
 */

interface SwitchBaseProps {
  checked: boolean;
  onChange: (checked: boolean) => void;
  disabled?: boolean;
  className?: string;
}

/**
 * A name is required, and the union enforces it. Two optional props would let
 * `<Switch checked onChange />` typecheck and ship a control a screen reader
 * announces as an unnamed button. Exactly one of the two must be supplied.
 */
export type SwitchProps = SwitchBaseProps &
  (
    | { label: string; labelledBy?: never }
    /** Id of an element that already names this switch, for a labelled row. */
    | { labelledBy: string; label?: never }
  );

export function Switch({
  checked,
  onChange,
  label,
  labelledBy,
  disabled = false,
  className,
}: SwitchProps) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={labelledBy ? undefined : label}
      aria-labelledby={labelledBy}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className={cx(
        "inline-flex min-h-11 shrink-0 items-center justify-center rounded-full",
        "focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent",
        "disabled:cursor-not-allowed",
        className,
      )}
    >
      <span
        aria-hidden="true"
        className="relative block h-[30px] w-[100px] rounded-full border border-line bg-field"
      >
        <span
          className={cx(
            "absolute top-0.5 left-0.5 flex h-[26px] w-[50px] items-center justify-center rounded-full",
            "transition-transform",
            checked ? "translate-x-[46px]" : "translate-x-0",
            checked
              ? disabled
                ? "bg-accent-disabled"
                : "bg-accent"
              : disabled
                ? "bg-text/20"
                : "bg-text/40",
          )}
        >
          {checked ? (
            <CheckIcon className="size-6 text-text-inverse" />
          ) : (
            <CloseIcon
              className={cx(
                "size-6",
                disabled ? "text-text-secondary" : "text-text",
              )}
            />
          )}
        </span>
      </span>
    </button>
  );
}

/* Figma's "Icone semplici/Close", at the 24px box the toggle draws it in. It
   lives here because the switch is its only consumer; the check is shared. */

function CloseIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      className={className}
    >
      <path d="M6 6l12 12M18 6L6 18" />
    </svg>
  );
}
